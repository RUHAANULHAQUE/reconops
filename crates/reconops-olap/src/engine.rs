//! Embedded Polars OLAP engine (`dtype-i128` exact monetary columns, isolated per-query
//! `polars_sql::SQLContext`, upstream Category Blocker enforcement, `post_rls_rows_scanned`
//! quota metering, and Snappy Parquet / Arrow IPC codecs).

#[cfg(feature = "olap-polars")]
use crate::blocker::{
    apply_blocker_to_bank_statements, apply_blocker_to_orders, apply_blocker_to_settlements,
    is_column_dropped,
};
use crate::sql_guard::SqlGuardError;
#[cfg(feature = "olap-polars")]
use crate::sql_guard::validate_readonly_sql;
#[cfg(feature = "olap-polars")]
use chrono::NaiveDate;
#[cfg(feature = "olap-polars")]
use reconops_core::CategoryBlockerPolicy;
use reconops_core::{BankStatement, GatewaySettlement, MerchantOrder};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum OlapError {
    #[error("SQL guard rejected query: {0}")]
    SqlGuard(#[from] SqlGuardError),
    #[error("OLAP execution error: {0}")]
    Execution(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OlapQueryResult {
    pub columns: Vec<String>,
    /// Rows serialized as JSON arrays (i128 values emitted as exact decimal strings/integers, never floats).
    pub rows: Vec<Vec<serde_json::Value>>,
    /// Input rows scanned AFTER RLS & Category Data Blocker filtering.
    pub post_rls_rows_scanned: u64,
    /// Output rows returned by the SQL projection.
    pub rows_returned: u64,
    /// Exact billable/metered quota cost: `max(post_rls_rows_scanned, rows_returned)`.
    pub quota_rows_read_cost: u64,
}

#[derive(Debug, Clone, Default)]
pub struct OlapDataset<'a> {
    pub orders: &'a [MerchantOrder],
    pub pg_settlements: &'a [GatewaySettlement],
    pub bank_statements: &'a [BankStatement],
}

#[cfg(feature = "olap-polars")]
pub mod polars_impl {
    use super::*;
    use polars::prelude::*;
    use polars_sql::SQLContext;
    use std::io::Cursor;

    pub fn orders_to_dataframe(
        policy: &CategoryBlockerPolicy,
        orders: &[MerchantOrder],
    ) -> Result<DataFrame, OlapError> {
        let mut cols: Vec<Column> = vec![
            Column::new(
                "order_id".into(),
                orders.iter().map(|o| o.order_id.as_str()).collect::<Vec<_>>(),
            ),
            Column::new(
                "gateway".into(),
                orders
                    .iter()
                    .map(|o| o.gateway.canonical_name())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "payment_rail".into(),
                orders
                    .iter()
                    .map(|o| o.payment_rail.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "currency".into(),
                orders
                    .iter()
                    .map(|o| o.gross_amount.currency.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "gross_minor".into(),
                orders.iter().map(|o| o.gross_amount.minor).collect::<Vec<i128>>(),
            ),
            Column::new(
                "surcharge_minor".into(),
                orders
                    .iter()
                    .map(|o| o.customer_surcharge.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "order_date".into(),
                orders
                    .iter()
                    .map(|o| o.order_date.to_string())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "business_unit".into(),
                orders
                    .iter()
                    .map(|o| o.business_unit.as_deref().unwrap_or(""))
                    .collect::<Vec<_>>(),
            ),
        ];

        if !is_column_dropped(policy, "customer_ref") {
            cols.push(Column::new(
                "customer_ref".into(),
                orders
                    .iter()
                    .map(|o| o.customer_ref.as_deref().unwrap_or(""))
                    .collect::<Vec<_>>(),
            ));
        }

        DataFrame::new_infer_height(cols).map_err(|e| OlapError::Execution(e.to_string()))
    }

    pub fn settlements_to_dataframe(
        policy: &CategoryBlockerPolicy,
        entries: &[GatewaySettlement],
    ) -> Result<DataFrame, OlapError> {
        let mut cols: Vec<Column> = vec![
            Column::new(
                "id".into(),
                entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            ),
            Column::new(
                "gateway".into(),
                entries
                    .iter()
                    .map(|e| e.gateway.canonical_name())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "order_id".into(),
                entries
                    .iter()
                    .map(|e| e.order_id.as_deref().unwrap_or(""))
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "entry_kind".into(),
                entries
                    .iter()
                    .map(|e| e.entry_kind.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "currency".into(),
                entries
                    .iter()
                    .map(|e| e.net_amount.currency.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "gross_minor".into(),
                entries
                    .iter()
                    .map(|e| e.gross_amount.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "fee_minor".into(),
                entries
                    .iter()
                    .map(|e| e.fee_amount.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "tax_minor".into(),
                entries
                    .iter()
                    .map(|e| e.tax_amount.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "tds_minor".into(),
                entries
                    .iter()
                    .map(|e| e.tds_amount.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "net_minor".into(),
                entries
                    .iter()
                    .map(|e| e.net_amount.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "settled_date".into(),
                entries
                    .iter()
                    .map(|e| e.settled_date.to_string())
                    .collect::<Vec<_>>(),
            ),
        ];

        if !is_column_dropped(policy, "utr_number") {
            cols.push(Column::new(
                "utr_number".into(),
                entries
                    .iter()
                    .map(|e| e.utr_number.as_deref().unwrap_or(""))
                    .collect::<Vec<_>>(),
            ));
        }

        DataFrame::new_infer_height(cols).map_err(|e| OlapError::Execution(e.to_string()))
    }

    pub fn bank_statements_to_dataframe(
        policy: &CategoryBlockerPolicy,
        stmts: &[BankStatement],
    ) -> Result<DataFrame, OlapError> {
        let mut cols: Vec<Column> = vec![
            Column::new(
                "id".into(),
                stmts.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(),
            ),
            Column::new(
                "bank_name".into(),
                stmts
                    .iter()
                    .map(|b| b.bank_name.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "direction".into(),
                stmts
                    .iter()
                    .map(|b| b.direction.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "currency".into(),
                stmts
                    .iter()
                    .map(|b| b.signed_amount.currency.as_str())
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "signed_minor".into(),
                stmts
                    .iter()
                    .map(|b| b.signed_amount.minor)
                    .collect::<Vec<i128>>(),
            ),
            Column::new(
                "value_date".into(),
                stmts
                    .iter()
                    .map(|b| b.value_date.to_string())
                    .collect::<Vec<_>>(),
            ),
        ];

        if !is_column_dropped(policy, "bank_account") {
            cols.push(Column::new(
                "bank_account".into(),
                stmts
                    .iter()
                    .map(|b| b.bank_account.as_str())
                    .collect::<Vec<_>>(),
            ));
        }
        if !is_column_dropped(policy, "utr_number") {
            cols.push(Column::new(
                "utr_number".into(),
                stmts
                    .iter()
                    .map(|b| b.utr_number.as_deref().unwrap_or(""))
                    .collect::<Vec<_>>(),
            ));
        }
        if !is_column_dropped(policy, "narration") {
            cols.push(Column::new(
                "narration".into(),
                stmts
                    .iter()
                    .map(|b| b.narration.as_str())
                    .collect::<Vec<_>>(),
            ));
        }

        DataFrame::new_infer_height(cols).map_err(|e| OlapError::Execution(e.to_string()))
    }

    /// Executes a SQL query in an isolated per-query `polars_sql::SQLContext` AFTER applying
    /// `sqlparser` AST guarding and upstream `CategoryBlockerPolicy` filtering/masking.
    pub fn execute_guarded_sql(
        sql: &str,
        policy: &CategoryBlockerPolicy,
        today: NaiveDate,
        dataset: &OlapDataset<'_>,
    ) -> Result<OlapQueryResult, OlapError> {
        let allowed = &["orders", "pg_settlements", "bank_statements"];
        let referenced = validate_readonly_sql(sql, allowed)?;

        // Upstream Category Data Blocker enforcement BEFORE Polars SQL sees any row or column!
        // Only filter and meter base tables actually referenced by the query.
        let filtered_orders = if referenced.contains("orders") {
            apply_blocker_to_orders(policy, today, dataset.orders)
        } else {
            Vec::new()
        };
        let filtered_pg = if referenced.contains("pg_settlements") {
            apply_blocker_to_settlements(policy, today, dataset.pg_settlements)
        } else {
            Vec::new()
        };
        let filtered_bank = if referenced.contains("bank_statements") {
            apply_blocker_to_bank_statements(policy, today, dataset.bank_statements)
        } else {
            Vec::new()
        };

        let post_rls_rows_scanned =
            (filtered_orders.len() + filtered_pg.len() + filtered_bank.len()) as u64;

        let df_orders = orders_to_dataframe(policy, &filtered_orders)?;
        let df_pg = settlements_to_dataframe(policy, &filtered_pg)?;
        let df_bank = bank_statements_to_dataframe(policy, &filtered_bank)?;

        let mut ctx = SQLContext::new();
        ctx.register("orders", df_orders.lazy());
        ctx.register("pg_settlements", df_pg.lazy());
        ctx.register("bank_statements", df_bank.lazy());

        let result_df = ctx
            .execute(sql)
            .map_err(|e| OlapError::Execution(e.to_string()))?
            .collect()
            .map_err(|e| OlapError::Execution(e.to_string()))?;

        let columns: Vec<String> = result_df
            .get_column_names()
            .into_iter()
            .map(|n| n.to_string())
            .collect();
        let height = result_df.height();
        let mut rows = Vec::with_capacity(height);
        for row_idx in 0..height {
            let mut row_vals = Vec::with_capacity(columns.len());
            for col in result_df.columns() {
                let av = col
                    .get(row_idx)
                    .map_err(|e| OlapError::Execution(e.to_string()))?;
                row_vals.push(anyvalue_to_json(av));
            }
            rows.push(row_vals);
        }

        let rows_returned = rows.len() as u64;
        let quota_rows_read_cost = post_rls_rows_scanned.max(rows_returned);

        Ok(OlapQueryResult {
            columns,
            rows,
            post_rls_rows_scanned,
            rows_returned,
            quota_rows_read_cost,
        })
    }

    /// Writes `GatewaySettlement` rows to Snappy-compressed Parquet bytes (after upstream blocker).
    pub fn write_settlements_parquet_snappy(
        policy: &CategoryBlockerPolicy,
        today: NaiveDate,
        entries: &[GatewaySettlement],
    ) -> Result<Vec<u8>, OlapError> {
        let filtered = apply_blocker_to_settlements(policy, today, entries);
        let mut df = settlements_to_dataframe(policy, &filtered)?;
        let mut buf = Cursor::new(Vec::new());
        ParquetWriter::new(&mut buf)
            .with_compression(ParquetCompression::Snappy)
            .finish(&mut df)
            .map_err(|e| OlapError::Execution(e.to_string()))?;
        Ok(buf.into_inner())
    }

    /// Writes `GatewaySettlement` rows to Arrow IPC stream bytes (after upstream blocker).
    pub fn write_settlements_arrow_ipc(
        policy: &CategoryBlockerPolicy,
        today: NaiveDate,
        entries: &[GatewaySettlement],
    ) -> Result<Vec<u8>, OlapError> {
        let filtered = apply_blocker_to_settlements(policy, today, entries);
        let mut df = settlements_to_dataframe(policy, &filtered)?;
        let mut buf = Cursor::new(Vec::new());
        IpcWriter::new(&mut buf)
            .finish(&mut df)
            .map_err(|e| OlapError::Execution(e.to_string()))?;
        Ok(buf.into_inner())
    }

    /// Reads Parquet bytes back into a Polars `DataFrame` (used by `reconops` Unix pipe CLI).
    pub fn read_parquet_row_count(parquet_bytes: &[u8]) -> Result<(usize, Vec<String>), OlapError> {
        let df = ParquetReader::new(Cursor::new(parquet_bytes))
            .finish()
            .map_err(|e| OlapError::Execution(e.to_string()))?;
        let cols = df
            .get_column_names()
            .into_iter()
            .map(|c| c.to_string())
            .collect();
        Ok((df.height(), cols))
    }

    fn anyvalue_to_json(av: AnyValue<'_>) -> serde_json::Value {
        match av {
            AnyValue::Null => serde_json::Value::Null,
            AnyValue::Boolean(b) => serde_json::Value::Bool(b),
            AnyValue::Int8(v) => serde_json::json!(v),
            AnyValue::Int16(v) => serde_json::json!(v),
            AnyValue::Int32(v) => serde_json::json!(v),
            AnyValue::Int64(v) => serde_json::json!(v),
            AnyValue::Int128(v) => serde_json::Value::String(v.to_string()),
            AnyValue::UInt8(v) => serde_json::json!(v),
            AnyValue::UInt16(v) => serde_json::json!(v),
            AnyValue::UInt32(v) => serde_json::json!(v),
            AnyValue::UInt64(v) => serde_json::json!(v),
            AnyValue::UInt128(v) => serde_json::Value::String(v.to_string()),
            AnyValue::String(s) => serde_json::Value::String(s.to_string()),
            AnyValue::StringOwned(s) => serde_json::Value::String(s.to_string()),
            other => serde_json::Value::String(other.to_string()),
        }
    }
}

#[cfg(feature = "olap-polars")]
pub use polars_impl::{
    execute_guarded_sql, read_parquet_row_count, write_settlements_arrow_ipc,
    write_settlements_parquet_snappy,
};

#[cfg(all(test, feature = "olap-polars"))]
mod tests {
    use super::*;
    use reconops_core::{
        ColumnMaskRule, DisputeTrack, GatewayId, MoneyI128, PaymentRail, RefundTrack,
        SettlementEntryKind,
    };
    use std::collections::BTreeMap;
    use uuid::Uuid;

    #[test]
    fn upstream_blocker_prevents_aggregate_side_channel_and_meters_rows_scanned() {
        let org = Uuid::now_v7();
        let today = NaiveDate::from_ymd_opt(2026, 6, 15).unwrap();
        let make_pg = |id: &str, gw: GatewayId, net: i128, utr: &str| GatewaySettlement {
            id: id.into(),
            org_id: org,
            gateway: gw,
            order_id: Some(format!("ORD-{id}")),
            pg_payment_id: None,
            pg_settlement_id: None,
            rrn: None,
            utr_number: Some(utr.into()),
            entry_kind: SettlementEntryKind::Payment,
            payment_rail: PaymentRail::Upi,
            card_network: None,
            gross_amount: MoneyI128::inr(net),
            fee_amount: MoneyI128::inr(0),
            tax_amount: MoneyI128::inr(0),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(net),
            fx_leg: None,
            settled_date: today,
            settled_at: None,
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };

        let pg = vec![
            make_pg("1", GatewayId::Razorpay, 100_000, "HDFCN2606150001"),
            make_pg("2", GatewayId::Razorpay, 250_000, "HDFCN2606150002"),
            // Restricted gateway (PayU) that MUST NOT leak into SUM(net_minor)!
            make_pg("3", GatewayId::Payu, 9_999_900, "HDFCN2606159999"),
        ];

        // Policy restricts caller strictly to Razorpay and masks UTR tail 4
        let mut policy = CategoryBlockerPolicy::payments_engineer_default(org);
        policy.allowed_gateways = vec![GatewayId::Razorpay];
        policy
            .column_masks
            .insert("utr_number".into(), ColumnMaskRule::MaskTail4);

        let ds = OlapDataset {
            orders: &[],
            pg_settlements: &pg,
            bank_statements: &[],
        };

        // 1. Aggregate query returns 1 row, MUST ONLY sum Razorpay (350_000) and meter 2 rows scanned!
        let res = execute_guarded_sql(
            "SELECT SUM(net_minor) AS total_net FROM pg_settlements",
            &policy,
            today,
            &ds,
        )
        .unwrap();
        assert_eq!(res.rows_returned, 1);
        assert_eq!(res.post_rls_rows_scanned, 2);
        assert_eq!(res.quota_rows_read_cost, 2);
        assert_eq!(res.rows[0][0], serde_json::json!("350000"));

        // 2. UTR column masked upstream to ****0001
        let masked = execute_guarded_sql(
            "SELECT utr_number FROM pg_settlements ORDER BY id",
            &policy,
            today,
            &ds,
        )
        .unwrap();
        assert_eq!(masked.rows[0][0], serde_json::json!("****0001"));

        // 3. File-read attack rejected BEFORE touching Polars
        assert!(matches!(
            execute_guarded_sql("SELECT * FROM read_parquet('/etc/passwd')", &policy, today, &ds),
            Err(OlapError::SqlGuard(SqlGuardError::ForbiddenFunction(_)))
        ));

        // 4. Snappy Parquet round-trip
        let pq = write_settlements_parquet_snappy(&policy, today, &pg).unwrap();
        let (cnt, cols) = read_parquet_row_count(&pq).unwrap();
        assert_eq!(cnt, 2); // Only Razorpay rows written!
        assert!(cols.contains(&"net_minor".to_string()));
    }
}
