//! Admin-programmable fee, tax (GST / TDS 194-O / TCS Sec 52), EMI subvention, reserve cap,
//! and refund fee policy engine using pure `i128` fixed-point arithmetic.

use crate::money::{CurrencyCode, MoneyError, MoneyI128};
use crate::types::{CardNetwork, GatewayId, PaymentRail};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AmountSlab {
    /// Inclusive lower bound in minor units.
    pub min_minor: i128,
    /// Optional exclusive upper bound in minor units (`None` = infinity).
    pub max_minor: Option<i128>,
    pub percent_bps: i64,
    pub flat_minor: i128,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FeeMode {
    Flat { flat_minor: i128 },
    PercentageBps { bps: i64 },
    Blended { bps: i64, flat_minor: i128 },
    Slab { slabs: Vec<AmountSlab> },
}

/// Who pays the gateway fee / convenience surcharge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "bearer", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FeeBearer {
    /// Pattern A: Merchant absorbs full MDR + GST.
    Merchant,
    /// Pattern B: Customer pays convenience surcharge on top of OMS order amount;
    /// gateway gross includes the surcharge and passes it through.
    CustomerSurchargePassThrough,
    /// Pattern C: Merchant bears `merchant_share_bps` (out of 10,000), customer bears remainder.
    Split { merchant_share_bps: i64 },
}

/// How gateway treats originally charged MDR when an order is refunded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RefundFeePolicy {
    /// Gateway keeps the original MDR (standard Indian PG behavior).
    RetainOriginalFee,
    /// Gateway refunds the original MDR proportionally.
    ReverseOriginalFee,
    /// Gateway keeps original MDR AND charges an extra fixed refund processing fee.
    RetainAndChargeExtra { extra_flat_minor: i128 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeeRule {
    pub id: Uuid,
    pub name: String,
    pub gateway: Option<GatewayId>,
    pub payment_rail: Option<PaymentRail>,
    pub card_network: Option<CardNetwork>,
    pub currency: CurrencyCode,
    pub effective_from: NaiveDate,
    pub effective_to: Option<NaiveDate>,
    pub fee_mode: FeeMode,
    /// Optional minimum fee floor in minor units.
    pub min_fee_minor: Option<i128>,
    /// Optional maximum fee cap in minor units.
    pub max_fee_minor: Option<i128>,
    /// GST on MDR in bps (e.g., `1800` = 18.00%).
    pub gst_bps: i64,
    /// Statutory TDS Sec 194-O withholding in bps (e.g., `10` = 0.10%, `100` = 1.00%, `0` = off).
    pub tds_194o_bps: i64,
    /// Statutory GST TCS Sec 52 in bps (e.g., `50` = 0.50%, `0` = off).
    pub tcs_sec52_bps: i64,
    /// Merchant-borne EMI subvention in bps (`0` if none).
    pub emi_subvention_bps: i64,
    /// Rolling reserve holdback in bps (`0` if none) and optional per-tx cap.
    pub reserve_hold_bps: i64,
    pub reserve_cap_minor: Option<i128>,
    pub bearer: FeeBearer,
    pub refund_policy: RefundFeePolicy,
    /// Allowed rounding variance in minor units before flagging `FEE_OVERCHARGE`.
    pub tolerance_minor: i128,
}

impl FeeRule {
    pub fn matches(
        &self,
        gateway: &GatewayId,
        rail: PaymentRail,
        card_network: Option<CardNetwork>,
        currency: CurrencyCode,
        tx_date: NaiveDate,
    ) -> bool {
        if self.currency != currency {
            return false;
        }
        if tx_date < self.effective_from {
            return false;
        }
        if let Some(end) = self.effective_to
            && tx_date > end {
                return false;
            }
        if let Some(gw) = &self.gateway
            && gw != gateway {
                return false;
            }
        if let Some(r) = self.payment_rail
            && r != rail {
                return false;
            }
        if let Some(net) = self.card_network
            && Some(net) != card_network {
                return false;
            }
        true
    }

    /// Strict deterministic rule precedence:
    /// `card_network` specificity (4) > `payment_rail` specificity (2) > `gateway` specificity (1),
    /// then newest `effective_from`.
    pub fn specificity_key(&self) -> (u8, u8, u8, NaiveDate) {
        let net_spec = u8::from(self.card_network.is_some());
        let rail_spec = u8::from(self.payment_rail.is_some());
        let gw_spec = u8::from(self.gateway.is_some());
        (net_spec, rail_spec, gw_spec, self.effective_from)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExpectedFeeBreakdown {
    pub rule_id: Option<Uuid>,
    pub base_mdr: MoneyI128,
    pub emi_subvention: MoneyI128,
    pub total_fee: MoneyI128,
    pub gst_tax: MoneyI128,
    pub tds_194o: MoneyI128,
    pub tcs_sec52: MoneyI128,
    pub reserve_hold: MoneyI128,
    pub merchant_borne_fee: MoneyI128,
    pub customer_surcharge: MoneyI128,
    pub expected_net: MoneyI128,
    pub tolerance_minor: i128,
}

/// Evaluates the highest-precedence matching `FeeRule` for a transaction.
pub fn select_best_fee_rule<'a>(
    rules: &'a [FeeRule],
    gateway: &GatewayId,
    rail: PaymentRail,
    card_network: Option<CardNetwork>,
    currency: CurrencyCode,
    tx_date: NaiveDate,
) -> Option<&'a FeeRule> {
    rules
        .iter()
        .filter(|r| r.matches(gateway, rail, card_network, currency, tx_date))
        .max_by_key(|r| r.specificity_key())
}

/// Computes exact `i128` expected MDR, GST, TDS 194-O, TCS Sec 52, EMI subvention, reserve,
/// bearer split, and net payout.
pub fn compute_expected_fees(
    rule: &FeeRule,
    gross_amount: MoneyI128,
) -> Result<ExpectedFeeBreakdown, MoneyError> {
    if gross_amount.currency != rule.currency {
        return Err(MoneyError::CurrencyMismatch(gross_amount.currency, rule.currency));
    }
    let abs_gross = gross_amount.abs()?;
    let mut base_minor = match &rule.fee_mode {
        FeeMode::Flat { flat_minor } => *flat_minor,
        FeeMode::PercentageBps { bps } => abs_gross.bps_half_up(*bps)?.minor,
        FeeMode::Blended { bps, flat_minor } => abs_gross
            .bps_half_up(*bps)?
            .minor
            .checked_add(*flat_minor)
            .ok_or(MoneyError::Overflow)?,
        FeeMode::Slab { slabs } => {
            let slab = slabs.iter().find(|s| {
                abs_gross.minor >= s.min_minor
                    && s.max_minor.is_none_or(|max| abs_gross.minor < max)
            });
            if let Some(s) = slab {
                abs_gross
                    .bps_half_up(s.percent_bps)?
                    .minor
                    .checked_add(s.flat_minor)
                    .ok_or(MoneyError::Overflow)?
            } else {
                0
            }
        }
    };

    if let Some(min_f) = rule.min_fee_minor
        && base_minor < min_f {
            base_minor = min_f;
        }
    if let Some(max_f) = rule.max_fee_minor
        && base_minor > max_f {
            base_minor = max_f;
        }

    let base_mdr = MoneyI128::new(base_minor, rule.currency);
    let emi_subvention = abs_gross.bps_half_up(rule.emi_subvention_bps)?;
    let total_fee = base_mdr.checked_add(emi_subvention)?;
    let gst_tax = total_fee.bps_half_up(rule.gst_bps)?;
    let tds_194o = abs_gross.bps_half_up(rule.tds_194o_bps)?;
    let tcs_sec52 = abs_gross.bps_half_up(rule.tcs_sec52_bps)?;
    let mut reserve_minor = abs_gross.bps_half_up(rule.reserve_hold_bps)?.minor;
    if let Some(cap) = rule.reserve_cap_minor
        && reserve_minor > cap {
            reserve_minor = cap;
        }
    let reserve_hold = MoneyI128::new(reserve_minor, rule.currency);

    let total_fee_plus_gst = total_fee.checked_add(gst_tax)?;
    let (merchant_borne_fee, customer_surcharge) = match rule.bearer {
        FeeBearer::Merchant => (total_fee, MoneyI128::zero(rule.currency)),
        FeeBearer::CustomerSurchargePassThrough => (MoneyI128::zero(rule.currency), total_fee_plus_gst),
        FeeBearer::Split { merchant_share_bps } => {
            let m_fee = total_fee.bps_half_up(merchant_share_bps)?;
            let c_part = total_fee_plus_gst.checked_sub(
                m_fee.checked_add(m_fee.bps_half_up(rule.gst_bps)?)?,
            )?;
            (m_fee, c_part)
        }
    };

    // Expected net settled by PG:
    // For Pattern A (Merchant): gross - total_fee - gst - tds - tcs - reserve
    // For Pattern B (Customer Surcharge): PG collected (gross + surcharge) and kept (fee + gst),
    // so merchant net = gross - tds - tcs - reserve.
    let expected_net = match rule.bearer {
        FeeBearer::Merchant => gross_amount
            .checked_sub(total_fee)?
            .checked_sub(gst_tax)?
            .checked_sub(tds_194o)?
            .checked_sub(tcs_sec52)?
            .checked_sub(reserve_hold)?,
        FeeBearer::CustomerSurchargePassThrough => gross_amount
            .checked_sub(tds_194o)?
            .checked_sub(tcs_sec52)?
            .checked_sub(reserve_hold)?,
        FeeBearer::Split { .. } => {
            let m_gst = merchant_borne_fee.bps_half_up(rule.gst_bps)?;
            gross_amount
                .checked_sub(merchant_borne_fee)?
                .checked_sub(m_gst)?
                .checked_sub(tds_194o)?
                .checked_sub(tcs_sec52)?
                .checked_sub(reserve_hold)?
        }
    };

    Ok(ExpectedFeeBreakdown {
        rule_id: Some(rule.id),
        base_mdr,
        emi_subvention,
        total_fee,
        gst_tax,
        tds_194o,
        tcs_sec52,
        reserve_hold,
        merchant_borne_fee,
        customer_surcharge,
        expected_net,
        tolerance_minor: rule.tolerance_minor,
    })
}

/// Default Indian gateway fee schedule (UPI 0%, RuPay Debit 0%, Credit Card 2.00% + 18% GST,
/// Amex 2.95% + 18% GST, International Card 3.25% + 18% GST).
pub fn default_indian_fee_rules() -> Vec<FeeRule> {
    let eff = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
    vec![
        FeeRule {
            id: Uuid::from_u128(1),
            name: "UPI Zero-MDR Mandate".to_string(),
            gateway: None,
            payment_rail: Some(PaymentRail::Upi),
            card_network: None,
            currency: CurrencyCode::INR,
            effective_from: eff,
            effective_to: None,
            fee_mode: FeeMode::PercentageBps { bps: 0 },
            min_fee_minor: None,
            max_fee_minor: None,
            gst_bps: 1800,
            tds_194o_bps: 0,
            tcs_sec52_bps: 0,
            emi_subvention_bps: 0,
            reserve_hold_bps: 0,
            reserve_cap_minor: None,
            bearer: FeeBearer::Merchant,
            refund_policy: RefundFeePolicy::RetainOriginalFee,
            tolerance_minor: 5,
        },
        FeeRule {
            id: Uuid::from_u128(2),
            name: "RuPay Debit Zero-MDR".to_string(),
            gateway: None,
            payment_rail: Some(PaymentRail::RupayDebit),
            card_network: Some(CardNetwork::Rupay),
            currency: CurrencyCode::INR,
            effective_from: eff,
            effective_to: None,
            fee_mode: FeeMode::PercentageBps { bps: 0 },
            min_fee_minor: None,
            max_fee_minor: None,
            gst_bps: 1800,
            tds_194o_bps: 0,
            tcs_sec52_bps: 0,
            emi_subvention_bps: 0,
            reserve_hold_bps: 0,
            reserve_cap_minor: None,
            bearer: FeeBearer::Merchant,
            refund_policy: RefundFeePolicy::RetainOriginalFee,
            tolerance_minor: 5,
        },
        FeeRule {
            id: Uuid::from_u128(3),
            name: "Standard Credit Card 2.00%".to_string(),
            gateway: None,
            payment_rail: Some(PaymentRail::CreditCard),
            card_network: None,
            currency: CurrencyCode::INR,
            effective_from: eff,
            effective_to: None,
            fee_mode: FeeMode::PercentageBps { bps: 200 },
            min_fee_minor: None,
            max_fee_minor: None,
            gst_bps: 1800,
            tds_194o_bps: 0,
            tcs_sec52_bps: 0,
            emi_subvention_bps: 0,
            reserve_hold_bps: 0,
            reserve_cap_minor: None,
            bearer: FeeBearer::Merchant,
            refund_policy: RefundFeePolicy::RetainOriginalFee,
            tolerance_minor: 100,
        },
        FeeRule {
            id: Uuid::from_u128(4),
            name: "Amex Credit Card 2.95%".to_string(),
            gateway: None,
            payment_rail: Some(PaymentRail::CreditCard),
            card_network: Some(CardNetwork::Amex),
            currency: CurrencyCode::INR,
            effective_from: eff,
            effective_to: None,
            fee_mode: FeeMode::PercentageBps { bps: 295 },
            min_fee_minor: None,
            max_fee_minor: None,
            gst_bps: 1800,
            tds_194o_bps: 0,
            tcs_sec52_bps: 0,
            emi_subvention_bps: 0,
            reserve_hold_bps: 0,
            reserve_cap_minor: None,
            bearer: FeeBearer::Merchant,
            refund_policy: RefundFeePolicy::RetainOriginalFee,
            tolerance_minor: 100,
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn card_network_precedence_beats_generic_rail_and_computes_exact_taxes() {
        let rules = default_indian_fee_rules();
        let dt = NaiveDate::from_ymd_opt(2026, 6, 1).unwrap();

        let amex_rule = select_best_fee_rule(
            &rules,
            &GatewayId::Razorpay,
            PaymentRail::CreditCard,
            Some(CardNetwork::Amex),
            CurrencyCode::INR,
            dt,
        )
        .unwrap();
        assert_eq!(amex_rule.name, "Amex Credit Card 2.95%");

        let b = compute_expected_fees(amex_rule, MoneyI128::inr(1_000_000)).unwrap(); // ₹10,000
        assert_eq!(b.base_mdr.minor, 29_500); // ₹295.00
        assert_eq!(b.gst_tax.minor, 5_310); // 18% of ₹295 = ₹53.10
        assert_eq!(b.expected_net.minor, 965_190); // ₹9,651.90
    }

    #[test]
    fn slab_tds_reserve_and_customer_surcharge_passthrough() {
        let rule = FeeRule {
            id: Uuid::from_u128(99),
            name: "Slab + TDS + Surcharge".to_string(),
            gateway: Some(GatewayId::Phonepe),
            payment_rail: Some(PaymentRail::Netbanking),
            card_network: None,
            currency: CurrencyCode::INR,
            effective_from: NaiveDate::from_ymd_opt(2026, 1, 1).unwrap(),
            effective_to: None,
            fee_mode: FeeMode::Slab {
                slabs: vec![
                    AmountSlab { min_minor: 0, max_minor: Some(100_000), percent_bps: 100, flat_minor: 500 },
                    AmountSlab { min_minor: 100_000, max_minor: None, percent_bps: 150, flat_minor: 1000 },
                ],
            },
            min_fee_minor: None,
            max_fee_minor: Some(25_000),
            gst_bps: 1800,
            tds_194o_bps: 10, // 0.10%
            tcs_sec52_bps: 50, // 0.50%
            emi_subvention_bps: 0,
            reserve_hold_bps: 500, // 5%
            reserve_cap_minor: Some(10_000),
            bearer: FeeBearer::CustomerSurchargePassThrough,
            refund_policy: RefundFeePolicy::RetainOriginalFee,
            tolerance_minor: 10,
        };
        let b = compute_expected_fees(&rule, MoneyI128::inr(500_000)).unwrap(); // ₹5,000
        // Slab 2: 1.50% of 500,000 = 7,500 + 1,000 = 8,500
        assert_eq!(b.base_mdr.minor, 8_500);
        assert_eq!(b.gst_tax.minor, 1_530); // 18% of 8,500
        assert_eq!(b.customer_surcharge.minor, 10_030);
        assert_eq!(b.tds_194o.minor, 500);
        assert_eq!(b.tcs_sec52.minor, 2_500);
        assert_eq!(b.reserve_hold.minor, 10_000); // capped from 25,000 -> 10,000
        assert_eq!(b.expected_net.minor, 500_000 - 500 - 2_500 - 10_000);
    }
}
