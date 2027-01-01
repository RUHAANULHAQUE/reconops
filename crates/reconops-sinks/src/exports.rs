//! Policy-gated dataset & signed audit bundle exporters (Snappy Parquet, Arrow IPC, CSV,
//! JSONL, and RFC 8785 JCS + Ed25519 Merkle Proof Bundles).
//!
//! Strictly enforces `CategoryBlockerPolicy::allow_raw_disk_export` before writing raw rows
//! to disk so multi-user Linux workstations cannot leak unapproved ledgers.

use crate::erp::csv_escape;
use chrono::NaiveDate;
use reconops_core::{CategoryBlockerPolicy, GatewaySettlement};
use reconops_crypto::{AuditChainRecord, SignedMerkleCheckpoint};
use reconops_olap::apply_blocker_to_settlements;
use serde::{Deserialize, Serialize};
use std::path::Path;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ExportError {
    #[error("raw disk export denied by Category Data Blocker policy '{category}' (request approval in TUI)")]
    DiskExportBlockedByPolicy { category: String },
    #[error("OLAP export error: {0}")]
    Olap(#[from] reconops_olap::OlapError),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Jsonl,
    #[cfg(feature = "olap-polars")]
    Parquet,
    #[cfg(feature = "olap-polars")]
    ArrowIpc,
}

/// Serializes blocker-filtered settlements into bytes in the requested format.
pub fn export_settlements_bytes(
    policy: &CategoryBlockerPolicy,
    today: NaiveDate,
    entries: &[GatewaySettlement],
    format: ExportFormat,
) -> Result<Vec<u8>, ExportError> {
    match format {
        ExportFormat::Csv => {
            let filtered = apply_blocker_to_settlements(policy, today, entries);
            let mut out = String::from(
                "id,gateway,order_id,entry_kind,currency,gross_minor,fee_minor,tax_minor,tds_minor,net_minor,settled_date,utr_number\n",
            );
            for e in filtered {
                out.push_str(&format!(
                    "{},{},{},{},{},{},{},{},{},{},{},{}\n",
                    csv_escape(&e.id),
                    csv_escape(e.gateway.canonical_name()),
                    csv_escape(e.order_id.as_deref().unwrap_or("")),
                    e.entry_kind.as_str(),
                    e.net_amount.currency.as_str(),
                    e.gross_amount.minor,
                    e.fee_amount.minor,
                    e.tax_amount.minor,
                    e.tds_amount.minor,
                    e.net_amount.minor,
                    e.settled_date,
                    csv_escape(e.utr_number.as_deref().unwrap_or("")),
                ));
            }
            Ok(out.into_bytes())
        }
        ExportFormat::Jsonl => {
            let filtered = apply_blocker_to_settlements(policy, today, entries);
            let mut buf = Vec::new();
            for e in filtered {
                serde_json::to_writer(&mut buf, &e)?;
                buf.push(b'\n');
            }
            Ok(buf)
        }
        #[cfg(feature = "olap-polars")]
        ExportFormat::Parquet => Ok(reconops_olap::write_settlements_parquet_snappy(
            policy, today, entries,
        )?),
        #[cfg(feature = "olap-polars")]
        ExportFormat::ArrowIpc => Ok(reconops_olap::write_settlements_arrow_ipc(
            policy, today, entries,
        )?),
    }
}

/// Writes exported ledger bytes to disk ONLY if `policy.allow_raw_disk_export == true`.
pub fn export_settlements_to_disk(
    policy: &CategoryBlockerPolicy,
    today: NaiveDate,
    entries: &[GatewaySettlement],
    format: ExportFormat,
    dest: &Path,
) -> Result<usize, ExportError> {
    if !policy.allow_raw_disk_export {
        return Err(ExportError::DiskExportBlockedByPolicy {
            category: policy.name.clone(),
        });
    }
    let bytes = export_settlements_bytes(policy, today, entries, format)?;
    std::fs::write(dest, &bytes)?;
    Ok(bytes.len())
}

/// Self-verifiable offline Audit Bundle combining canonical JCS records and Ed25519 Merkle checkpoints.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedAuditBundle {
    pub schema_version: String,
    pub org_id: uuid::Uuid,
    pub records: Vec<AuditChainRecord>,
    pub checkpoints: Vec<SignedMerkleCheckpoint>,
}

impl SignedAuditBundle {
    pub fn to_pretty_json(&self) -> Result<String, ExportError> {
        Ok(serde_json::to_string_pretty(self)?)
    }
}
