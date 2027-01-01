//! Hardened, pooled Lua 5.4 sandbox (`mlua` vendored C99 Lua 5.4 — sole intentional C unit).
//!
//! Security & Determinism Controls (RFC v2.1 §4.2):
//! - Minimal stdlib (`TABLE | STRING | MATH | UTF8`), ZERO `io`/`os`/`package`/`debug`.
//! - Strips `collectgarbage`, `dofile`, `loadfile`, and replaces `load` with a text-only wrapper
//!   (`ChunkMode::Text`) blocking raw `\x1bLua` bytecode injection.
//! - Freezes the global `string` metatable (`getmetatable("")`) to prevent monkey-patching.
//! - Enforces a strict `32 MiB` memory limit (`set_memory_limit`) + CPU instruction-count hook.
//! - Provides linear-time Rust `regex` helpers on `ctx` (`regex_is_match`, `regex_capture`) so
//!   scripts never hit C `string.match` ReDoS catastrophic backtracking inside a single opcode.
//! - Compiles encrypted scripts directly from `EncryptedScriptBlob` + `MasterKeyRing` and zeroizes
//!   decrypted Lua source immediately on drop.

use crate::money_ud::LuaMoneyI128;
use mlua::prelude::LuaChunkMode as ChunkMode;
use mlua::{Function, HookTriggers, Lua, LuaOptions, LuaSerdeExt, StdLib, Table, Value};
use parking_lot::Mutex;
use reconops_core::{CurrencyCode, MoneyI128, parse_accounting_amount};
use reconops_crypto::{EncryptedScriptBlob, MasterKeyRing, VaultError};
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use thiserror::Error;
use uuid::Uuid;
use zeroize::Zeroizing;

pub const DEFAULT_MEMORY_LIMIT_BYTES: usize = 32 * 1024 * 1024; // 32 MiB
pub const DEFAULT_INSTRUCTION_BUDGET: u64 = 1_000_000;
const HOOK_STRIDE: u32 = 10_000;

#[derive(Debug, Error)]
pub enum LuaSandboxError {
    #[error("binary Lua bytecode is forbidden; text source only")]
    BinaryBytecodeForbidden,
    #[error("Lua CPU instruction budget exceeded ({budget} instructions)")]
    CpuBudgetExceeded { budget: u64 },
    #[error("Lua vault decryption failed: {0}")]
    Vault(#[from] VaultError),
    #[error("Lua runtime error: {0}")]
    Lua(#[from] mlua::Error),
    #[error("missing expected Lua function '{0}'")]
    MissingFunction(String),
}

#[derive(Debug, Clone, Copy)]
pub struct SandboxLimits {
    pub memory_bytes: usize,
    pub max_instructions: u64,
}

impl Default for SandboxLimits {
    fn default() -> Self {
        Self {
            memory_bytes: DEFAULT_MEMORY_LIMIT_BYTES,
            max_instructions: DEFAULT_INSTRUCTION_BUDGET,
        }
    }
}

/// Compiles text-only Lua 5.4 source into pre-compiled bytecode stored inside `Zeroizing<Vec<u8>>`.
/// Rejects raw `\x1bLua` binary bytecode upfront before touching Lua.
pub fn compile_text_to_bytecode(source: &str) -> Result<Zeroizing<Vec<u8>>, LuaSandboxError> {
    if source.as_bytes().starts_with(b"\x1bLua") {
        return Err(LuaSandboxError::BinaryBytecodeForbidden);
    }
    let compiler = Lua::new_with(StdLib::NONE, LuaOptions::default())?;
    compiler.set_memory_limit(DEFAULT_MEMORY_LIMIT_BYTES)?;
    let func = compiler
        .load(source)
        .set_mode(ChunkMode::Text)
        .set_name("tenant_script.lua")
        .into_function()?;
    Ok(Zeroizing::new(func.dump(false)))
}

fn configure_hardened_lua(
    limits: SandboxLimits,
) -> Result<(Lua, Arc<AtomicU64>), LuaSandboxError> {
    let stdlib = StdLib::TABLE | StdLib::STRING | StdLib::MATH | StdLib::UTF8;
    let lua = Lua::new_with(stdlib, LuaOptions::default())?;
    lua.set_memory_limit(limits.memory_bytes)?;

    let globals = lua.globals();
    // Strip dangerous globals that could escape sandbox or probe host state
    for forbidden in [
        "collectgarbage",
        "dofile",
        "loadfile",
        "io",
        "os",
        "package",
        "debug",
        "require",
    ] {
        globals.set(forbidden, Value::Nil)?;
    }

    // Replace `load` with a text-only wrapper rejecting binary bytecode (`\x1bLua` or mode "b")
    let safe_load = lua.create_function(
        |lua_ctx, (code, name, mode, env): (String, Option<String>, Option<String>, Option<Table>)| {
            if code.as_bytes().starts_with(b"\x1bLua") {
                return Err(mlua::Error::RuntimeError(
                    "binary Lua bytecode is forbidden in sandbox".into(),
                ));
            }
            if let Some(m) = mode.as_deref()
                && m.contains('b')
            {
                return Err(mlua::Error::RuntimeError(
                    "binary load mode 'b' is forbidden in sandbox".into(),
                ));
            }
            let mut chunk = lua_ctx.load(&code).set_mode(ChunkMode::Text);
            if let Some(n) = name {
                chunk = chunk.set_name(n);
            }
            if let Some(e) = env {
                chunk = chunk.set_environment(e);
            }
            chunk.into_function()
        },
    )?;
    globals.set("load", safe_load)?;

    // Freeze BOTH the global `string` library table (read-only proxy) AND `getmetatable("")`
    // so scripts cannot monkey-patch `string.sub = ...` or mutate string prototypes.
    lua.load(
        r#"
        local real_string = string
        local frozen_string = setmetatable({}, {
            __index = real_string,
            __newindex = function() error("string library is frozen") end,
            __metatable = "locked",
        })
        string = frozen_string
        local smt = getmetatable("")
        if type(smt) == "table" then
            smt.__index = frozen_string
            smt.__newindex = function() error("string metatable is frozen") end
            smt.__metatable = "locked"
        end
        "#,
    )
    .set_mode(ChunkMode::Text)
    .exec()?;

    // Install CPU instruction budget hook
    let counter = Arc::new(AtomicU64::new(0));
    let counter_hook = Arc::clone(&counter);
    let budget = limits.max_instructions;
    lua.set_hook(
        HookTriggers::new().every_nth_instruction(HOOK_STRIDE),
        move |_lua, _debug| {
            let prev = counter_hook.fetch_add(u64::from(HOOK_STRIDE), Ordering::Relaxed);
            if prev.saturating_add(u64::from(HOOK_STRIDE)) > budget {
                return Err(mlua::Error::RuntimeError(format!(
                    "Lua CPU instruction budget exceeded ({budget} instructions)"
                )));
            }
            Ok(mlua::VmState::Continue)
        },
    )?;

    Ok((lua, counter))
}

/// A single hardened Lua 5.4 VM instance loaded with a compiled script.
pub struct SandboxedLuaVm {
    lua: Lua,
    instruction_counter: Arc<AtomicU64>,
    max_instructions: u64,
}

impl SandboxedLuaVm {
    /// Creates a hardened Lua 5.4 VM and loads `source` strictly in `ChunkMode::Text`.
    pub fn from_source(source: &str, limits: SandboxLimits) -> Result<Self, LuaSandboxError> {
        // Reject raw Lua binary bytecode header `\x1bLua` upfront
        if source.as_bytes().starts_with(b"\x1bLua") {
            return Err(LuaSandboxError::BinaryBytecodeForbidden);
        }

        let (lua, counter) = configure_hardened_lua(limits)?;

        // Compile & evaluate the tenant script in strict Text mode
        counter.store(0, Ordering::Relaxed);
        lua.load(source)
            .set_mode(ChunkMode::Text)
            .set_name("tenant_script.lua")
            .exec()?;

        Ok(Self {
            lua,
            instruction_counter: counter,
            max_instructions: limits.max_instructions,
        })
    }

    /// Creates a hardened Lua 5.4 VM from trusted internal bytecode previously produced by
    /// `compile_text_to_bytecode` (avoids storing decrypted plaintext source in the VM pool).
    pub fn from_trusted_bytecode(
        bytecode: &[u8],
        limits: SandboxLimits,
    ) -> Result<Self, LuaSandboxError> {
        let (lua, counter) = configure_hardened_lua(limits)?;
        counter.store(0, Ordering::Relaxed);
        lua.load(bytecode)
            .set_mode(ChunkMode::Binary)
            .set_name("tenant_script.luac")
            .exec()?;

        Ok(Self {
            lua,
            instruction_counter: counter,
            max_instructions: limits.max_instructions,
        })
    }

    /// Decrypts an `EncryptedScriptBlob` inside `Zeroizing<String>` and compiles it directly
    /// into a hardened VM, zeroizing the plaintext Lua source immediately on return.
    pub fn from_encrypted_blob(
        ring: &MasterKeyRing,
        org_id: Uuid,
        script_id: Uuid,
        blob: &EncryptedScriptBlob,
        limits: SandboxLimits,
    ) -> Result<Self, LuaSandboxError> {
        if blob.org_id != org_id || blob.script_id != script_id {
            return Err(LuaSandboxError::Vault(VaultError::DecryptFailed));
        }
        let plaintext = ring.decrypt_script(blob)?;
        Self::from_source(&plaintext, limits)
        // `plaintext` (Zeroizing<String>) is scrubbed immediately on drop here
    }

    /// Calls a named Lua entry point `(input_json, ctx)` returning JSON output.
    /// Automatically resets the per-call CPU instruction counter and binds the safe `ctx` helpers.
    pub fn call_json(
        &self,
        fn_name: &str,
        input: &serde_json::Value,
    ) -> Result<serde_json::Value, LuaSandboxError> {
        self.instruction_counter.store(0, Ordering::Relaxed);
        let globals = self.lua.globals();
        let func: Function = globals
            .get(fn_name)
            .map_err(|_| LuaSandboxError::MissingFunction(fn_name.to_string()))?;

        let lua_input = self.lua.to_value(input)?;
        let ctx = build_ctx_table(&self.lua)?;

        let result: Value = func.call((lua_input, ctx)).map_err(|e| {
            let msg = e.to_string();
            if msg.contains("CPU instruction budget exceeded") {
                LuaSandboxError::CpuBudgetExceeded {
                    budget: self.max_instructions,
                }
            } else {
                LuaSandboxError::Lua(e)
            }
        })?;
        let out: serde_json::Value = self.lua.from_value(result)?;
        Ok(out)
    }

    /// Convenience wrapper for `filter_row(row, ctx) -> bool` Category Data Blocker scripts.
    pub fn eval_row_blocker(&self, row: &serde_json::Value) -> Result<bool, LuaSandboxError> {
        let val = self.call_json("filter_row", row)?;
        Ok(val.as_bool().unwrap_or(false))
    }
}

/// Builds the read-only `ctx` helper table exposed to every Lua invocation:
/// - `ctx.money(amount_str, ccy)` -> `LuaMoneyI128`
/// - `ctx.money_minor(minor_str, ccy)` -> `LuaMoneyI128`
/// - `ctx.regex_is_match(pattern, text)` -> linear-time Rust `regex` bool (ReDoS-proof)
/// - `ctx.regex_capture(pattern, text)` -> first capture group or `nil` (ReDoS-proof)
/// - `ctx.blake3_hex(text)` -> deterministic BLAKE3 hex string
fn build_ctx_table(lua: &Lua) -> mlua::Result<Table> {
    let ctx = lua.create_table()?;

    let money_fn = lua.create_function(|_, (raw, ccy_str): (String, Option<String>)| {
        let ccy = CurrencyCode::from_iso(ccy_str.as_deref().unwrap_or("INR"))
            .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
        let m = parse_accounting_amount(&raw, ccy)
            .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
        Ok(LuaMoneyI128(m))
    })?;
    ctx.set("money", money_fn)?;

    let money_minor_fn = lua.create_function(|_, (minor_str, ccy_str): (String, Option<String>)| {
        let ccy = CurrencyCode::from_iso(ccy_str.as_deref().unwrap_or("INR"))
            .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
        let minor: i128 = minor_str.trim().parse().map_err(|_| {
            mlua::Error::RuntimeError(format!("invalid i128 minor units '{minor_str}'"))
        })?;
        Ok(LuaMoneyI128(MoneyI128::new(minor, ccy)))
    })?;
    ctx.set("money_minor", money_minor_fn)?;

    // Linear-time Rust regex helpers (guaranteed O(n) scan; immune to C Lua string.match ReDoS)
    let regex_match_fn = lua.create_function(|_, (pattern, text): (String, String)| {
        if pattern.len() > 256 {
            return Err(mlua::Error::RuntimeError(
                "regex pattern exceeds 256-byte safety limit".into(),
            ));
        }
        let re = Regex::new(&pattern)
            .map_err(|e| mlua::Error::RuntimeError(format!("invalid regex: {e}")))?;
        Ok(re.is_match(&text))
    })?;
    ctx.set("regex_is_match", regex_match_fn)?;

    let regex_cap_fn = lua.create_function(|_, (pattern, text): (String, String)| {
        if pattern.len() > 256 {
            return Err(mlua::Error::RuntimeError(
                "regex pattern exceeds 256-byte safety limit".into(),
            ));
        }
        let re = Regex::new(&pattern)
            .map_err(|e| mlua::Error::RuntimeError(format!("invalid regex: {e}")))?;
        let cap = re
            .captures(&text)
            .and_then(|c| c.get(1).or_else(|| c.get(0)))
            .map(|m| m.as_str().to_string());
        Ok(cap)
    })?;
    ctx.set("regex_capture", regex_cap_fn)?;

    let blake3_fn = lua.create_function(|_, text: String| {
        Ok(blake3_hex_helper(text.as_bytes()))
    })?;
    ctx.set("blake3_hex", blake3_fn)?;

    Ok(ctx)
}

fn blake3_hex_helper(bytes: &[u8]) -> String {
    // Reuse reconops-crypto's constant domain fingerprint for deterministic pseudonymization
    reconops_crypto::hash_api_key(&String::from_utf8_lossy(bytes))
}

type ScriptKey = (Uuid, u64);
type CompiledBytecodeMap = BTreeMap<ScriptKey, Zeroizing<Vec<u8>>>;

/// Thread-safe pool of pre-compiled Lua VMs keyed by `(script_id, revision)` so high-TPS workers
/// reuse compiled VMs without re-parsing Lua or retaining decrypted plaintext source in RAM.
pub struct LuaVmPool {
    limits: SandboxLimits,
    max_per_script: usize,
    pools: Mutex<BTreeMap<ScriptKey, Vec<SandboxedLuaVm>>>,
    compiled: Mutex<CompiledBytecodeMap>,
}

impl LuaVmPool {
    pub fn new(limits: SandboxLimits, max_per_script: usize) -> Self {
        Self {
            limits,
            max_per_script: max_per_script.max(1),
            pools: Mutex::new(BTreeMap::new()),
            compiled: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn register_source(
        &self,
        script_id: Uuid,
        revision: u64,
        source: impl AsRef<str>,
    ) -> Result<(), LuaSandboxError> {
        let bytecode = compile_text_to_bytecode(source.as_ref())?;
        // Eagerly execute bytecode inside a hardened VM to validate runtime constraints immediately
        let vm = SandboxedLuaVm::from_trusted_bytecode(&bytecode, self.limits)?;
        self.compiled.lock().insert((script_id, revision), bytecode);
        let mut pools = self.pools.lock();
        let vec = pools.entry((script_id, revision)).or_default();
        vec.clear();
        vec.push(vm);
        Ok(())
    }

    pub fn register_encrypted(
        &self,
        ring: &MasterKeyRing,
        org_id: Uuid,
        script_id: Uuid,
        blob: &EncryptedScriptBlob,
    ) -> Result<(), LuaSandboxError> {
        if blob.org_id != org_id || blob.script_id != script_id {
            return Err(LuaSandboxError::Vault(VaultError::DecryptFailed));
        }
        let plaintext = ring.decrypt_script(blob)?;
        self.register_source(script_id, blob.script_revision, plaintext.as_str())
        // `plaintext` (Zeroizing<String>) is zeroized immediately on drop here
    }

    pub fn execute_json(
        &self,
        script_id: Uuid,
        revision: u64,
        fn_name: &str,
        input: &serde_json::Value,
    ) -> Result<serde_json::Value, LuaSandboxError> {
        let vm = {
            let mut pools = self.pools.lock();
            pools.get_mut(&(script_id, revision)).and_then(Vec::pop)
        };
        let vm = match vm {
            Some(v) => v,
            None => {
                let bytecode = self
                    .compiled
                    .lock()
                    .get(&(script_id, revision))
                    .cloned()
                    .ok_or_else(|| LuaSandboxError::MissingFunction(fn_name.to_string()))?;
                SandboxedLuaVm::from_trusted_bytecode(&bytecode, self.limits)?
            }
        };

        let result = vm.call_json(fn_name, input);

        // Return healthy VM back to pool
        let mut pools = self.pools.lock();
        let vec = pools.entry((script_id, revision)).or_default();
        if vec.len() < self.max_per_script {
            vec.push(vm);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn executes_money_userdata_fee_rule_and_blocks_float_division() {
        let src = include_str!("../../../lua_adapters/default_rules.lua");
        let vm = SandboxedLuaVm::from_source(src, SandboxLimits::default()).unwrap();

        let out = vm
            .call_json(
                "compute_fee",
                &json!({
                    "gross_minor": "1000000",
                    "payment_rail": "CREDIT_CARD",
                    "card_network": "AMEX",
                    "currency": "INR"
                }),
            )
            .unwrap();
        assert_eq!(out["mdr_minor"], "29500");
        assert_eq!(out["gst_minor"], "5310");
        assert_eq!(out["cgst_minor"], "2655");
        assert_eq!(out["sgst_minor"], "2655");
        assert_eq!(out["net_minor"], "965190");

        // Float division on MoneyI128 MUST fail
        let bad_div = r#"
            function bad(x, ctx)
                local a = ctx.money("100.00", "INR")
                return a / 2
            end
        "#;
        let vm_div = SandboxedLuaVm::from_source(bad_div, SandboxLimits::default()).unwrap();
        let err = vm_div.call_json("bad", &json!({})).unwrap_err();
        assert!(err.to_string().contains("float division '/' is forbidden"));
    }

    #[test]
    fn blocks_escape_vectors_bytecode_metatable_mutation_and_infinite_loops() {
        // 1. Raw binary bytecode header rejected
        assert!(matches!(
            SandboxedLuaVm::from_source("\x1bLuaQ\x00", SandboxLimits::default()),
            Err(LuaSandboxError::BinaryBytecodeForbidden)
        ));

        // 2. os/io/package/debug/collectgarbage stripped, string library & metatable frozen
        let vm = SandboxedLuaVm::from_source(
            r#"
            function probe(_, _)
                return {
                    has_os = (os ~= nil),
                    has_io = (io ~= nil),
                    has_pkg = (package ~= nil),
                    has_dbg = (debug ~= nil),
                    has_gc = (collectgarbage ~= nil),
                    smt = getmetatable(""),
                    slib_mt = getmetatable(string),
                    sub_ok = (("reconops"):sub(1, 5) == "recon")
                }
            end
            "#,
            SandboxLimits::default(),
        )
        .unwrap();
        let res = vm.call_json("probe", &json!({})).unwrap();
        assert_eq!(res["has_os"], false);
        assert_eq!(res["has_io"], false);
        assert_eq!(res["has_pkg"], false);
        assert_eq!(res["has_dbg"], false);
        assert_eq!(res["has_gc"], false);
        assert_eq!(res["smt"], "locked");
        assert_eq!(res["slib_mt"], "locked");
        assert_eq!(res["sub_ok"], true);

        // 2b. Monkey-patching `string.sub = ...` MUST fail because global `string` is frozen
        let vm_patch = SandboxedLuaVm::from_source(
            r#"function patch(_, _) string.sub = function() return "pwn" end end"#,
            SandboxLimits::default(),
        )
        .unwrap();
        let patch_err = vm_patch.call_json("patch", &json!({})).unwrap_err();
        assert!(patch_err.to_string().contains("string library is frozen"));

        // 3. load() with binary bytecode rejected
        let vm_load = SandboxedLuaVm::from_source(
            r#"function f(_, _) return load("\27Lua", "x", "b") end"#,
            SandboxLimits::default(),
        )
        .unwrap();
        assert!(vm_load.call_json("f", &json!({})).is_err());

        // 4. Infinite loop terminated by CPU instruction budget hook
        let vm_loop = SandboxedLuaVm::from_source(
            "function spin(_, _) while true do end end",
            SandboxLimits {
                memory_bytes: DEFAULT_MEMORY_LIMIT_BYTES,
                max_instructions: 50_000,
            },
        )
        .unwrap();
        assert!(matches!(
            vm_loop.call_json("spin", &json!({})),
            Err(LuaSandboxError::CpuBudgetExceeded { .. })
        ));
    }

    #[test]
    fn decrypts_and_runs_encrypted_script_from_aes256gcm_vault() {
        let ring = MasterKeyRing::new(1, [0x7Au8; 32]);
        let org_id = Uuid::now_v7();
        let script_id = Uuid::now_v7();
        let src = include_str!("../../../lua_adapters/phonepe.lua");
        let blob = ring.encrypt_script(org_id, script_id, 1, src).unwrap();

        let pool = LuaVmPool::new(SandboxLimits::default(), 4);
        pool.register_encrypted(&ring, org_id, script_id, &blob).unwrap();
        let payload = json!({
            "merchant_transaction_id": "ORD-PPE-77",
            "provider_reference_id": "T26061599",
            "amount": "2500.00",
            "fee": "0",
            "gst": "0",
            "settlement_utr": "PPEUTR77"
        });
        let out = pool.execute_json(script_id, 1, "parse_row", &payload).unwrap();
        assert_eq!(out["gateway"], "phonepe");
        assert_eq!(out["net_minor"], "250000");

        // Drain idle VMs to prove secondary worker VMs instantiate directly from pre-compiled bytecode
        pool.pools.lock().clear();
        let out2 = pool.execute_json(script_id, 1, "parse_row", &payload).unwrap();
        assert_eq!(out2["gateway"], "phonepe");
        assert_eq!(out2["net_minor"], "250000");
    }
}
