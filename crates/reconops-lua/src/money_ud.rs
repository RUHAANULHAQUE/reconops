//! Opaque `mlua::UserData` wrapper around `reconops_core::MoneyI128`.
//!
//! Lua 5.4's `lua_Integer` is only 64-bit (`i64`) and `/` silently promotes operands to `f64`.
//! Passing monetary values exclusively through `LuaMoneyI128` keeps all fee, tax, split, and FX
//! math strictly in Rust `i128` minor units and explicitly blocks `/` float division.

use mlua::{MetaMethod, UserData, UserDataMethods};
use reconops_core::{CurrencyCode, MoneyI128};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LuaMoneyI128(pub MoneyI128);

impl UserData for LuaMoneyI128 {
    fn add_methods<M: UserDataMethods<Self>>(methods: &mut M) {
        methods.add_method("add", |_, this, other: mlua::UserDataRef<Self>| {
            this.0
                .checked_add(other.0)
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("sub", |_, this, other: mlua::UserDataRef<Self>| {
            this.0
                .checked_sub(other.0)
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("neg", |_, this, ()| {
            this.0
                .checked_neg()
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("abs", |_, this, ()| {
            this.0
                .abs()
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("mul_int", |_, this, factor: i64| {
            this.0
                .checked_mul_int(i128::from(factor))
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("bps_half_up", |_, this, bps: i64| {
            this.0
                .bps_half_up(bps)
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("bps_trunc", |_, this, bps: i64| {
            this.0
                .bps_trunc(bps)
                .map(Self)
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
        });
        methods.add_method("split_half", |_, this, ()| {
            let (a, b) = this.0.split_half();
            Ok((Self(a), Self(b)))
        });
        methods.add_method(
            "mul_fx",
            |_, this, (rate_str, markup_bps, target_ccy): (String, i32, String)| {
                let rate: i128 = rate_str.trim().parse().map_err(|_| {
                    mlua::Error::RuntimeError(format!(
                        "invalid fixed-point FX rate '{rate_str}' (expected integer scaled by 10^8)"
                    ))
                })?;
                let ccy = CurrencyCode::from_iso(&target_ccy)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                this.0
                    .convert_fx(rate, markup_bps, ccy)
                    .map(Self)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
            },
        );
        methods.add_method("minor_str", |_, this, ()| Ok(this.0.minor.to_string()));
        methods.add_method("decimal", |_, this, ()| Ok(this.0.to_decimal_string()));
        methods.add_method("display", |_, this, ()| Ok(this.0.format_display()));
        methods.add_method("currency", |_, this, ()| {
            Ok(this.0.currency.as_str().to_string())
        });
        methods.add_method("is_zero", |_, this, ()| Ok(this.0.is_zero()));
        methods.add_method("gt", |_, this, other: mlua::UserDataRef<Self>| {
            if this.0.currency != other.0.currency {
                return Err(mlua::Error::RuntimeError(format!(
                    "currency mismatch: {} vs {}",
                    this.0.currency, other.0.currency
                )));
            }
            Ok(this.0.minor > other.0.minor)
        });
        methods.add_method("eq", |_, this, other: mlua::UserDataRef<Self>| {
            Ok(this.0 == other.0)
        });

        // Metamethods: allow exact + / - / == / tostring; FORBID float division `/`!
        methods.add_meta_method(
            MetaMethod::Add,
            |_, this, other: mlua::UserDataRef<Self>| {
                this.0
                    .checked_add(other.0)
                    .map(Self)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
            },
        );
        methods.add_meta_method(
            MetaMethod::Sub,
            |_, this, other: mlua::UserDataRef<Self>| {
                this.0
                    .checked_sub(other.0)
                    .map(Self)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))
            },
        );
        methods.add_meta_method(MetaMethod::Div, |_, _, _: mlua::Value| -> mlua::Result<Self> {
            Err(mlua::Error::RuntimeError(
                "float division '/' is forbidden on MoneyI128; use :bps_half_up(), :bps_trunc(), or :split_half()"
                    .to_string(),
            ))
        });
        methods.add_meta_method(
            MetaMethod::Eq,
            |_, this, other: mlua::UserDataRef<Self>| Ok(this.0 == other.0),
        );
        methods.add_meta_method(MetaMethod::ToString, |_, this, ()| {
            Ok(this.0.format_display())
        });
    }
}
