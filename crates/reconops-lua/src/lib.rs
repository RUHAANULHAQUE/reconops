//! `reconops-lua`: Hardened, pooled Lua 5.4 (`mlua` vendored C99 Lua 5.4) programmability runtime
//! with opaque `MoneyI128` UserData (blocking float `/`), bytecode rejection, frozen string
//! metatable, linear-time Rust `regex` helpers, CPU/RAM limits, and `AES-256-GCM` vault loading.

pub mod builtins;
pub mod money_ud;
pub mod sandbox;

pub use builtins::{BUILTIN_SCRIPTS, BuiltinLuaScript, find_builtin_script};
pub use money_ud::LuaMoneyI128;
pub use sandbox::{
    DEFAULT_INSTRUCTION_BUDGET, DEFAULT_MEMORY_LIMIT_BYTES, LuaSandboxError, LuaVmPool,
    SandboxLimits, SandboxedLuaVm,
};
