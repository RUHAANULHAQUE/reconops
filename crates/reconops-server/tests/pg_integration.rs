//! Live PostgreSQL 16 integration tests running strictly as `reconops_app` (`NOSUPERUSER NOBYPASSRLS`)
//! against `reconops_test`. Verifies every RFC v2.1 PostgreSQL invariant:
//! 1. `SHARED_RLS` cross-tenant read/write (`WITH CHECK`) isolation & `RESET ALL` `NULLIF` safety.
//! 2. `DEDICATED_SCHEMA` (`statement_cache_capacity(0)`) OID isolation across back-to-back tenants.
//! 3. Exact `NUMERIC(38,0)` binary wire `COPY -> TEMP _ingest_stage -> UPSERT` with `i128 > i64::MAX`
//!    and atomic `utr_clearing_state` incremental delta accumulation.
//! 4. Append-only `audit_logs` trigger, per-org `'GENESIS'` JCS hash chains, and chained Ed25519 Merkle checkpoints.
//! 5. Leased `AtomicU64` 4D quota exhaustion, Admin Refill, and instant Freeze invalidation.
//! 6. Live `reconopsd` Unix domain socket (`SO_PEERCRED`) + TCP HTTP end-to-end API flow.

use chrono::NaiveDate;
use ed25519_dalek::SigningKey;
use reconops_core::{
    CategoryBlockerPolicy, CurrencyCode, DisputeTrack, GatewayId, GatewaySettlement, MoneyI128,
    PaymentRail, QuotaDimension, RefundTrack, SettlementEntryKind, TenantSlug,
};
use reconops_crypto::{JcsValue, MasterKeyRing, hash_api_key};
use reconops_server::api::AppState;
use reconops_server::audit_pg::{
    NewAuditEntry, append_audit_entry, load_and_verify_audit_chain,
    load_and_verify_merkle_checkpoints, mint_merkle_checkpoint,
};
use reconops_server::numeric_wire::{PgNumericI128, copy_binary_upsert_pg_settlements};
use reconops_server::quotas::{LeaseChunkSizes, QuotaError, QuotaLeaseManager};
use reconops_server::tenancy::{MultiTenantDb, TenantContext};
use reconops_server::{serve_tcp_http, serve_unix_socket_with_peercred};
use std::collections::BTreeMap;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, UnixStream};
use uuid::Uuid;

fn test_db_url() -> String {
    std::env::var("RECONOPS_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "postgres://reconops_app:reconops_app_pw@127.0.0.1:5432/reconops_test".to_string()
    })
}

async fn seed_org_and_key(
    db: &MultiTenantDb,
    slug_str: &str,
    dedicated: bool,
    policy: &CategoryBlockerPolicy,
    raw_key: &str,
    requests_limit: i64,
    rows_read_limit: i64,
) -> (TenantContext, Uuid) {
    let org_id = policy.org_id;
    let slug = TenantSlug::parse(slug_str).unwrap();
    let (iso_mode_str, schema_name, ctx) = if dedicated {
        let s = slug.schema_name();
        sqlx::query("SELECT public.provision_dedicated_tenant_schema($1)")
            .bind(slug.as_str())
            .execute(&db.shared_pool)
            .await
            .unwrap();
        (
            "DEDICATED_SCHEMA",
            s,
            TenantContext::dedicated_schema(org_id, slug.clone()),
        )
    } else {
        (
            "SHARED_RLS",
            "public".to_string(),
            TenantContext::shared_rls(org_id, slug.clone()),
        )
    };

    sqlx::query(
        "INSERT INTO public.orgs (org_id, slug, display_name, isolation_mode, schema_name)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(org_id)
    .bind(slug.as_str())
    .bind(format!("Test Org {slug_str}"))
    .bind(iso_mode_str)
    .bind(&schema_name)
    .execute(&db.shared_pool)
    .await
    .unwrap();

    // Insert category & API key inside RLS-scoped tx on public schema
    let mut tx = db.shared_pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('reconops.org_id', $1, true)")
        .bind(org_id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();

    let policy_json = serde_json::to_string(policy).unwrap();
    sqlx::query(
        "INSERT INTO public.access_categories (
            category_id, org_id, name, description, policy_json,
            allow_raw_disk_export, allow_script_admin, allow_maker_checker_approve
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(policy.category_id)
    .bind(org_id)
    .bind(&policy.name)
    .bind(&policy.description)
    .bind(&policy_json)
    .bind(policy.allow_raw_disk_export)
    .bind(policy.allow_script_admin)
    .bind(policy.allow_maker_checker_approve)
    .execute(&mut *tx)
    .await
    .unwrap();

    let key_id = Uuid::now_v7();
    let key_hash = hash_api_key(raw_key);
    sqlx::query(
        "INSERT INTO public.api_keys (
            key_id, org_id, category_id, label, key_blake3_hash, status,
            requests_limit, rows_read_limit, rows_ingested_limit, exports_limit, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7, 1000000, 100, 'pg_test')",
    )
    .bind(key_id)
    .bind(org_id)
    .bind(policy.category_id)
    .bind(format!("key-{slug_str}"))
    .bind(&key_hash)
    .bind(requests_limit)
    .bind(rows_read_limit)
    .execute(&mut *tx)
    .await
    .unwrap();

    tx.commit().await.unwrap();
    (ctx, key_id)
}

fn make_settlement(
    org_id: Uuid,
    id: &str,
    gw: GatewayId,
    utr: &str,
    gross_minor: i128,
    net_minor: i128,
) -> GatewaySettlement {
    GatewaySettlement {
        id: id.to_string(),
        org_id,
        gateway: gw,
        order_id: Some(format!("ORD-{id}")),
        pg_payment_id: Some(format!("pay_{id}")),
        pg_settlement_id: None,
        rrn: None,
        utr_number: Some(utr.to_string()),
        entry_kind: SettlementEntryKind::Payment,
        payment_rail: PaymentRail::Upi,
        card_network: None,
        gross_amount: MoneyI128::new(gross_minor, CurrencyCode::INR),
        fee_amount: MoneyI128::inr(0),
        tax_amount: MoneyI128::inr(0),
        tds_amount: MoneyI128::inr(0),
        net_amount: MoneyI128::new(net_minor, CurrencyCode::INR),
        fx_leg: None,
        settled_date: NaiveDate::from_ymd_opt(2026, 6, 15).unwrap(),
        settled_at: None,
        refund_track: RefundTrack::None,
        dispute_track: DisputeTrack::None,
        is_carry_forward_negative: false,
        metadata: BTreeMap::new(),
    }
}

#[tokio::test]
async fn shared_rls_isolation_with_check_and_reset_all_nullif_safety() {
    let db = MultiTenantDb::connect(&test_db_url(), 4).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string()[..10].to_string();

    let org_a = Uuid::now_v7();
    let org_b = Uuid::now_v7();
    let (ctx_a, _) = seed_org_and_key(
        &db,
        &format!("rls_a_{suffix}"),
        false,
        &CategoryBlockerPolicy::admin_full(org_a),
        &format!("rk_a_{suffix}"),
        1000,
        1000,
    )
    .await;
    let (ctx_b, _) = seed_org_and_key(
        &db,
        &format!("rls_b_{suffix}"),
        false,
        &CategoryBlockerPolicy::admin_full(org_b),
        &format!("rk_b_{suffix}"),
        1000,
        1000,
    )
    .await;

    // Insert 1 row into tenant A and 1 row into tenant B
    {
        let mut c = db.connect_tokio_postgres().await.unwrap();
        let tx = c.transaction().await.unwrap();
        MultiTenantDb::scope_tokio_pg_tx(&tx, &ctx_a).await.unwrap();
        copy_binary_upsert_pg_settlements(
            &tx,
            &[make_settlement(org_a, "row-a-1", GatewayId::Razorpay, "UTRA000001", 100_000, 100_000)],
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }
    {
        let mut c = db.connect_tokio_postgres().await.unwrap();
        let tx = c.transaction().await.unwrap();
        MultiTenantDb::scope_tokio_pg_tx(&tx, &ctx_b).await.unwrap();
        copy_binary_upsert_pg_settlements(
            &tx,
            &[make_settlement(org_b, "row-b-1", GatewayId::Phonepe, "UTRB000001", 250_000, 250_000)],
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    // Tenant A MUST see ONLY row-a-1 (count = 1), NEVER row-b-1!
    let mut tx_a = db.begin_tenant_tx(&ctx_a).await.unwrap();
    let seen_a: Vec<(String,)> = sqlx::query_as("SELECT id FROM public.gateway_settlements")
        .fetch_all(&mut *tx_a)
        .await
        .unwrap();
    assert_eq!(seen_a, vec![("row-a-1".to_string(),)]);

    // Tenant A attempting to INSERT a row tagged with org_b MUST FAIL `WITH CHECK` RLS!
    let cross_insert = sqlx::query(
        "INSERT INTO public.gateway_settlements (
            id, org_id, gateway, entry_kind, payment_rail, currency,
            gross_minor, fee_minor, tax_minor, tds_minor, net_minor, settled_date
         ) VALUES ('forged', $1, 'payu', 'Payment', 'Upi', 'INR', 100, 0, 0, 0, 100, '2026-06-15')",
    )
    .bind(org_b)
    .execute(&mut *tx_a)
    .await;
    assert!(cross_insert.is_err(), "WITH CHECK must block cross-tenant write");
    tx_a.rollback().await.unwrap();

    // After RESET ALL (pooled connection with empty GUC ''), NULLIF guard MUST return 0 rows cleanly (no UUID cast error!)
    let mut conn = db.shared_pool.acquire().await.unwrap();
    sqlx::query("RESET ALL").execute(&mut *conn).await.unwrap();
    let count_unscoped: (i64,) = sqlx::query_as("SELECT count(*) FROM public.gateway_settlements")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    assert_eq!(count_unscoped.0, 0);
}

#[tokio::test]
async fn dedicated_schema_statement_cache_zero_prevents_cross_tenant_oid_leak() {
    let db = MultiTenantDb::connect(&test_db_url(), 2).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string()[..10].to_string();

    let org_1 = Uuid::now_v7();
    let org_2 = Uuid::now_v7();
    let (ctx_1, _) = seed_org_and_key(
        &db,
        &format!("ent1_{suffix}"),
        true,
        &CategoryBlockerPolicy::admin_full(org_1),
        &format!("rk_e1_{suffix}"),
        1000,
        1000,
    )
    .await;
    let (ctx_2, _) = seed_org_and_key(
        &db,
        &format!("ent2_{suffix}"),
        true,
        &CategoryBlockerPolicy::admin_full(org_2),
        &format!("rk_e2_{suffix}"),
        1000,
        1000,
    )
    .await;

    // Insert into dedicated tenant 1 & tenant 2 using identical unqualified SQL on the SAME pool!
    {
        let mut tx1 = db.begin_tenant_tx(&ctx_1).await.unwrap();
        sqlx::query(
            "INSERT INTO gateway_settlements (
                id, org_id, gateway, entry_kind, payment_rail, currency,
                gross_minor, fee_minor, tax_minor, tds_minor, net_minor, settled_date
             ) VALUES ('only-in-ent1', $1, 'razorpay', 'Payment', 'Upi', 'INR', 1000, 0, 0, 0, 1000, '2026-06-15')",
        )
        .bind(org_1)
        .execute(&mut *tx1)
        .await
        .unwrap();
        tx1.commit().await.unwrap();
    }
    {
        let mut tx2 = db.begin_tenant_tx(&ctx_2).await.unwrap();
        sqlx::query(
            "INSERT INTO gateway_settlements (
                id, org_id, gateway, entry_kind, payment_rail, currency,
                gross_minor, fee_minor, tax_minor, tds_minor, net_minor, settled_date
             ) VALUES ('only-in-ent2', $1, 'phonepe', 'Payment', 'Upi', 'INR', 2000, 0, 0, 0, 2000, '2026-06-15')",
        )
        .bind(org_2)
        .execute(&mut *tx2)
        .await
        .unwrap();
        tx2.commit().await.unwrap();
    }

    // Run identical unqualified SELECT back-to-back across ent1 -> ent2 -> ent1 on dedicated_pool (max_conns=2)
    for _ in 0..3 {
        let mut tx1 = db.begin_tenant_tx(&ctx_1).await.unwrap();
        let rows1: Vec<(String,)> = sqlx::query_as("SELECT id FROM gateway_settlements")
            .fetch_all(&mut *tx1)
            .await
            .unwrap();
        assert_eq!(rows1, vec![("only-in-ent1".to_string(),)]);
        tx1.commit().await.unwrap();

        let mut tx2 = db.begin_tenant_tx(&ctx_2).await.unwrap();
        let rows2: Vec<(String,)> = sqlx::query_as("SELECT id FROM gateway_settlements")
            .fetch_all(&mut *tx2)
            .await
            .unwrap();
        assert_eq!(rows2, vec![("only-in-ent2".to_string(),)]);
        tx2.commit().await.unwrap();
    }
}

#[tokio::test]
async fn binary_copy_numeric38_beyond_i64_and_incremental_utr_clearing() {
    let db = MultiTenantDb::connect(&test_db_url(), 4).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string()[..10].to_string();
    let org = Uuid::now_v7();
    let (ctx, _) = seed_org_and_key(
        &db,
        &format!("num_{suffix}"),
        false,
        &CategoryBlockerPolicy::admin_full(org),
        &format!("rk_num_{suffix}"),
        1000,
        1000,
    )
    .await;

    // Strictly exceeds i64::MAX (9_223_372_036_854_775_807)
    let huge_i128: i128 = 10_000_000_000_000_000_000_123_456i128;
    let e1 = make_settlement(org, "huge-1", GatewayId::Billdesk, "BDUTR999999", huge_i128, huge_i128);

    let mut client = db.connect_tokio_postgres().await.unwrap();
    let tx = client.transaction().await.unwrap();
    MultiTenantDb::scope_tokio_pg_tx(&tx, &ctx).await.unwrap();
    copy_binary_upsert_pg_settlements(&tx, std::slice::from_ref(&e1)).await.unwrap();
    // Re-ingest same row to prove deduplication does NOT double-count utr_clearing_state!
    copy_binary_upsert_pg_settlements(&tx, &[e1]).await.unwrap();

    let row = tx
        .query_one(
            "SELECT gross_minor, net_minor FROM gateway_settlements WHERE id = 'huge-1'",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(row.get::<_, PgNumericI128>(0).0, huge_i128);
    assert_eq!(row.get::<_, PgNumericI128>(1).0, huge_i128);

    let utr_row = tx
        .query_one(
            "SELECT expected_pg_net_minor, pg_entry_count FROM utr_clearing_state WHERE gateway = 'billdesk' AND utr_number = 'BDUTR999999'",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(utr_row.get::<_, PgNumericI128>(0).0, huge_i128);
    assert_eq!(utr_row.get::<_, i64>(1), 1);
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn append_only_audit_trigger_multi_org_genesis_and_ed25519_merkle_checkpoints() {
    let db = MultiTenantDb::connect(&test_db_url(), 4).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string()[..10].to_string();
    let org1 = Uuid::now_v7();
    let org2 = Uuid::now_v7();
    let (ctx1, _) = seed_org_and_key(
        &db,
        &format!("aud1_{suffix}"),
        false,
        &CategoryBlockerPolicy::admin_full(org1),
        &format!("rk_aud1_{suffix}"),
        1000,
        1000,
    )
    .await;
    let (ctx2, _) = seed_org_and_key(
        &db,
        &format!("aud2_{suffix}"),
        false,
        &CategoryBlockerPolicy::admin_full(org2),
        &format!("rk_aud2_{suffix}"),
        1000,
        1000,
    )
    .await;

    let signing_key = SigningKey::from_bytes(&[0x55u8; 32]);

    // Both independent tenants begin at 'GENESIS' without colliding on UNIQUE (org_id, prev_hash)!
    for (ctx, org_id) in [(&ctx1, org1), (&ctx2, org2)] {
        let mut tx = db.begin_tenant_tx(ctx).await.unwrap();
        let r1 = append_audit_entry(
            &mut tx,
            &NewAuditEntry {
                org_id,
                action: "CREATE_BATCH",
                actor_id: "admin",
                entity_type: "batch",
                entity_id: "b1",
                before: &JcsValue::Null,
                after: &JcsValue::i128_str(100_000),
                telemetry: &JcsValue::Null,
            },
        )
        .await
        .unwrap();
        assert_eq!(r1.id, 1);
        let ck1 = mint_merkle_checkpoint(&mut tx, org_id, &signing_key)
            .await
            .unwrap();
        assert_eq!(ck1.checkpoint_seq, 1);

        let r2 = append_audit_entry(
            &mut tx,
            &NewAuditEntry {
                org_id,
                action: "APPROVE_WRITE_OFF",
                actor_id: "checker",
                entity_type: "ticket",
                entity_id: "t1",
                before: &JcsValue::Str("OPEN".into()),
                after: &JcsValue::Str("WRITTEN_OFF".into()),
                telemetry: &JcsValue::Null,
            },
        )
        .await
        .unwrap();
        assert_eq!(r2.id, 2);
        let ck2 = mint_merkle_checkpoint(&mut tx, org_id, &signing_key)
            .await
            .unwrap();
        assert_eq!(ck2.checkpoint_seq, 2);
        assert_eq!(ck2.prev_merkle_root, ck1.merkle_root);

        let (_, ver) = load_and_verify_audit_chain(&mut tx, org_id).await.unwrap();
        assert_eq!(ver.checked, 2);
        let ckpts = load_and_verify_merkle_checkpoints(&mut tx, org_id, Some(&signing_key.verifying_key()))
            .await
            .unwrap();
        assert_eq!(ckpts.len(), 2);
        tx.commit().await.unwrap();
    }

    // Attempt UPDATE and DELETE on audit_logs -> MUST be rejected by BEFORE UPDATE OR DELETE trigger!
    let mut tx = db.begin_tenant_tx(&ctx1).await.unwrap();
    let upd_err = sqlx::query("UPDATE public.audit_logs SET action = 'TAMPERED' WHERE seq_no = 1")
        .execute(&mut *tx)
        .await;
    assert!(upd_err.is_err(), "append-only trigger must forbid UPDATE");
    tx.rollback().await.unwrap();

    let mut tx = db.begin_tenant_tx(&ctx1).await.unwrap();
    let del_err = sqlx::query("DELETE FROM public.audit_logs WHERE seq_no = 1")
        .execute(&mut *tx)
        .await;
    assert!(del_err.is_err(), "append-only trigger must forbid DELETE");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn leased_4d_quotas_exhaustion_admin_refill_and_instant_freeze() {
    let db = MultiTenantDb::connect(&test_db_url(), 4).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string()[..10].to_string();
    let org = Uuid::now_v7();
    let (_, key_id) = seed_org_and_key(
        &db,
        &format!("q_{suffix}"),
        false,
        &CategoryBlockerPolicy::payments_engineer_default(org),
        &format!("rk_q_{suffix}"),
        5, // only 5 requests allowed initially
        10,
    )
    .await;

    let mgr = QuotaLeaseManager::new(LeaseChunkSizes {
        requests: 3,
        rows_read: 5,
        rows_ingested: 100,
        exports: 2,
    });

    for _ in 0..5 {
        mgr.consume(&db.shared_pool, org, key_id, QuotaDimension::Requests, 1)
            .await
            .unwrap();
    }
    let exhausted = mgr
        .consume(&db.shared_pool, org, key_id, QuotaDimension::Requests, 1)
        .await
        .unwrap_err();
    assert!(matches!(exhausted, QuotaError::QuotaExhausted { .. }));

    // Admin Refill adds 10 requests -> unblocks immediately via watch invalidation!
    mgr.refill_key_quota(&db.shared_pool, org, key_id, QuotaDimension::Requests, 10)
        .await
        .unwrap();
    mgr.consume(&db.shared_pool, org, key_id, QuotaDimension::Requests, 1)
        .await
        .unwrap();

    // Admin Freeze immediately invalidates leased chunk -> next request MUST fail KeyDisabled!
    mgr.set_key_status(&db.shared_pool, org, key_id, "FROZEN")
        .await
        .unwrap();
    let frozen = mgr
        .consume(&db.shared_pool, org, key_id, QuotaDimension::Requests, 1)
        .await
        .unwrap_err();
    assert!(matches!(frozen, QuotaError::KeyDisabled { .. }));
}

#[tokio::test]
async fn live_unix_so_peercred_and_tcp_http_end_to_end() {
    reconops_sinks::ensure_rustls_ring_provider();
    let db = MultiTenantDb::connect(&test_db_url(), 4).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string()[..10].to_string();
    let org = Uuid::now_v7();

    let admin_key = format!("rk_live_admin_{suffix}");
    let (_, _) = seed_org_and_key(
        &db,
        &format!("live_{suffix}"),
        false,
        &CategoryBlockerPolicy::admin_full(org),
        &admin_key,
        500,
        50_000,
    )
    .await;

    let state = AppState::new(
        db.clone(),
        QuotaLeaseManager::new(LeaseChunkSizes::default()),
        MasterKeyRing::new(1, [0x99u8; 32]),
        SigningKey::from_bytes(&[0x33u8; 32]),
    );

    // 1. Start Unix domain socket listener with kernel SO_PEERCRED
    let sock_path = std::env::temp_dir().join(format!("reconops_test_{suffix}.sock"));
    let sock_state = state.clone();
    let sock_path_bg = sock_path.clone();
    let unix_handle = tokio::spawn(async move {
        let _ = serve_unix_socket_with_peercred(&sock_path_bg, sock_state).await;
    });

    // Wait briefly for socket creation
    for _ in 0..20 {
        if sock_path.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    // Call GET /v2/whoami over Unix domain socket and assert VERIFIED_UNIX_PEERCRED + real UID!
    let mut ustream = UnixStream::connect(&sock_path).await.unwrap();
    let raw_req = format!(
        "GET /v2/whoami HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {admin_key}\r\nConnection: close\r\n\r\n"
    );
    ustream.write_all(raw_req.as_bytes()).await.unwrap();
    let mut resp_bytes = Vec::new();
    ustream.read_to_end(&mut resp_bytes).await.unwrap();
    let resp_str = String::from_utf8_lossy(&resp_bytes);
    assert!(resp_str.contains("200 OK"), "unix response: {resp_str}");
    assert!(resp_str.contains("VERIFIED_UNIX_PEERCRED"), "expected kernel SO_PEERCRED trust: {resp_str}");

    // 2. Start TCP HTTP listener on ephemeral port and run ingest -> OLAP SQL -> encrypted script -> checkpoint -> verify
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let tcp_handle = tokio::spawn(async move {
        let _ = serve_tcp_http(listener, state).await;
    });

    let client = reconops_sinks::build_http_client().unwrap();
    let base = format!("http://{addr}");

    // Ingest 3 settlements via HTTP -> binary COPY -> UPSERT (including multi-word CreditCard + ChargebackDebit)
    let mut cb_entry = make_settlement(org, "e2e-3", GatewayId::Payu, "PAYUUTR260003", -5_000, -5_000);
    cb_entry.entry_kind = SettlementEntryKind::ChargebackDebit;
    cb_entry.payment_rail = PaymentRail::CreditCard;

    let ingest_resp = client
        .post(format!("{base}/v2/ingest/settlements"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .json(&serde_json::json!({
            "source_name": "phonepe_daily.csv",
            "entries": [
                make_settlement(org, "e2e-1", GatewayId::Phonepe, "PPEUTR260001", 150_000, 150_000),
                make_settlement(org, "e2e-2", GatewayId::Razorpay, "RZPUTR260002", 200_000, 195_000),
                cb_entry,
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_resp.status(), 200);

    // OLAP SQL query via HTTP -> exact i128 SUM + post_rls_rows_scanned metering
    let olap_resp: serde_json::Value = client
        .post(format!("{base}/v2/olap/sql"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .json(&serde_json::json!({
            "sql": "SELECT SUM(net_minor) AS total_net FROM pg_settlements"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(olap_resp["rows"][0][0], "340000");
    assert_eq!(olap_resp["post_rls_rows_scanned"], 3);

    // Verify canonical SCREAMING_SNAKE_CASE multi-word enum round-tripped cleanly through Postgres -> Polars
    let enum_resp: serde_json::Value = client
        .post(format!("{base}/v2/olap/sql"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .json(&serde_json::json!({
            "sql": "SELECT entry_kind FROM pg_settlements WHERE id = 'e2e-3'"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(enum_resp["rows"][0][0], "CHARGEBACK_DEBIT");

    // Admin saves encrypted Lua script rev 1, then updates same slug to rev 2 and decrypts via GET!
    let script_v1: serde_json::Value = client
        .post(format!("{base}/v2/admin/scripts"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .json(&serde_json::json!({
            "slug": "custom_phonepe_fee",
            "script_kind": "FEE_RULE",
            "source": "function compute_fee(tx, ctx) return { net_minor = tx.gross_minor } end"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(script_v1["script_revision"], 1);

    let updated_src = "function compute_fee(tx, ctx) return { net_minor = tx.gross_minor, rev = 2 } end";
    let script_v2: serde_json::Value = client
        .post(format!("{base}/v2/admin/scripts"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .json(&serde_json::json!({
            "slug": "custom_phonepe_fee",
            "script_kind": "FEE_RULE",
            "source": updated_src
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(script_v2["script_id"], script_v1["script_id"]);
    assert_eq!(script_v2["script_revision"], 2);

    let decrypted_resp = client
        .get(format!("{base}/v2/admin/scripts/custom_phonepe_fee"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .send()
        .await
        .unwrap();
    assert_eq!(decrypted_resp.status(), 200);
    let decrypted_json: serde_json::Value = decrypted_resp.json().await.unwrap();
    assert_eq!(decrypted_json["script_revision"], 2);
    assert_eq!(decrypted_json["source"], updated_src);

    // Admin lists org API keys and 4D quota overview
    let keys_resp = client
        .get(format!("{base}/v2/admin/keys"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .send()
        .await
        .unwrap();
    assert_eq!(keys_resp.status(), 200);
    let keys_json: serde_json::Value = keys_resp.json().await.unwrap();
    let keys_arr = keys_json["keys"].as_array().expect("keys array");
    assert_eq!(keys_arr.len(), 1);
    assert_eq!(keys_arr[0]["requests_limit"], 500);
    assert_eq!(keys_arr[0]["rows_read_limit"], 50_000);

    // Mint Ed25519 Merkle checkpoint & verify entire audit chain
    let ck_resp = client
        .post(format!("{base}/v2/audit/checkpoint"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .send()
        .await
        .unwrap();
    assert_eq!(ck_resp.status(), 200);

    let ver_resp: serde_json::Value = client
        .get(format!("{base}/v2/audit/verify"))
        .header("Authorization", format!("Bearer {admin_key}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ver_resp["chain_valid"], true);
    assert_eq!(ver_resp["verified_checkpoints"], 1);

    unix_handle.abort();
    tcp_handle.abort();
    let _ = std::fs::remove_file(&sock_path);
}
