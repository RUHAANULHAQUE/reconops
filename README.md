# ReconOps v2.1 (Rust)

Open-source, anti-bloat, terminal-native **4-way payment reconciliation engine** built in Rust (`edition = "2024"`, `rust-version = "1.90"`). Designed for Backend & Payments Engineers to program, stream, audit, and analyze high-TPS payment pipelines day-to-day on shared multi-user Linux systems.

- **Zero AI / Zero LLMs**: 100% deterministic, offline-capable reconciliation, double-entry accounting, exception triage, and sandboxed Lua 5.4 programmability.
- **Two Separate Binaries**:
  - `reconops`: Standalone local (zero disk residue) & connected client 5-tab `ratatui` TUI + POSIX pipe CLI (`is_terminal()` gated, `BrokenPipe`-safe) with Linux kernel process hardening (`PR_SET_DUMPABLE=0`, `RLIMIT_CORE=0`), pre-Clap CLI secret-flag rejection (`--api-key`/`--token`/`--secret` -> exit `2`), single-threaded env key harvesting, `0600` credential verification, and `\x1b[2J\x1b[3J\x1b[H` scrollback-wiping Argon2id PIN idle auto-lock.
  - `reconopsd`: High-TPS multi-tenant server daemon with Axum HTTP/NDJSON/Webhooks, Tonic gRPC (`protox`, zero external `protoc`), Linux Unix domain socket (`SO_PEERCRED` -> `VERIFIED_UNIX_PEERCRED`), pure-Rust Kafka (`rskafka`), NATS (`async-nats`), Redis Streams, SFTP (`russh` + `russh-sftp`), watched-folder poller (`notify`), micro-batched binary `COPY -> TEMP _ingest_stage -> UPSERT` with exact PostgreSQL `NUMERIC(38,0)` wire encoding, hybrid PostgreSQL multi-tenancy (`SHARED_RLS` + `DEDICATED_SCHEMA` with `statement_cache_capacity(0)` under least-privilege `reconops_app`), and leased `AtomicU64` 4D API-key quotas with instant `watch`-channel Admin Refill/Freeze/Revoke.
- **Pure-Rust Protocol & OLAP Stack**: Vendored C99 Lua 5.4 via `mlua` in `reconops-lua` is the sole intentional C runtime dependency; TLS (`rustls` + `ring`), brokers, SFTP, gRPC, OOXML `.xlsx` (`flate2` `rust_backend`), SWIFT `MT940`, ISO 20022 `CAMT.053`, crypto, and SQL AST guarding avoid OpenSSL, `aws-lc-sys`, `librdkafka-dev`, `libssh2-1-dev`, and external `protoc`.

---

## Workspace Layout (8 Crates)

| Crate | Purpose |
| --- | --- |
| `crates/reconops-crypto` | No-float RFC 8785 JCS (`TEXT`), versioned HKDF + `AES-256-GCM` 44-byte binary AAD Lua Script Vault, per-tenant BLAKE3/SHA-256 audit hash chains, 64-bit PG advisory lock keys, RFC 6962 odd-promotion Merkle trees & chained Ed25519 checkpoints, webhook/telemetry HMACs, Argon2id session lock PINs |
| `crates/reconops-core` | `#![deny(clippy::float_arithmetic)]` `i128` multi-currency & FX arithmetic, 3 orthogonal monotonic state tracks (`CaptureTrack`, `SettlementTrack`, `RefundTrack` + `DisputeTrack`), configurable RBI 2nd/4th Saturday & holiday calendar, programmable MDR/GST/TDS 194-O/TCS Sec 52/surcharge/reserve rules, 4-way multiplicity graph (`1 Order -> 0..N Switch -> 0..M PG -> 0..K UTR`), composite `(org_id, gateway, utr_number)` incremental clearing state, 3-pass matcher (Pass-3 `SUGGESTED_MATCH`), fixed double-entry ERP GL (`1010`/`2190` net-negative cycles, `4810`/`5810` realized FX, `4050` customer surcharge, GSTIN CGST+SGST vs IGST split, hard-capped `5990` tolerance), durable cross-batch tickets, bank UTR proof ceilings, 4-eyes Maker-Checker, bank-verified chargeback `WON`, deterministic zero-AI triage |
| `crates/reconops-parsers` | Strict calendar date validator with DLQ routing, 30-row Indian bank preamble CSV scanner & formula sanitizer, zero-CVE OOXML `.xlsx`, SWIFT `MT940` (`RC`/`RD`/`C`/`D` + multi-line `:86:`), ISO 20022 `CAMT.053` (multi-`<TxDtls>` + `<RvslInd>` flip), NDJSON, and native fast-path adapters for all 6 Indian PGs (**Razorpay, Cashfree, PayU, BillDesk, Paytm, PhonePe**) + Juspay, Pine Labs, Stripe, RazorpayX, Cashfree Payouts, NPCI Switch, Shopify OMS, and HDFC/ICICI/Axis/SBI |
| `crates/reconops-lua` + `lua_adapters/` | Hardened pooled Lua 5.4 (`mlua`) sandbox with opaque `MoneyI128` UserData (blocking float `/`), `ChunkMode::Text` bytecode blocking, stripped `io`/`os`/`package`/`debug`/`collectgarbage`, frozen `string` metatable, linear-time Rust `regex` helpers on `ctx`, 32 MiB RAM + CPU instruction caps, and direct encrypted vault loading |
| `crates/reconops-olap` | `sqlparser` AST guard blocking `read_parquet`/`read_csv`/DDL/DML/unregistered tables, upstream Category Data Blocker row predicates & column masks (`ALLOW`/`REDACT`/`MASK_TAIL4`/`BLAKE3_TOKEN`/`DROP_COLUMN`), isolated `polars-sql` `Int128` execution, `max(post_rls_rows_scanned, rows_returned)` quota metering, Snappy Parquet & Arrow IPC codecs |
| `crates/reconops-sinks` | Tally Prime XML, Zoho Books CSV, NetSuite CSV, policy-gated disk exports & Signed Audit Bundles, signed outbound Webhooks, `rskafka`, `async-nats`, Slack Block Kit, Jira REST v3, PagerDuty Events v2, and `lettre` SMTP |
| `crates/reconops-server` | `reconopsd` daemon, `proto/reconops.proto` + `build.rs` (`protox`), PostgreSQL 16 migration (`migrations/0001_reconops_v2_1.sql`), binary `NUMERIC(38,0)` codec, hybrid `SHARED_RLS` / `DEDICATED_SCHEMA` router, leased 4D quotas, and live PG 16 integration suite |
| `crates/reconops-cli` | `reconops` CLI & 5-tab `ratatui` TUI, Linux memory/credential hardening, Unix `SO_PEERCRED` + HMAC TCP client, and Built-In Interactive Admin Demo (`demo-admin`) |

---

## Quick Start

### 1. Build & Test Locally

```bash
# Build both binaries
cargo build --workspace

# Run the Built-In Interactive Admin Demo TUI (zero-disk in-memory simulation)
cargo run -p reconops-cli -- demo-admin

# Run non-interactive Admin Demo verification
cargo run -p reconops-cli -- demo-admin --headless-check

# Pipe guarded Polars SQL directly into POSIX tools (BrokenPipe-safe)
cargo run -p reconops-cli -- sql --demo-data \
  --query "SELECT gateway, net_minor FROM pg_settlements" | head -n 3
```

### 2. PostgreSQL 16 Multi-Tenant Setup (`reconopsd`)

ReconOps enforces strict role separation: migrations run as `reconops_migrator`, while `reconopsd` and integration tests run as least-privilege `reconops_app` (`NOSUPERUSER NOBYPASSRLS`):

```bash
sudo -u postgres psql -c "CREATE ROLE reconops_migrator LOGIN CREATEDB CREATEROLE PASSWORD 'reconops_migrator_pw';"
sudo -u postgres psql -c "CREATE ROLE reconops_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD 'reconops_app_pw';"
sudo -u postgres createdb -O reconops_migrator reconops_dev
sudo -u postgres createdb -O reconops_migrator reconops_test
sudo -u postgres psql -d reconops_dev -c "CREATE EXTENSION IF NOT EXISTS pgcrypto; GRANT ALL ON SCHEMA public TO reconops_migrator;"
sudo -u postgres psql -d reconops_test -c "CREATE EXTENSION IF NOT EXISTS pgcrypto; GRANT ALL ON SCHEMA public TO reconops_migrator;"

PGPASSWORD=reconops_migrator_pw psql -h 127.0.0.1 -U reconops_migrator -d reconops_dev -v ON_ERROR_STOP=1 -f migrations/0001_reconops_v2_1.sql
PGPASSWORD=reconops_migrator_pw psql -h 127.0.0.1 -U reconops_migrator -d reconops_test -v ON_ERROR_STOP=1 -f migrations/0001_reconops_v2_1.sql

# Run full workspace unit + live PostgreSQL 16 integration tests and strict Clippy
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

### 3. Running `reconopsd` & Connecting with `0600` Credentials

```bash
# Start daemon with both local Linux Unix socket (SO_PEERCRED) and TCP HTTP
RECONOPS_DATABASE_URL="postgres://reconops_app:reconops_app_pw@127.0.0.1:5432/reconops_dev" \
RECONOPS_HTTP_ADDR="127.0.0.1:8080" \
RECONOPS_UNIX_SOCKET="/tmp/reconopsd.sock" \
./target/debug/reconopsd

# Store API key strictly in a 0600 file (CLI secret flags like --api-key are hard-rejected with exit code 2)
mkdir -p ~/.config/reconops
printf "RECONOPS_API_KEY=<your_api_key>\n" > ~/.config/reconops/credentials
chmod 0600 ~/.config/reconops/credentials

# Connect over kernel-verified Unix domain socket (VERIFIED_UNIX_PEERCRED)
./target/debug/reconops connect --endpoint unix:///tmp/reconopsd.sock --action whoami
```

---

## License

Dual-licensed under **[MIT](LICENSE-MIT)** OR **[Apache-2.0](LICENSE-APACHE)**.
