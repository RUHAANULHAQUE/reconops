//! `reconops`: Local-First, Multi-User Hardened Payment Reconciliation CLI & `ratatui` TUI.
//!
//! Security & Unix Pipe Guarantees (RFC v2.1 §3.1 & §8):
//! - Synchronous `fn main()` (NO `#[tokio::main]`): hardens `PR_SET_DUMPABLE=0` and `RLIMIT_CORE=0`,
//!   rejects `--api-key`/`--token`/`--secret` CLI flags (exit 2), and harvests & clears
//!   `RECONOPS_API_KEY` from process env BEFORE spawning Tokio or Rayon threads.
//! - Gates all ANSI styling behind `std::io::stdout().is_terminal()` and handles
//!   `io::ErrorKind::BrokenPipe` cleanly with exit code `0` when piped into `head`/`jq`.

mod client;
mod demo;
mod security;
mod tui;

use clap::{Parser, Subcommand};
use demo::{DemoWorkspaceState, run_headless_demo_check};
use reconops_core::{
    CategoryBlockerPolicy, MatcherConfig, TenantBankingCalendar, default_indian_fee_rules,
    run_four_way_reconciliation,
};
use reconops_crypto::{verify_checkpoint_chain, verify_tenant_audit_chain};
use reconops_parsers::{
    parse_bank_statement_table, parse_csv_with_preamble_scan, parse_gateway_settlement_table,
    parse_orders_table,
};
use reconops_sinks::{ExportFormat, SignedAuditBundle, export_settlements_to_disk};
use security::{
    harden_linux_process, harvest_env_api_key_single_threaded, reject_cli_secret_flags,
    resolve_api_key,
};
#[cfg(feature = "olap-polars")]
use std::io::Read;
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use zeroize::Zeroizing;

#[derive(Parser)]
#[command(
    name = "reconops",
    version = "2.1.0",
    about = "Open-source, anti-bloat, terminal-native 4-way payment reconciliation engine (zero AI)"
)]
struct Cli {
    /// Optional path to 0600 credentials file (defaults to ~/.config/reconops/credentials)
    #[arg(long, global = true)]
    credentials_file: Option<PathBuf>,

    /// Read API key securely from stdin into Zeroizing memory (avoids CLI argv leakage)
    #[arg(long, global = true, default_value_t = false)]
    credentials_stdin: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run Standalone Local 4-way reconciliation across OMS, PG, and Bank CSV/XLSX/MT940/CAMT files (zero disk residue)
    Reconcile {
        #[arg(long)]
        orders: Option<PathBuf>,
        #[arg(long)]
        pg: PathBuf,
        #[arg(long)]
        bank: Option<PathBuf>,
        #[arg(long, default_value = "2026-06-15")]
        as_of: String,
    },
    /// Execute guarded Polars SQL over local CSV/NDJSON/stdin (blocks read_parquet/DDL; BrokenPipe-safe)
    Sql {
        /// Read-only SELECT query over `orders`, `pg_settlements`, `bank_statements`
        #[arg(long)]
        query: String,
        /// Optional PG settlements CSV file (reads stdin CSV/JSONL or built-in demo rows if omitted)
        #[arg(long)]
        pg: Option<PathBuf>,
        /// Emit synthetic demo dataset rows (useful for pipe testing `| head -n 3`)
        #[arg(long)]
        demo_data: bool,
    },
    /// Policy-gated export (refuses raw disk export unless policy permits it)
    Export {
        #[arg(long)]
        pg: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long, default_value = "csv")]
        format: String,
        #[arg(long)]
        admin_override: bool,
    },
    /// Offline cryptographic verification of a Signed Audit Bundle (RFC 8785 JCS + Ed25519 Merkle)
    VerifyAudit {
        #[arg(long)]
        bundle: PathBuf,
    },
    /// Connect to a remote or local Unix-socket `reconopsd` daemon using 0600 credentials
    Connect {
        /// Endpoint URL: `unix:///path/to/reconopsd.sock` (SO_PEERCRED) or `http://127.0.0.1:8080`
        #[arg(long, default_value = "http://127.0.0.1:8080")]
        endpoint: String,
        /// Sub-action: `whoami`, `verify-audit`, or `sql`
        #[arg(long, default_value = "whoami")]
        action: String,
        /// SQL query when `--action sql`
        #[arg(long)]
        sql: Option<String>,
    },
    /// Launch the interactive 5-tab ratatui TUI with idle auto-lock
    Tui {
        #[arg(long, default_value_t = 300)]
        idle_lock_secs: u64,
        #[arg(long, default_value = "1234")]
        session_pin: String,
    },
    /// Built-In Interactive Admin Demo showcasing all 6 Indian PGs, Lua vault, Blockers, Quotas & Merkle
    DemoAdmin {
        /// Execute all Admin Demo assertions non-interactively without launching TTY TUI
        #[arg(long)]
        headless_check: bool,
        #[arg(long, default_value_t = 300)]
        idle_lock_secs: u64,
        #[arg(long, default_value = "1234")]
        session_pin: String,
    },
}

/// Writes a line to stdout, returning `Ok(false)` cleanly on `BrokenPipe` (`SIGPIPE`) so piping
/// into `head -n 3` exits `0` without panicking.
fn write_stdout_line(line: &str) -> io::Result<bool> {
    let mut out = io::stdout().lock();
    match writeln!(out, "{line}") {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(false),
        Err(e) => Err(e),
    }
}

fn main() -> ExitCode {
    // 1. Linux kernel process hardening BEFORE any allocations or threads
    harden_linux_process();

    // 2. Pre-Clap argv scan hard-rejecting `--api-key` / `--token` / `--secret` (exit code 2)
    let raw_args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if let Err(e) = reject_cli_secret_flags(&raw_args) {
        let _ = writeln!(io::stderr(), "security error: {e}");
        return ExitCode::from(2);
    }

    // 3. Single-threaded harvest & removal of RECONOPS_API_KEY BEFORE spawning Tokio/Rayon!
    let harvested_env_key: Option<Zeroizing<String>> = harvest_env_api_key_single_threaded();

    // Reset SIGPIPE to default ignore so write() returns BrokenPipe instead of aborting
    #[cfg(target_os = "linux")]
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }

    let cli = Cli::parse();
    reconops_sinks::ensure_rustls_ring_provider();

    match run_cli(cli, harvested_env_key) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            let _ = writeln!(io::stderr(), "error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run_cli(cli: Cli, harvested_env_key: Option<Zeroizing<String>>) -> anyhow::Result<()> {
    let is_tty = io::stdout().is_terminal();

    match cli.command {
        Commands::Reconcile {
            orders,
            pg,
            bank,
            as_of,
        } => {
            let org_id = uuid::Uuid::now_v7();
            let as_of_date = chrono::NaiveDate::parse_from_str(&as_of, "%Y-%m-%d")?;
            let pg_csv = std::fs::read_to_string(&pg)?;
            let pg_tbl = parse_csv_with_preamble_scan(&pg_csv);
            let (pg_rows, mut dlq) =
                parse_gateway_settlement_table(org_id, &pg.display().to_string(), None, &pg_tbl);

            let order_rows = if let Some(ord_path) = orders {
                let raw = std::fs::read_to_string(&ord_path)?;
                let tbl = parse_csv_with_preamble_scan(&raw);
                let (o, d) = parse_orders_table(org_id, &ord_path.display().to_string(), None, &tbl);
                dlq.extend(d);
                o
            } else {
                Vec::new()
            };

            let bank_rows = if let Some(bank_path) = bank {
                let raw = std::fs::read_to_string(&bank_path)?;
                let tbl = parse_csv_with_preamble_scan(&raw);
                let (b, d) = parse_bank_statement_table(
                    org_id,
                    "BANK",
                    "DEFAULT_ACCT",
                    &bank_path.display().to_string(),
                    &tbl,
                );
                dlq.extend(d);
                b
            } else {
                Vec::new()
            };

            let out = run_four_way_reconciliation(
                &MatcherConfig::new(org_id, as_of_date),
                &TenantBankingCalendar::india_rbi_default(),
                &default_indian_fee_rules(),
                &order_rows,
                &[],
                &pg_rows,
                &bank_rows,
                None,
            );

            let summary = serde_json::json!({
                "checkpoint": out.checkpoint,
                "dlq_count": dlq.len(),
                "exceptions_count": out.exceptions.len(),
                "suggested_matches_count": out.suggested_matches.len()
            });
            let line = if is_tty {
                serde_json::to_string_pretty(&summary)?
            } else {
                serde_json::to_string(&summary)?
            };
            let _ = write_stdout_line(&line)?;
            Ok(())
        }

        Commands::Sql {
            query,
            pg,
            demo_data,
        } => {
            #[cfg(not(feature = "olap-polars"))]
            {
                let _ = (query, pg, demo_data);
                anyhow::bail!("reconops built without olap-polars feature");
            }
            #[cfg(feature = "olap-polars")]
            {
                let org_id = uuid::Uuid::now_v7();
                let today = chrono::Utc::now().date_naive();
                let (orders, pg_rows, bank_rows, policy) = if demo_data {
                    let d = DemoWorkspaceState::build_default()?;
                    (d.orders, d.pg_settlements, d.bank_statements, d.admin_policy)
                } else if let Some(pg_path) = pg {
                    let raw = std::fs::read_to_string(&pg_path)?;
                    let tbl = parse_csv_with_preamble_scan(&raw);
                    let (rows, _) =
                        parse_gateway_settlement_table(org_id, &pg_path.display().to_string(), None, &tbl);
                    (Vec::new(), rows, Vec::new(), CategoryBlockerPolicy::admin_full(org_id))
                } else {
                    // Read CSV from piped stdin when not a TTY
                    let mut raw = String::new();
                    if !io::stdin().is_terminal() {
                        io::stdin().read_to_string(&mut raw)?;
                    }
                    let tbl = parse_csv_with_preamble_scan(&raw);
                    let (rows, _) = parse_gateway_settlement_table(org_id, "stdin", None, &tbl);
                    (Vec::new(), rows, Vec::new(), CategoryBlockerPolicy::admin_full(org_id))
                };

                let ds = reconops_olap::OlapDataset {
                    orders: &orders,
                    pg_settlements: &pg_rows,
                    bank_statements: &bank_rows,
                };
                let res = reconops_olap::execute_guarded_sql(&query, &policy, today, &ds)?;
                // Emit one JSON line per row for POSIX piping (`| head -n 3`, `| jq`)
                for row in res.rows {
                    let mut obj = serde_json::Map::new();
                    for (col, val) in res.columns.iter().zip(row) {
                        obj.insert(col.clone(), val);
                    }
                    let line = serde_json::to_string(&serde_json::Value::Object(obj))?;
                    if !write_stdout_line(&line)? {
                        // Clean BrokenPipe exit 0!
                        return Ok(());
                    }
                }
                Ok(())
            }
        }

        Commands::Export {
            pg,
            out,
            format,
            admin_override,
        } => {
            let org_id = uuid::Uuid::now_v7();
            let raw = std::fs::read_to_string(&pg)?;
            let tbl = parse_csv_with_preamble_scan(&raw);
            let (rows, _) = parse_gateway_settlement_table(org_id, &pg.display().to_string(), None, &tbl);
            let policy = if admin_override {
                CategoryBlockerPolicy::admin_full(org_id)
            } else {
                CategoryBlockerPolicy::payments_engineer_default(org_id)
            };
            let fmt = match format.to_ascii_lowercase().as_str() {
                "csv" => ExportFormat::Csv,
                "jsonl" => ExportFormat::Jsonl,
                #[cfg(feature = "olap-polars")]
                "parquet" => ExportFormat::Parquet,
                #[cfg(feature = "olap-polars")]
                "arrow" | "ipc" => ExportFormat::ArrowIpc,
                other => anyhow::bail!("unsupported export format '{other}'"),
            };
            let written =
                export_settlements_to_disk(&policy, chrono::Utc::now().date_naive(), &rows, fmt, &out)?;
            let _ = write_stdout_line(&format!("exported {written} bytes to {}", out.display()))?;
            Ok(())
        }

        Commands::VerifyAudit { bundle } => {
            let raw = std::fs::read_to_string(&bundle)?;
            let parsed: SignedAuditBundle = serde_json::from_str(&raw)?;
            let ver = verify_tenant_audit_chain(parsed.org_id, &parsed.records);
            anyhow::ensure!(ver.valid, "audit chain invalid: {:?}", ver.reason);
            verify_checkpoint_chain(parsed.org_id, &parsed.checkpoints, None)?;
            let tip = parsed
                .records
                .last()
                .map(|r| r.entry_hash.as_str())
                .unwrap_or("GENESIS");
            let _ = write_stdout_line(&format!(
                "VALID audit bundle org={} records={} checkpoints={} tip={tip}",
                parsed.org_id,
                ver.checked,
                parsed.checkpoints.len(),
            ))?;
            Ok(())
        }

        Commands::Connect {
            endpoint,
            action,
            sql,
        } => {
            let api_key = resolve_api_key(
                cli.credentials_file.as_deref(),
                cli.credentials_stdin,
                harvested_env_key,
            )?;
            // Now that env is clean & key is Zeroizing, build Tokio runtime
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            rt.block_on(async move {
                let c = client::ServerClient::new(endpoint, api_key)?;
                let val = match action.as_str() {
                    "whoami" => c.get_json("/v2/whoami").await?,
                    "verify-audit" => c.get_json("/v2/audit/verify").await?,
                    "sql" => {
                        let q = sql.ok_or_else(|| anyhow::anyhow!("--sql required for --action sql"))?;
                        c.post_json("/v2/olap/sql", &serde_json::json!({ "sql": q }))
                            .await?
                    }
                    other => anyhow::bail!("unknown connect action '{other}'"),
                };
                let out = if is_tty {
                    serde_json::to_string_pretty(&val)?
                } else {
                    serde_json::to_string(&val)?
                };
                let _ = write_stdout_line(&out)?;
                Ok::<(), anyhow::Error>(())
            })
        }

        Commands::Tui {
            idle_lock_secs,
            session_pin,
        } => {
            let state = DemoWorkspaceState::build_default()?;
            tui::run_interactive_tui(state, idle_lock_secs, &session_pin, cli.credentials_file)
        }

        Commands::DemoAdmin {
            headless_check,
            idle_lock_secs,
            session_pin,
        } => {
            if headless_check {
                let summary = run_headless_demo_check()?;
                let _ = write_stdout_line(&summary)?;
                Ok(())
            } else {
                let state = DemoWorkspaceState::build_default()?;
                tui::run_interactive_tui(state, idle_lock_secs, &session_pin, cli.credentials_file)
            }
        }
    }
}
