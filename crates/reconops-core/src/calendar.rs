//! Configurable per-tenant banking & settlement holiday calendar.
//!
//! Supports Indian RBI clearing schedules (Sundays + 2nd & 4th Saturdays + tenant-configured
//! national/regional holidays) and per-gateway/rail T+N business-day settlement grace windows.

use crate::types::{GatewayId, PaymentRail};
use chrono::{Datelike, NaiveDate, Weekday};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TenantBankingCalendar {
    /// Whether Sundays are non-clearing days (true in India & most jurisdictions).
    pub sunday_closed: bool,
    /// Whether ALL Saturdays are non-clearing days (e.g. US/EU ACH/SEPA).
    pub all_saturdays_closed: bool,
    /// Whether RBI 2nd and 4th Saturdays are non-clearing days (India NEFT/RTGS/PG clearing).
    pub second_and_fourth_saturday_closed: bool,
    /// Explicit holiday dates (`YYYY-MM-DD`).
    pub holidays: BTreeSet<NaiveDate>,
    /// Per-(gateway, rail) settlement SLA in business days (e.g., UPI T+1, Cards T+2, Intl T+3).
    pub sla_days_by_gateway_rail: BTreeMap<(String, PaymentRail), u32>,
    /// Per-gateway fallback SLA in business days.
    pub sla_days_by_gateway: BTreeMap<String, u32>,
    /// Default fallback SLA in business days.
    pub default_sla_days: u32,
}

impl TenantBankingCalendar {
    /// Standard Indian RBI clearing calendar preset with common 2025-2027 national bank holidays.
    pub fn india_rbi_default() -> Self {
        let mut holidays = BTreeSet::new();
        for year in [2025, 2026, 2027] {
            if let Some(d) = NaiveDate::from_ymd_opt(year, 1, 26) {
                holidays.insert(d); // Republic Day
            }
            if let Some(d) = NaiveDate::from_ymd_opt(year, 8, 15) {
                holidays.insert(d); // Independence Day
            }
            if let Some(d) = NaiveDate::from_ymd_opt(year, 10, 2) {
                holidays.insert(d); // Gandhi Jayanti
            }
            if let Some(d) = NaiveDate::from_ymd_opt(year, 12, 25) {
                holidays.insert(d); // Christmas
            }
        }
        // Key movable 2026 Indian banking holidays
        for (m, d) in [(3, 4), (3, 21), (4, 3), (5, 1), (10, 20), (11, 8)] {
            if let Some(dt) = NaiveDate::from_ymd_opt(2026, m, d) {
                holidays.insert(dt);
            }
        }

        let mut sla_by_gr = BTreeMap::new();
        for gw in ["razorpay", "cashfree", "payu", "billdesk", "paytm", "phonepe"] {
            sla_by_gr.insert((gw.to_string(), PaymentRail::Upi), 1);
            sla_by_gr.insert((gw.to_string(), PaymentRail::RupayDebit), 1);
            sla_by_gr.insert((gw.to_string(), PaymentRail::DebitCard), 2);
            sla_by_gr.insert((gw.to_string(), PaymentRail::CreditCard), 2);
            sla_by_gr.insert((gw.to_string(), PaymentRail::Netbanking), 2);
            sla_by_gr.insert((gw.to_string(), PaymentRail::InternationalCard), 3);
            sla_by_gr.insert((gw.to_string(), PaymentRail::Emi), 3);
        }

        let mut sla_by_gw = BTreeMap::new();
        sla_by_gw.insert("stripe".to_string(), 3);

        Self {
            sunday_closed: true,
            all_saturdays_closed: false,
            second_and_fourth_saturday_closed: true,
            holidays,
            sla_days_by_gateway_rail: sla_by_gr,
            sla_days_by_gateway: sla_by_gw,
            default_sla_days: 2,
        }
    }

    pub fn is_business_day(&self, date: NaiveDate) -> bool {
        if self.holidays.contains(&date) {
            return false;
        }
        match date.weekday() {
            Weekday::Sun if self.sunday_closed => false,
            Weekday::Sat => {
                if self.all_saturdays_closed {
                    return false;
                }
                if self.second_and_fourth_saturday_closed {
                    let nth = (date.day() - 1) / 7 + 1;
                    if nth == 2 || nth == 4 {
                        return false;
                    }
                }
                true
            }
            _ => true,
        }
    }

    /// Returns the expected settlement date `T + sla_business_days`.
    pub fn add_business_days(&self, start: NaiveDate, business_days: u32) -> NaiveDate {
        let mut cursor = start;
        let mut remaining = business_days;
        while remaining > 0 {
            cursor = cursor.succ_opt().unwrap_or(cursor);
            if self.is_business_day(cursor) {
                remaining -= 1;
            }
        }
        cursor
    }

    /// Counts strictly elapsed clearing business days between `from` (exclusive) and `to` (inclusive).
    pub fn business_days_between(&self, from: NaiveDate, to: NaiveDate) -> u32 {
        if to <= from {
            return 0;
        }
        let mut cursor = from;
        let mut count = 0u32;
        while cursor < to {
            cursor = cursor.succ_opt().unwrap_or(to);
            if self.is_business_day(cursor) {
                count += 1;
            }
        }
        count
    }

    pub fn sla_business_days(&self, gateway: &GatewayId, rail: PaymentRail) -> u32 {
        let gw = gateway.canonical_name().to_string();
        if let Some(d) = self.sla_days_by_gateway_rail.get(&(gw.clone(), rail)) {
            return *d;
        }
        if let Some(d) = self.sla_days_by_gateway.get(&gw) {
            return *d;
        }
        self.default_sla_days
    }

    /// Returns true if an unsettled order captured on `order_date` is still within its grace window
    /// as of `as_of_date`.
    pub fn is_within_grace_window(
        &self,
        gateway: &GatewayId,
        rail: PaymentRail,
        order_date: NaiveDate,
        as_of_date: NaiveDate,
    ) -> bool {
        let sla = self.sla_business_days(gateway, rail);
        let due_date = self.add_business_days(order_date, sla);
        as_of_date <= due_date
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rbi_second_and_fourth_saturday_and_holidays_skip_correctly() {
        let cal = TenantBankingCalendar::india_rbi_default();
        // March 2026:
        // Sat Mar 7 = 1st Sat (open)
        // Sat Mar 14 = 2nd Sat (closed)
        // Sun Mar 15 = Sun (closed)
        // Sat Mar 21 = 3rd Sat (holiday in list -> closed)
        // Sat Mar 28 = 4th Sat (closed)
        assert!(cal.is_business_day(NaiveDate::from_ymd_opt(2026, 3, 7).unwrap()));
        assert!(!cal.is_business_day(NaiveDate::from_ymd_opt(2026, 3, 14).unwrap()));
        assert!(!cal.is_business_day(NaiveDate::from_ymd_opt(2026, 3, 15).unwrap()));
        assert!(!cal.is_business_day(NaiveDate::from_ymd_opt(2026, 3, 28).unwrap()));

        // Friday Mar 13 + T+1 UPI -> Monday Mar 16 (skipping 2nd Sat & Sun)
        let fri = NaiveDate::from_ymd_opt(2026, 3, 13).unwrap();
        let mon = NaiveDate::from_ymd_opt(2026, 3, 16).unwrap();
        assert_eq!(cal.add_business_days(fri, 1), mon);
        assert!(cal.is_within_grace_window(&GatewayId::Razorpay, PaymentRail::Upi, fri, mon));
        assert!(!cal.is_within_grace_window(
            &GatewayId::Razorpay,
            PaymentRail::Upi,
            fri,
            NaiveDate::from_ymd_opt(2026, 3, 17).unwrap()
        ));
    }
}
