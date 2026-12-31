//! `reconops-olap`: Embedded Polars columnar OLAP (`dtype-i128`, Snappy Parquet, Arrow IPC)
//! protected by a `sqlparser` AST guard and upstream Category Data Blocker filtering/masking.

pub mod blocker;
pub mod engine;
pub mod sql_guard;

pub use blocker::{
    apply_blocker_to_bank_statements, apply_blocker_to_orders, apply_blocker_to_settlements,
    column_rule, is_column_dropped, mask_string_value,
};
pub use engine::{OlapDataset, OlapError, OlapQueryResult};
#[cfg(feature = "olap-polars")]
pub use engine::{
    execute_guarded_sql, read_parquet_row_count, write_settlements_arrow_ipc,
    write_settlements_parquet_snappy,
};
pub use sql_guard::{SqlGuardError, validate_readonly_sql};
