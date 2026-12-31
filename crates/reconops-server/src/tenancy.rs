//! Hybrid PostgreSQL Multi-Tenancy Router (RFC v2.1 §3.3):
//! - Connects strictly as `reconops_app` (`NOSUPERUSER NOBYPASSRLS`).
//! - `SHARED_RLS`: transaction-local `set_config('reconops.org_id', $1, true)` enforcing
//!   `FORCE ROW LEVEL SECURITY` with `NULLIF`/`WITH CHECK`.
//! - `DEDICATED_SCHEMA`: validates `TenantSlug` (`^[a-z][a-z0-9_]{0,31}$`, no `pg_*`), uses a
//!   dedicated `sqlx::PgPool` with `statement_cache_capacity(0)` (preventing cross-tenant OID
//!   prepared-statement plan reuse!) and sets `SET LOCAL search_path = tenant_<slug>, pg_catalog`.

use reconops_core::{OrgIsolationMode, TenantSlug};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgPool, Postgres, Transaction};
use std::str::FromStr;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum TenancyError {
    #[error("invalid tenant slug: {0}")]
    InvalidSlug(String),
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
    #[error("postgres client error: {0}")]
    PgClient(#[from] tokio_postgres::Error),
    #[error("unexpected PostgreSQL role '{role}': reconopsd must run as NOSUPERUSER NOBYPASSRLS")]
    UnsafeDatabaseRole { role: String },
}

#[derive(Debug, Clone)]
pub struct TenantContext {
    pub org_id: Uuid,
    pub slug: TenantSlug,
    pub isolation_mode: OrgIsolationMode,
    pub schema_name: String,
}

impl TenantContext {
    pub fn shared_rls(org_id: Uuid, slug: TenantSlug) -> Self {
        Self {
            org_id,
            slug,
            isolation_mode: OrgIsolationMode::SharedRls,
            schema_name: "public".to_string(),
        }
    }

    pub fn dedicated_schema(org_id: Uuid, slug: TenantSlug) -> Self {
        let schema_name = slug.schema_name();
        Self {
            org_id,
            slug,
            isolation_mode: OrgIsolationMode::DedicatedSchema,
            schema_name,
        }
    }
}

/// Manages dual connection pools for `reconops_app`:
/// - `shared_pool`: standard pooled connections for `SHARED_RLS` (`public.*`)
/// - `dedicated_pool`: `statement_cache_capacity(0)` pool for `DEDICATED_SCHEMA` (`tenant_<slug>.*`)
///   so Postgres prepared statement table OIDs cached under `tenant_a` NEVER execute against `tenant_b`!
#[derive(Clone)]
pub struct MultiTenantDb {
    pub database_url: String,
    pub shared_pool: PgPool,
    pub dedicated_pool: PgPool,
}

impl MultiTenantDb {
    pub async fn connect(database_url: &str, max_conns: u32) -> Result<Self, TenancyError> {
        let shared_opts = PgConnectOptions::from_str(database_url)?;
        let shared_pool = PgPoolOptions::new()
            .max_connections(max_conns)
            .connect_with(shared_opts)
            .await?;

        // CRITICAL RFC v2.1 §3.3 guard: disable driver prepared-statement cache on DEDICATED_SCHEMA pool!
        let dedicated_opts = PgConnectOptions::from_str(database_url)?.statement_cache_capacity(0);
        let dedicated_pool = PgPoolOptions::new()
            .max_connections(max_conns)
            .connect_with(dedicated_opts)
            .await?;

        let db = Self {
            database_url: database_url.to_string(),
            shared_pool,
            dedicated_pool,
        };
        db.assert_non_bypass_role().await?;
        Ok(db)
    }

    /// Startup self-check guaranteeing `reconopsd` is running as a `NOSUPERUSER NOBYPASSRLS` role.
    pub async fn assert_non_bypass_role(&self) -> Result<(), TenancyError> {
        let row: (String, bool, bool) = sqlx::query_as(
            "SELECT current_user::text, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
        )
        .fetch_one(&self.shared_pool)
        .await?;
        if row.1 || row.2 {
            return Err(TenancyError::UnsafeDatabaseRole { role: row.0 });
        }
        Ok(())
    }

    /// Begins a strictly tenant-isolated `sqlx` transaction (`SHARED_RLS` or `DEDICATED_SCHEMA`).
    pub async fn begin_tenant_tx(
        &self,
        tenant: &TenantContext,
    ) -> Result<Transaction<'_, Postgres>, TenancyError> {
        match tenant.isolation_mode {
            OrgIsolationMode::SharedRls => {
                let mut tx = self.shared_pool.begin().await?;
                sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
                    .bind(tenant.org_id.to_string())
                    .execute(&mut *tx)
                    .await?;
                Ok(tx)
            }
            OrgIsolationMode::DedicatedSchema => {
                // Re-validate slug defensively before formatting schema identifier
                let validated = TenantSlug::parse(tenant.slug.as_str())
                    .map_err(|e| TenancyError::InvalidSlug(e.to_string()))?;
                let schema_path = format!("{}, pg_catalog", validated.schema_name());
                let mut tx = self.dedicated_pool.begin().await?;
                sqlx::query("SELECT set_config('search_path', $1, true)")
                    .bind(&schema_path)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
                    .bind(tenant.org_id.to_string())
                    .execute(&mut *tx)
                    .await?;
                Ok(tx)
            }
        }
    }

    /// Opens a fresh `tokio-postgres` client for binary `COPY FROM STDIN BINARY` micro-batching
    /// and returns a tenant-scoped transaction (`SHARED_RLS` or `DEDICATED_SCHEMA`).
    pub async fn connect_tokio_postgres(&self) -> Result<tokio_postgres::Client, TenancyError> {
        let (client, connection) =
            tokio_postgres::connect(&self.database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    }

    pub async fn scope_tokio_pg_tx(
        tx: &tokio_postgres::Transaction<'_>,
        tenant: &TenantContext,
    ) -> Result<(), TenancyError> {
        let org_str = tenant.org_id.to_string();
        match tenant.isolation_mode {
            OrgIsolationMode::SharedRls => {
                tx.execute(
                    "SELECT set_config('reconops.org_id', $1, true)",
                    &[&org_str],
                )
                .await?;
            }
            OrgIsolationMode::DedicatedSchema => {
                let validated = TenantSlug::parse(tenant.slug.as_str())
                    .map_err(|e| TenancyError::InvalidSlug(e.to_string()))?;
                let schema = validated.schema_name();
                tx.batch_execute(&format!("SET LOCAL search_path = {schema}, pg_catalog"))
                    .await?;
                tx.execute(
                    "SELECT set_config('reconops.org_id', $1, true)",
                    &[&org_str],
                )
                .await?;
            }
        }
        Ok(())
    }
}
