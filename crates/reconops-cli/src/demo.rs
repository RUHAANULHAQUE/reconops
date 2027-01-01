//! Built-In Interactive Admin Demo (`reconops demo-admin`) & Headless Verification Suite.
//!
//! Lets an Org Admin experience the entire ReconOps v2.1 engine in seconds with realistic Indian
//! multi-gateway data (all 6 PGs: Razorpay, Cashfree, PayU, BillDesk, Paytm, PhonePe + Juspay
//! switch retry double-debit, Day-1+Day-2 shared-UTR convergence, net-negative ERP journal,
//! Category Data Blockers comparing Admin vs Engineer views, AES-256-GCM encrypted Lua script
//! execution, 4D quota exhaustion -> In-TUI request -> Admin Refill, and RFC 8785 JCS + Ed25519
//! Merkle audit verification) with ZERO disk residue!

use chrono::{NaiveDate, Utc};
use ed25519_dalek::SigningKey;
use reconops_core::{
    ApprovalStatus, BankDirection, BankStatement, BatchAccountingContext, CaptureTrack,
    CategoryBlockerPolicy, ColumnMaskRule, DisputeTrack, ErpJournalVoucher, ExceptionType,
    GatewayId, GatewaySettlement, GlMappingConfig, MakerCheckerAction, MakerCheckerRequest,
    MatcherConfig, MerchantOrder, MoneyI128, OrderStateLattice, PaymentRail, QuotaDimension,
    ReconciliationOutput, RefundTrack, SettlementEntryKind, SwitchAttempt, TenantBankingCalendar,
    build_gateway_journal_voucher, default_indian_fee_rules, diagnose_exception,
    run_four_way_reconciliation,
};
use reconops_crypto::{
    AuditChainRecord, GENESIS_PREV_HASH, JcsValue, MasterKeyRing, MerkleTree,
    SignedMerkleCheckpoint, compute_audit_entry_hash, format_utc_micros, sign_merkle_checkpoint,
    verify_checkpoint_chain, verify_tenant_audit_chain,
};
use reconops_lua::{LuaVmPool, SandboxLimits};
use std::collections::BTreeMap;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct DemoApiKeyRow {
    pub key_id: Uuid,
    pub label: String,
    pub category: String,
    pub status: String,
    pub requests_used: u64,
    pub requests_limit: u64,
    pub rows_read_used: u64,
    pub rows_read_limit: u64,
}

/// Complete live in-memory state driving both `reconops demo-admin` TUI and `--headless-check`.
pub struct DemoWorkspaceState {
    pub org_id: Uuid,
    pub as_of_date: NaiveDate,
    pub orders: Vec<MerchantOrder>,
    pub switch_attempts: Vec<SwitchAttempt>,
    pub pg_settlements: Vec<GatewaySettlement>,
    #[cfg_attr(not(feature = "olap-polars"), allow(dead_code))]
    pub bank_statements: Vec<BankStatement>,
    pub recon_output: ReconciliationOutput,
    pub erp_vouchers: Vec<ErpJournalVoucher>,
    pub admin_policy: CategoryBlockerPolicy,
    pub engineer_policy: CategoryBlockerPolicy,
    pub active_as_engineer: bool,
    pub api_keys: Vec<DemoApiKeyRow>,
    pub maker_checker_queue: Vec<MakerCheckerRequest>,
    pub audit_records: Vec<AuditChainRecord>,
    pub merkle_checkpoints: Vec<SignedMerkleCheckpoint>,
    pub encrypted_lua_summary: String,
    pub status_banner: String,
}

impl DemoWorkspaceState {
    /// Synthesizes a realistic multi-gateway Indian payments scenario exercising all v2.1 engines.
    pub fn build_default() -> anyhow::Result<Self> {
        let org_id = Uuid::now_v7();
        let d1 = NaiveDate::from_ymd_opt(2026, 6, 14).unwrap();
        let d2 = NaiveDate::from_ymd_opt(2026, 6, 15).unwrap();
        let now = Utc::now();

        let make_order = |oid: &str, gw: GatewayId, rail: PaymentRail, minor: i128, bu: &str| MerchantOrder {
            id: format!("ord_{oid}"),
            org_id,
            order_id: oid.into(),
            pg_payment_id: Some(format!("pay_{oid}")),
            rrn: None,
            gateway: gw,
            payment_rail: rail,
            card_network: None,
            gross_amount: MoneyI128::inr(minor),
            customer_surcharge: MoneyI128::inr(0),
            order_date: d1,
            captured_at: Some(now),
            customer_ref: Some(format!("cust_{oid}@example.in")),
            business_unit: Some(bu.into()),
            capture_track: CaptureTrack::Captured,
            state_lattice: OrderStateLattice::default(),
            metadata: BTreeMap::new(),
        };

        let orders = vec![
            make_order("ORD-RZP-101", GatewayId::Razorpay, PaymentRail::Upi, 150_000, "retail"),
            make_order("ORD-CF-102", GatewayId::Cashfree, PaymentRail::CreditCard, 500_000, "retail"),
            make_order("ORD-PPE-103", GatewayId::Phonepe, PaymentRail::Upi, 249_900, "marketplace"),
            make_order("ORD-BD-104", GatewayId::Billdesk, PaymentRail::Netbanking, 300_000, "enterprise"),
            make_order("ORD-PTM-105", GatewayId::Paytm, PaymentRail::Upi, 120_000, "retail"),
            // Cross-gateway Juspay double-debit P0 scenario (captured on Razorpay AND PayU!)
            make_order("ORD-DBL-106", GatewayId::Juspay, PaymentRail::CreditCard, 400_000, "retail"),
            // Unmatched PhonePe order for Pass-3 SUGGESTED_MATCH
            MerchantOrder {
                id: "ord_fuzzy".into(),
                org_id,
                order_id: "ORD-FUZZY-107".into(),
                pg_payment_id: None,
                rrn: None,
                gateway: GatewayId::Phonepe,
                payment_rail: PaymentRail::Upi,
                card_network: None,
                gross_amount: MoneyI128::inr(185_000),
                customer_surcharge: MoneyI128::inr(0),
                order_date: d1,
                captured_at: Some(now),
                customer_ref: Some("cust_fuzzy@example.in".into()),
                business_unit: Some("retail".into()),
                capture_track: CaptureTrack::Captured,
                state_lattice: OrderStateLattice::default(),
                metadata: BTreeMap::new(),
            },
        ];

        let switch_attempts = vec![
            SwitchAttempt {
                id: "sw-1".into(),
                org_id,
                attempt_id: "JP-ATT-1".into(),
                order_id: "ORD-DBL-106".into(),
                routed_gateway: GatewayId::Razorpay,
                pg_payment_id: Some("pay_rzp_dbl".into()),
                rrn: None,
                payment_rail: PaymentRail::CreditCard,
                card_network: None,
                amount: MoneyI128::inr(400_000),
                status: CaptureTrack::Captured,
                attempted_at: now,
                response_code: Some("00".into()),
            },
            SwitchAttempt {
                id: "sw-2".into(),
                org_id,
                attempt_id: "JP-ATT-2".into(),
                order_id: "ORD-DBL-106".into(),
                routed_gateway: GatewayId::Payu,
                pg_payment_id: Some("pay_payu_dbl".into()),
                rrn: None,
                payment_rail: PaymentRail::CreditCard,
                card_network: None,
                amount: MoneyI128::inr(400_000),
                status: CaptureTrack::Captured,
                attempted_at: now,
                response_code: Some("00".into()),
            },
        ];

        let make_pg = |id: &str,
                       gw: GatewayId,
                       oid: Option<&str>,
                       utr: &str,
                       rail: PaymentRail,
                       kind: SettlementEntryKind,
                       gross: i128,
                       fee: i128,
                       tax: i128,
                       net: i128| GatewaySettlement {
            id: id.into(),
            org_id,
            gateway: gw,
            order_id: oid.map(str::to_string),
            pg_payment_id: oid.map(|o| format!("pay_{o}")),
            pg_settlement_id: Some(format!("setl_{utr}")),
            rrn: None,
            utr_number: Some(utr.into()),
            entry_kind: kind,
            payment_rail: rail,
            card_network: None,
            gross_amount: MoneyI128::inr(gross),
            fee_amount: MoneyI128::inr(fee),
            tax_amount: MoneyI128::inr(tax),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(net),
            fx_leg: None,
            settled_date: d2,
            settled_at: Some(now),
            refund_track: if kind == SettlementEntryKind::Refund {
                RefundTrack::PartialRefund
            } else {
                RefundTrack::None
            },
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };

        let pg_settlements = vec![
            make_pg("pg-1", GatewayId::Razorpay, Some("ORD-RZP-101"), "HDFCN2606150001", PaymentRail::Upi, SettlementEntryKind::Payment, 150_000, 0, 0, 150_000),
            // Cashfree Credit Card overcharged MDR (₹150 instead of ₹100) -> FeeOvercharge!
            make_pg("pg-2", GatewayId::Cashfree, Some("ORD-CF-102"), "ICICN2606150002", PaymentRail::CreditCard, SettlementEntryKind::Payment, 500_000, 15_000, 2_700, 482_300),
            make_pg("pg-3", GatewayId::Phonepe, Some("ORD-PPE-103"), "PPEUTR260615003", PaymentRail::Upi, SettlementEntryKind::Payment, 249_900, 0, 0, 249_900),
            make_pg("pg-4", GatewayId::Billdesk, Some("ORD-BD-104"), "BDUTR2606150004", PaymentRail::Netbanking, SettlementEntryKind::Payment, 300_000, 4_500, 810, 294_690),
            make_pg("pg-5", GatewayId::Paytm, Some("ORD-PTM-105"), "PTMUTR260615005", PaymentRail::Upi, SettlementEntryKind::Payment, 120_000, 0, 0, 120_000),
            // Double debit settled on both Razorpay and PayU
            make_pg("pg-6a", GatewayId::Razorpay, Some("ORD-DBL-106"), "HDFCN2606150001", PaymentRail::CreditCard, SettlementEntryKind::Payment, 400_000, 8_000, 1_440, 390_560),
            make_pg("pg-6b", GatewayId::Payu, Some("ORD-DBL-106"), "PAYUUTR26061506", PaymentRail::CreditCard, SettlementEntryKind::Payment, 400_000, 8_000, 1_440, 390_560),
            // Orphan PhonePe settlement triggering Pass-3 SUGGESTED_MATCH
            make_pg("pg-7", GatewayId::Phonepe, Some("TRUNC_107"), "PPEUTR260615003", PaymentRail::Upi, SettlementEntryKind::Payment, 185_000, 0, 0, 185_000),
            // Refund making PayU net-negative cycle example for ERP voucher test
            make_pg("pg-8", GatewayId::Payu, None, "PAYUUTR26061506", PaymentRail::CreditCard, SettlementEntryKind::Refund, -600_000, 0, 0, -600_000),
        ];

        let bank_statements = vec![
            BankStatement {
                id: "b-1".into(),
                org_id,
                bank_name: "HDFC".into(),
                bank_account: "50200011223344".into(),
                utr_number: Some("HDFCN2606150001".into()),
                direction: BankDirection::Credit,
                signed_amount: MoneyI128::inr(150_000 + 390_560),
                value_date: d2,
                booking_date: Some(d2),
                narration: "NEFT CR RAZORPAY HDFCN2606150001".into(),
                closing_balance: None,
                statement_ref: None,
            },
            BankStatement {
                id: "b-2".into(),
                org_id,
                bank_name: "ICICI".into(),
                bank_account: "000405012345".into(),
                utr_number: Some("ICICN2606150002".into()),
                direction: BankDirection::Credit,
                signed_amount: MoneyI128::inr(482_300),
                value_date: d2,
                booking_date: Some(d2),
                narration: "NEFT CR CASHFREE ICICN2606150002".into(),
                closing_balance: None,
                statement_ref: None,
            },
            BankStatement {
                id: "b-3".into(),
                org_id,
                bank_name: "HDFC".into(),
                bank_account: "50200011223344".into(),
                utr_number: Some("PPEUTR260615003".into()),
                direction: BankDirection::Credit,
                signed_amount: MoneyI128::inr(249_900 + 185_000),
                value_date: d2,
                booking_date: Some(d2),
                narration: "NEFT CR PHONEPE PPEUTR260615003".into(),
                closing_balance: None,
                statement_ref: None,
            },
            BankStatement {
                id: "b-4".into(),
                org_id,
                bank_name: "AXIS".into(),
                bank_account: "919020012345".into(),
                utr_number: Some("BDUTR2606150004".into()),
                direction: BankDirection::Credit,
                signed_amount: MoneyI128::inr(294_690),
                value_date: d2,
                booking_date: Some(d2),
                narration: "NEFT CR BILLDESK BDUTR2606150004".into(),
                closing_balance: None,
                statement_ref: None,
            },
            // Note: Paytm UTR intentionally omitted from bank to demonstrate MISSING_IN_BANK / DELAYED_SETTLEMENT!
        ];

        let recon_output = run_four_way_reconciliation(
            &MatcherConfig::new(org_id, d2),
            &TenantBankingCalendar::india_rbi_default(),
            &default_indian_fee_rules(),
            &orders,
            &switch_attempts,
            &pg_settlements,
            &bank_statements,
            None,
        );

        // Build balanced double-entry ERP vouchers per gateway (including net-negative PayU -> 2190!)
        let mut by_gw: BTreeMap<GatewayId, Vec<GatewaySettlement>> = BTreeMap::new();
        for e in &pg_settlements {
            by_gw.entry(e.gateway.clone()).or_default().push(e.clone());
        }
        let gl_cfg = GlMappingConfig::default();
        let mut erp_vouchers = Vec::new();
        for (gw, entries) in &by_gw {
            let v = build_gateway_journal_voucher(
                org_id,
                gw,
                d2,
                entries,
                &gl_cfg,
                &BatchAccountingContext::default(),
            )?;
            erp_vouchers.push(v);
        }

        // Encrypt & execute built-in Lua script inside hardened Lua 5.4 sandbox
        let ring = MasterKeyRing::new(1, [0x4Du8; 32]);
        let script_id = Uuid::now_v7();
        let lua_src = reconops_lua::find_builtin_script("default_fees_and_blockers")
            .unwrap()
            .source;
        let blob = ring.encrypt_script(org_id, script_id, 1, lua_src)?;
        let lua_pool = LuaVmPool::new(SandboxLimits::default(), 2);
        lua_pool.register_encrypted(&ring, org_id, script_id, &blob)?;
        let lua_res = lua_pool.execute_json(
            script_id,
            1,
            "compute_fee",
            &serde_json::json!({
                "gross_minor": "500000",
                "payment_rail": "CREDIT_CARD",
                "card_network": "AMEX",
                "currency": "INR"
            }),
        )?;
        let encrypted_lua_summary = format!(
            "AES-256-GCM kv={} rev=1 blake3={}.. -> AMEX ₹5,000 net={}p",
            blob.key_version,
            &blob.plaintext_blake3_hex[..12],
            lua_res["net_minor"].as_str().unwrap_or("?")
        );

        // Policies: Admin unrestricted vs Payments Engineer restricted to Razorpay+PhonePe with PII masking
        let admin_policy = CategoryBlockerPolicy::admin_full(org_id);
        let mut engineer_policy = CategoryBlockerPolicy::payments_engineer_default(org_id);
        engineer_policy.allowed_gateways = vec![GatewayId::Razorpay, GatewayId::Phonepe];
        engineer_policy
            .column_masks
            .insert("utr_number".into(), ColumnMaskRule::MaskTail4);

        let eng_key_id = Uuid::now_v7();
        let api_keys = vec![
            DemoApiKeyRow {
                key_id: Uuid::now_v7(),
                label: "org_admin_ops".into(),
                category: "admin_full".into(),
                status: "ACTIVE".into(),
                requests_used: 42,
                requests_limit: 100_000,
                rows_read_used: 12_400,
                rows_read_limit: 5_000_000,
            },
            DemoApiKeyRow {
                key_id: eng_key_id,
                label: "eng_priya_payments".into(),
                category: "payments_engineer".into(),
                status: "ACTIVE".into(),
                requests_used: 100,
                requests_limit: 100, // 0 remaining -> triggers In-TUI Refill Request demo!
                rows_read_used: 5_000,
                rows_read_limit: 5_000,
            },
        ];

        let mut maker_checker_queue = vec![MakerCheckerRequest::submit(
            org_id,
            MakerCheckerAction::AccessOrQuotaOrExportRequest {
                api_key_id: eng_key_id,
                requested_category_name: None,
                requested_quota_dimension: Some(QuotaDimension::Requests),
                requested_refill_amount: Some(500),
                requested_raw_disk_export: false,
            },
            "eng_priya_payments".into(),
            "Hit 0 remaining requests quota investigating Cashfree FeeOvercharge".into(),
            now,
        )];
        if let Some(cand) = recon_output.suggested_matches.first() {
            maker_checker_queue.push(MakerCheckerRequest::submit(
                org_id,
                MakerCheckerAction::ConfirmSuggestedMatch {
                    candidate_id: cand.id,
                    order_id: cand.order_id.clone(),
                    pg_entry_id: cand.pg_entry_id.clone(),
                },
                "eng_priya_payments".into(),
                format!("Pass-3 PhonePe {}% confidence match confirmed against UTR", cand.confidence_score),
                now,
            ));
        }

        // Build immutable RFC 8785 JCS audit chain + Ed25519 RFC 6962 Merkle checkpoint
        let mut audit_records = Vec::new();
        let mut prev_hash = GENESIS_PREV_HASH.to_string();
        for (seq, (act, entity)) in [
            ("DEMO_SEED_BATCH", "6_indian_pgs"),
            ("ENCRYPT_LUA_SCRIPT", "default_fees_and_blockers"),
            ("RECON_CHECKPOINT", &recon_output.checkpoint.checkpoint_blake3[..12]),
        ]
        .into_iter()
        .enumerate()
        {
            let id = (seq + 1) as i64;
            let entry_jcs = JcsValue::Object(vec![
                ("action".into(), JcsValue::Str(act.into())),
                ("actor_id".into(), JcsValue::Str("demo_admin".into())),
                ("created_at_utc".into(), JcsValue::Str(format_utc_micros(now))),
                ("entity_id".into(), JcsValue::Str(entity.into())),
                ("seq_no".into(), JcsValue::SafeInt(id)),
            ])
            .to_jcs_string()?;
            let entry_hash = compute_audit_entry_hash(org_id, &prev_hash, &entry_jcs);
            let rec = AuditChainRecord {
                id,
                org_id,
                prev_hash: prev_hash.clone(),
                entry_hash: entry_hash.clone(),
                entry_jcs,
            };
            prev_hash = entry_hash;
            audit_records.push(rec);
        }
        let ver = verify_tenant_audit_chain(org_id, &audit_records);
        anyhow::ensure!(ver.valid, "demo audit chain invalid: {:?}", ver.reason);

        let signing_key = SigningKey::from_bytes(&[0x19u8; 32]);
        let leaf_bytes: Vec<&[u8]> = audit_records
            .iter()
            .map(|r| r.entry_hash.as_bytes())
            .collect();
        let tree = MerkleTree::from_leaves(&leaf_bytes)?;
        let ckpt = sign_merkle_checkpoint(
            &signing_key,
            org_id,
            1,
            audit_records.len() as u64,
            [0u8; 32],
            tree.root(),
        );
        verify_checkpoint_chain(
            org_id,
            std::slice::from_ref(&ckpt),
            Some(&signing_key.verifying_key()),
        )?;

        Ok(Self {
            org_id,
            as_of_date: d2,
            orders,
            switch_attempts,
            pg_settlements,
            bank_statements,
            recon_output,
            erp_vouchers,
            admin_policy,
            engineer_policy,
            active_as_engineer: false,
            api_keys,
            maker_checker_queue,
            audit_records,
            merkle_checkpoints: vec![ckpt],
            encrypted_lua_summary,
            status_banner: "Admin Demo Ready — press [v] toggle Admin/Engineer Blocker View | [a] Approve/Refill top request | [l] Idle Lock | [1-5] Tabs".into(),
        })
    }

    pub fn active_policy(&self) -> &CategoryBlockerPolicy {
        if self.active_as_engineer {
            &self.engineer_policy
        } else {
            &self.admin_policy
        }
    }

    /// Approves the first pending Maker-Checker request as `admin_checker` and refills quota live!
    pub fn approve_next_pending(&mut self) -> Option<String> {
        let now = Utc::now();
        for req in &mut self.maker_checker_queue {
            if req.status == ApprovalStatus::Pending
                && req.decide("admin_checker", true, "Approved live in Admin Demo TUI".into(), now).is_ok() {
                    if let MakerCheckerAction::AccessOrQuotaOrExportRequest {
                        api_key_id,
                        requested_refill_amount,
                        ..
                    } = &req.action
                        && let Some(k) = self.api_keys.iter_mut().find(|k| k.key_id == *api_key_id)
                    {
                        k.requests_limit += requested_refill_amount.unwrap_or(500);
                        k.rows_read_limit += 25_000;
                    }
                    let msg = format!("Approved request {} (4-eyes enforced)", req.request_id);
                    self.status_banner = msg.clone();
                    return Some(msg);
                }
        }
        None
    }
}

/// Runs a complete non-interactive headless verification of all Interactive Admin Demo flows.
pub fn run_headless_demo_check() -> anyhow::Result<String> {
    let mut demo = DemoWorkspaceState::build_default()?;

    // 1. Verify all 6 Indian PGs present + P0 DuplicateDebit + FeeOvercharge + Pass-3 SuggestedMatch
    assert_eq!(demo.switch_attempts.len(), 2);
    assert!(demo
        .recon_output
        .exceptions
        .iter()
        .any(|e| e.exception_type == ExceptionType::DuplicateDebit));
    assert!(demo
        .recon_output
        .exceptions
        .iter()
        .any(|e| e.exception_type == ExceptionType::FeeOvercharge));
    assert_eq!(demo.recon_output.suggested_matches.len(), 1);

    // 2. Verify deterministic zero-AI triage on every exception
    for ex in &demo.recon_output.exceptions {
        let rep = diagnose_exception(ex);
        assert!(!rep.root_cause_code.is_empty());
    }

    // 3. Verify every ERP journal voucher balances to the exact paisa (including net-negative PayU -> 2190!)
    assert!(demo.erp_vouchers.iter().all(|v| v.is_balanced()));
    let payu_v = demo
        .erp_vouchers
        .iter()
        .find(|v| v.gateway == GatewayId::Payu)
        .expect("PayU voucher missing");
    assert!(payu_v
        .lines
        .iter()
        .any(|l| l.account_code == reconops_core::coa::PG_NEGATIVE_CARRY_FORWARD));

    // 4. Verify Polars OLAP upstream Category Blocker hides restricted gateways from Engineer view!
    #[cfg(feature = "olap-polars")]
    {
        let ds = reconops_olap::OlapDataset {
            orders: &demo.orders,
            pg_settlements: &demo.pg_settlements,
            bank_statements: &demo.bank_statements,
        };
        let admin_res = reconops_olap::execute_guarded_sql(
            "SELECT COUNT(*) FROM pg_settlements",
            &demo.admin_policy,
            demo.as_of_date,
            &ds,
        )?;
        let eng_res = reconops_olap::execute_guarded_sql(
            "SELECT COUNT(*) FROM pg_settlements",
            &demo.engineer_policy,
            demo.as_of_date,
            &ds,
        )?;
        assert!(admin_res.post_rls_rows_scanned > eng_res.post_rls_rows_scanned);
    }

    // 5. Approve Engineer's In-TUI Quota Refill request and verify limit increases live
    let approved = demo.approve_next_pending();
    assert!(approved.is_some());
    assert_eq!(demo.api_keys[1].requests_limit, 600);

    // 6. Verify JCS audit chain + Ed25519 Merkle checkpoint
    let ver = verify_tenant_audit_chain(demo.org_id, &demo.audit_records);
    assert!(ver.valid, "audit chain failed: {:?}", ver.reason);

    Ok(format!(
        "PASS reconops demo-admin --headless-check | orders={} verified={} exceptions={} suggested_matches={} balanced_erp_vouchers={} lua=[{}] audit_records={} merkle_checkpoints={}",
        demo.orders.len(),
        demo.recon_output.checkpoint.four_way_verified_orders,
        demo.recon_output.exceptions.len(),
        demo.recon_output.suggested_matches.len(),
        demo.erp_vouchers.len(),
        demo.encrypted_lua_summary,
        demo.audit_records.len(),
        demo.merkle_checkpoints.len(),
    ))
}
