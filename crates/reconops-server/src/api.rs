//! Axum HTTP/NDJSON/Webhooks/OLAP/Admin/Governance API for `reconopsd`.
//!
//! Enforces API-key authentication via `reconops_auth_lookup_key`, kernel-verified `SO_PEERCRED`
//! vs `UNVERIFIED_CLIENT_HMAC` telemetry provenance, leased 4D atomic quotas, upstream Category
//! Data Blocker OLAP filtering, Admin-only encrypted Lua script management, 4-eyes governance,
//! and immutable RFC 8785 JCS audit logging.

use crate::audit_pg::{
    NewAuditEntry, append_audit_entry, load_and_verify_audit_chain,
    load_and_verify_merkle_checkpoints, mint_merkle_checkpoint,
};
#[cfg(feature = "olap-polars")]
use crate::numeric_wire::PgNumericI128;
use crate::numeric_wire::copy_binary_upsert_pg_settlements;
use crate::quotas::{QuotaError, QuotaLeaseManager};
use crate::tenancy::{MultiTenantDb, TenantContext};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
#[cfg(feature = "olap-polars")]
use chrono::{NaiveDate, Utc};
use ed25519_dalek::SigningKey;
#[cfg(feature = "olap-polars")]
use reconops_core::{
    BankDirection, BankStatement, CaptureTrack, CardNetwork, CurrencyCode, DisputeTrack,
    GatewayId, MerchantOrder, MoneyI128, OrderStateLattice, PaymentRail, RefundTrack,
    SettlementEntryKind,
};
use reconops_core::{
    CategoryBlockerPolicy, ClientTelemetry, GatewaySettlement, MakerCheckerAction,
    OrgIsolationMode, QuotaDimension, TelemetryTrust, TenantSlug,
};
use reconops_crypto::{
    EncryptedScriptBlob, GENESIS_PREV_HASH, JcsValue, MasterKeyRing, hash_api_key,
    verify_client_telemetry_hmac, verify_gateway_webhook_hmac,
};
use reconops_lua::{LuaVmPool, SandboxLimits};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use uuid::Uuid;

/// Connection-level kernel identity injected by the Linux Unix domain socket listener (`SO_PEERCRED`),
/// or defaulting to `UnverifiedClientHmac` on remote TCP/HTTPS sockets.
#[derive(Debug, Clone)]
pub struct ConnectionPeerInfo {
    pub peer_uid: Option<u32>,
    pub peer_pid: Option<u32>,
    pub remote_ip: String,
    pub trust: TelemetryTrust,
}

impl Default for ConnectionPeerInfo {
    fn default() -> Self {
        Self {
            peer_uid: None,
            peer_pid: None,
            remote_ip: "127.0.0.1".to_string(),
            trust: TelemetryTrust::UnverifiedClientHmac,
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: MultiTenantDb,
    pub quotas: QuotaLeaseManager,
    pub master_keys: Arc<MasterKeyRing>,
    pub signing_key: Arc<SigningKey>,
    pub lua_pool: Arc<LuaVmPool>,
    pub webhook_secrets: Arc<BTreeMap<String, String>>,
}

impl AppState {
    pub fn new(
        db: MultiTenantDb,
        quotas: QuotaLeaseManager,
        master_keys: MasterKeyRing,
        signing_key: SigningKey,
    ) -> Self {
        Self {
            db,
            quotas,
            master_keys: Arc::new(master_keys),
            signing_key: Arc::new(signing_key),
            lua_pool: Arc::new(LuaVmPool::new(SandboxLimits::default(), 4)),
            webhook_secrets: Arc::new(BTreeMap::new()),
        }
    }
}

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: msg.into(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({
                "error_code": self.code,
                "message": self.message
            })),
        )
            .into_response()
    }
}

impl From<QuotaError> for ApiError {
    fn from(e: QuotaError) -> Self {
        match e {
            QuotaError::KeyDisabled { .. } => {
                ApiError::new(StatusCode::FORBIDDEN, "KEY_DISABLED", e.to_string())
            }
            QuotaError::QuotaExhausted { .. } => {
                ApiError::new(StatusCode::TOO_MANY_REQUESTS, "QUOTA_EXHAUSTED", e.to_string())
            }
            QuotaError::Db(m) => ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "QUOTA_DB_ERROR", m),
        }
    }
}

#[derive(Debug, Clone)]
pub struct AuthenticatedCaller {
    pub key_id: Uuid,
    pub tenant: TenantContext,
    pub category_id: Uuid,
    pub category_name: String,
    pub policy: CategoryBlockerPolicy,
    pub telemetry: ClientTelemetry,
}

/// Resolves Bearer API key via `reconops_auth_lookup_key`, verifies active status, constructs
/// `ClientTelemetry` (kernel `SO_PEERCRED` if over Unix socket, otherwise HMAC-verified client
/// telemetry marked `UNVERIFIED_CLIENT_HMAC`), and deducts 1 `Requests` quota token.
pub async fn authenticate_request(
    state: &AppState,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    peer: &ConnectionPeerInfo,
) -> Result<AuthenticatedCaller, ApiError> {
    let auth_hdr = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::UNAUTHORIZED,
                "MISSING_AUTH",
                "Authorization: Bearer <key> required",
            )
        })?;
    let raw_key = auth_hdr
        .strip_prefix("Bearer ")
        .or_else(|| auth_hdr.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .ok_or_else(|| {
            ApiError::new(StatusCode::UNAUTHORIZED, "INVALID_AUTH", "expected Bearer token")
        })?;

    let key_hash = hash_api_key(raw_key);

    #[allow(clippy::type_complexity)]
    let row: Option<(
        Uuid,
        Uuid,
        String,
        String,
        String,
        Uuid,
        String,
        String,
        String,
    )> = sqlx::query_as(
        "SELECT key_id, org_id, org_slug, isolation_mode, schema_name, category_id, category_name, policy_json, status
         FROM public.reconops_auth_lookup_key($1)",
    )
    .bind(&key_hash)
    .fetch_optional(&state.db.shared_pool)
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "AUTH_DB_ERROR", e.to_string()))?;

    let Some((
        key_id,
        org_id,
        org_slug,
        iso_str,
        schema_name,
        category_id,
        category_name,
        policy_json,
        status,
    )) = row
    else {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "INVALID_API_KEY",
            "unknown API key",
        ));
    };

    if status != "ACTIVE" {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "KEY_NOT_ACTIVE",
            format!("API key is {status}"),
        ));
    }

    let slug = TenantSlug::parse(&org_slug).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INVALID_TENANT_SLUG",
            e.to_string(),
        )
    })?;
    let isolation_mode = if iso_str == "DEDICATED_SCHEMA" {
        OrgIsolationMode::DedicatedSchema
    } else {
        OrgIsolationMode::SharedRls
    };
    let tenant = TenantContext {
        org_id,
        slug,
        isolation_mode,
        schema_name,
    };

    let policy: CategoryBlockerPolicy = serde_json::from_str(&policy_json)
        .unwrap_or_else(|_| CategoryBlockerPolicy::payments_engineer_default(org_id));

    let hdr_str = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let reported_uid = hdr_str("x-reconops-uid").parse::<u32>().ok();
    let reported_pid = hdr_str("x-reconops-pid").parse::<u32>().ok();
    let reported_user = hdr_str("x-reconops-user");
    let reported_host = hdr_str("x-reconops-host");
    let reported_sig = hdr_str("x-reconops-telemetry-sig");
    let reported_jcs = hdr_str("x-reconops-telemetry-jcs");

    let (linux_uid, pid, trust) = match peer.trust {
        TelemetryTrust::VerifiedUnixPeercred => (
            peer.peer_uid,
            peer.peer_pid,
            TelemetryTrust::VerifiedUnixPeercred,
        ),
        TelemetryTrust::VerifiedMtlsCert => {
            (reported_uid, reported_pid, TelemetryTrust::VerifiedMtlsCert)
        }
        TelemetryTrust::UnverifiedClientHmac => {
            if !reported_sig.is_empty() {
                let ts_unix = hdr_str("x-reconops-ts").parse::<i64>().unwrap_or(0);
                let ok = verify_client_telemetry_hmac(
                    raw_key,
                    method,
                    path,
                    ts_unix,
                    &reported_jcs,
                    &reported_sig,
                );
                if !ok {
                    return Err(ApiError::new(
                        StatusCode::UNAUTHORIZED,
                        "INVALID_TELEMETRY_HMAC",
                        "client telemetry HMAC signature mismatch",
                    ));
                }
            }
            (
                reported_uid,
                reported_pid,
                TelemetryTrust::UnverifiedClientHmac,
            )
        }
    };

    let telemetry = ClientTelemetry {
        linux_uid,
        os_user: if reported_user.is_empty() {
            linux_uid
                .map(|u| format!("uid:{u}"))
                .unwrap_or_else(|| "unknown".into())
        } else {
            reported_user
        },
        hostname: if reported_host.is_empty() {
            "unknown".into()
        } else {
            reported_host
        },
        pid,
        remote_ip: peer.remote_ip.clone(),
        trust,
    };

    // Enforce 1 Requests quota token via leased AtomicU64 bucket
    state
        .quotas
        .consume(
            &state.db.shared_pool,
            org_id,
            key_id,
            QuotaDimension::Requests,
            1,
        )
        .await?;

    Ok(AuthenticatedCaller {
        key_id,
        tenant,
        category_id,
        category_name,
        policy,
        telemetry,
    })
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/v2/whoami", get(whoami_handler))
        .route("/v2/ingest/settlements", post(ingest_settlements_handler))
        .route("/v2/webhooks/{gateway}", post(webhook_handler))
        .route("/v2/olap/sql", post(olap_sql_handler))
        .route("/v2/admin/scripts", post(upsert_encrypted_script_handler))
        .route(
            "/v2/admin/scripts/{slug}",
            get(get_encrypted_script_handler),
        )
        .route("/v2/admin/keys", get(list_admin_keys_handler))
        .route("/v2/admin/keys/{key_id}/refill", post(admin_refill_key_handler))
        .route(
            "/v2/admin/keys/{key_id}/status",
            post(admin_set_key_status_handler),
        )
        .route(
            "/v2/governance/requests",
            post(submit_governance_request_handler),
        )
        .route(
            "/v2/governance/requests/{request_id}/decide",
            post(decide_governance_request_handler),
        )
        .route("/v2/audit/verify", get(verify_audit_handler))
        .route("/v2/audit/checkpoint", post(mint_checkpoint_handler))
        .with_state(state)
}

async fn health_handler(ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "version": "2.1.0",
        "telemetry_trust": peer.trust,
        "peer_uid": peer.peer_uid
    }))
}

async fn whoami_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    Ok(Json(serde_json::json!({
        "key_id": caller.key_id,
        "org_id": caller.tenant.org_id,
        "org_slug": caller.tenant.slug.as_str(),
        "isolation_mode": caller.tenant.isolation_mode,
        "category": caller.category_name,
        "allow_raw_disk_export": caller.policy.allow_raw_disk_export,
        "allow_script_admin": caller.policy.allow_script_admin,
        "telemetry": caller.telemetry
    })))
}

#[derive(Debug, Deserialize)]
struct IngestSettlementsRequest {
    source_name: String,
    entries: Vec<GatewaySettlement>,
}

async fn ingest_settlements_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(mut payload): Json<IngestSettlementsRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;

    let count = payload.entries.len() as u64;
    state
        .quotas
        .consume(
            &state.db.shared_pool,
            caller.tenant.org_id,
            caller.key_id,
            QuotaDimension::RowsIngested,
            count,
        )
        .await?;

    for e in &mut payload.entries {
        e.org_id = caller.tenant.org_id;
    }

    let mut client = state
        .db
        .connect_tokio_postgres()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_CONNECT", e.to_string()))?;
    let pg_tx = client
        .transaction()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_TX", e.to_string()))?;
    MultiTenantDb::scope_tokio_pg_tx(&pg_tx, &caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_SCOPE", e.to_string()))?;

    let ingested = copy_binary_upsert_pg_settlements(&pg_tx, &payload.entries)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "COPY_UPSERT_ERR", e.to_string()))?;
    pg_tx
        .commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_COMMIT", e.to_string()))?;

    let mut audit_tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "AUDIT_TX", e.to_string()))?;
    let tel_jcs = telemetry_to_jcs(&caller.telemetry);
    let after_jcs = JcsValue::Object(vec![
        ("ingested_count".into(), JcsValue::SafeInt(ingested as i64)),
        ("source".into(), JcsValue::Str(payload.source_name.clone())),
    ]);
    let audit = append_audit_entry(
        &mut audit_tx,
        &NewAuditEntry {
            org_id: caller.tenant.org_id,
            action: "INGEST_SETTLEMENTS_COPY_BINARY",
            actor_id: &caller.key_id.to_string(),
            entity_type: "gateway_settlements",
            entity_id: &payload.source_name,
            before: &JcsValue::Null,
            after: &after_jcs,
            telemetry: &tel_jcs,
        },
    )
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "AUDIT_APPEND", e.to_string()))?;
    audit_tx
        .commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "AUDIT_COMMIT", e.to_string()))?;

    Ok(Json(serde_json::json!({
        "ingested_count": ingested,
        "audit_seq": audit.id,
        "audit_hash": audit.entry_hash
    })))
}

async fn webhook_handler(
    State(state): State<AppState>,
    Path(gateway): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let gw_norm = gateway.trim().to_ascii_lowercase();
    let secret = state
        .webhook_secrets
        .get(&gw_norm)
        .map(String::as_bytes)
        .unwrap_or(b"reconops_dev_webhook_secret");

    let sig_header = headers
        .get("x-razorpay-signature")
        .or_else(|| headers.get("x-webhook-signature"))
        .or_else(|| headers.get("x-verify"))
        .or_else(|| headers.get("stripe-signature"))
        .or_else(|| headers.get("x-reconops-signature-256"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let timestamp = headers
        .get("x-webhook-timestamp")
        .and_then(|v| v.to_str().ok());

    if !verify_gateway_webhook_hmac(&gw_norm, secret, &body, sig_header, timestamp) {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "INVALID_WEBHOOK_SIGNATURE",
            format!("HMAC verification failed for gateway '{gw_norm}'"),
        ));
    }
    Ok(Json(serde_json::json!({
        "verified": true,
        "gateway": gw_norm,
        "bytes": body.len()
    })))
}

#[cfg(feature = "olap-polars")]
#[derive(Debug, Deserialize)]
struct OlapSqlRequest {
    sql: String,
}

#[cfg(feature = "olap-polars")]
fn capture_track_from_i16(raw: i16) -> CaptureTrack {
    match raw {
        3 => CaptureTrack::Captured,
        2 => CaptureTrack::PartiallyCaptured,
        1 => CaptureTrack::Authorized,
        0 => CaptureTrack::Created,
        _ => CaptureTrack::NonCapturedFailed,
    }
}

/// Executes a guarded, upstream Category-Data-Blocker-enforced Polars OLAP query over all
/// referenced tenant tables (`orders`, `pg_settlements`, `bank_statements`) and charges
/// `quota_rows_read_cost` on `QuotaDimension::RowsRead`. Shared by HTTP and gRPC handlers.
#[cfg(feature = "olap-polars")]
pub async fn execute_tenant_olap_query(
    state: &AppState,
    caller: &AuthenticatedCaller,
    sql: &str,
) -> Result<reconops_olap::OlapQueryResult, ApiError> {
    let referenced = reconops_olap::validate_readonly_sql(
        sql,
        &["orders", "pg_settlements", "bank_statements"],
    )
    .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "SQL_GUARD_REJECTED", e.to_string()))?;

    let mut orders = Vec::new();
    let mut settlements = Vec::new();
    let mut bank_statements = Vec::new();

    if !referenced.is_empty() {
        let mut client = state
            .db
            .connect_tokio_postgres()
            .await
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_CONNECT", e.to_string()))?;
        let pg_tx = client
            .transaction()
            .await
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_TX", e.to_string()))?;
        MultiTenantDb::scope_tokio_pg_tx(&pg_tx, &caller.tenant)
            .await
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_SCOPE", e.to_string()))?;

        if referenced.contains("orders") {
            let rows = pg_tx
                .query(
                    "SELECT id, order_id, pg_payment_id, rrn, gateway, payment_rail, card_network,
                            currency, gross_minor, customer_surcharge_minor, order_date,
                            customer_ref, business_unit, capture_track
                     FROM merchant_orders
                     WHERE org_id = $1",
                    &[&caller.tenant.org_id],
                )
                .await
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_SELECT_ORDERS", e.to_string()))?;
            orders.reserve(rows.len());
            for r in rows {
                let ccy = CurrencyCode::from_iso(r.get::<_, &str>(7)).unwrap_or(CurrencyCode::INR);
                let ct = capture_track_from_i16(r.get::<_, i16>(13));
                orders.push(MerchantOrder {
                    id: r.get(0),
                    org_id: caller.tenant.org_id,
                    order_id: r.get(1),
                    pg_payment_id: r.get(2),
                    rrn: r.get(3),
                    gateway: GatewayId::parse(r.get(4)),
                    payment_rail: PaymentRail::parse(r.get(5)),
                    card_network: r.get::<_, Option<String>>(6).as_deref().and_then(CardNetwork::parse),
                    gross_amount: MoneyI128::new(r.get::<_, PgNumericI128>(8).0, ccy),
                    customer_surcharge: MoneyI128::new(r.get::<_, PgNumericI128>(9).0, ccy),
                    order_date: r.get::<_, NaiveDate>(10),
                    captured_at: None,
                    customer_ref: r.get(11),
                    business_unit: r.get(12),
                    capture_track: ct,
                    state_lattice: OrderStateLattice {
                        capture: ct,
                        ..Default::default()
                    },
                    metadata: BTreeMap::new(),
                });
            }
        }

        if referenced.contains("pg_settlements") {
            let rows = pg_tx
                .query(
                    "SELECT id, gateway, order_id, pg_payment_id, pg_settlement_id, rrn, utr_number,
                            entry_kind, payment_rail, card_network, currency,
                            gross_minor, fee_minor, tax_minor, tds_minor, net_minor,
                            settled_date, is_carry_forward_neg
                     FROM gateway_settlements
                     WHERE org_id = $1",
                    &[&caller.tenant.org_id],
                )
                .await
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_SELECT_PG", e.to_string()))?;
            settlements.reserve(rows.len());
            for r in rows {
                let ccy = CurrencyCode::from_iso(r.get::<_, &str>(10)).unwrap_or(CurrencyCode::INR);
                settlements.push(GatewaySettlement {
                    id: r.get(0),
                    org_id: caller.tenant.org_id,
                    gateway: GatewayId::parse(r.get(1)),
                    order_id: r.get(2),
                    pg_payment_id: r.get(3),
                    pg_settlement_id: r.get(4),
                    rrn: r.get(5),
                    utr_number: r.get(6),
                    entry_kind: SettlementEntryKind::parse(r.get(7)),
                    payment_rail: PaymentRail::parse(r.get(8)),
                    card_network: r.get::<_, Option<String>>(9).as_deref().and_then(CardNetwork::parse),
                    gross_amount: MoneyI128::new(r.get::<_, PgNumericI128>(11).0, ccy),
                    fee_amount: MoneyI128::new(r.get::<_, PgNumericI128>(12).0, ccy),
                    tax_amount: MoneyI128::new(r.get::<_, PgNumericI128>(13).0, ccy),
                    tds_amount: MoneyI128::new(r.get::<_, PgNumericI128>(14).0, ccy),
                    net_amount: MoneyI128::new(r.get::<_, PgNumericI128>(15).0, ccy),
                    fx_leg: None,
                    settled_date: r.get::<_, NaiveDate>(16),
                    settled_at: None,
                    refund_track: RefundTrack::None,
                    dispute_track: DisputeTrack::None,
                    is_carry_forward_negative: r.get(17),
                    metadata: BTreeMap::new(),
                });
            }
        }

        if referenced.contains("bank_statements") {
            let rows = pg_tx
                .query(
                    "SELECT id, bank_name, bank_account, utr_number, direction, currency,
                            signed_minor, value_date, booking_date, narration,
                            closing_balance_minor, statement_ref
                     FROM bank_statements
                     WHERE org_id = $1",
                    &[&caller.tenant.org_id],
                )
                .await
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_SELECT_BANK", e.to_string()))?;
            bank_statements.reserve(rows.len());
            for r in rows {
                let ccy = CurrencyCode::from_iso(r.get::<_, &str>(5)).unwrap_or(CurrencyCode::INR);
                bank_statements.push(BankStatement {
                    id: r.get(0),
                    org_id: caller.tenant.org_id,
                    bank_name: r.get(1),
                    bank_account: r.get(2),
                    utr_number: r.get(3),
                    direction: BankDirection::parse(r.get(4)),
                    signed_amount: MoneyI128::new(r.get::<_, PgNumericI128>(6).0, ccy),
                    value_date: r.get::<_, NaiveDate>(7),
                    booking_date: r.get(8),
                    narration: r.get(9),
                    closing_balance: r
                        .get::<_, Option<PgNumericI128>>(10)
                        .map(|n| MoneyI128::new(n.0, ccy)),
                    statement_ref: r.get(11),
                });
            }
        }

        pg_tx
            .commit()
            .await
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "PG_COMMIT", e.to_string()))?;
    }

    let today = Utc::now().date_naive();
    let sql_owned = sql.to_string();
    let policy_owned = caller.policy.clone();
    let result = tokio::task::spawn_blocking(move || {
        let ds = reconops_olap::OlapDataset {
            orders: &orders,
            pg_settlements: &settlements,
            bank_statements: &bank_statements,
        };
        reconops_olap::execute_guarded_sql(&sql_owned, &policy_owned, today, &ds)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "OLAP_JOIN_ERR", e.to_string()))?
    .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "OLAP_EXEC_ERR", e.to_string()))?;

    state
        .quotas
        .consume(
            &state.db.shared_pool,
            caller.tenant.org_id,
            caller.key_id,
            QuotaDimension::RowsRead,
            result.quota_rows_read_cost,
        )
        .await?;

    Ok(result)
}

#[cfg(feature = "olap-polars")]
async fn olap_sql_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<OlapSqlRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    let result = execute_tenant_olap_query(&state, &caller, &req.sql).await?;
    Ok(Json(serde_json::to_value(result).unwrap_or_default()))
}

#[cfg(not(feature = "olap-polars"))]
async fn olap_sql_handler() -> Result<Json<serde_json::Value>, ApiError> {
    Err(ApiError::new(
        StatusCode::NOT_IMPLEMENTED,
        "OLAP_DISABLED",
        "compiled without olap-polars feature",
    ))
}

#[derive(Debug, Deserialize)]
struct UpsertScriptRequest {
    slug: String,
    script_kind: String,
    source: String,
}

async fn upsert_encrypted_script_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<UpsertScriptRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    if !caller.policy.allow_script_admin {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "SCRIPT_ADMIN_REQUIRED",
            "only Admin keys may read/write encrypted Lua scripts",
        ));
    }

    reconops_lua::SandboxedLuaVm::from_source(&req.source, SandboxLimits::default())
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "LUA_SANDBOX_REJECTED", e.to_string()))?;

    let mut tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;

    // Resolve existing (script_id, script_revision) under row lock BEFORE AES-256-GCM encryption
    // so the 44-byte AAD (`org_id || script_id || key_version || script_revision`) matches stored columns!
    let existing: Option<(Uuid, i64)> = sqlx::query_as(
        "SELECT script_id, script_revision
         FROM encrypted_scripts
         WHERE org_id = $1 AND slug = $2
         FOR UPDATE",
    )
    .bind(caller.tenant.org_id)
    .bind(&req.slug)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "SCRIPT_LOOKUP_ERR", e.to_string()))?;

    let (script_id, blob) = if let Some((existing_id, existing_rev)) = existing {
        let next_rev = u64::try_from(existing_rev).unwrap_or(0).saturating_add(1);
        let blob = state
            .master_keys
            .encrypt_script(caller.tenant.org_id, existing_id, next_rev, &req.source)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "VAULT_ENCRYPT", e.to_string()))?;
        sqlx::query(
            "UPDATE encrypted_scripts
             SET script_kind = $1,
                 key_version = $2,
                 script_revision = $3,
                 nonce = $4,
                 ciphertext = $5,
                 plaintext_blake3 = $6,
                 updated_by = $7,
                 updated_at = now()
             WHERE org_id = $8 AND script_id = $9",
        )
        .bind(&req.script_kind)
        .bind(blob.key_version as i32)
        .bind(blob.script_revision as i64)
        .bind(blob.nonce.as_slice())
        .bind(blob.ciphertext.as_slice())
        .bind(&blob.plaintext_blake3_hex)
        .bind(caller.key_id.to_string())
        .bind(caller.tenant.org_id)
        .bind(existing_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "SCRIPT_UPDATE_ERR", e.to_string()))?;
        (existing_id, blob)
    } else {
        let new_id = Uuid::now_v7();
        let blob = state
            .master_keys
            .encrypt_script(caller.tenant.org_id, new_id, 1, &req.source)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "VAULT_ENCRYPT", e.to_string()))?;
        sqlx::query(
            "INSERT INTO encrypted_scripts (
                script_id, org_id, slug, script_kind, key_version, script_revision,
                nonce, ciphertext, plaintext_blake3, updated_by
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(new_id)
        .bind(caller.tenant.org_id)
        .bind(&req.slug)
        .bind(&req.script_kind)
        .bind(blob.key_version as i32)
        .bind(blob.script_revision as i64)
        .bind(blob.nonce.as_slice())
        .bind(blob.ciphertext.as_slice())
        .bind(&blob.plaintext_blake3_hex)
        .bind(caller.key_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "SCRIPT_SAVE_ERR", e.to_string()))?;
        (new_id, blob)
    };

    let tel_jcs = telemetry_to_jcs(&caller.telemetry);
    let after_jcs = JcsValue::Object(vec![
        ("slug".into(), JcsValue::Str(req.slug.clone())),
        ("key_version".into(), JcsValue::SafeInt(i64::from(blob.key_version))),
        (
            "script_revision".into(),
            JcsValue::SafeInt(blob.script_revision as i64),
        ),
        (
            "plaintext_blake3".into(),
            JcsValue::Str(blob.plaintext_blake3_hex.clone()),
        ),
    ]);
    append_audit_entry(
        &mut tx,
        &NewAuditEntry {
            org_id: caller.tenant.org_id,
            action: "UPSERT_ENCRYPTED_LUA_SCRIPT",
            actor_id: &caller.key_id.to_string(),
            entity_type: "encrypted_scripts",
            entity_id: &req.slug,
            before: &JcsValue::Null,
            after: &after_jcs,
            telemetry: &tel_jcs,
        },
    )
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "AUDIT_ERR", e.to_string()))?;

    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    Ok(Json(serde_json::json!({
        "script_id": script_id,
        "slug": req.slug,
        "key_version": blob.key_version,
        "script_revision": blob.script_revision,
        "plaintext_blake3": blob.plaintext_blake3_hex
    })))
}

async fn get_encrypted_script_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(slug): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    if !caller.policy.allow_script_admin {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "SCRIPT_ADMIN_REQUIRED",
            "only Admin keys may read/write encrypted Lua scripts",
        ));
    }

    let mut tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;

    #[allow(clippy::type_complexity)]
    let row: Option<(Uuid, String, i32, i64, Vec<u8>, Vec<u8>, String)> = sqlx::query_as(
        "SELECT script_id, script_kind, key_version, script_revision, nonce, ciphertext, plaintext_blake3
         FROM encrypted_scripts
         WHERE org_id = $1 AND slug = $2",
    )
    .bind(caller.tenant.org_id)
    .bind(&slug)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "SCRIPT_FETCH_ERR", e.to_string()))?;

    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    let Some((script_id, script_kind, key_version, script_revision, nonce_vec, ciphertext, blake3_hex)) =
        row
    else {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "SCRIPT_NOT_FOUND",
            format!("no encrypted script found for slug '{slug}'"),
        ));
    };

    let nonce: [u8; 12] = nonce_vec.try_into().map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "CORRUPT_NONCE",
            "stored AES-GCM nonce is not 12 bytes",
        )
    })?;
    let blob = EncryptedScriptBlob {
        org_id: caller.tenant.org_id,
        script_id,
        key_version: key_version as u32,
        script_revision: script_revision as u64,
        nonce,
        ciphertext,
        plaintext_blake3_hex: blake3_hex.clone(),
    };
    let source = state
        .master_keys
        .decrypt_script(&blob)
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "VAULT_DECRYPT", e.to_string()))?;

    Ok(Json(serde_json::json!({
        "script_id": script_id,
        "slug": slug,
        "script_kind": script_kind,
        "key_version": blob.key_version,
        "script_revision": blob.script_revision,
        "plaintext_blake3": blake3_hex,
        "source": source.as_str()
    })))
}

async fn list_admin_keys_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    if !caller.policy.allow_maker_checker_approve {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "ADMIN_REQUIRED",
            "Admin role required to inspect API keys and 4D quota usage",
        ));
    }

    let mut tx = state
        .db
        .shared_pool
        .begin()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;
    sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
        .bind(caller.tenant.org_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "RLS_SCOPE_ERR", e.to_string()))?;

    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        Uuid,
        String,
        String,
        String,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        String,
    )> = sqlx::query_as(
        "SELECT k.key_id, k.label, c.name, k.status,
                k.requests_used, k.requests_limit,
                k.rows_read_used, k.rows_read_limit,
                k.rows_ingested_used, k.rows_ingested_limit,
                k.exports_used, k.exports_limit,
                k.created_by
         FROM public.api_keys k
         JOIN public.access_categories c ON c.category_id = k.category_id
         WHERE k.org_id = $1
         ORDER BY k.created_at ASC",
    )
    .bind(caller.tenant.org_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "KEYS_LIST_ERR", e.to_string()))?;

    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    let keys: Vec<serde_json::Value> = rows
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "key_id": r.0,
                "label": r.1,
                "category": r.2,
                "status": r.3,
                "requests_used": r.4,
                "requests_limit": r.5,
                "rows_read_used": r.6,
                "rows_read_limit": r.7,
                "rows_ingested_used": r.8,
                "rows_ingested_limit": r.9,
                "exports_used": r.10,
                "exports_limit": r.11,
                "created_by": r.12
            })
        })
        .collect();

    Ok(Json(serde_json::json!({
        "org_id": caller.tenant.org_id,
        "keys": keys
    })))
}

#[derive(Debug, Deserialize)]
struct RefillKeyRequest {
    dimension: QuotaDimension,
    add_amount: u64,
}

async fn admin_refill_key_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(key_id): Path<Uuid>,
    Json(req): Json<RefillKeyRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    if !caller.policy.allow_maker_checker_approve {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "ADMIN_REQUIRED",
            "Admin role required to refill quotas",
        ));
    }
    state
        .quotas
        .refill_key_quota(
            &state.db.shared_pool,
            caller.tenant.org_id,
            key_id,
            req.dimension,
            req.add_amount,
        )
        .await?;
    Ok(Json(serde_json::json!({
        "key_id": key_id,
        "dimension": req.dimension,
        "refilled": req.add_amount
    })))
}

#[derive(Debug, Deserialize)]
struct SetKeyStatusRequest {
    status: String,
}

async fn admin_set_key_status_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(key_id): Path<Uuid>,
    Json(req): Json<SetKeyStatusRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    if !caller.policy.allow_maker_checker_approve {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "ADMIN_REQUIRED",
            "Admin role required to freeze/revoke keys",
        ));
    }
    if !matches!(req.status.as_str(), "ACTIVE" | "FROZEN" | "REVOKED") {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "INVALID_STATUS",
            "expected ACTIVE, FROZEN, or REVOKED",
        ));
    }
    state
        .quotas
        .set_key_status(&state.db.shared_pool, caller.tenant.org_id, key_id, &req.status)
        .await?;
    Ok(Json(serde_json::json!({
        "key_id": key_id,
        "status": req.status
    })))
}

#[derive(Debug, Deserialize)]
struct SubmitGovernanceRequest {
    action: MakerCheckerAction,
    reason: String,
}

async fn submit_governance_request_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<SubmitGovernanceRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    let request_id = Uuid::now_v7();
    let action_val = serde_json::to_value(&req.action)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "SERDE_ERR", e.to_string()))?;
    let action_jcs = JcsValue::from_json_strict(&action_val)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "JCS_ERR", e.to_string()))?
        .to_jcs_string()
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "JCS_ERR", e.to_string()))?;
    let action_kind = action_val
        .get("action_kind")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN")
        .to_string();

    let mut tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;
    sqlx::query(
        "INSERT INTO maker_checker_approvals (
            request_id, org_id, action_kind, action_payload_jcs, maker_actor_id, maker_reason, status
        ) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')",
    )
    .bind(request_id)
    .bind(caller.tenant.org_id)
    .bind(&action_kind)
    .bind(&action_jcs)
    .bind(caller.key_id.to_string())
    .bind(&req.reason)
    .execute(&mut *tx)
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "GOV_INSERT", e.to_string()))?;
    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    Ok(Json(serde_json::json!({
        "request_id": request_id,
        "status": "PENDING"
    })))
}

#[derive(Debug, Deserialize)]
struct DecideGovernanceRequest {
    approve: bool,
    note: String,
}

async fn decide_governance_request_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(request_id): Path<Uuid>,
    Json(req): Json<DecideGovernanceRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    if !caller.policy.allow_maker_checker_approve {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "CHECKER_REQUIRED",
            "Checker privilege required",
        ));
    }

    let checker_id = caller.key_id.to_string();
    let new_status = if req.approve { "APPROVED" } else { "REJECTED" };

    let mut tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;
    let updated = sqlx::query(
        "UPDATE maker_checker_approvals
         SET status = $1, checker_actor_id = $2, checker_note = $3, decided_at = now()
         WHERE request_id = $4 AND org_id = $5 AND status = 'PENDING' AND lower(maker_actor_id) <> lower($2)",
    )
    .bind(new_status)
    .bind(&checker_id)
    .bind(&req.note)
    .bind(request_id)
    .bind(caller.tenant.org_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| ApiError::new(StatusCode::FORBIDDEN, "FOUR_EYES_OR_DB_ERR", e.to_string()))?;

    if updated.rows_affected() == 0 {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "CANNOT_DECIDE",
            "request missing, already decided, or violates 4-eyes maker!=checker separation",
        ));
    }
    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    Ok(Json(serde_json::json!({
        "request_id": request_id,
        "status": new_status
    })))
}

async fn verify_audit_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    let mut tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;
    let (recs, ver) = load_and_verify_audit_chain(&mut tx, caller.tenant.org_id)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "AUDIT_VERIFY_ERR", e.to_string()))?;
    let checkpoints = load_and_verify_merkle_checkpoints(
        &mut tx,
        caller.tenant.org_id,
        Some(&state.signing_key.verifying_key()),
    )
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "MERKLE_VERIFY_ERR", e.to_string()))?;
    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    let tip_hash = recs
        .last()
        .map(|r| r.entry_hash.as_str())
        .unwrap_or(GENESIS_PREV_HASH);

    Ok(Json(serde_json::json!({
        "chain_valid": ver.valid,
        "checked_records": ver.checked,
        "tip_hash": tip_hash,
        "verified_checkpoints": checkpoints.len()
    })))
}

async fn mint_checkpoint_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<ConnectionPeerInfo>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = authenticate_request(&state, method.as_str(), uri.path(), &headers, &peer).await?;
    let mut tx = state
        .db
        .begin_tenant_tx(&caller.tenant)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_ERR", e.to_string()))?;
    let ckpt = mint_merkle_checkpoint(&mut tx, caller.tenant.org_id, &state.signing_key)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "MERKLE_MINT_ERR", e.to_string()))?;
    tx.commit()
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "TX_COMMIT", e.to_string()))?;

    Ok(Json(serde_json::json!({
        "checkpoint_seq": ckpt.checkpoint_seq,
        "tree_size": ckpt.tree_size,
        "merkle_root_hex": hex::encode(ckpt.merkle_root)
    })))
}

pub fn telemetry_to_jcs(t: &ClientTelemetry) -> JcsValue {
    JcsValue::Object(vec![
        (
            "linux_uid".into(),
            t.linux_uid
                .map(|u| JcsValue::SafeInt(i64::from(u)))
                .unwrap_or(JcsValue::Null),
        ),
        ("os_user".into(), JcsValue::Str(t.os_user.clone())),
        ("hostname".into(), JcsValue::Str(t.hostname.clone())),
        (
            "pid".into(),
            t.pid
                .map(|p| JcsValue::SafeInt(i64::from(p)))
                .unwrap_or(JcsValue::Null),
        ),
        ("remote_ip".into(), JcsValue::Str(t.remote_ip.clone())),
        ("trust".into(), JcsValue::Str(format!("{:?}", t.trust))),
    ])
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HealthSnapshot {
    pub status: String,
    pub version: String,
}
