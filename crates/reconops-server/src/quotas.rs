//! 4-Dimensional Leased Atomic Quota Manager (RFC v2.1 §3.2):
//! - Replaces hot per-request PostgreSQL row `UPDATE`s on `api_keys` with in-memory leased
//!   `AtomicU64` token-bucket chunks (`requests`, `rows_read`, `rows_ingested`, `exports`).
//! - Optimistically reserves chunks from PostgreSQL `api_keys` and flushes unused remainders
//!   on invalidation or clean shutdown.
//! - Instant `tokio::sync::watch` invalidation when Admin triggers `Freeze`, `Revoke`, or `Refill`.

use parking_lot::RwLock;
use reconops_core::QuotaDimension;
use sqlx::PgPool;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use thiserror::Error;
use tokio::sync::watch;
use uuid::Uuid;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum QuotaError {
    #[error("API key {key_id} is {status} (contact Admin or submit In-TUI request)")]
    KeyDisabled { key_id: Uuid, status: String },
    #[error("API key {key_id} exhausted {dimension:?} quota (requested {requested}, remaining {remaining})")]
    QuotaExhausted {
        key_id: Uuid,
        dimension: QuotaDimension,
        requested: u64,
        remaining: u64,
    },
    #[error("quota database error: {0}")]
    Db(String),
}

#[derive(Debug)]
struct KeyLeaseState {
    org_id: Uuid,
    active: AtomicBool,
    requests_rem: AtomicU64,
    rows_read_rem: AtomicU64,
    rows_ingested_rem: AtomicU64,
    exports_rem: AtomicU64,
    lease_generation: AtomicU64,
}

#[derive(Debug, Clone, Copy)]
pub struct LeaseChunkSizes {
    pub requests: u64,
    pub rows_read: u64,
    pub rows_ingested: u64,
    pub exports: u64,
}

impl Default for LeaseChunkSizes {
    fn default() -> Self {
        Self {
            requests: 100,
            rows_read: 5_000,
            rows_ingested: 5_000,
            exports: 10,
        }
    }
}

/// High-TPS in-memory leased 4D quota enforcer backed by PostgreSQL `api_keys` and instant
/// `watch`-channel invalidation for Admin Refill / Freeze / Revoke operations.
#[derive(Clone)]
pub struct QuotaLeaseManager {
    leases: Arc<RwLock<HashMap<Uuid, Arc<KeyLeaseState>>>>,
    chunks: LeaseChunkSizes,
    invalidation_tx: Arc<watch::Sender<u64>>,
    invalidation_rx: watch::Receiver<u64>,
}

impl QuotaLeaseManager {
    pub fn new(chunks: LeaseChunkSizes) -> Self {
        let (tx, rx) = watch::channel(0u64);
        Self {
            leases: Arc::new(RwLock::new(HashMap::new())),
            chunks,
            invalidation_tx: Arc::new(tx),
            invalidation_rx: rx,
        }
    }

    pub fn subscribe_invalidations(&self) -> watch::Receiver<u64> {
        self.invalidation_rx.clone()
    }

    /// Consumes `cost` units of `dimension` for `key_id`, refilling an atomic lease chunk from
    /// PostgreSQL only when the local bucket runs dry or was invalidated by Admin.
    pub async fn consume(
        &self,
        pool: &PgPool,
        org_id: Uuid,
        key_id: Uuid,
        dimension: QuotaDimension,
        cost: u64,
    ) -> Result<(), QuotaError> {
        if cost == 0 {
            return Ok(());
        }
        let current_gen = *self.invalidation_rx.borrow();
        let entry = {
            let mut map = self.leases.write();
            Arc::clone(map.entry(key_id).or_insert_with(|| {
                Arc::new(KeyLeaseState {
                    org_id,
                    active: AtomicBool::new(true),
                    requests_rem: AtomicU64::new(0),
                    rows_read_rem: AtomicU64::new(0),
                    rows_ingested_rem: AtomicU64::new(0),
                    exports_rem: AtomicU64::new(0),
                    lease_generation: AtomicU64::new(current_gen),
                })
            }))
        };

        // Fast-path lock-free CAS decrement if generation matches and key is active
        if entry.lease_generation.load(Ordering::Acquire) == current_gen
            && entry.active.load(Ordering::Acquire)
            && try_decrement_atomic(bucket_for(&entry, dimension), cost)
        {
            return Ok(());
        }

        // Slow-path: lease a fresh chunk atomically from PostgreSQL under org RLS
        let chunk = chunk_for(self.chunks, dimension).max(cost);
        let granted = reserve_chunk_in_pg(pool, org_id, key_id, dimension, cost, chunk).await?;
        entry.active.store(true, Ordering::Release);
        entry.lease_generation.store(current_gen, Ordering::Release);
        let leftover = granted.saturating_sub(cost);
        if leftover > 0 {
            bucket_for(&entry, dimension).fetch_add(leftover, Ordering::AcqRel);
        }
        Ok(())
    }

    /// Instant Admin invalidation when a key is Frozen, Revoked, or Refilled:
    /// returns any unused leased tokens back to PostgreSQL, drops the local cache entry, and
    /// bumps the `watch` generation so all workers see the status change immediately.
    pub async fn invalidate_key(&self, pool: &PgPool, key_id: Uuid) -> Result<(), QuotaError> {
        let removed = self.leases.write().remove(&key_id);
        if let Some(st) = removed {
            flush_unused_lease(pool, key_id, &st).await?;
        }
        let next = self.invalidation_tx.borrow().wrapping_add(1);
        let _ = self.invalidation_tx.send(next);
        Ok(())
    }

    /// Admin action: Freeze or Revoke a key in Postgres + instantly invalidate all cached leases.
    pub async fn set_key_status(
        &self,
        pool: &PgPool,
        org_id: Uuid,
        key_id: Uuid,
        new_status: &str,
    ) -> Result<(), QuotaError> {
        self.invalidate_key(pool, key_id).await?;
        let mut tx = pool
            .begin()
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
            .bind(org_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        sqlx::query("UPDATE public.api_keys SET status = $1 WHERE key_id = $2 AND org_id = $3")
            .bind(new_status)
            .bind(key_id)
            .bind(org_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        Ok(())
    }

    /// Admin action: Refill a key's quota limit on `dimension` (+ reactivate if requested)
    /// and broadcast instant `watch` invalidation.
    pub async fn refill_key_quota(
        &self,
        pool: &PgPool,
        org_id: Uuid,
        key_id: Uuid,
        dimension: QuotaDimension,
        add_amount: u64,
    ) -> Result<(), QuotaError> {
        let q: &'static str = match dimension {
            QuotaDimension::Requests => {
                "UPDATE public.api_keys SET requests_limit = requests_limit + $1 WHERE key_id = $2 AND org_id = $3"
            }
            QuotaDimension::RowsRead => {
                "UPDATE public.api_keys SET rows_read_limit = rows_read_limit + $1 WHERE key_id = $2 AND org_id = $3"
            }
            QuotaDimension::RowsIngested => {
                "UPDATE public.api_keys SET rows_ingested_limit = rows_ingested_limit + $1 WHERE key_id = $2 AND org_id = $3"
            }
            QuotaDimension::Exports => {
                "UPDATE public.api_keys SET exports_limit = exports_limit + $1 WHERE key_id = $2 AND org_id = $3"
            }
        };
        let mut tx = pool
            .begin()
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
            .bind(org_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        sqlx::query(q)
            .bind(add_amount as i64)
            .bind(key_id)
            .bind(org_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| QuotaError::Db(e.to_string()))?;
        self.invalidate_key(pool, key_id).await
    }

    /// Graceful shutdown hook: returns all unused leased tokens back to PostgreSQL so no quota
    /// is lost across daemon restarts.
    pub async fn flush_all(&self, pool: &PgPool) -> Result<(), QuotaError> {
        let drained: Vec<(Uuid, Arc<KeyLeaseState>)> = {
            let mut map = self.leases.write();
            map.drain().collect()
        };
        for (key_id, st) in drained {
            flush_unused_lease(pool, key_id, &st).await?;
        }
        Ok(())
    }
}

fn bucket_for(st: &KeyLeaseState, dim: QuotaDimension) -> &AtomicU64 {
    match dim {
        QuotaDimension::Requests => &st.requests_rem,
        QuotaDimension::RowsRead => &st.rows_read_rem,
        QuotaDimension::RowsIngested => &st.rows_ingested_rem,
        QuotaDimension::Exports => &st.exports_rem,
    }
}

fn chunk_for(chunks: LeaseChunkSizes, dim: QuotaDimension) -> u64 {
    match dim {
        QuotaDimension::Requests => chunks.requests,
        QuotaDimension::RowsRead => chunks.rows_read,
        QuotaDimension::RowsIngested => chunks.rows_ingested,
        QuotaDimension::Exports => chunks.exports,
    }
}

fn try_decrement_atomic(bucket: &AtomicU64, cost: u64) -> bool {
    let mut cur = bucket.load(Ordering::Acquire);
    loop {
        if cur < cost {
            return false;
        }
        match bucket.compare_exchange_weak(cur, cur - cost, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return true,
            Err(actual) => cur = actual,
        }
    }
}

async fn reserve_chunk_in_pg(
    pool: &PgPool,
    org_id: Uuid,
    key_id: Uuid,
    dim: QuotaDimension,
    min_needed: u64,
    desired_chunk: u64,
) -> Result<u64, QuotaError> {
    let (select_sql, update_sql): (&'static str, &'static str) = match dim {
        QuotaDimension::Requests => (
            "SELECT status, requests_limit, requests_used FROM public.api_keys WHERE key_id = $1 AND org_id = $2 FOR UPDATE",
            "UPDATE public.api_keys SET requests_used = requests_used + $1, last_used_at = now() WHERE key_id = $2 AND org_id = $3",
        ),
        QuotaDimension::RowsRead => (
            "SELECT status, rows_read_limit, rows_read_used FROM public.api_keys WHERE key_id = $1 AND org_id = $2 FOR UPDATE",
            "UPDATE public.api_keys SET rows_read_used = rows_read_used + $1, last_used_at = now() WHERE key_id = $2 AND org_id = $3",
        ),
        QuotaDimension::RowsIngested => (
            "SELECT status, rows_ingested_limit, rows_ingested_used FROM public.api_keys WHERE key_id = $1 AND org_id = $2 FOR UPDATE",
            "UPDATE public.api_keys SET rows_ingested_used = rows_ingested_used + $1, last_used_at = now() WHERE key_id = $2 AND org_id = $3",
        ),
        QuotaDimension::Exports => (
            "SELECT status, exports_limit, exports_used FROM public.api_keys WHERE key_id = $1 AND org_id = $2 FOR UPDATE",
            "UPDATE public.api_keys SET exports_used = exports_used + $1, last_used_at = now() WHERE key_id = $2 AND org_id = $3",
        ),
    };

    let mut tx = pool
        .begin()
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;
    sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
        .bind(org_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;

    let (status, limit, used): (String, i64, i64) = sqlx::query_as(select_sql)
        .bind(key_id)
        .bind(org_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;

    if status != "ACTIVE" {
        return Err(QuotaError::KeyDisabled { key_id, status });
    }
    let remaining = (limit - used).max(0) as u64;
    if remaining < min_needed {
        return Err(QuotaError::QuotaExhausted {
            key_id,
            dimension: dim,
            requested: min_needed,
            remaining,
        });
    }
    let grant = desired_chunk.min(remaining);
    sqlx::query(update_sql)
        .bind(grant as i64)
        .bind(key_id)
        .bind(org_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;
    tx.commit()
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;
    Ok(grant)
}

async fn flush_unused_lease(
    pool: &PgPool,
    key_id: Uuid,
    st: &KeyLeaseState,
) -> Result<(), QuotaError> {
    let r = st.requests_rem.swap(0, Ordering::AcqRel);
    let rr = st.rows_read_rem.swap(0, Ordering::AcqRel);
    let ri = st.rows_ingested_rem.swap(0, Ordering::AcqRel);
    let ex = st.exports_rem.swap(0, Ordering::AcqRel);
    if r == 0 && rr == 0 && ri == 0 && ex == 0 {
        return Ok(());
    }
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;
    sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
        .bind(st.org_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;
    sqlx::query(
        "UPDATE public.api_keys SET
            requests_used      = GREATEST(0, requests_used - $1),
            rows_read_used     = GREATEST(0, rows_read_used - $2),
            rows_ingested_used = GREATEST(0, rows_ingested_used - $3),
            exports_used       = GREATEST(0, exports_used - $4)
         WHERE key_id = $5 AND org_id = $6",
    )
    .bind(r as i64)
    .bind(rr as i64)
    .bind(ri as i64)
    .bind(ex as i64)
    .bind(key_id)
    .bind(st.org_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| QuotaError::Db(e.to_string()))?;
    tx.commit()
        .await
        .map_err(|e| QuotaError::Db(e.to_string()))?;
    Ok(())
}
