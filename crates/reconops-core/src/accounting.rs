//! Double-Entry ERP General Ledger Journal Engine (RFC v2.1 §6.3).
//!
//! Fixes v1's negative-adjustment double-entry bug and guarantees:
//! - Exact `SUM(debits) == SUM(credits)` invariant in `i128` minor units.
//! - Net-negative settlement cycles: Credit `1010` Bank A/c when bank-confirmed NACH/clawback
//!   debit exists, OR Credit `2190` Gateway Negative-Balance Carry-Forward when carried forward.
//! - Realized FX Gain (`4810` Credit) / Loss (`5810` Debit) on cross-border settlements.
//! - Customer Convenience Fee / Surcharge Pass-Through (`4050` Credit).
//! - GSTIN 2-digit state-code check: intra-state exact 50/50 CGST (`1311`) + SGST (`1312`) via
//!   `split_half()`, inter-state IGST (`1310`).
//! - Hard cap on `5990` rounding tolerance (`abs(rounding) <= N_entries * tolerance_minor_units`);
//!   fails closed with `AccountingError::UnbalancedJournal` if exceeded.

use crate::money::{CurrencyCode, MoneyI128};
use crate::types::{GatewayId, GatewaySettlement, SettlementEntryKind};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum AccountingError {
    #[error("unbalanced journal for gateway {gateway}: residual {residual_minor} exceeds cap {max_tolerance_minor} across {entry_count} entries")]
    UnbalancedJournal {
        gateway: String,
        residual_minor: i128,
        max_tolerance_minor: i128,
        entry_count: usize,
    },
    #[error("voucher {voucher_id} already posted to ERP at {posted_at}; duplicate posting rejected")]
    AlreadyPostedToErp {
        voucher_id: Uuid,
        posted_at: DateTime<Utc>,
    },
    #[error("currency mismatch inside gateway batch {gateway}: expected {expected}, found {found}")]
    MixedCurrencyBatch {
        gateway: String,
        expected: CurrencyCode,
        found: CurrencyCode,
    },
}

/// Standard Indian / Enterprise Chart of Accounts codes.
pub mod coa {
    pub const BANK_ACCOUNT: &str = "1010";
    pub const PG_CLEARING_RECEIVABLE: &str = "1191";
    pub const RESERVE_ASSET_RECEIVABLE: &str = "1195";
    pub const TDS_194O_RECEIVABLE: &str = "1210";
    pub const INPUT_IGST: &str = "1310";
    pub const INPUT_CGST: &str = "1311";
    pub const INPUT_SGST: &str = "1312";
    pub const PG_NEGATIVE_CARRY_FORWARD: &str = "2190";
    pub const CONVENIENCE_FEE_PASSTHROUGH: &str = "4050";
    pub const REALIZED_FX_GAIN: &str = "4810";
    pub const PG_MDR_EXPENSE: &str = "5210";
    pub const REFUND_CHARGEBACK_CONTRA: &str = "5250";
    pub const REALIZED_FX_LOSS: &str = "5810";
    pub const ROUNDING_TOLERANCE: &str = "5990";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlMappingConfig {
    pub merchant_gstin: Option<String>,
    /// Per-gateway supplier GSTIN (used to determine intra-state CGST+SGST vs inter-state IGST).
    pub gateway_gstins: BTreeMap<String, String>,
    /// Max rounding tolerance per entry in minor units (default `1` paisa per entry).
    pub tolerance_per_entry_minor: i128,
}

impl Default for GlMappingConfig {
    fn default() -> Self {
        let mut gateway_gstins = BTreeMap::new();
        // Default Karnataka (29) for Razorpay / Cashfree / PhonePe; Maharashtra (27) for BillDesk;
        // Haryana (06) for PayU; UP (09) for Paytm. All overridable by tenant Admin.
        gateway_gstins.insert("razorpay".into(), "29AAHCR4375C1Z1".into());
        gateway_gstins.insert("cashfree".into(), "29AAFCC1234D1Z5".into());
        gateway_gstins.insert("phonepe".into(), "29AAGCP9876E1Z2".into());
        gateway_gstins.insert("billdesk".into(), "27AABCI1234F1Z8".into());
        gateway_gstins.insert("payu".into(), "06AAECP5678G1Z3".into());
        gateway_gstins.insert("paytm".into(), "09AAACO1234H1Z9".into());
        Self {
            merchant_gstin: Some("29AABCM9999K1Z4".into()),
            gateway_gstins,
            tolerance_per_entry_minor: 1,
        }
    }
}

impl GlMappingConfig {
    /// Returns true if merchant and gateway share the same 2-digit Indian GSTIN state code
    /// (requiring exact 50/50 CGST + SGST instead of IGST).
    pub fn is_intra_state(&self, gateway: &GatewayId) -> bool {
        let Some(m) = self.merchant_gstin.as_deref() else {
            return false;
        };
        let Some(g) = self.gateway_gstins.get(gateway.canonical_name()) else {
            return false;
        };
        m.len() >= 2 && g.len() >= 2 && m[..2] == g[..2]
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalLine {
    pub account_code: String,
    pub account_name: String,
    pub debit_minor: i128,
    pub credit_minor: i128,
    pub narration: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErpJournalVoucher {
    pub voucher_id: Uuid,
    pub org_id: Uuid,
    pub gateway: GatewayId,
    pub voucher_date: NaiveDate,
    pub currency: CurrencyCode,
    pub entry_count: usize,
    pub lines: Vec<JournalLine>,
    pub total_debit_minor: i128,
    pub total_credit_minor: i128,
    /// Idempotency lock: once posted to Tally/Zoho/NetSuite, timestamp prevents double-posting.
    pub erp_posted_at: Option<DateTime<Utc>>,
}

impl ErpJournalVoucher {
    pub fn is_balanced(&self) -> bool {
        self.total_debit_minor == self.total_credit_minor
    }

    pub fn mark_posted(&mut self, at: DateTime<Utc>) -> Result<(), AccountingError> {
        if let Some(prev) = self.erp_posted_at {
            return Err(AccountingError::AlreadyPostedToErp {
                voucher_id: self.voucher_id,
                posted_at: prev,
            });
        }
        self.erp_posted_at = Some(at);
        Ok(())
    }
}

/// Optional per-entry supplemental accounting context (OMS customer surcharge, bank confirmation of
/// net-negative debit clawback).
#[derive(Debug, Clone, Default)]
pub struct BatchAccountingContext {
    /// Total customer convenience surcharge passed through by the gateway for this batch.
    pub customer_surcharge_passthrough_minor: i128,
    /// True if a net-negative cycle was confirmed as a bank statement debit (NACH/clawback);
    /// false if carried forward in gateway negative-balance payable (`2190`).
    pub negative_cycle_bank_debit_confirmed: bool,
}

/// Builds a strictly balanced double-entry ERP Journal Voucher for a single gateway settlement batch.
pub fn build_gateway_journal_voucher(
    org_id: Uuid,
    gateway: &GatewayId,
    voucher_date: NaiveDate,
    entries: &[GatewaySettlement],
    mapping: &GlMappingConfig,
    ctx: &BatchAccountingContext,
) -> Result<ErpJournalVoucher, AccountingError> {
    let currency = entries
        .first()
        .map(|e| e.net_amount.currency)
        .unwrap_or(CurrencyCode::INR);

    for e in entries {
        if e.net_amount.currency != currency {
            return Err(AccountingError::MixedCurrencyBatch {
                gateway: gateway.canonical_name().to_string(),
                expected: currency,
                found: e.net_amount.currency,
            });
        }
    }

    let mut total_net_bank = 0i128;
    let mut total_payment_gross = 0i128;
    let mut total_refund_cb_abs = 0i128;
    let mut total_reserve_hold_net = 0i128; // positive = net reserve held, negative = net released
    let mut total_fee = 0i128;
    let mut total_gst = 0i128;
    let mut total_tds = 0i128;
    let mut total_realized_fx_delta = 0i128; // positive = gain (Credit 4810), negative = loss (Debit 5810)

    for e in entries {
        total_net_bank = total_net_bank.saturating_add(e.net_amount.minor);
        total_fee = total_fee.saturating_add(e.fee_amount.minor);
        total_gst = total_gst.saturating_add(e.tax_amount.minor);
        total_tds = total_tds.saturating_add(e.tds_amount.minor);

        match e.entry_kind {
            SettlementEntryKind::Payment | SettlementEntryKind::ChargebackReversal => {
                total_payment_gross = total_payment_gross.saturating_add(e.gross_amount.minor);
            }
            SettlementEntryKind::Refund
            | SettlementEntryKind::ChargebackDebit
            | SettlementEntryKind::Adjustment
            | SettlementEntryKind::FeeDebit => {
                // Refunds / chargebacks / negative adjustments reduce net bank posting:
                // Debit Refund/Contra (5250) for negative gross; Credit PG Clearing (1191) if positive adjustment
                if e.gross_amount.minor < 0 {
                    total_refund_cb_abs = total_refund_cb_abs.saturating_add(e.gross_amount.minor.abs());
                } else {
                    total_payment_gross = total_payment_gross.saturating_add(e.gross_amount.minor);
                }
            }
            SettlementEntryKind::ReserveHold => {
                total_reserve_hold_net =
                    total_reserve_hold_net.saturating_add(e.gross_amount.minor.abs());
            }
            SettlementEntryKind::ReserveRelease => {
                total_reserve_hold_net =
                    total_reserve_hold_net.saturating_sub(e.gross_amount.minor.abs());
            }
            SettlementEntryKind::Payout => {
                if e.gross_amount.minor < 0 {
                    total_refund_cb_abs = total_refund_cb_abs.saturating_add(e.gross_amount.minor.abs());
                } else {
                    total_payment_gross = total_payment_gross.saturating_add(e.gross_amount.minor);
                }
            }
        }

        if let Some(fx) = &e.fx_leg
            && let Ok(delta) = fx.realized_fx_delta()
                && delta.currency == currency {
                    total_realized_fx_delta = total_realized_fx_delta.saturating_add(delta.minor);
                }
    }

    let mut lines: Vec<JournalLine> = Vec::new();
    let gw_label = gateway.display_name();

    // 1. Bank A/c (1010) or Gateway Negative-Balance Carry-Forward (2190)
    if total_net_bank > 0 {
        lines.push(JournalLine {
            account_code: coa::BANK_ACCOUNT.into(),
            account_name: "Bank A/c (Settlement Credit)".into(),
            debit_minor: total_net_bank,
            credit_minor: 0,
            narration: format!("{gw_label} net settlement credit"),
        });
    } else if total_net_bank < 0 {
        let abs_neg = total_net_bank.abs();
        if ctx.negative_cycle_bank_debit_confirmed {
            lines.push(JournalLine {
                account_code: coa::BANK_ACCOUNT.into(),
                account_name: "Bank A/c (NACH/Clawback Debit)".into(),
                debit_minor: 0,
                credit_minor: abs_neg,
                narration: format!("{gw_label} net-negative bank debit clawback"),
            });
        } else {
            lines.push(JournalLine {
                account_code: coa::PG_NEGATIVE_CARRY_FORWARD.into(),
                account_name: format!("{gw_label} Negative-Balance Carry-Forward"),
                debit_minor: 0,
                credit_minor: abs_neg,
                narration: format!("{gw_label} net-negative settlement carried forward against future payouts"),
            });
        }
    }

    // 2. PG MDR Expense (5210): positive = Debit expense, negative = Credit fee reversal
    push_signed_debit_line(
        &mut lines,
        coa::PG_MDR_EXPENSE,
        &format!("{gw_label} MDR / Processing Fee"),
        total_fee,
        &format!("{gw_label} net MDR"),
    );

    // 3. Input GST (intra-state exact 50/50 CGST + SGST via split_half; inter-state IGST)
    if total_gst != 0 {
        if mapping.is_intra_state(gateway) {
            let (cgst, sgst) = MoneyI128::new(total_gst, currency).split_half();
            push_signed_debit_line(
                &mut lines,
                coa::INPUT_CGST,
                "Input CGST on PG Fees",
                cgst.minor,
                &format!("{gw_label} intra-state CGST (50%)"),
            );
            push_signed_debit_line(
                &mut lines,
                coa::INPUT_SGST,
                "Input SGST on PG Fees",
                sgst.minor,
                &format!("{gw_label} intra-state SGST (50%)"),
            );
        } else {
            push_signed_debit_line(
                &mut lines,
                coa::INPUT_IGST,
                "Input IGST on PG Fees",
                total_gst,
                &format!("{gw_label} inter-state IGST"),
            );
        }
    }

    // 4. TDS 194-O / TCS Sec 52 Receivable (1210)
    push_signed_debit_line(
        &mut lines,
        coa::TDS_194O_RECEIVABLE,
        "TDS 194-O / TCS Sec 52 Receivable",
        total_tds,
        &format!("{gw_label} statutory tax withholding"),
    );

    // 5. Rolling Reserve Asset (1195)
    push_signed_debit_line(
        &mut lines,
        coa::RESERVE_ASSET_RECEIVABLE,
        &format!("{gw_label} Rolling Reserve Receivable"),
        total_reserve_hold_net,
        &format!("{gw_label} net rolling reserve movement"),
    );

    // 6. Refunds & Chargebacks Contra (5250)
    if total_refund_cb_abs > 0 {
        lines.push(JournalLine {
            account_code: coa::REFUND_CHARGEBACK_CONTRA.into(),
            account_name: "Refunds, Chargebacks & Clawbacks".into(),
            debit_minor: total_refund_cb_abs,
            credit_minor: 0,
            narration: format!("{gw_label} refunds / chargebacks / adjustments"),
        });
    }

    // 7. Credit OMS Receivable Clearing (1191) and optional Customer Surcharge Pass-Through (4050)
    // Note: For cross-border FX, OMS clearing is credited at auth-accrued functional amount
    // (`settled_gross - realized_fx_delta`), and `realized_fx_delta` lands in 4810/5810.
    let surcharge = ctx.customer_surcharge_passthrough_minor.max(0);
    let clearing_credit = total_payment_gross
        .saturating_sub(surcharge)
        .saturating_sub(total_realized_fx_delta);
    push_signed_credit_line(
        &mut lines,
        coa::PG_CLEARING_RECEIVABLE,
        &format!("{gw_label} Payment Clearing Receivable"),
        clearing_credit,
        &format!("{gw_label} OMS order receivable cleared"),
    );

    if surcharge > 0 {
        lines.push(JournalLine {
            account_code: coa::CONVENIENCE_FEE_PASSTHROUGH.into(),
            account_name: "Convenience Fee / Surcharge Pass-Through".into(),
            debit_minor: 0,
            credit_minor: surcharge,
            narration: format!("{gw_label} customer-borne convenience fee collected"),
        });
    }

    // 8. Realized FX Gain (4810 Credit) / Loss (5810 Debit)
    if total_realized_fx_delta > 0 {
        lines.push(JournalLine {
            account_code: coa::REALIZED_FX_GAIN.into(),
            account_name: "Realized FX Gain on Settlements".into(),
            debit_minor: 0,
            credit_minor: total_realized_fx_delta,
            narration: format!("{gw_label} favorable FX settlement delta"),
        });
    } else if total_realized_fx_delta < 0 {
        lines.push(JournalLine {
            account_code: coa::REALIZED_FX_LOSS.into(),
            account_name: "Realized FX Loss on Settlements".into(),
            debit_minor: total_realized_fx_delta.abs(),
            credit_minor: 0,
            narration: format!("{gw_label} unfavorable FX settlement delta"),
        });
    }

    // 9. Verify residual and enforce hard-capped 5990 rounding tolerance guard
    let mut sum_dr: i128 = lines.iter().map(|l| l.debit_minor).sum();
    let mut sum_cr: i128 = lines.iter().map(|l| l.credit_minor).sum();
    let residual = sum_dr - sum_cr;

    if residual != 0 {
        let max_tol = mapping
            .tolerance_per_entry_minor
            .saturating_mul(entries.len().max(1) as i128);
        if residual.abs() > max_tol {
            return Err(AccountingError::UnbalancedJournal {
                gateway: gateway.canonical_name().to_string(),
                residual_minor: residual,
                max_tolerance_minor: max_tol,
                entry_count: entries.len(),
            });
        }
        // Absorb within-cap rounding into 5990
        if residual > 0 {
            lines.push(JournalLine {
                account_code: coa::ROUNDING_TOLERANCE.into(),
                account_name: "Rounding Tolerance Adjustment".into(),
                debit_minor: 0,
                credit_minor: residual,
                narration: format!("{gw_label} within-cap rounding adjustment"),
            });
            sum_cr += residual;
        } else {
            let abs_r = residual.abs();
            lines.push(JournalLine {
                account_code: coa::ROUNDING_TOLERANCE.into(),
                account_name: "Rounding Tolerance Adjustment".into(),
                debit_minor: abs_r,
                credit_minor: 0,
                narration: format!("{gw_label} within-cap rounding adjustment"),
            });
            sum_dr += abs_r;
        }
    }

    Ok(ErpJournalVoucher {
        voucher_id: Uuid::now_v7(),
        org_id,
        gateway: gateway.clone(),
        voucher_date,
        currency,
        entry_count: entries.len(),
        lines,
        total_debit_minor: sum_dr,
        total_credit_minor: sum_cr,
        erp_posted_at: None,
    })
}

fn push_signed_debit_line(
    lines: &mut Vec<JournalLine>,
    code: &str,
    name: &str,
    amount: i128,
    narration: &str,
) {
    if amount > 0 {
        lines.push(JournalLine {
            account_code: code.into(),
            account_name: name.into(),
            debit_minor: amount,
            credit_minor: 0,
            narration: narration.into(),
        });
    } else if amount < 0 {
        lines.push(JournalLine {
            account_code: code.into(),
            account_name: format!("{name} (Reversal)"),
            debit_minor: 0,
            credit_minor: amount.abs(),
            narration: narration.into(),
        });
    }
}

fn push_signed_credit_line(
    lines: &mut Vec<JournalLine>,
    code: &str,
    name: &str,
    amount: i128,
    narration: &str,
) {
    if amount > 0 {
        lines.push(JournalLine {
            account_code: code.into(),
            account_name: name.into(),
            debit_minor: 0,
            credit_minor: amount,
            narration: narration.into(),
        });
    } else if amount < 0 {
        lines.push(JournalLine {
            account_code: code.into(),
            account_name: format!("{name} (Reversal)"),
            debit_minor: amount.abs(),
            credit_minor: 0,
            narration: narration.into(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lattice::{DisputeTrack, RefundTrack};
    use crate::money::FxSettlementLeg;
    use crate::types::PaymentRail;

    fn sample_pg(
        org: Uuid,
        gw: GatewayId,
        kind: SettlementEntryKind,
        gross: i128,
        fee: i128,
        tax: i128,
        net: i128,
    ) -> GatewaySettlement {
        GatewaySettlement {
            id: Uuid::now_v7().to_string(),
            org_id: org,
            gateway: gw,
            order_id: Some("ORD-1".into()),
            pg_payment_id: None,
            pg_settlement_id: None,
            rrn: None,
            utr_number: Some("UTR12345678".into()),
            entry_kind: kind,
            payment_rail: PaymentRail::CreditCard,
            card_network: None,
            gross_amount: MoneyI128::inr(gross),
            fee_amount: MoneyI128::inr(fee),
            tax_amount: MoneyI128::inr(tax),
            tds_amount: MoneyI128::inr(0),
            net_amount: MoneyI128::inr(net),
            fx_leg: None,
            settled_date: NaiveDate::from_ymd_opt(2026, 6, 15).unwrap(),
            settled_at: None,
            refund_track: RefundTrack::None,
            dispute_track: DisputeTrack::None,
            is_carry_forward_negative: false,
            metadata: BTreeMap::new(),
        }
    }

    #[test]
    fn fixes_v1_negative_adjustment_cycle_and_balances_to_the_paisa() {
        let org = Uuid::now_v7();
        let d = NaiveDate::from_ymd_opt(2026, 6, 15).unwrap();
        // Payment ₹1,000 (fee ₹20, GST ₹3.61 odd -> CGST 180 + SGST 181 = 361; net ₹976.39)
        // Refund -₹2,500 (net -₹2,500) -> Net Bank Posting = -₹1,523.61
        let e1 = sample_pg(org, GatewayId::Razorpay, SettlementEntryKind::Payment, 100_000, 2_000, 361, 97_639);
        let e2 = sample_pg(org, GatewayId::Razorpay, SettlementEntryKind::Refund, -250_000, 0, 0, -250_000);

        let v = build_gateway_journal_voucher(
            org,
            &GatewayId::Razorpay,
            d,
            &[e1.clone(), e2.clone()],
            &GlMappingConfig::default(),
            &BatchAccountingContext {
                customer_surcharge_passthrough_minor: 0,
                negative_cycle_bank_debit_confirmed: false,
            },
        )
        .unwrap();

        assert!(v.is_balanced());
        // Must Credit 2190 Negative-Balance Carry-Forward for 152_361!
        assert!(v.lines.iter().any(|l| l.account_code == coa::PG_NEGATIVE_CARRY_FORWARD && l.credit_minor == 152_361));
        // Intra-state Karnataka (29 == 29) exact odd GST split 180 + 181 = 361
        assert!(v.lines.iter().any(|l| l.account_code == coa::INPUT_CGST && l.debit_minor == 180));
        assert!(v.lines.iter().any(|l| l.account_code == coa::INPUT_SGST && l.debit_minor == 181));

        // Bank-confirmed NACH debit variant credits 1010 instead of 2190
        let v_bank = build_gateway_journal_voucher(
            org,
            &GatewayId::Razorpay,
            d,
            &[e1, e2],
            &GlMappingConfig::default(),
            &BatchAccountingContext {
                customer_surcharge_passthrough_minor: 0,
                negative_cycle_bank_debit_confirmed: true,
            },
        )
        .unwrap();
        assert!(v_bank.is_balanced());
        assert!(v_bank.lines.iter().any(|l| l.account_code == coa::BANK_ACCOUNT && l.credit_minor == 152_361));
    }

    #[test]
    fn handles_realized_fx_gain_customer_surcharge_and_rejects_unbalanced_journal() {
        let org = Uuid::now_v7();
        let d = NaiveDate::from_ymd_opt(2026, 6, 15).unwrap();
        // USD 100.00 accrued at 84.00 = ₹8,400.00, settled at ₹8,500.00 -> ₹100.00 FX gain (4810 Credit)
        // Plus ₹200.00 customer convenience surcharge (4050 Credit)
        let mut e = sample_pg(org, GatewayId::Stripe, SettlementEntryKind::Payment, 870_000, 20_000, 0, 850_000);
        e.fx_leg = Some(FxSettlementLeg {
            auth_amount: MoneyI128::new(10_000, CurrencyCode::USD),
            settle_amount: MoneyI128::inr(850_000),
            fx_rate_scaled: 8_400_000_000, // 84.00
            fx_markup_bps: 0,
        });

        let v = build_gateway_journal_voucher(
            org,
            &GatewayId::Stripe,
            d,
            &[e],
            &GlMappingConfig::default(),
            &BatchAccountingContext {
                customer_surcharge_passthrough_minor: 20_000,
                negative_cycle_bank_debit_confirmed: false,
            },
        )
        .unwrap();
        assert!(v.is_balanced());
        assert!(v.lines.iter().any(|l| l.account_code == coa::REALIZED_FX_GAIN && l.credit_minor == 10_000));
        assert!(v.lines.iter().any(|l| l.account_code == coa::CONVENIENCE_FEE_PASSTHROUGH && l.credit_minor == 20_000));

        // Broken gateway feed where net != gross - fee - tax by ₹50 -> MUST fail closed (not absorbed into 5990)!
        let broken = sample_pg(org, GatewayId::Payu, SettlementEntryKind::Payment, 100_000, 2_000, 360, 92_640);
        let err = build_gateway_journal_voucher(
            org,
            &GatewayId::Payu,
            d,
            &[broken],
            &GlMappingConfig::default(),
            &BatchAccountingContext::default(),
        )
        .unwrap_err();
        assert!(matches!(err, AccountingError::UnbalancedJournal { .. }));
    }
}
