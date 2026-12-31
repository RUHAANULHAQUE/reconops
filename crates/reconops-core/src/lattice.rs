//! Three orthogonal monotonic event-state tracks for high-TPS out-of-order streams.
//!
//! Replaces linear status ordering (`CREATED < ... < SETTLED < REFUNDED`) so an out-of-order
//! partial refund webhook NEVER causes a subsequent T+1 `SETTLED` event to be dropped as a regression.

use serde::{Deserialize, Serialize};

/// Track 1: Authorization & Capture lifecycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(i16)]
pub enum CaptureTrack {
    /// Failed / cancelled / expired order (excluded from active receivable unless erroneously settled).
    NonCapturedFailed = -1,
    Created = 0,
    Authorized = 1,
    PartiallyCaptured = 2,
    Captured = 3,
}

impl CaptureTrack {
    pub fn rank(self) -> i16 {
        self as i16
    }

    pub fn is_captured_active(self) -> bool {
        matches!(self, Self::PartiallyCaptured | Self::Captured)
    }

    pub fn from_status_str(raw: &str) -> Self {
        match raw.trim().to_ascii_uppercase().as_str() {
            "" | "CAPTURED" | "PAID" | "SETTLED" | "SUCCESS" | "COMPLETED" | "PARTIAL_REFUND"
            | "REFUNDED" => Self::Captured,
            "PARTIALLY_CAPTURED" | "PARTIAL_CAPTURE" => Self::PartiallyCaptured,
            "AUTHORIZED" | "AUTH" => Self::Authorized,
            "CREATED" | "INITIATED" | "PENDING" => Self::Created,
            _ => Self::NonCapturedFailed,
        }
    }

    /// Monotonic lattice join: `Captured` dominates `PartiallyCaptured` > `Authorized` > `Created`.
    /// `NonCapturedFailed` only applies if no capture has occurred (`Created`/`Authorized` -> failed).
    pub fn join(self, incoming: Self) -> Self {
        if self.is_captured_active() {
            if incoming.rank() > self.rank() {
                incoming
            } else {
                self
            }
        } else if incoming == Self::NonCapturedFailed {
            if self == Self::Created || self == Self::Authorized {
                Self::NonCapturedFailed
            } else {
                self
            }
        } else if self == Self::NonCapturedFailed && incoming.is_captured_active() {
            // Late capture webhook supersedes stale failed status
            incoming
        } else if incoming.rank() > self.rank() {
            incoming
        } else {
            self
        }
    }
}

/// Track 2: 4-Way Clearing & Bank Settlement lifecycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(i16)]
pub enum SettlementTrack {
    Unsettled = 0,
    SwitchConfirmed = 1,
    PgSettledPendingBank = 2,
    PartiallyBankVerified = 3,
    FourWayVerified = 4,
    /// Non-terminal hold awaiting investigation / proof / approval.
    ExceptionHold = 10,
    /// Terminal governance closure via verified manual resolution (prevents zombie resurrection).
    ResolvedClosed = 20,
    /// Terminal governance closure via Maker-Checker write-off (prevents zombie resurrection).
    WrittenOff = 21,
}

impl SettlementTrack {
    pub fn is_terminal_locked(self) -> bool {
        matches!(self, Self::FourWayVerified | Self::ResolvedClosed | Self::WrittenOff)
    }

    pub fn join(self, incoming: Self) -> Self {
        // Terminal governance closures (`ResolvedClosed`, `WrittenOff`) are strictly sticky
        if matches!(self, Self::ResolvedClosed | Self::WrittenOff) {
            return self;
        }
        // Entering governance closure always wins
        if matches!(incoming, Self::ResolvedClosed | Self::WrittenOff) {
            return incoming;
        }
        // FourWayVerified dominates open clearing and exception holds
        if self == Self::FourWayVerified || incoming == Self::FourWayVerified {
            return Self::FourWayVerified;
        }
        // ExceptionHold can be lifted by FourWayVerified (above) or cleared explicitly,
        // otherwise keep highest clearing progress if neither is hold.
        if incoming == Self::ExceptionHold {
            return Self::ExceptionHold;
        }
        if self == Self::ExceptionHold {
            return Self::ExceptionHold;
        }
        if (incoming as i16) > (self as i16) {
            incoming
        } else {
            self
        }
    }
}

/// Track 3a: Refund lifecycle (orthogonal to capture & settlement).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(i16)]
pub enum RefundTrack {
    None = 0,
    PartialRefund = 1,
    FullRefund = 2,
}

impl RefundTrack {
    pub fn join(self, incoming: Self) -> Self {
        if (incoming as i16) > (self as i16) {
            incoming
        } else {
            self
        }
    }
}

/// Track 3b: Chargeback / Dispute lifecycle (orthogonal to settlement).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(i16)]
pub enum DisputeTrack {
    None = 0,
    Open = 1,
    EvidenceSubmitted = 2,
    WonPendingBankReversal = 3,
    WonBankVerified = 4,
    LostOrAccepted = 5,
}

impl DisputeTrack {
    pub fn join(self, incoming: Self) -> Self {
        if matches!(self, Self::WonBankVerified | Self::LostOrAccepted) {
            return self;
        }
        if (incoming as i16) > (self as i16) {
            incoming
        } else {
            self
        }
    }
}

/// Complete 3-track monotonic state vector for a single order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderStateLattice {
    pub capture: CaptureTrack,
    pub settlement: SettlementTrack,
    pub refund: RefundTrack,
    pub dispute: DisputeTrack,
    pub cumulative_settled_gross: i128,
    pub cumulative_refunded: i128,
}

impl Default for OrderStateLattice {
    fn default() -> Self {
        Self {
            capture: CaptureTrack::Created,
            settlement: SettlementTrack::Unsettled,
            refund: RefundTrack::None,
            dispute: DisputeTrack::None,
            cumulative_settled_gross: 0,
            cumulative_refunded: 0,
        }
    }
}

/// Incoming stream update affecting one or more orthogonal tracks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LatticeDelta {
    pub capture: Option<CaptureTrack>,
    pub settlement: Option<SettlementTrack>,
    pub refund: Option<RefundTrack>,
    pub dispute: Option<DisputeTrack>,
    pub settled_gross_floor: Option<i128>,
    pub refunded_floor: Option<i128>,
}

impl OrderStateLattice {
    pub fn merge(&mut self, delta: LatticeDelta) {
        if let Some(c) = delta.capture {
            self.capture = self.capture.join(c);
        }
        if let Some(s) = delta.settlement {
            self.settlement = self.settlement.join(s);
        }
        if let Some(r) = delta.refund {
            self.refund = self.refund.join(r);
        }
        if let Some(d) = delta.dispute {
            self.dispute = self.dispute.join(d);
        }
        if let Some(g) = delta.settled_gross_floor
            && g > self.cumulative_settled_gross {
                self.cumulative_settled_gross = g;
            }
        if let Some(rf) = delta.refunded_floor
            && rf > self.cumulative_refunded {
                self.cumulative_refunded = rf;
            }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn out_of_order_refund_webhook_never_blocks_subsequent_settlement() {
        let mut st = OrderStateLattice::default();
        // 1. Capture arrives
        st.merge(LatticeDelta {
            capture: Some(CaptureTrack::Captured),
            settlement: None,
            refund: None,
            dispute: None,
            settled_gross_floor: None,
            refunded_floor: None,
        });
        // 2. Partial refund webhook arrives BEFORE T+1 settlement file!
        st.merge(LatticeDelta {
            capture: None,
            settlement: None,
            refund: Some(RefundTrack::PartialRefund),
            dispute: None,
            settled_gross_floor: None,
            refunded_floor: Some(50_000),
        });
        assert_eq!(st.refund, RefundTrack::PartialRefund);
        assert_eq!(st.settlement, SettlementTrack::Unsettled);

        // 3. T+1 PG settlement & Bank verification arrive later — MUST advance settlement track!
        st.merge(LatticeDelta {
            capture: Some(CaptureTrack::Captured),
            settlement: Some(SettlementTrack::PgSettledPendingBank),
            refund: None,
            dispute: None,
            settled_gross_floor: Some(200_000),
            refunded_floor: None,
        });
        assert_eq!(st.settlement, SettlementTrack::PgSettledPendingBank);
        assert_eq!(st.refund, RefundTrack::PartialRefund);

        st.merge(LatticeDelta {
            capture: None,
            settlement: Some(SettlementTrack::FourWayVerified),
            refund: None,
            dispute: None,
            settled_gross_floor: None,
            refunded_floor: None,
        });
        assert_eq!(st.settlement, SettlementTrack::FourWayVerified);
        assert_eq!(st.cumulative_settled_gross, 200_000);
        assert_eq!(st.cumulative_refunded, 50_000);
    }

    #[test]
    fn written_off_lock_prevents_zombie_resurrection() {
        let mut st = OrderStateLattice {
            capture: CaptureTrack::Captured,
            settlement: SettlementTrack::WrittenOff,
            ..Default::default()
        };
        st.merge(LatticeDelta {
            capture: None,
            settlement: Some(SettlementTrack::PgSettledPendingBank),
            refund: None,
            dispute: None,
            settled_gross_floor: None,
            refunded_floor: None,
        });
        assert_eq!(st.settlement, SettlementTrack::WrittenOff);
    }
}
