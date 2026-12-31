//! Built-in default Lua 5.4 adapter & rule scripts embedded into binaries via `include_str!()`.
//!
//! Unmodified built-ins run on `reconops-parsers`' native Rust fast-path; when an Org Admin
//! clones & edits a script in the encrypted Script Vault, the `LuaVmPool` runs their custom version.

pub struct BuiltinLuaScript {
    pub slug: &'static str,
    pub category: &'static str,
    pub description: &'static str,
    pub source: &'static str,
}

pub const BUILTIN_SCRIPTS: &[BuiltinLuaScript] = &[
    BuiltinLuaScript {
        slug: "adapter_razorpay",
        category: "ADAPTER",
        description: "Razorpay settlement CSV/Webhook parser",
        source: include_str!("../../../lua_adapters/razorpay.lua"),
    },
    BuiltinLuaScript {
        slug: "adapter_cashfree",
        category: "ADAPTER",
        description: "Cashfree settlement parser",
        source: include_str!("../../../lua_adapters/cashfree.lua"),
    },
    BuiltinLuaScript {
        slug: "adapter_phonepe",
        category: "ADAPTER",
        description: "PhonePe PG settlement parser",
        source: include_str!("../../../lua_adapters/phonepe.lua"),
    },
    BuiltinLuaScript {
        slug: "adapter_indian_pgs_extra",
        category: "ADAPTER",
        description: "PayU, BillDesk, and Paytm settlement parsers",
        source: include_str!("../../../lua_adapters/indian_pgs_extra.lua"),
    },
    BuiltinLuaScript {
        slug: "default_fees_and_blockers",
        category: "RULE",
        description: "Programmable MoneyI128 fee/GST rules & Category Data Blocker example",
        source: include_str!("../../../lua_adapters/default_rules.lua"),
    },
];

pub fn find_builtin_script(slug: &str) -> Option<&'static BuiltinLuaScript> {
    BUILTIN_SCRIPTS.iter().find(|s| s.slug == slug)
}
