//! Clean, anti-bloat, keyboard-driven 5-tab `ratatui` TUI with Scrollback-Wiping Argon2id PIN
//! Idle Auto-Lock (RFC v2.1 §3.1 & §8).
//!
//! Tabs:
//!   1. Live Streams & Ops Overview (non-netted Receivable-at-Risk vs Unallocated-Cash-Liability)
//!   2. 4-Way Reconciliation & Exceptions (deterministic zero-AI triage + ERP balanced vouchers)
//!   3. Polars SQL & Category Data Blocker Views (live Admin vs Engineer toggle `[v]`)
//!   4. Encrypted Lua Vault, API Keys & Maker-Checker Governance (`[a]` approve/refill, `[r]` request)
//!   5. Immutable Audit Hash Chain, Ed25519 Merkle Checkpoints & Lineage
//!
//! Security: On idle timeout (or pressing `[l]`), the TUI immediately emits `\x1b[2J\x1b[3J\x1b[H`
//! to wipe terminal scrollback, pauses all ledger rendering, and requires a valid Argon2id session
//! PIN plus re-verifying the `0600` credentials file (if configured) before resuming.

use crate::demo::DemoWorkspaceState;
use crate::security::verify_0600_credential_file;
use crossterm::event::{self, Event, KeyCode, KeyEventKind};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Cell, Paragraph, Row, Table, Tabs, Wrap};
use reconops_core::{MakerCheckerAction, MakerCheckerRequest, QuotaDimension, diagnose_exception};
use reconops_crypto::{hash_session_pin, verify_session_pin};
use reconops_olap::apply_blocker_to_settlements;
use std::io::{self, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const SCROLLBACK_WIPE_ANSI: &str = "\x1b[2J\x1b[3J\x1b[H";

/// Manages TUI idle auto-lock state with Argon2id PIN verification & `0600` credential re-check.
pub struct TuiLockGuard {
    pub locked: bool,
    pub idle_timeout: Duration,
    pub last_activity: Instant,
    pin_verifier: String,
    pin_input: Zeroizing<String>,
    pub credentials_file: Option<PathBuf>,
    pub lock_error: Option<String>,
}

impl TuiLockGuard {
    pub fn new(
        idle_secs: u64,
        session_pin: &str,
        credentials_file: Option<PathBuf>,
    ) -> anyhow::Result<Self> {
        let pin_verifier = hash_session_pin(session_pin)?;
        Ok(Self {
            locked: false,
            idle_timeout: Duration::from_secs(idle_secs.max(15)),
            last_activity: Instant::now(),
            pin_verifier,
            pin_input: Zeroizing::new(String::new()),
            credentials_file,
            lock_error: None,
        })
    }

    pub fn touch(&mut self) {
        self.last_activity = Instant::now();
    }

    pub fn should_auto_lock(&self) -> bool {
        !self.locked && self.last_activity.elapsed() >= self.idle_timeout
    }

    /// Triggers lock mode, wipes scrollback via `\x1b[2J\x1b[3J\x1b[H`, and clears input buffer.
    pub fn lock_and_wipe<W: Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.locked = true;
        self.pin_input.clear();
        self.lock_error = None;
        writer.write_all(SCROLLBACK_WIPE_ANSI.as_bytes())?;
        writer.flush()
    }

    pub fn push_pin_char(&mut self, c: char) {
        if self.pin_input.len() < 32 {
            self.pin_input.push(c);
        }
    }

    pub fn pop_pin_char(&mut self) {
        self.pin_input.pop();
    }

    pub fn masked_pin_display(&self) -> String {
        "*".repeat(self.pin_input.len())
    }

    /// Verifies Argon2id PIN AND re-verifies the `0600` credentials file before unlocking.
    pub fn attempt_unlock(&mut self) -> bool {
        let ok = verify_session_pin(self.pin_input.as_str(), &self.pin_verifier).unwrap_or(false);
        self.pin_input.clear();
        if !ok {
            self.lock_error = Some("Invalid session lock PIN".to_string());
            return false;
        }
        if let Some(ref cred_path) = self.credentials_file
            && let Err(e) = verify_0600_credential_file(cred_path)
        {
            self.lock_error = Some(format!("0600 credential re-check failed: {e}"));
            return false;
        }
        self.locked = false;
        self.lock_error = None;
        self.touch();
        true
    }
}

/// Launches the interactive 5-tab `ratatui` TUI (anti-bloat terminal palette).
pub fn run_interactive_tui(
    mut state: DemoWorkspaceState,
    idle_lock_secs: u64,
    session_pin: &str,
    credentials_file: Option<PathBuf>,
) -> anyhow::Result<()> {
    let mut lock = TuiLockGuard::new(idle_lock_secs, session_pin, credentials_file)?;
    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen)?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;

    let mut active_tab: usize = 0;
    let mut selected_row: usize = 0;
    let mut lock_screen_drawn = false;

    let res = loop {
        if lock.should_auto_lock() {
            let _ = lock.lock_and_wipe(terminal.backend_mut());
            let _ = terminal.clear();
            lock_screen_drawn = false;
        }

        // While locked, NEVER render ledger frames and pause periodic 200ms ticks —
        // draw the lock screen once per state change and block cleanly until keypress.
        if lock.locked {
            if !lock_screen_drawn {
                terminal.draw(|f| draw_lock_screen(f, &lock))?;
                lock_screen_drawn = true;
            }
            if let Event::Key(key) = event::read()? {
                if key.kind != KeyEventKind::Press {
                    continue;
                }
                match key.code {
                    KeyCode::Char(c) => {
                        lock.push_pin_char(c);
                        lock_screen_drawn = false;
                    }
                    KeyCode::Backspace => {
                        lock.pop_pin_char();
                        lock_screen_drawn = false;
                    }
                    KeyCode::Enter => {
                        let _ = lock.attempt_unlock();
                        lock_screen_drawn = false;
                    }
                    KeyCode::Esc => break Ok(()),
                    _ => {}
                }
            }
            continue;
        }

        terminal.draw(|f| draw_main_ui(f, &state, active_tab, selected_row))?;

        if event::poll(Duration::from_millis(200))?
            && let Event::Key(key) = event::read()?
        {
            if key.kind != KeyEventKind::Press {
                continue;
            }

            lock.touch();
            match key.code {
                KeyCode::Char('q') => break Ok(()),
                KeyCode::Char('1') => {
                    active_tab = 0;
                    selected_row = 0;
                }
                KeyCode::Char('2') => {
                    active_tab = 1;
                    selected_row = 0;
                }
                KeyCode::Char('3') => {
                    active_tab = 2;
                    selected_row = 0;
                }
                KeyCode::Char('4') => {
                    active_tab = 3;
                    selected_row = 0;
                }
                KeyCode::Char('5') => {
                    active_tab = 4;
                    selected_row = 0;
                }
                KeyCode::Tab => {
                    active_tab = (active_tab + 1) % 5;
                    selected_row = 0;
                }
                KeyCode::Char('j') | KeyCode::Down => {
                    selected_row = selected_row.saturating_add(1);
                }
                KeyCode::Char('k') | KeyCode::Up => {
                    selected_row = selected_row.saturating_sub(1);
                }
                KeyCode::Char('l') => {
                    let _ = lock.lock_and_wipe(terminal.backend_mut());
                    let _ = terminal.clear();
                    lock_screen_drawn = false;
                }
                KeyCode::Char('v') => {
                    state.active_as_engineer = !state.active_as_engineer;
                    state.status_banner = format!(
                        "Switched Category Blocker View -> {} (allow_raw_disk_export={})",
                        state.active_policy().name,
                        state.active_policy().allow_raw_disk_export
                    );
                }
                KeyCode::Char('a') => {
                    if state.approve_next_pending().is_none() {
                        state.status_banner = "No pending Maker-Checker requests left.".into();
                    }
                }
                KeyCode::Char('r') => {
                    if let Some(eng) = state.api_keys.get(1) {
                        state.maker_checker_queue.push(MakerCheckerRequest::submit(
                            state.org_id,
                            MakerCheckerAction::AccessOrQuotaOrExportRequest {
                                api_key_id: eng.key_id,
                                requested_category_name: None,
                                requested_quota_dimension: Some(QuotaDimension::RowsRead),
                                requested_refill_amount: Some(50_000),
                                requested_raw_disk_export: false,
                            },
                            eng.label.clone(),
                            "In-TUI engineer quota refill request".into(),
                            chrono::Utc::now(),
                        ));
                        state.status_banner =
                            "Submitted new In-TUI Quota Refill Request (press [a] as Admin to approve)."
                                .into();
                    }
                }
                _ => {}
            }
        }
    };

    disable_raw_mode()?;
    let _ = terminal.backend_mut().write_all(SCROLLBACK_WIPE_ANSI.as_bytes());
    execute!(terminal.backend_mut(), LeaveAlternateScreen)?;
    terminal.show_cursor()?;
    res
}

fn draw_lock_screen(f: &mut ratatui::Frame<'_>, lock: &TuiLockGuard) {
    let area = f.area();
    let msg = vec![
        Line::from(Span::styled(
            "RECONOPS v2.1 — SESSION LOCKED (SCROLLBACK WIPED)",
            Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
        Line::from("Background ledger rendering is paused for multi-user Linux data hygiene."),
        Line::from(format!("Enter Session PIN: {}", lock.masked_pin_display())),
        Line::from(""),
        Line::from(Span::styled(
            lock.lock_error.as_deref().unwrap_or("Press [Enter] to verify Argon2id PIN + 0600 credentials, or [Esc] to exit."),
            Style::default().fg(if lock.lock_error.is_some() { Color::Red } else { Color::DarkGray }),
        )),
    ];
    let p = Paragraph::new(msg)
        .block(Block::default().borders(Borders::ALL).title(" Idle Auto-Lock "))
        .wrap(Wrap { trim: true });
    f.render_widget(p, area);
}

fn draw_main_ui(
    f: &mut ratatui::Frame<'_>,
    state: &DemoWorkspaceState,
    active_tab: usize,
    selected_row: usize,
) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(10),
            Constraint::Length(3),
        ])
        .split(f.area());

    let titles = [
        "1:Streams & Ops",
        "2:4-Way Recon",
        "3:SQL & Blockers",
        "4:Lua & Admin",
        "5:Audit & Merkle",
    ];
    let tabs = Tabs::new(titles)
        .block(Block::default().borders(Borders::ALL).title(format!(
            " ReconOps v2.1 | View: {} | Zero-AI Pure Rust ",
            state.active_policy().name
        )))
        .select(active_tab)
        .highlight_style(Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD));
    f.render_widget(tabs, chunks[0]);

    match active_tab {
        0 => {
            let cp = &state.recon_output.checkpoint;
            let text = vec![
                Line::from(format!(
                    "Orders: {} | 4-Way Bank Verified: {} | Switch Attempts: {} | PG Entries: {} | Bank Lines: {}",
                    cp.total_orders,
                    cp.four_way_verified_orders,
                    cp.switch_attempts_checked,
                    cp.pg_entries_checked,
                    cp.bank_lines_checked
                )),
                Line::from(""),
                Line::from(Span::styled(
                    format!("Receivable at Risk (non-netted):         {}", cp.receivable_at_risk),
                    Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
                )),
                Line::from(Span::styled(
                    format!("Unallocated Cash Liability (non-netted): {}", cp.unallocated_cash_liability),
                    Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
                )),
                Line::from(""),
                Line::from(format!("Open Exceptions: {} | Pass-3 Suggested Matches: {}", cp.open_exceptions, cp.suggested_matches_pending)),
                Line::from(format!("Balanced ERP Vouchers Ready: {} (all 6 Indian PGs + net-negative 2190 supported)", state.erp_vouchers.len())),
                Line::from(format!("Encrypted Lua Engine: {}", state.encrypted_lua_summary)),
            ];
            f.render_widget(
                Paragraph::new(text)
                    .block(Block::default().borders(Borders::ALL).title(" Live Clearing & Exposure Summary "))
                    .wrap(Wrap { trim: true }),
                chunks[1],
            );
        }
        1 => {
            let rows: Vec<Row> = state
                .recon_output
                .exceptions
                .iter()
                .enumerate()
                .map(|(i, ex)| {
                    let diag = diagnose_exception(ex);
                    let style = if i == selected_row {
                        Style::default().bg(Color::DarkGray)
                    } else {
                        Style::default()
                    };
                    Row::new(vec![
                        Cell::from(format!("{:?}", ex.severity)),
                        Cell::from(format!("{:?}", ex.exception_type)),
                        Cell::from(ex.gateway.as_ref().map(|g| g.display_name()).unwrap_or("-")),
                        Cell::from(ex.variance_amount.format_display()),
                        Cell::from(diag.root_cause_code),
                    ])
                    .style(style)
                })
                .collect();
            let table = Table::new(
                rows,
                [
                    Constraint::Length(12),
                    Constraint::Length(22),
                    Constraint::Length(12),
                    Constraint::Length(16),
                    Constraint::Min(20),
                ],
            )
            .header(
                Row::new(["Severity", "Exception", "Gateway", "Variance", "Deterministic Code"])
                    .style(Style::default().add_modifier(Modifier::BOLD)),
            )
            .block(Block::default().borders(Borders::ALL).title(" 4-Way Reconciliation Exceptions (Zero-AI Triage) "));
            f.render_widget(table, chunks[1]);
        }
        2 => {
            let filtered = apply_blocker_to_settlements(
                state.active_policy(),
                state.as_of_date,
                &state.pg_settlements,
            );
            let rows: Vec<Row> = filtered
                .iter()
                .map(|e| {
                    Row::new(vec![
                        Cell::from(e.gateway.display_name().to_string()),
                        Cell::from(e.order_id.clone().unwrap_or_default()),
                        Cell::from(e.net_amount.format_display()),
                        Cell::from(e.utr_number.clone().unwrap_or_default()),
                    ])
                })
                .collect();
            let table = Table::new(
                rows,
                [
                    Constraint::Length(14),
                    Constraint::Length(16),
                    Constraint::Length(16),
                    Constraint::Min(18),
                ],
            )
            .header(
                Row::new(["Gateway", "Order", "Net Amount", "UTR (Blocker Masked)"])
                    .style(Style::default().add_modifier(Modifier::BOLD)),
            )
            .block(Block::default().borders(Borders::ALL).title(format!(
                " Upstream Category Blocker Preview ({} / {} rows visible) — [v] Toggle Admin/Engineer ",
                filtered.len(),
                state.pg_settlements.len()
            )));
            f.render_widget(table, chunks[1]);
        }
        3 => {
            let mut lines = vec![
                Line::from(format!("Encrypted Lua Script Vault: {}", state.encrypted_lua_summary)),
                Line::from(""),
                Line::from(Span::styled("API Keys & 4D Quotas:", Style::default().add_modifier(Modifier::BOLD))),
            ];
            for k in &state.api_keys {
                lines.push(Line::from(format!(
                    "  {} [{}] status={} | req={}/{} | rows_read={}/{}",
                    k.label, k.category, k.status, k.requests_used, k.requests_limit, k.rows_read_used, k.rows_read_limit
                )));
            }
            lines.push(Line::from(""));
            lines.push(Span::styled("Maker-Checker & In-TUI Request Queue ([r] Request | [a] Approve):", Style::default().add_modifier(Modifier::BOLD)).into());
            for req in &state.maker_checker_queue {
                lines.push(Line::from(format!(
                    "  [{:?}] maker={} | reason={}",
                    req.status, req.maker_actor_id, req.maker_reason
                )));
            }
            f.render_widget(
                Paragraph::new(lines)
                    .block(Block::default().borders(Borders::ALL).title(" Admin Governance, Quotas & Encrypted Lua "))
                    .wrap(Wrap { trim: true }),
                chunks[1],
            );
        }
        _ => {
            let mut lines = vec![
                Line::from(format!(
                    "RFC 8785 TEXT JCS Audit Chain: {} records verified | Chained Ed25519 Merkle Checkpoints: {}",
                    state.audit_records.len(),
                    state.merkle_checkpoints.len()
                )),
                Line::from(""),
            ];
            for r in &state.audit_records {
                lines.push(Line::from(format!(
                    "  #{} hash={}.. prev={}.. jcs={}",
                    r.id,
                    &r.entry_hash[..14],
                    &r.prev_hash[..r.prev_hash.len().min(14)],
                    &r.entry_jcs[..r.entry_jcs.len().min(48)]
                )));
            }
            for ck in &state.merkle_checkpoints {
                lines.push(Line::from(format!(
                    "  Merkle Checkpoint #{} size={} root={}..",
                    ck.checkpoint_seq,
                    ck.tree_size,
                    &hex::encode(ck.merkle_root)[..16]
                )));
            }
            f.render_widget(
                Paragraph::new(lines)
                    .block(Block::default().borders(Borders::ALL).title(" Immutable Provenance & Merkle Verification "))
                    .wrap(Wrap { trim: true }),
                chunks[1],
            );
        }
    }

    let footer = Paragraph::new(state.status_banner.as_str())
        .block(Block::default().borders(Borders::ALL).title(" Keys: [1-5] Tabs | [v] Blocker View | [r] Request Quota | [a] Approve | [l] Lock | [q] Quit "));
    f.render_widget(footer, chunks[2]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_lock_wipes_scrollback_and_verifies_argon2id_pin() {
        let mut lock = TuiLockGuard::new(60, "246810", None).unwrap();
        let mut sink = Vec::new();
        lock.lock_and_wipe(&mut sink).unwrap();
        assert!(lock.locked);
        assert_eq!(String::from_utf8_lossy(&sink), SCROLLBACK_WIPE_ANSI);

        for c in "000000".chars() {
            lock.push_pin_char(c);
        }
        assert!(!lock.attempt_unlock());
        assert!(lock.locked);

        for c in "246810".chars() {
            lock.push_pin_char(c);
        }
        assert!(lock.attempt_unlock());
        assert!(!lock.locked);
    }
}
