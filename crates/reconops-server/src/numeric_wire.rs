//! Exact PostgreSQL binary wire codec for `NUMERIC(38, 0)` <-> Rust `i128` (base-10000)
//! and high-TPS transaction-local staging micro-batch ingestion:
//! `CREATE TEMP TABLE _ingest_stage (...) ON COMMIT DROP` ->
//! `COPY _ingest_stage FROM STDIN BINARY` ->
//! `INSERT INTO gateway_settlements ... ON CONFLICT (org_id, id) DO UPDATE`.

use bytes::{BufMut, BytesMut};
use reconops_core::GatewaySettlement;
use std::error::Error;
use tokio_postgres::Transaction;
use tokio_postgres::binary_copy::BinaryCopyInWriter;
use tokio_postgres::types::{FromSql, IsNull, ToSql, Type, accepts, to_sql_checked};

const NUMERIC_POS: u16 = 0x0000;
const NUMERIC_NEG: u16 = 0x4000;
const NUMERIC_NAN: u16 = 0xC000;

/// Exact integer `i128` wrapper mapped to PostgreSQL `NUMERIC(38, 0)` over the binary wire
/// protocol using Postgres's native base-10000 digit encoding (zero floats, zero string parsing).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PgNumericI128(pub i128);

impl PgNumericI128 {
    /// Encodes `i128` into PostgreSQL binary `NUMERIC` wire format (`dscale = 0`).
    pub fn encode_wire(val: i128, out: &mut BytesMut) {
        if val == 0 {
            out.put_u16(0); // ndigits
            out.put_i16(0); // weight
            out.put_u16(NUMERIC_POS); // sign
            out.put_u16(0); // dscale
            return;
        }
        let sign = if val < 0 { NUMERIC_NEG } else { NUMERIC_POS };
        let mut mag = val.unsigned_abs();
        let mut rev_digits: Vec<u16> = Vec::with_capacity(10);
        while mag > 0 {
            rev_digits.push((mag % 10_000) as u16);
            mag /= 10_000;
        }
        rev_digits.reverse();
        let ndigits = rev_digits.len() as u16;
        let weight = (rev_digits.len() as i16) - 1;
        out.put_u16(ndigits);
        out.put_i16(weight);
        out.put_u16(sign);
        out.put_u16(0); // dscale = 0 for NUMERIC(38, 0)
        for d in rev_digits {
            out.put_u16(d);
        }
    }

    /// Decodes PostgreSQL binary `NUMERIC` wire bytes into exact integer `i128`.
    pub fn decode_wire(raw: &[u8]) -> Result<i128, Box<dyn Error + Sync + Send>> {
        if raw.len() < 8 {
            return Err("truncated PostgreSQL binary NUMERIC header".into());
        }
        let ndigits = u16::from_be_bytes([raw[0], raw[1]]) as usize;
        let weight = i16::from_be_bytes([raw[2], raw[3]]);
        let sign = u16::from_be_bytes([raw[4], raw[5]]);
        let _dscale = u16::from_be_bytes([raw[6], raw[7]]);
        if sign == NUMERIC_NAN {
            return Err("NaN is forbidden in ReconOps NUMERIC(38, 0) monetary columns".into());
        }
        if raw.len() != 8 + ndigits * 2 {
            return Err("corrupt PostgreSQL binary NUMERIC digit payload length".into());
        }
        if ndigits == 0 {
            return Ok(0);
        }
        if weight < 0 {
            return Err("non-integer fractional NUMERIC cannot decode to exact i128".into());
        }

        let mut acc: u128 = 0;
        for i in 0..ndigits {
            let d = u16::from_be_bytes([raw[8 + i * 2], raw[8 + i * 2 + 1]]);
            if d >= 10_000 {
                return Err(format!("invalid base-10000 NUMERIC digit {d}").into());
            }
            let pos_weight = i32::from(weight) - (i as i32);
            if pos_weight < 0 {
                if d != 0 {
                    return Err("non-zero fractional digit in NUMERIC(38, 0)".into());
                }
                continue;
            }
            acc = acc
                .checked_mul(10_000)
                .and_then(|v| v.checked_add(u128::from(d)))
                .ok_or("NUMERIC exceeds u128 range")?;
        }
        // Trailing implicit zero base-10000 groups when `weight >= ndigits`
        let trailing_groups = (i32::from(weight) + 1) - (ndigits as i32);
        if trailing_groups > 0 {
            for _ in 0..trailing_groups {
                acc = acc
                    .checked_mul(10_000)
                    .ok_or("NUMERIC exceeds u128 range")?;
            }
        }

        if sign == NUMERIC_NEG {
            if acc == (i128::MAX as u128) + 1 {
                Ok(i128::MIN)
            } else if acc <= i128::MAX as u128 {
                Ok(-(acc as i128))
            } else {
                Err("negative NUMERIC overflows i128".into())
            }
        } else if sign == NUMERIC_POS {
            i128::try_from(acc).map_err(|_| "positive NUMERIC overflows i128".into())
        } else {
            Err(format!("unsupported NUMERIC sign 0x{sign:04x}").into())
        }
    }
}

impl ToSql for PgNumericI128 {
    fn to_sql(&self, _ty: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        Self::encode_wire(self.0, out);
        Ok(IsNull::No)
    }

    accepts!(NUMERIC);
    to_sql_checked!();
}

impl<'a> FromSql<'a> for PgNumericI128 {
    fn from_sql(_ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn Error + Sync + Send>> {
        Ok(Self(Self::decode_wire(raw)?))
    }

    accepts!(NUMERIC);
}

/// High-TPS micro-batch ingestion for `gateway_settlements` inside an already tenant-scoped
/// PostgreSQL transaction (`SHARED_RLS` or `DEDICATED_SCHEMA`):
/// 1. `CREATE TEMP TABLE _ingest_stage (...) ON COMMIT DROP`
/// 2. `COPY _ingest_stage (...) FROM STDIN BINARY` with exact `PgNumericI128` wire encoding
/// 3. `INSERT INTO gateway_settlements SELECT ... FROM _ingest_stage ON CONFLICT (org_id, id) DO UPDATE`
/// 4. Also folds newly inserted deduplicated deltas into `utr_clearing_state` in the same TX!
pub async fn copy_binary_upsert_pg_settlements(
    tx: &Transaction<'_>,
    entries: &[GatewaySettlement],
) -> Result<u64, tokio_postgres::Error> {
    if entries.is_empty() {
        return Ok(0);
    }

    tx.batch_execute(
        "CREATE TEMP TABLE IF NOT EXISTS _ingest_stage (
            id                   TEXT NOT NULL,
            org_id               UUID NOT NULL,
            gateway              TEXT NOT NULL,
            order_id             TEXT,
            pg_payment_id        TEXT,
            pg_settlement_id     TEXT,
            rrn                  TEXT,
            utr_number           TEXT,
            entry_kind           TEXT NOT NULL,
            payment_rail         TEXT NOT NULL,
            card_network         TEXT,
            currency             TEXT NOT NULL,
            gross_minor          NUMERIC(38, 0) NOT NULL,
            fee_minor            NUMERIC(38, 0) NOT NULL,
            tax_minor            NUMERIC(38, 0) NOT NULL,
            tds_minor            NUMERIC(38, 0) NOT NULL,
            net_minor            NUMERIC(38, 0) NOT NULL,
            settled_date         DATE NOT NULL,
            refund_track         SMALLINT NOT NULL,
            dispute_track        SMALLINT NOT NULL,
            is_carry_forward_neg BOOLEAN NOT NULL
        ) ON COMMIT DROP;
        TRUNCATE TABLE _ingest_stage;",
    )
    .await?;

    let sink = tx
        .copy_in(
            "COPY _ingest_stage (
                id, org_id, gateway, order_id, pg_payment_id, pg_settlement_id,
                rrn, utr_number, entry_kind, payment_rail, card_network, currency,
                gross_minor, fee_minor, tax_minor, tds_minor, net_minor,
                settled_date, refund_track, dispute_track, is_carry_forward_neg
            ) FROM STDIN BINARY",
        )
        .await?;

    let col_types = [
        Type::TEXT,
        Type::UUID,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::NUMERIC,
        Type::NUMERIC,
        Type::NUMERIC,
        Type::NUMERIC,
        Type::NUMERIC,
        Type::DATE,
        Type::INT2,
        Type::INT2,
        Type::BOOL,
    ];

    let writer = BinaryCopyInWriter::new(sink, &col_types);
    futures_util::pin_mut!(writer);

    for e in entries {
        let gw = e.gateway.canonical_name().to_string();
        let kind = e.entry_kind.as_str().to_string();
        let rail = e.payment_rail.as_str().to_string();
        let net_card = e.card_network.map(|c| c.as_str().to_string());
        let ccy = e.net_amount.currency.as_str().to_string();
        let gross = PgNumericI128(e.gross_amount.minor);
        let fee = PgNumericI128(e.fee_amount.minor);
        let tax = PgNumericI128(e.tax_amount.minor);
        let tds = PgNumericI128(e.tds_amount.minor);
        let net = PgNumericI128(e.net_amount.minor);
        let r_track = e.refund_track as i16;
        let d_track = e.dispute_track as i16;

        writer
            .as_mut()
            .write(&[
                &e.id,
                &e.org_id,
                &gw,
                &e.order_id,
                &e.pg_payment_id,
                &e.pg_settlement_id,
                &e.rrn,
                &e.utr_number,
                &kind,
                &rail,
                &net_card,
                &ccy,
                &gross,
                &fee,
                &tax,
                &tds,
                &net,
                &e.settled_date,
                &r_track,
                &d_track,
                &e.is_carry_forward_neg_flag(),
            ])
            .await?;
    }
    writer.finish().await?;

    // Upsert deduplicated rows from temp staging into target table (preserving monotonic tracks)
    // and atomically fold ONLY newly inserted rows (`xmax = 0`) into `utr_clearing_state`.
    let upserted = tx
        .execute(
            "WITH dedup_stage AS (
                SELECT DISTINCT ON (org_id, id) *
                FROM _ingest_stage
                ORDER BY org_id, id
            ),
            upserted AS (
                INSERT INTO gateway_settlements (
                    id, org_id, gateway, order_id, pg_payment_id, pg_settlement_id,
                    rrn, utr_number, entry_kind, payment_rail, card_network, currency,
                    gross_minor, fee_minor, tax_minor, tds_minor, net_minor,
                    settled_date, refund_track, dispute_track, is_carry_forward_neg
                )
                SELECT
                    id, org_id, gateway, order_id, pg_payment_id, pg_settlement_id,
                    rrn, utr_number, entry_kind, payment_rail, card_network, currency,
                    gross_minor, fee_minor, tax_minor, tds_minor, net_minor,
                    settled_date, refund_track, dispute_track, is_carry_forward_neg
                FROM dedup_stage
                ON CONFLICT (org_id, id) DO UPDATE SET
                    refund_track  = GREATEST(gateway_settlements.refund_track, EXCLUDED.refund_track),
                    dispute_track = GREATEST(gateway_settlements.dispute_track, EXCLUDED.dispute_track),
                    updated_at    = now()
                RETURNING org_id, gateway, utr_number, currency, net_minor, settled_date, (xmax = 0) AS inserted_new
            ),
            utr_deltas AS (
                SELECT
                    org_id,
                    gateway,
                    utr_number,
                    MIN(currency) AS currency,
                    SUM(net_minor) AS delta_net,
                    COUNT(*) AS delta_cnt,
                    MIN(settled_date) AS first_date
                FROM upserted
                WHERE inserted_new = TRUE AND utr_number IS NOT NULL AND utr_number <> ''
                GROUP BY org_id, gateway, utr_number
            )
            INSERT INTO utr_clearing_state (
                org_id, gateway, utr_number, currency,
                expected_pg_net_minor, pg_entry_count, first_seen_date, last_updated_at
            )
            SELECT org_id, gateway, utr_number, currency, delta_net, delta_cnt, first_date, now()
            FROM utr_deltas
            ON CONFLICT (org_id, gateway, utr_number) DO UPDATE SET
                expected_pg_net_minor = utr_clearing_state.expected_pg_net_minor + EXCLUDED.expected_pg_net_minor,
                pg_entry_count = utr_clearing_state.pg_entry_count + EXCLUDED.pg_entry_count,
                bank_verified = (
                    utr_clearing_state.bank_entry_count > 0
                    AND ABS((utr_clearing_state.expected_pg_net_minor + EXCLUDED.expected_pg_net_minor) - utr_clearing_state.confirmed_bank_minor) <= 100
                ),
                last_updated_at = now()",
            &[],
        )
        .await?;

    Ok(upserted.max(entries.len() as u64))
}

trait CarryForwardExt {
    fn is_carry_forward_neg_flag(&self) -> bool;
}

impl CarryForwardExt for GatewaySettlement {
    fn is_carry_forward_neg_flag(&self) -> bool {
        self.is_carry_forward_negative
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_numeric_wire_codec_roundtrips_beyond_i64_bounds() {
        let cases = [
            0i128,
            1,
            -1,
            9999,
            10_000,
            -10_000,
            100_000_000,
            i128::from(i64::MAX),
            i128::from(i64::MIN),
            10_000_000_000_000_000_000_000_123_456i128, // > i64::MAX!
            -98_765_432_109_876_543_210_987_654_321i128, // < i64::MIN!
            i128::MAX,
            i128::MIN,
        ];
        for v in cases {
            let mut buf = BytesMut::new();
            PgNumericI128::encode_wire(v, &mut buf);
            let decoded = PgNumericI128::decode_wire(&buf).unwrap();
            assert_eq!(decoded, v, "mismatch for {v}");
        }
    }
}
