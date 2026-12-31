//! `reconops-sinks`: ERP Voucher Exporters (Tally Prime XML, Zoho Books CSV, NetSuite CSV),
//! policy-gated dataset & Signed Audit Bundle exports (Parquet, Arrow IPC, CSV, JSONL), and
//! active pure-Rust discrepancy sinks (signed Webhooks, `rskafka`, `async-nats`, Slack, Jira,
//! PagerDuty, and `lettre` SMTP).

pub mod dispatch;
pub mod erp;
pub mod exports;

pub use dispatch::{
    DispatchError, SignedWebhookDelivery, SmtpConfig, build_http_client, build_jira_issue_payload,
    build_pagerduty_payload, build_signed_webhook, build_slack_payload,
    ensure_rustls_ring_provider, send_jira_issue, send_pagerduty_event, send_signed_webhook,
    send_slack_alert, send_smtp_alert,
};
#[cfg(feature = "brokers")]
pub use dispatch::{publish_kafka_exception, publish_nats_exception};
pub use erp::{
    csv_escape, render_netsuite_csv, render_tally_prime_xml, render_zoho_books_csv, xml_escape,
};
pub use exports::{
    ExportError, ExportFormat, SignedAuditBundle, export_settlements_bytes,
    export_settlements_to_disk,
};

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{NaiveDate, Utc};
    use reconops_core::{
        BatchAccountingContext, CategoryBlockerPolicy, DisputeTrack, ExceptionType, ExposureSide,
        GatewayId, GatewaySettlement, GlMappingConfig, MoneyI128, PaymentRail, ReconException,
        RefundTrack, SettlementEntryKind, Severity, build_gateway_journal_voucher,
    };
    use std::collections::BTreeMap;
    use uuid::Uuid;

    #[test]
    fn erp_exporters_and_policy_gated_disk_export_and_signed_webhook() {
        let org = Uuid::now_v7();
        let d = NaiveDate::from_ymd_opt(2026, 6, 15).unwrap();
        let entry = GatewaySettlement {
            id: "pg-ppe-1".into(),
            org_id: org,
            gateway: GatewayId::Phonepe,
            order_id: Some("ORD-1".into()),
            pg_payment_id: Some("T1".into()),
            pg_settlement_id: None,
            rrn: None,
            utr_number: Some("PPEUTR001".into()),
            entry_kind: SettlementEntryKind::Payment,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            gross_amount: MoneyI128::inr(100_000),
            fee_amount: MoneyI128::inr(2_000),
            tax_amount: MoneyI128::inr(360),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(97_640),
            fx_leg: None,
            settled_date: d,
            settled_at: None,
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        };

        let voucher = build_gateway_journal_voucher(
            org,
            &GatewayId::Phonepe,
            d,
            std::slice::from_ref(&entry),
            &GlMappingConfig::default(),
            &BatchAccountingContext::default(),
        )
        .unwrap();

        let tally = render_tally_prime_xml(&voucher, "Acme Payments Pvt Ltd");
        assert!(tally.contains("<VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>"));
        assert!(tally.contains("PhonePe"));

        let zoho = render_zoho_books_csv(&voucher);
        assert!(zoho.contains("RECON-PHONEPE-20260615"));

        let netsuite = render_netsuite_csv(&voucher, "India HQ");
        assert!(netsuite.contains("India HQ"));

        // Engineer default policy blocks raw disk export!
        let eng_policy = CategoryBlockerPolicy::payments_engineer_default(org);
        let err = export_settlements_to_disk(
            &eng_policy,
            d,
            &[entry],
            ExportFormat::Csv,
            std::path::Path::new("/tmp/should_never_be_written.csv"),
        )
        .unwrap_err();
        assert!(matches!(err, ExportError::DiskExportBlockedByPolicy { .. }));

        // Signed webhook + Slack/Jira/PagerDuty payloads build cleanly
        let ex = ReconException {
            id: Uuid::now_v7(),
            org_id: org,
            exception_type: ExceptionType::MissingInBank,
            severity: Severity::P0Critical,
            exposure_side: ExposureSide::ReceivableAtRisk,
            gateway: Some(GatewayId::Phonepe),
            order_id: Some("ORD-1".into()),
            pg_payment_id: None,
            utr_number: Some("PPEUTR001".into()),
            expected_amount: MoneyI128::inr(97_640),
            actual_amount: MoneyI128::inr(0),
            variance_amount: MoneyI128::inr(97_640),
            summary: "Missing bank credit".into(),
            details: BTreeMap::new(),
            detected_at: Utc::now(),
        };
        let wh = build_signed_webhook(b"whsec_test", "reconops.exception.detected", &ex).unwrap();
        assert!(wh.signature_header.starts_with("sha256="));
        assert!(build_slack_payload(&ex)["blocks"].is_array());
        assert_eq!(build_jira_issue_payload("FIN", &ex)["fields"]["project"]["key"], "FIN");
        assert_eq!(build_pagerduty_payload("rk", &ex)["payload"]["severity"], "critical");
    }
}
