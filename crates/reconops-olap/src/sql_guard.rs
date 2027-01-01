//! Strict `sqlparser` AST guard executed BEFORE any SQL touches `polars-sql`.
//!
//! Enforces RFC v2.1 §5.2 security boundaries:
//! - Only a single read-only `SELECT` (with optional `WITH` CTEs / `UNION`) statement is allowed.
//! - Rejects ALL DDL/DML (`COPY`, `DROP`, `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ATTACH`, etc.).
//! - Rejects ALL file-reading / external table functions (`read_parquet`, `read_csv`, `read_ndjson`,
//!   `read_ipc`, `read_json`, `scan_*`, `glob`, etc.) anywhere in `FROM`, `JOIN`, or expressions.
//! - Rejects references to any table name not explicitly in `allowed_tables` (or local CTEs).

use sqlparser::ast::{
    Expr, Function, JoinConstraint, JoinOperator, Query, Select, SetExpr, Statement, TableFactor,
    TableWithJoins,
};
use sqlparser::dialect::GenericDialect;
use sqlparser::parser::Parser;
use std::collections::BTreeSet;
use thiserror::Error;

const FORBIDDEN_FUNCTIONS: &[&str] = &[
    "read_parquet",
    "read_csv",
    "read_ndjson",
    "read_json",
    "read_ipc",
    "read_avro",
    "scan_parquet",
    "scan_csv",
    "scan_ndjson",
    "scan_ipc",
    "parquet_scan",
    "csv_scan",
    "ndjson_scan",
    "ipc_scan",
    "glob",
    "read_text",
    "read_blob",
    "load_extension",
    "http_get",
    "http_post",
];

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum SqlGuardError {
    #[error("SQL parse error: {0}")]
    ParseError(String),
    #[error("exactly one SELECT query statement is required (found {0})")]
    InvalidStatementCount(usize),
    #[error("non-SELECT statement is forbidden in read-only OLAP context")]
    NonReadOnlyStatement,
    #[error("forbidden file-reading or external function '{0}' rejected by AST guard")]
    ForbiddenFunction(String),
    #[error("table '{0}' is not registered in this isolated OLAP session")]
    UnregisteredTable(String),
    #[error("table-valued functions in FROM/JOIN are forbidden in OLAP sandbox")]
    ForbiddenTableFunction,
}

/// Validates a SQL string using `sqlparser`'s full AST before passing it to `polars-sql`.
/// Returns the exact set of referenced base table names (subset of `allowed_tables`, excluding CTEs).
pub fn validate_readonly_sql(
    sql: &str,
    allowed_tables: &[&str],
) -> Result<BTreeSet<String>, SqlGuardError> {
    let dialect = GenericDialect {};
    let stmts = Parser::parse_sql(&dialect, sql)
        .map_err(|e| SqlGuardError::ParseError(e.to_string()))?;
    if stmts.len() != 1 {
        return Err(SqlGuardError::InvalidStatementCount(stmts.len()));
    }
    let allowed: BTreeSet<String> = allowed_tables
        .iter()
        .map(|t| t.to_ascii_lowercase())
        .collect();

    let mut referenced = BTreeSet::new();
    match &stmts[0] {
        Statement::Query(query) => {
            let mut ctes = BTreeSet::new();
            validate_query(query, &allowed, &mut ctes, &mut referenced)?;
            Ok(referenced)
        }
        _ => Err(SqlGuardError::NonReadOnlyStatement),
    }
}

fn validate_query(
    query: &Query,
    allowed_tables: &BTreeSet<String>,
    visible_ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    let mut local_ctes = visible_ctes.clone();
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            validate_query(&cte.query, allowed_tables, &mut local_ctes, referenced)?;
            local_ctes.insert(cte.alias.name.value.to_ascii_lowercase());
        }
    }
    validate_set_expr(&query.body, allowed_tables, &mut local_ctes, referenced)?;
    if let Some(order_by) = &query.order_by
        && let sqlparser::ast::OrderByKind::Expressions(exprs) = &order_by.kind
    {
        for ob in exprs {
            validate_expr(&ob.expr, allowed_tables, &mut local_ctes, referenced)?;
        }
    }
    Ok(())
}

fn validate_set_expr(
    body: &SetExpr,
    allowed_tables: &BTreeSet<String>,
    ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    match body {
        SetExpr::Select(select) => validate_select(select, allowed_tables, ctes, referenced),
        SetExpr::Query(q) => validate_query(q, allowed_tables, ctes, referenced),
        SetExpr::SetOperation { left, right, .. } => {
            validate_set_expr(left, allowed_tables, ctes, referenced)?;
            validate_set_expr(right, allowed_tables, ctes, referenced)
        }
        SetExpr::Values(_) => Ok(()),
        _ => Err(SqlGuardError::NonReadOnlyStatement),
    }
}

fn validate_select(
    select: &Select,
    allowed_tables: &BTreeSet<String>,
    ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    for item in &select.projection {
        match item {
            sqlparser::ast::SelectItem::UnnamedExpr(e)
            | sqlparser::ast::SelectItem::ExprWithAlias { expr: e, .. } => {
                validate_expr(e, allowed_tables, ctes, referenced)?;
            }
            _ => {}
        }
    }
    for twj in &select.from {
        validate_table_with_joins(twj, allowed_tables, ctes, referenced)?;
    }
    if let Some(sel) = &select.selection {
        validate_expr(sel, allowed_tables, ctes, referenced)?;
    }
    if let Some(having) = &select.having {
        validate_expr(having, allowed_tables, ctes, referenced)?;
    }
    Ok(())
}

fn validate_join_constraint(
    constraint: &JoinConstraint,
    allowed_tables: &BTreeSet<String>,
    ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    if let JoinConstraint::On(expr) = constraint {
        validate_expr(expr, allowed_tables, ctes, referenced)?;
    }
    Ok(())
}

fn validate_table_with_joins(
    twj: &TableWithJoins,
    allowed_tables: &BTreeSet<String>,
    ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    validate_table_factor(&twj.relation, allowed_tables, ctes, referenced)?;
    for join in &twj.joins {
        validate_table_factor(&join.relation, allowed_tables, ctes, referenced)?;
        match &join.join_operator {
            JoinOperator::Join(c)
            | JoinOperator::Inner(c)
            | JoinOperator::Left(c)
            | JoinOperator::LeftOuter(c)
            | JoinOperator::Right(c)
            | JoinOperator::RightOuter(c)
            | JoinOperator::FullOuter(c)
            | JoinOperator::CrossJoin(c)
            | JoinOperator::Semi(c)
            | JoinOperator::LeftSemi(c)
            | JoinOperator::RightSemi(c)
            | JoinOperator::Anti(c)
            | JoinOperator::LeftAnti(c)
            | JoinOperator::RightAnti(c)
            | JoinOperator::StraightJoin(c) => {
                validate_join_constraint(c, allowed_tables, ctes, referenced)?;
            }
            JoinOperator::AsOf {
                match_condition,
                constraint,
            } => {
                validate_expr(match_condition, allowed_tables, ctes, referenced)?;
                validate_join_constraint(constraint, allowed_tables, ctes, referenced)?;
            }
            JoinOperator::CrossApply
            | JoinOperator::OuterApply
            | JoinOperator::ArrayJoin
            | JoinOperator::LeftArrayJoin
            | JoinOperator::InnerArrayJoin => {}
        }
    }
    Ok(())
}

fn validate_table_factor(
    tf: &TableFactor,
    allowed_tables: &BTreeSet<String>,
    ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    match tf {
        TableFactor::Table { name, args, .. } => {
            let full = name
                .0
                .iter()
                .map(|p| p.to_string())
                .collect::<Vec<_>>()
                .join(".")
                .trim_matches('"')
                .to_ascii_lowercase();
            if args.is_some() {
                if FORBIDDEN_FUNCTIONS.contains(&full.as_str()) {
                    return Err(SqlGuardError::ForbiddenFunction(full));
                }
                return Err(SqlGuardError::ForbiddenTableFunction);
            }
            if FORBIDDEN_FUNCTIONS.contains(&full.as_str()) {
                return Err(SqlGuardError::ForbiddenFunction(full));
            }
            if !allowed_tables.contains(&full) && !ctes.contains(&full) {
                return Err(SqlGuardError::UnregisteredTable(full));
            }
            if allowed_tables.contains(&full) && !ctes.contains(&full) {
                referenced.insert(full);
            }
            Ok(())
        }
        TableFactor::Derived { subquery, .. } => {
            validate_query(subquery, allowed_tables, ctes, referenced)
        }
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => validate_table_with_joins(table_with_joins, allowed_tables, ctes, referenced),
        _ => Err(SqlGuardError::ForbiddenTableFunction),
    }
}

fn validate_expr(
    expr: &Expr,
    allowed_tables: &BTreeSet<String>,
    ctes: &mut BTreeSet<String>,
    referenced: &mut BTreeSet<String>,
) -> Result<(), SqlGuardError> {
    match expr {
        Expr::Function(Function { name, args, .. }) => {
            let fname = name
                .0
                .iter()
                .map(|p| p.to_string())
                .collect::<Vec<_>>()
                .join(".")
                .to_ascii_lowercase();
            if FORBIDDEN_FUNCTIONS.contains(&fname.as_str())
                || fname.starts_with("read_")
                || fname.starts_with("scan_")
            {
                return Err(SqlGuardError::ForbiddenFunction(fname));
            }
            if let sqlparser::ast::FunctionArguments::List(list) = args {
                for arg in &list.args {
                    if let sqlparser::ast::FunctionArg::Unnamed(
                        sqlparser::ast::FunctionArgExpr::Expr(e),
                    )
                    | sqlparser::ast::FunctionArg::Named {
                        arg: sqlparser::ast::FunctionArgExpr::Expr(e),
                        ..
                    } = arg
                    {
                        validate_expr(e, allowed_tables, ctes, referenced)?;
                    }
                }
            }
            Ok(())
        }
        Expr::BinaryOp { left, right, .. } => {
            validate_expr(left, allowed_tables, ctes, referenced)?;
            validate_expr(right, allowed_tables, ctes, referenced)
        }
        Expr::Between {
            expr, low, high, ..
        } => {
            validate_expr(expr, allowed_tables, ctes, referenced)?;
            validate_expr(low, allowed_tables, ctes, referenced)?;
            validate_expr(high, allowed_tables, ctes, referenced)
        }
        Expr::Like { expr, pattern, .. } | Expr::ILike { expr, pattern, .. } => {
            validate_expr(expr, allowed_tables, ctes, referenced)?;
            validate_expr(pattern, allowed_tables, ctes, referenced)
        }
        Expr::UnaryOp { expr: inner, .. }
        | Expr::Nested(inner)
        | Expr::Cast { expr: inner, .. }
        | Expr::IsNull(inner)
        | Expr::IsNotNull(inner) => validate_expr(inner, allowed_tables, ctes, referenced),
        Expr::Subquery(q) | Expr::Exists { subquery: q, .. } => {
            validate_query(q, allowed_tables, ctes, referenced)
        }
        Expr::In { expr, target, .. } => {
            validate_expr(expr, allowed_tables, ctes, referenced)?;
            match target {
                sqlparser::ast::InTarget::List(items) => {
                    for it in items {
                        validate_expr(it, allowed_tables, ctes, referenced)?;
                    }
                    Ok(())
                }
                sqlparser::ast::InTarget::Subquery(subquery) => {
                    validate_query(subquery, allowed_tables, ctes, referenced)
                }
                sqlparser::ast::InTarget::Unnest(inner) => {
                    validate_expr(inner, allowed_tables, ctes, referenced)
                }
                sqlparser::ast::InTarget::Table { name, args } => {
                    let full = name
                        .0
                        .iter()
                        .map(|p| p.to_string())
                        .collect::<Vec<_>>()
                        .join(".")
                        .trim_matches('"')
                        .to_ascii_lowercase();
                    if args.is_some() || FORBIDDEN_FUNCTIONS.contains(&full.as_str()) {
                        return Err(SqlGuardError::ForbiddenFunction(full));
                    }
                    if !allowed_tables.contains(&full) && !ctes.contains(&full) {
                        return Err(SqlGuardError::UnregisteredTable(full));
                    }
                    if allowed_tables.contains(&full) && !ctes.contains(&full) {
                        referenced.insert(full);
                    }
                    Ok(())
                }
            }
        }
        Expr::Case {
            operand,
            conditions,
            else_result,
            ..
        } => {
            if let Some(op) = operand {
                validate_expr(op, allowed_tables, ctes, referenced)?;
            }
            for cw in conditions {
                validate_expr(&cw.condition, allowed_tables, ctes, referenced)?;
                validate_expr(&cw.result, allowed_tables, ctes, referenced)?;
            }
            if let Some(el) = else_result {
                validate_expr(el, allowed_tables, ctes, referenced)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_read_parquet_ddl_join_on_and_unregistered_tables_while_tracking_referenced_tables() {
        let allowed = &["orders", "pg_settlements", "bank_statements"];

        let refs = validate_readonly_sql(
            "WITH rzp AS (SELECT gateway, net_minor FROM pg_settlements WHERE gateway = 'razorpay') SELECT gateway, SUM(net_minor) FROM rzp GROUP BY gateway",
            allowed,
        )
        .unwrap();
        assert_eq!(refs, BTreeSet::from(["pg_settlements".to_string()]));

        let join_refs = validate_readonly_sql(
            "SELECT o.order_id, p.net_minor FROM orders o JOIN pg_settlements p ON o.order_id = p.order_id WHERE p.net_minor BETWEEN 100 AND 500",
            allowed,
        )
        .unwrap();
        assert_eq!(
            join_refs,
            BTreeSet::from(["orders".to_string(), "pg_settlements".to_string()])
        );

        assert!(matches!(
            validate_readonly_sql(
                "SELECT * FROM pg_settlements p JOIN orders o ON o.order_id = read_text('/etc/passwd')",
                allowed
            ),
            Err(SqlGuardError::ForbiddenFunction(f)) if f == "read_text"
        ));
        assert!(matches!(
            validate_readonly_sql("SELECT * FROM read_parquet('/etc/passwd')", allowed),
            Err(SqlGuardError::ForbiddenFunction(_))
        ));
        assert!(matches!(
            validate_readonly_sql("SELECT * FROM read_csv('/home/antigravity/secret.csv')", allowed),
            Err(SqlGuardError::ForbiddenFunction(_))
        ));
        assert!(matches!(
            validate_readonly_sql("DROP TABLE pg_settlements", allowed),
            Err(SqlGuardError::NonReadOnlyStatement)
        ));
        assert!(matches!(
            validate_readonly_sql("SELECT * FROM encrypted_scripts", allowed),
            Err(SqlGuardError::UnregisteredTable(_))
        ));
        assert!(matches!(
            validate_readonly_sql("SELECT 1; DROP TABLE orders", allowed),
            Err(SqlGuardError::InvalidStatementCount(2))
        ));
    }
}
