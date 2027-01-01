# ReconOps v2.1 — Deterministic 4-Way Payment Reconciliation Console

ReconOps v2.1 is an integer-exact, zero-AI payment reconciliation engine and 5-tab operator console migrated to **TypeScript + Node.js + Express + Vite + React + Tailwind CSS**.

## Core Capabilities
- **Exact Integer Paisa Arithmetic (`BigInt`)**: Zero floating-point drift across MDR, 18% GST, TDS/TCS, and double-entry accounting.
- **4-Way Reconciliation Engine**: Matches OMS Orders, Payment Gateway Settlements (Razorpay, Cashfree, PhonePe, BillDesk, Paytm, PayU), Bank Statement UTR credits, and Double-Entry ERP Vouchers using composite `(gateway, utr)` clearing keys and non-netted `Receivable at Risk` vs. `Unallocated Cash Liability` exposure tracking.
- **Deterministic Zero-AI Triage**: Root-cause classification (`RC_DUPLICATE_CAPTURE`, `RC_FEE_OVERCHARGE`, `RC_MISSING_BANK_CREDIT`, `RC_ORPHAN_PG_ENTRY`, `RC_T_PLUS_N_IN_TRANSIT`) with structured gateway escalation drafts.
- **Double-Entry ERP Vouchers & Exporters**: Exact `Dr = Cr` journals supporting PayU net-negative `2190` carry-forward, intra-state CGST (`1311`) + SGST (`1312`) vs. inter-state IGST (`1310`) splits, and safe exports to Tally Prime XML, Zoho Books CSV, and NetSuite CSV (with XML escaping and CSV formula neutralization).
- **Upstream Category Data Blocker & Read-Only SQL Workbench**: Role-scoped gateway filtering, `MASK_TAIL4` / `BLAKE3_TOKEN` / `REDACT` / `DROP_COLUMN` column masking, read-only SQL validation blocking DDL/DML/stacked statements/file-reader functions, and `max(postRlsRowsScanned, rowsReturned)` quota metering.
- **AES-256-GCM Lua Rule Vault & 4-Eyes Maker-Checker Governance**: Encrypted fee-rule evaluation, live API key quota top-up and revocation workflows, and strict maker != checker enforcement.
- **RFC 8785 JCS Audit Chain & Ed25519 RFC 6962 Merkle Checkpoints**: Tamper-evident hash chain verification and live signed Merkle checkpoint minting, plus PIN-locked session controls (default demo PIN: `246810`, configurable via `RECONOPS_SESSION_PIN`).

## Scripts
- `npm run dev` — Starts the Express + Vite server on `http://0.0.0.0:3000`.
- `npm run build` — Builds the production React bundle (`dist/`).
- `npm run lint` — Runs TypeScript type-checking (`tsc --noEmit`).
- `npm start` — Runs the production server on port `3000`.
- `npx tsx --test src/engine/engine.test.ts` — Runs the deterministic engine unit test suite.

## Runtime Notes
- External infrastructure daemons from the original multi-crate Rust deployment (PostgreSQL, Kafka, NATS, SFTP, gRPC) are represented by an in-memory deterministic workspace seeded with the full 6-gateway Indian reconciliation dataset and exposed over the `/health` and `/v2/*` HTTP endpoints.

## License
Dual-licensed under Apache-2.0 (`LICENSE-APACHE`) and MIT (`LICENSE-MIT`).
