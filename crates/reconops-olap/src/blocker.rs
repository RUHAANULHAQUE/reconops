//! Upstream Category Data Blocker enforcement applied strictly BEFORE registering tables into
//! `polars-sql` (preventing aggregate/filter side-channel leaks of blocked rows or columns).

use chrono::NaiveDate;
use reconops_core::{
    BankStatement, CategoryBlockerPolicy, ColumnMaskRule, GatewaySettlement, MerchantOrder,
};
use reconops_crypto::record_blake3_id;
use uuid::Uuid;

/// Applies a `ColumnMaskRule` to a string column value deterministically.
pub fn mask_string_value(
    org_id: Uuid,
    column_name: &str,
    rule: ColumnMaskRule,
    raw: &str,
) -> Option<String> {
    match rule {
        ColumnMaskRule::Allow => Some(raw.to_string()),
        ColumnMaskRule::Redact => Some("[REDACTED]".to_string()),
        ColumnMaskRule::MaskTail4 => {
            let chars: Vec<char> = raw.chars().collect();
            if chars.len() <= 4 {
                Some("****".to_string())
            } else {
                let tail: String = chars[chars.len() - 4..].iter().collect();
                Some(format!("****{tail}"))
            }
        }
        ColumnMaskRule::Blake3Token => {
            let h = record_blake3_id(org_id, "col-mask", column_name, &[raw]);
            Some(format!("tok_{}", &h[..16]))
        }
        ColumnMaskRule::DropColumn => None,
    }
}

pub fn column_rule(policy: &CategoryBlockerPolicy, col: &str) -> ColumnMaskRule {
    policy
        .column_masks
        .get(col)
        .copied()
        .unwrap_or(ColumnMaskRule::Allow)
}

pub fn is_column_dropped(policy: &CategoryBlockerPolicy, col: &str) -> bool {
    column_rule(policy, col) == ColumnMaskRule::DropColumn
}

/// Filters and masks `MerchantOrder` rows upstream of OLAP according to `CategoryBlockerPolicy`.
pub fn apply_blocker_to_orders(
    policy: &CategoryBlockerPolicy,
    today: NaiveDate,
    orders: &[MerchantOrder],
) -> Vec<MerchantOrder> {
    let mut out = Vec::with_capacity(orders.len());
    for o in orders {
        if !policy.allowed_gateways.is_empty() && !policy.allowed_gateways.contains(&o.gateway) {
            continue;
        }
        if !policy.allowed_business_units.is_empty() {
            let allowed_bu = o
                .business_unit
                .as_ref()
                .is_some_and(|bu| policy.allowed_business_units.iter().any(|a| a == bu));
            if !allowed_bu {
                continue;
            }
        }
        if let Some(days) = policy.max_lookback_days {
            let age = (today - o.order_date).num_days();
            if age > i64::from(days) {
                continue;
            }
        }
        if let Some(max_amt) = policy.max_row_amount_minor
            && o.gross_amount.minor.abs() > max_amt
        {
            continue;
        }

        let mut masked = o.clone();
        if let Some(cust) = masked.customer_ref.as_deref() {
            masked.customer_ref = mask_string_value(
                policy.org_id,
                "customer_ref",
                column_rule(policy, "customer_ref"),
                cust,
            );
        }
        out.push(masked);
    }
    out
}

/// Filters and masks `GatewaySettlement` rows upstream of OLAP according to `CategoryBlockerPolicy`.
pub fn apply_blocker_to_settlements(
    policy: &CategoryBlockerPolicy,
    today: NaiveDate,
    entries: &[GatewaySettlement],
) -> Vec<GatewaySettlement> {
    let mut out = Vec::with_capacity(entries.len());
    for e in entries {
        if !policy.allowed_gateways.is_empty() && !policy.allowed_gateways.contains(&e.gateway) {
            continue;
        }
        if let Some(days) = policy.max_lookback_days {
            let age = (today - e.settled_date).num_days();
            if age > i64::from(days) {
                continue;
            }
        }
        if let Some(max_amt) = policy.max_row_amount_minor
            && e.gross_amount.minor.abs() > max_amt
        {
            continue;
        }

        let mut masked = e.clone();
        if let Some(utr) = masked.utr_number.as_deref() {
            masked.utr_number = mask_string_value(
                policy.org_id,
                "utr_number",
                column_rule(policy, "utr_number"),
                utr,
            );
        }
        out.push(masked);
    }
    out
}

/// Filters and masks `BankStatement` rows upstream of OLAP according to `CategoryBlockerPolicy`.
pub fn apply_blocker_to_bank_statements(
    policy: &CategoryBlockerPolicy,
    today: NaiveDate,
    stmts: &[BankStatement],
) -> Vec<BankStatement> {
    let mut out = Vec::with_capacity(stmts.len());
    for s in stmts {
        if let Some(days) = policy.max_lookback_days {
            let age = (today - s.value_date).num_days();
            if age > i64::from(days) {
                continue;
            }
        }
        if let Some(max_amt) = policy.max_row_amount_minor
            && s.signed_amount.minor.abs() > max_amt
        {
            continue;
        }

        let mut masked = s.clone();
        masked.bank_account = mask_string_value(
            policy.org_id,
            "bank_account",
            column_rule(policy, "bank_account"),
            &masked.bank_account,
        )
        .unwrap_or_default();
        masked.narration = mask_string_value(
            policy.org_id,
            "narration",
            column_rule(policy, "narration"),
            &masked.narration,
        )
        .unwrap_or_default();
        if let Some(utr) = masked.utr_number.as_deref() {
            masked.utr_number = mask_string_value(
                policy.org_id,
                "utr_number",
                column_rule(policy, "utr_number"),
                utr,
            );
        }
        out.push(masked);
    }
    out
}
