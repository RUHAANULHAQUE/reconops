-- ReconOps v2.1 Master PostgreSQL 16 Schema Migration
-- Hybrid Multi-Tenancy:
--   1) SHARED_RLS: org_id + FORCE ROW LEVEL SECURITY with NULLIF/WITH CHECK under reconops_app (NOBYPASSRLS)
--   2) DEDICATED_SCHEMA: provision_dedicated_tenant_schema(p_slug) creating tenant_<slug>.*
-- Zero-float monetary storage: NUMERIC(38, 0) exact minor units matching Rust i128.
-- Immutable provenance: TEXT RFC 8785 JCS audit_logs with UNIQUE (org_id, prev_hash) + BEFORE UPDATE OR DELETE trigger.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- =============================================================================
-- 1. Immutability Trigger Function (append-only enforcement)
-- =============================================================================
CREATE OR REPLACE FUNCTION reconops_forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'ReconOps append-only table %.% forbids % operations',
        TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
        USING ERRCODE = '55000';
END;
$$;

-- =============================================================================
-- 2. Control Plane Tables (Tenants, Categories, API Keys, Bootstrap Tokens)
-- =============================================================================
CREATE TABLE IF NOT EXISTS orgs (
    org_id          UUID PRIMARY KEY,
    slug            TEXT NOT NULL UNIQUE
                    CHECK (slug ~ '^[a-z][a-z0-9_]{0,31}$' AND slug NOT LIKE 'pg\_%'),
    display_name    TEXT NOT NULL,
    isolation_mode  TEXT NOT NULL CHECK (isolation_mode IN ('SHARED_RLS', 'DEDICATED_SCHEMA')),
    schema_name     TEXT NOT NULL,
    merchant_gstin  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS access_categories (
    category_id                 UUID PRIMARY KEY,
    org_id                      UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    name                        TEXT NOT NULL,
    description                 TEXT NOT NULL DEFAULT '',
    policy_json                 TEXT NOT NULL,
    allow_raw_disk_export       BOOLEAN NOT NULL DEFAULT FALSE,
    allow_script_admin          BOOLEAN NOT NULL DEFAULT FALSE,
    allow_maker_checker_approve BOOLEAN NOT NULL DEFAULT FALSE,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS api_keys (
    key_id              UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    category_id         UUID NOT NULL REFERENCES access_categories(category_id) ON DELETE RESTRICT,
    label               TEXT NOT NULL,
    key_blake3_hash     TEXT NOT NULL UNIQUE,
    status              TEXT NOT NULL CHECK (status IN ('ACTIVE', 'FROZEN', 'REVOKED')) DEFAULT 'ACTIVE',
    requests_limit      BIGINT NOT NULL DEFAULT 100000,
    requests_used       BIGINT NOT NULL DEFAULT 0,
    rows_read_limit     BIGINT NOT NULL DEFAULT 5000000,
    rows_read_used      BIGINT NOT NULL DEFAULT 0,
    rows_ingested_limit BIGINT NOT NULL DEFAULT 5000000,
    rows_ingested_used  BIGINT NOT NULL DEFAULT 0,
    exports_limit       BIGINT NOT NULL DEFAULT 500,
    exports_used        BIGINT NOT NULL DEFAULT 0,
    created_by          TEXT NOT NULL,
    last_used_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bootstrap_tokens (
    token_id            UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    category_id         UUID NOT NULL REFERENCES access_categories(category_id) ON DELETE RESTRICT,
    token_blake3_hash   TEXT NOT NULL UNIQUE,
    issued_by           TEXT NOT NULL,
    expires_at          TIMESTAMPTZ NOT NULL,
    redeemed_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pre-auth SECURITY DEFINER lookup callable by reconops_app to resolve an API key hash into
-- (key_id, org_id, isolation_mode, schema_name, status, policy_json, 4D limits/usage)
-- BEFORE setting `reconops.org_id` on the transaction.
CREATE OR REPLACE FUNCTION reconops_auth_lookup_key(p_key_blake3_hash TEXT)
RETURNS TABLE (
    key_id              UUID,
    org_id              UUID,
    org_slug            TEXT,
    isolation_mode      TEXT,
    schema_name         TEXT,
    category_id         UUID,
    category_name       TEXT,
    policy_json         TEXT,
    status              TEXT,
    requests_limit      BIGINT,
    requests_used       BIGINT,
    rows_read_limit     BIGINT,
    rows_read_used      BIGINT,
    rows_ingested_limit BIGINT,
    rows_ingested_used  BIGINT,
    exports_limit       BIGINT,
    exports_used        BIGINT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        k.key_id,
        k.org_id,
        o.slug,
        o.isolation_mode,
        o.schema_name,
        k.category_id,
        c.name,
        c.policy_json,
        k.status,
        k.requests_limit,
        k.requests_used,
        k.rows_read_limit,
        k.rows_read_used,
        k.rows_ingested_limit,
        k.rows_ingested_used,
        k.exports_limit,
        k.exports_used
    FROM public.api_keys k
    JOIN public.orgs o ON o.org_id = k.org_id
    JOIN public.access_categories c ON c.category_id = k.category_id
    WHERE k.key_blake3_hash = p_key_blake3_hash;
$$;

-- =============================================================================
-- 3. Shared Multi-Tenant Operational Tables (NUMERIC(38,0) exact i128 minor units)
-- =============================================================================
CREATE TABLE IF NOT EXISTS encrypted_scripts (
    script_id           UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    slug                TEXT NOT NULL,
    script_kind         TEXT NOT NULL CHECK (script_kind IN ('ADAPTER', 'FEE_RULE', 'CALENDAR', 'MATCHER', 'BLOCKER', 'TRIAGE', 'ERP')),
    key_version         INT NOT NULL,
    script_revision     BIGINT NOT NULL,
    nonce               BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext          BYTEA NOT NULL,
    plaintext_blake3    TEXT NOT NULL,
    updated_by          TEXT NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS fee_rules (
    rule_id             UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    name                TEXT NOT NULL,
    gateway             TEXT,
    payment_rail        TEXT,
    card_network        TEXT,
    currency            TEXT NOT NULL DEFAULT 'INR',
    effective_from      DATE NOT NULL,
    effective_to        DATE,
    rule_json           TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS merchant_orders (
    id                      TEXT NOT NULL,
    org_id                  UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    order_id                TEXT NOT NULL,
    pg_payment_id           TEXT,
    rrn                     TEXT,
    gateway                 TEXT NOT NULL,
    payment_rail            TEXT NOT NULL,
    card_network            TEXT,
    currency                TEXT NOT NULL DEFAULT 'INR',
    gross_minor             NUMERIC(38, 0) NOT NULL,
    customer_surcharge_minor NUMERIC(38, 0) NOT NULL DEFAULT 0,
    order_date              DATE NOT NULL,
    captured_at             TIMESTAMPTZ,
    customer_ref            TEXT,
    business_unit           TEXT,
    capture_track           SMALLINT NOT NULL DEFAULT 0,
    settlement_track        SMALLINT NOT NULL DEFAULT 0,
    refund_track            SMALLINT NOT NULL DEFAULT 0,
    dispute_track           SMALLINT NOT NULL DEFAULT 0,
    cumulative_settled_minor NUMERIC(38, 0) NOT NULL DEFAULT 0,
    cumulative_refunded_minor NUMERIC(38, 0) NOT NULL DEFAULT 0,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS switch_attempts (
    id              TEXT NOT NULL,
    org_id          UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    attempt_id      TEXT NOT NULL,
    order_id        TEXT NOT NULL,
    routed_gateway  TEXT NOT NULL,
    pg_payment_id   TEXT,
    rrn             TEXT,
    payment_rail    TEXT NOT NULL,
    card_network    TEXT,
    currency        TEXT NOT NULL DEFAULT 'INR',
    amount_minor    NUMERIC(38, 0) NOT NULL,
    capture_track   SMALLINT NOT NULL DEFAULT 0,
    attempted_at    TIMESTAMPTZ NOT NULL,
    response_code   TEXT,
    PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS gateway_settlements (
    id                      TEXT NOT NULL,
    org_id                  UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    gateway                 TEXT NOT NULL,
    order_id                TEXT,
    pg_payment_id           TEXT,
    pg_settlement_id        TEXT,
    rrn                     TEXT,
    utr_number              TEXT,
    entry_kind              TEXT NOT NULL,
    payment_rail            TEXT NOT NULL,
    card_network            TEXT,
    currency                TEXT NOT NULL DEFAULT 'INR',
    gross_minor             NUMERIC(38, 0) NOT NULL,
    fee_minor               NUMERIC(38, 0) NOT NULL DEFAULT 0,
    tax_minor               NUMERIC(38, 0) NOT NULL DEFAULT 0,
    tds_minor               NUMERIC(38, 0) NOT NULL DEFAULT 0,
    net_minor               NUMERIC(38, 0) NOT NULL,
    settled_date            DATE NOT NULL,
    settled_at              TIMESTAMPTZ,
    refund_track            SMALLINT NOT NULL DEFAULT 0,
    dispute_track           SMALLINT NOT NULL DEFAULT 0,
    is_carry_forward_neg    BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_pg_settlements_org_gw_utr
    ON gateway_settlements (org_id, gateway, utr_number);

CREATE TABLE IF NOT EXISTS bank_statements (
    id                      TEXT NOT NULL,
    org_id                  UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    bank_name               TEXT NOT NULL,
    bank_account            TEXT NOT NULL,
    utr_number              TEXT,
    direction               TEXT NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT')),
    currency                TEXT NOT NULL DEFAULT 'INR',
    signed_minor            NUMERIC(38, 0) NOT NULL,
    value_date              DATE NOT NULL,
    booking_date            DATE,
    narration               TEXT NOT NULL DEFAULT '',
    closing_balance_minor   NUMERIC(38, 0),
    statement_ref           TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_bank_statements_org_utr
    ON bank_statements (org_id, bank_account, utr_number);

-- Composite incremental UTR clearing state keyed by (org_id, gateway, utr_number)
CREATE TABLE IF NOT EXISTS utr_clearing_state (
    org_id                  UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    gateway                 TEXT NOT NULL,
    utr_number              TEXT NOT NULL,
    currency                TEXT NOT NULL DEFAULT 'INR',
    expected_pg_net_minor   NUMERIC(38, 0) NOT NULL DEFAULT 0,
    confirmed_bank_minor    NUMERIC(38, 0) NOT NULL DEFAULT 0,
    pg_entry_count          BIGINT NOT NULL DEFAULT 0,
    bank_entry_count        BIGINT NOT NULL DEFAULT 0,
    bank_verified           BOOLEAN NOT NULL DEFAULT FALSE,
    first_seen_date         DATE NOT NULL,
    last_updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, gateway, utr_number)
);

-- Bank-first staging table keyed by (org_id, bank_account, utr_number)
CREATE TABLE IF NOT EXISTS bank_utr_arrivals (
    org_id                  UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    bank_account            TEXT NOT NULL,
    utr_number              TEXT NOT NULL,
    currency                TEXT NOT NULL DEFAULT 'INR',
    total_bank_minor        NUMERIC(38, 0) NOT NULL DEFAULT 0,
    bound_gateway           TEXT,
    last_updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, bank_account, utr_number)
);

-- Durable operational parity tables (v1 + v2.1 governance)
CREATE TABLE IF NOT EXISTS recon_checkpoints (
    checkpoint_id                   UUID PRIMARY KEY,
    org_id                          UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    cutoff_date                     DATE NOT NULL,
    currency                        TEXT NOT NULL DEFAULT 'INR',
    total_orders                    BIGINT NOT NULL,
    four_way_verified_orders        BIGINT NOT NULL,
    open_exceptions                 BIGINT NOT NULL,
    receivable_at_risk_minor        NUMERIC(38, 0) NOT NULL,
    unallocated_cash_liability_minor NUMERIC(38, 0) NOT NULL,
    checkpoint_blake3               TEXT NOT NULL,
    created_at                      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS recon_tickets (
    ticket_id           UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    business_key        TEXT NOT NULL,
    exception_type      TEXT NOT NULL,
    severity            TEXT NOT NULL,
    status              TEXT NOT NULL,
    gateway             TEXT,
    order_id            TEXT,
    utr_number          TEXT,
    currency            TEXT NOT NULL DEFAULT 'INR',
    exposure_minor      NUMERIC(38, 0) NOT NULL,
    assignee            TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, business_key)
);

CREATE TABLE IF NOT EXISTS exception_comments (
    comment_id          UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    ticket_id           UUID NOT NULL REFERENCES recon_tickets(ticket_id) ON DELETE RESTRICT,
    author              TEXT NOT NULL,
    body                TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bank_utr_allocations (
    allocation_id       UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    bank_statement_id   TEXT NOT NULL,
    utr_number          TEXT NOT NULL,
    ticket_id           UUID NOT NULL REFERENCES recon_tickets(ticket_id) ON DELETE RESTRICT,
    gateway             TEXT NOT NULL,
    currency            TEXT NOT NULL DEFAULT 'INR',
    allocated_minor     NUMERIC(38, 0) NOT NULL CHECK (allocated_minor > 0),
    allocated_by        TEXT NOT NULL,
    proof_note          TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS maker_checker_approvals (
    request_id          UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    action_kind         TEXT NOT NULL,
    action_payload_jcs  TEXT NOT NULL,
    maker_actor_id      TEXT NOT NULL,
    maker_reason        TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')) DEFAULT 'PENDING',
    checker_actor_id    TEXT,
    checker_note        TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at          TIMESTAMPTZ,
    CHECK (checker_actor_id IS NULL OR lower(checker_actor_id) <> lower(maker_actor_id))
);

CREATE TABLE IF NOT EXISTS erp_journal_vouchers (
    voucher_id          UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    gateway             TEXT NOT NULL,
    voucher_date        DATE NOT NULL,
    currency            TEXT NOT NULL DEFAULT 'INR',
    total_debit_minor   NUMERIC(38, 0) NOT NULL,
    total_credit_minor  NUMERIC(38, 0) NOT NULL CHECK (total_debit_minor = total_credit_minor),
    lines_jcs           TEXT NOT NULL,
    erp_posted_at       TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chargeback_cases (
    case_id                     UUID PRIMARY KEY,
    org_id                      UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    gateway                     TEXT NOT NULL,
    order_id                    TEXT NOT NULL,
    dispute_ref                 TEXT NOT NULL,
    currency                    TEXT NOT NULL DEFAULT 'INR',
    disputed_minor              NUMERIC(38, 0) NOT NULL,
    status                      TEXT NOT NULL,
    bank_verified_reversal_utr  TEXT,
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (status <> 'WON' OR bank_verified_reversal_utr IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS ingestion_dlq (
    dlq_id              UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    source_name         TEXT NOT NULL,
    row_number          BIGINT NOT NULL,
    byte_offset         BIGINT,
    reason_code         TEXT NOT NULL,
    error_message       TEXT NOT NULL,
    raw_payload         TEXT NOT NULL,
    replayed            BOOLEAN NOT NULL DEFAULT FALSE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lineage_nodes (
    node_id             UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    node_kind           TEXT NOT NULL,
    label               TEXT NOT NULL,
    content_blake3      TEXT NOT NULL,
    actor_key_id        UUID,
    telemetry_jcs       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lineage_edges (
    edge_id             UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    from_node_id        UUID NOT NULL REFERENCES lineage_nodes(node_id) ON DELETE RESTRICT,
    to_node_id          UUID NOT NULL REFERENCES lineage_nodes(node_id) ON DELETE RESTRICT,
    relation            TEXT NOT NULL,
    row_count           BIGINT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- 4. Immutable RFC 8785 TEXT JCS Audit Hash Chain & Chained Ed25519 Merkle Checkpoints
-- =============================================================================
CREATE TABLE IF NOT EXISTS audit_logs (
    id                  UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    seq_no              BIGINT NOT NULL,
    action              TEXT NOT NULL,
    actor_id            TEXT NOT NULL,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    before_jcs          TEXT NOT NULL,
    after_jcs           TEXT NOT NULL,
    telemetry_jcs       TEXT NOT NULL,
    prev_hash           TEXT NOT NULL,
    entry_hash          TEXT NOT NULL,
    created_at_utc      TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Per-tenant fork prevention (every tenant independently begins at 'GENESIS')
    UNIQUE (org_id, prev_hash),
    UNIQUE (org_id, entry_hash),
    UNIQUE (org_id, seq_no)
);

CREATE TABLE IF NOT EXISTS merkle_checkpoints (
    checkpoint_id       UUID PRIMARY KEY,
    org_id              UUID NOT NULL REFERENCES orgs(org_id) ON DELETE RESTRICT,
    checkpoint_seq      BIGINT NOT NULL,
    tree_size           BIGINT NOT NULL,
    prev_merkle_root    BYTEA NOT NULL CHECK (octet_length(prev_merkle_root) = 32),
    merkle_root         BYTEA NOT NULL CHECK (octet_length(merkle_root) = 32),
    signer_pubkey       BYTEA NOT NULL CHECK (octet_length(signer_pubkey) = 32),
    ed25519_signature   BYTEA NOT NULL CHECK (octet_length(ed25519_signature) = 64),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, checkpoint_seq)
);

-- Append-only DB triggers
DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION reconops_forbid_mutation();

DROP TRIGGER IF EXISTS trg_merkle_checkpoints_immutable ON merkle_checkpoints;
CREATE TRIGGER trg_merkle_checkpoints_immutable
    BEFORE UPDATE OR DELETE ON merkle_checkpoints
    FOR EACH ROW EXECUTE FUNCTION reconops_forbid_mutation();

DROP TRIGGER IF EXISTS trg_recon_checkpoints_immutable ON recon_checkpoints;
CREATE TRIGGER trg_recon_checkpoints_immutable
    BEFORE UPDATE OR DELETE ON recon_checkpoints
    FOR EACH ROW EXECUTE FUNCTION reconops_forbid_mutation();

DROP TRIGGER IF EXISTS trg_lineage_edges_immutable ON lineage_edges;
CREATE TRIGGER trg_lineage_edges_immutable
    BEFORE UPDATE OR DELETE ON lineage_edges
    FOR EACH ROW EXECUTE FUNCTION reconops_forbid_mutation();

-- =============================================================================
-- 5. FORCE ROW LEVEL SECURITY across ALL shared multi-tenant tables
--    Uses NULLIF(..., '')::uuid so RESET ALL never throws invalid uuid syntax
--    and WITH CHECK prevents cross-tenant INSERT / COPY writes.
-- =============================================================================
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'access_categories',
        'api_keys',
        'bootstrap_tokens',
        'encrypted_scripts',
        'fee_rules',
        'merchant_orders',
        'switch_attempts',
        'gateway_settlements',
        'bank_statements',
        'utr_clearing_state',
        'bank_utr_arrivals',
        'recon_checkpoints',
        'recon_tickets',
        'exception_comments',
        'bank_utr_allocations',
        'maker_checker_approvals',
        'erp_journal_vouchers',
        'chargeback_cases',
        'ingestion_dlq',
        'lineage_nodes',
        'lineage_edges',
        'audit_logs',
        'merkle_checkpoints'
    ] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
        IF tbl IN ('access_categories', 'api_keys') THEN
            -- reconops_app is NOT the table owner, so RLS still strictly isolates reconops_app,
            -- while SECURITY DEFINER reconops_auth_lookup_key (owned by reconops_migrator) can resolve
            -- the single row matching key_blake3_hash before reconops.org_id is set.
            EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', tbl);
        ELSE
            EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
        END IF;
        EXECUTE format('DROP POLICY IF EXISTS reconops_tenant_iso ON public.%I', tbl);
        EXECUTE format(
            'CREATE POLICY reconops_tenant_iso ON public.%I ' ||
            'USING (org_id = NULLIF(current_setting(''reconops.org_id'', true), '''')::uuid) ' ||
            'WITH CHECK (org_id = NULLIF(current_setting(''reconops.org_id'', true), '''')::uuid)',
            tbl
        );
    END LOOP;
END;
$$;

-- =============================================================================
-- 6. Dedicated Schema Provisioner (`tenant_<slug>.*`) for Enterprise Tenants
-- =============================================================================
CREATE OR REPLACE FUNCTION provision_dedicated_tenant_schema(p_slug TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_schema TEXT;
    tbl TEXT;
BEGIN
    IF p_slug !~ '^[a-z][a-z0-9_]{0,31}$' OR p_slug LIKE 'pg\_%' THEN
        RAISE EXCEPTION 'Invalid tenant slug: %', p_slug;
    END IF;
    v_schema := 'tenant_' || p_slug;

    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', v_schema);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO reconops_app', v_schema);

    FOREACH tbl IN ARRAY ARRAY[
        'encrypted_scripts',
        'fee_rules',
        'merchant_orders',
        'switch_attempts',
        'gateway_settlements',
        'bank_statements',
        'utr_clearing_state',
        'bank_utr_arrivals',
        'recon_checkpoints',
        'recon_tickets',
        'exception_comments',
        'bank_utr_allocations',
        'maker_checker_approvals',
        'erp_journal_vouchers',
        'chargeback_cases',
        'ingestion_dlq',
        'lineage_nodes',
        'lineage_edges',
        'audit_logs',
        'merkle_checkpoints'
    ] LOOP
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS %I.%I (LIKE public.%I INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)',
            v_schema, tbl, tbl
        );
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO reconops_app', v_schema, tbl);
    END LOOP;

    -- Attach append-only immutability triggers inside the dedicated tenant schema
    FOREACH tbl IN ARRAY ARRAY[
        'audit_logs',
        'merkle_checkpoints',
        'recon_checkpoints',
        'lineage_edges'
    ] LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_immutable ON %I.%I', tbl, v_schema, tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_%I_immutable BEFORE UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION public.reconops_forbid_mutation()',
            tbl, v_schema, tbl
        );
    END LOOP;

    RETURN v_schema;
END;
$$;

-- =============================================================================
-- 7. Grants for Least-Privilege Runtime Role (`reconops_app`: NOSUPERUSER NOBYPASSRLS)
-- =============================================================================
GRANT USAGE ON SCHEMA public TO reconops_app;
GRANT SELECT, INSERT, UPDATE ON public.orgs TO reconops_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
    public.access_categories,
    public.api_keys,
    public.bootstrap_tokens,
    public.encrypted_scripts,
    public.fee_rules,
    public.merchant_orders,
    public.switch_attempts,
    public.gateway_settlements,
    public.bank_statements,
    public.utr_clearing_state,
    public.bank_utr_arrivals,
    public.recon_checkpoints,
    public.recon_tickets,
    public.exception_comments,
    public.bank_utr_allocations,
    public.maker_checker_approvals,
    public.erp_journal_vouchers,
    public.chargeback_cases,
    public.ingestion_dlq,
    public.lineage_nodes,
    public.lineage_edges,
    public.audit_logs,
    public.merkle_checkpoints
TO reconops_app;
GRANT EXECUTE ON FUNCTION public.reconops_auth_lookup_key(TEXT) TO reconops_app;
GRANT EXECUTE ON FUNCTION public.provision_dedicated_tenant_schema(TEXT) TO reconops_app;
