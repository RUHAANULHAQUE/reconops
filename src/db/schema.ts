import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// --- 1. Users, Invites & Governance ---

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    uid: text('uid').notNull().unique(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull().default(''),
    role: text('role').notNull().default('analyst'), // 'analyst' | 'finance_manager' | 'admin'
    disabledAt: timestamp('disabled_at'), // Audit #20: Instant employee offboarding
    disabledBy: text('disabled_by'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('users_email_idx').on(t.email)],
);

export const invitedUsers = pgTable(
  'invited_users',
  {
    id: serial('id').primaryKey(),
    email: text('email').notNull().unique(),
    role: text('role').notNull().default('analyst'),
    invitedBy: text('invited_by').notNull().default('system'),
    revokedAt: timestamp('revoked_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('invited_users_email_idx').on(t.email)],
);

export const policySettings = pgTable('policy_settings', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  gstRateBps: integer('gst_rate_bps').notNull().default(1800), // 18.00%
  tolerancePaise: integer('tolerance_paise').notNull().default(5), // ₹0.05
  slaCutoffHours: integer('sla_cutoff_hours').notNull().default(24),
  writeoffThresholdPaise: integer('writeoff_threshold_paise').notNull().default(500000), // ₹5,000.00
  tdsRateBps: integer('tds_rate_bps').notNull().default(10), // 0.10% Section 194-O statutory effective Oct 1, 2024
  reserveCapBps: integer('reserve_cap_bps').notNull().default(200), // 2.00% rolling reserve contractual cap
  bankSettlementGraceDays: integer('bank_settlement_grace_days').notNull().default(2), // T+2 business days for NEFT/RTGS
  rulesUpdatedAt: timestamp('rules_updated_at').defaultNow().notNull(),
  updatedBy: text('updated_by').notNull().default('system'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const erpConfig = pgTable('erp_config', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  legalEntityName: text('legal_entity_name').notNull().default('ReconOps FinTech India Pvt Ltd'),
  merchantGstin: text('merchant_gstin').notNull().default('27AABCR1234F1Z5'), // 27 = Maharashtra
  postingMode: text('posting_mode').notNull().default('CLEARING_RECEIVABLE'), // Audit #16: 'CLEARING_RECEIVABLE' | 'DIRECT_REVENUE'
  gatewayGstinsJson: jsonb('gateway_gstins_json').notNull(),
  gatewayClearingLedgersJson: jsonb('gateway_clearing_ledgers_json'), // Audit #16: per-gateway clearing accounts
  bankLedgersJson: jsonb('bank_ledgers_json'), // Audit #19: per-bank-account ledger mapping
  ledgerMapJson: jsonb('ledger_map_json').notNull(),
  updatedBy: text('updated_by').notNull().default('system'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const mdrRules = pgTable(
  'mdr_rules',
  {
    id: serial('id').primaryKey(),
    gateway: text('gateway').notNull().default('all'), // 'all' | 'razorpay' | 'cashfree' | ...
    rail: text('rail').notNull(), // 'UPI' | 'Credit Card' | 'Debit Card' | 'NetBanking'
    cardNetwork: text('card_network').notNull().default('standard'),
    minAmountPaise: bigint('min_amount_paise', { mode: 'number' }).notNull().default(0),
    maxAmountPaise: bigint('max_amount_paise', { mode: 'number' }),
    mdrBps: integer('mdr_bps').notNull().default(0),
    flatFeePaise: integer('flat_fee_paise').notNull().default(0),
    feeMode: text('fee_mode').notNull().default('bps'), // 'bps' | 'flat' | 'max_flat_bps' | 'flat_plus_bps'
    feeBearer: text('fee_bearer').notNull().default('MERCHANT'), // 'MERCHANT' | 'CUSTOMER'
    effectiveFrom: text('effective_from').notNull().default('2024-01-01'),
    effectiveTo: text('effective_to'),
    isActive: boolean('is_active').notNull().default(true),
    createdBy: text('created_by').notNull().default('system'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('mdr_rules_rail_gw_idx').on(t.rail, t.gateway, t.cardNetwork)],
);

export const gatewayMappings = pgTable('gateway_mappings', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  gatewayType: text('gateway_type').notNull(),
  sourceKind: text('source_kind').notNull(),
  columnMapJson: jsonb('column_map_json').notNull(),
  createdBy: text('created_by').notNull().default('system'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// --- 2. Normalized Incremental Rolling T+N Clearing Ledger Tables ---

export const reconBatches = pgTable(
  'recon_batches',
  {
    id: serial('id').primaryKey(),
    batchCode: text('batch_code').notNull().unique(),
    label: text('label').notNull(),
    cutoffIso: text('cutoff_iso').notNull(),
    summaryJson: jsonb('summary_json').notNull(),
    matchedCount: integer('matched_count').notNull().default(0),
    exceptionCount: integer('exception_count').notNull().default(0),
    adjustmentCount: integer('adjustment_count').notNull().default(0),
    rulesVersionAt: timestamp('rules_version_at').defaultNow().notNull(),
    createdByUid: text('created_by_uid').notNull().default('system'),
    createdByEmail: text('created_by_email').notNull().default('system'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('recon_batches_created_at_idx').on(t.createdAt)],
);

export const merchantOrders = pgTable(
  'merchant_orders',
  {
    id: serial('id').primaryKey(),
    orderId: text('order_id').notNull().unique(),
    merchantTxnId: text('merchant_txn_id').notNull(),
    gateway: text('gateway').notNull().default('unknown'),
    paymentRail: text('payment_rail').notNull(),
    cardNetwork: text('card_network').notNull().default('standard'),
    grossAmountPaise: bigint('gross_amount_paise', { mode: 'number' }).notNull().default(0),
    convenienceFeePaise: bigint('convenience_fee_paise', { mode: 'number' }).notNull().default(0), // Audit #12
    refundAmountPaise: bigint('refund_amount_paise', { mode: 'number' }).notNull().default(0),
    expectedNetPaise: bigint('expected_net_paise', { mode: 'number' }).notNull().default(0),
    settledGrossPaise: bigint('settled_gross_paise', { mode: 'number' }).notNull().default(0), // Audit #13
    txnTimestamp: text('txn_timestamp').notNull(),
    orderStatus: text('order_status').notNull().default('CAPTURED'),
    clearingStatus: text('clearing_status').notNull().default('CAPTURED_UNSETTLED'),
    duplicateCount: integer('duplicate_count').notNull().default(1),
    lastBatchId: integer('last_batch_id'),
    ingestedAt: timestamp('ingested_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    index('merchant_orders_clearing_idx').on(t.clearingStatus),
    index('merchant_orders_txn_idx').on(t.merchantTxnId),
    index('merchant_orders_gateway_idx').on(t.gateway),
    index('merchant_orders_batch_idx').on(t.lastBatchId),
  ],
);

export const gatewaySettlements = pgTable(
  'gateway_settlements',
  {
    id: serial('id').primaryKey(),
    settlementId: text('settlement_id').notNull().unique(), // Audit #4: line-level unique ID / deterministic hash
    payoutBatchId: text('payout_batch_id').notNull().default(''), // Audit #4: non-unique batch settlement ID (setl_...)
    orderId: text('order_id').notNull().default(''), // Audit #5: blank allowed for batch-level TDS/Reserve/Fee adjustments
    utrNumber: text('utr_number').notNull().default(''),
    gateway: text('gateway').notNull().default('unknown'),
    paymentRail: text('payment_rail').notNull(),
    cardNetwork: text('card_network').notNull().default('standard'),
    entryType: text('entry_type').notNull().default('SALE'),
    grossAmountPaise: bigint('gross_amount_paise', { mode: 'number' }).notNull().default(0),
    refundAmountPaise: bigint('refund_amount_paise', { mode: 'number' }).notNull().default(0),
    mdrFeePaise: bigint('mdr_fee_paise', { mode: 'number' }).notNull().default(0),
    gstOnMdrPaise: bigint('gst_on_mdr_paise', { mode: 'number' }).notNull().default(0),
    tdsPaise: bigint('tds_paise', { mode: 'number' }).notNull().default(0),
    reservePaise: bigint('reserve_paise', { mode: 'number' }).notNull().default(0),
    adjustmentPaise: bigint('adjustment_paise', { mode: 'number' }).notNull().default(0),
    netSettledPaise: bigint('net_settled_paise', { mode: 'number' }).notNull().default(0),
    settlementDate: text('settlement_date').notNull(),
    gatewayStatus: text('gateway_status').notNull().default('SETTLED'),
    notes: text('notes'),
    clearingStatus: text('clearing_status').notNull().default('GATEWAY_SETTLED_PENDING_BANK'),
    lastBatchId: integer('last_batch_id'),
    ingestedAt: timestamp('ingested_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    index('gw_settlements_order_idx').on(t.orderId),
    index('gw_settlements_utr_idx').on(t.utrNumber),
    index('gw_settlements_batch_payout_idx').on(t.payoutBatchId),
    index('gw_settlements_gw_type_idx').on(t.gateway, t.entryType),
    index('gw_settlements_clearing_idx').on(t.clearingStatus),
  ],
);

export const bankStatements = pgTable(
  'bank_statements',
  {
    id: serial('id').primaryKey(),
    bankTxnId: text('bank_txn_id').notNull().unique(), // Audit #6: content-fingerprinted ID across rolling/multi-bank imports
    valueDate: text('value_date').notNull(),
    utrNumber: text('utr_number').notNull(),
    creditPaise: bigint('credit_paise', { mode: 'number' }).notNull().default(0),
    debitPaise: bigint('debit_paise', { mode: 'number' }).notNull().default(0),
    narration: text('narration').notNull().default(''),
    bankAccount: text('bank_account').notNull().default(''),
    currency: text('currency').notNull().default('INR'), // Audit #7
    sourceFormat: text('source_format').notNull().default('csv'),
    lastBatchId: integer('last_batch_id'),
    ingestedAt: timestamp('ingested_at').defaultNow().notNull(),
  },
  (t) => [
    index('bank_statements_utr_idx').on(t.utrNumber),
    index('bank_statements_date_idx').on(t.valueDate),
    index('bank_statements_acct_idx').on(t.bankAccount),
  ],
);

export const matchedLedger = pgTable(
  'matched_ledger',
  {
    id: serial('id').primaryKey(),
    batchId: integer('batch_id')
      .references(() => reconBatches.id, { onDelete: 'cascade' })
      .notNull(),
    orderId: text('order_id').notNull(),
    merchantTxnId: text('merchant_txn_id').notNull(),
    settlementId: text('settlement_id').notNull(),
    utrNumber: text('utr_number').notNull(),
    refundSettlementId: text('refund_settlement_id').notNull().default(''), // Audit #11
    refundUtrNumber: text('refund_utr_number').notNull().default(''), // Audit #11
    gateway: text('gateway').notNull(),
    paymentRail: text('payment_rail').notNull(),
    cardNetwork: text('card_network').notNull().default('standard'),
    appliedMdrBps: integer('applied_mdr_bps').notNull().default(0),
    grossAmountPaise: bigint('gross_amount_paise', { mode: 'number' }).notNull().default(0),
    convenienceFeePaise: bigint('convenience_fee_paise', { mode: 'number' }).notNull().default(0), // Audit #12
    refundAmountPaise: bigint('refund_amount_paise', { mode: 'number' }).notNull().default(0),
    expectedMdrPaise: bigint('expected_mdr_paise', { mode: 'number' }).notNull().default(0),
    expectedGstPaise: bigint('expected_gst_paise', { mode: 'number' }).notNull().default(0),
    actualMdrPaise: bigint('actual_mdr_paise', { mode: 'number' }).notNull().default(0),
    actualGstPaise: bigint('actual_gst_paise', { mode: 'number' }).notNull().default(0),
    expectedNetPaise: bigint('expected_net_paise', { mode: 'number' }).notNull().default(0),
    actualNetSettledPaise: bigint('actual_net_settled_paise', { mode: 'number' }).notNull().default(0),
    variancePaise: bigint('variance_paise', { mode: 'number' }).notNull().default(0),
    bankTxnId: text('bank_txn_id').notNull(),
    bankAccount: text('bank_account').notNull().default(''), // Audit #19
    bankValueDate: text('bank_value_date').notNull(),
    bankUtrCreditPaise: bigint('bank_utr_credit_paise', { mode: 'number' }).notNull().default(0),
    threeWayVerified: boolean('three_way_verified').notNull().default(true),
    txnTimestamp: text('txn_timestamp').notNull(),
    settlementDate: text('settlement_date').notNull(),
    erpPostedAt: timestamp('erp_posted_at'), // Audit #1: ERP posting idempotency
    erpExportRef: text('erp_export_ref'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('matched_ledger_order_settlement_uidx').on(t.orderId, t.settlementId),
    index('matched_ledger_batch_idx').on(t.batchId),
    index('matched_ledger_order_idx').on(t.orderId),
    index('matched_ledger_utr_idx').on(t.utrNumber),
    index('matched_ledger_gw_rail_idx').on(t.gateway, t.paymentRail),
    index('matched_ledger_erp_posted_idx').on(t.erpPostedAt),
  ],
);

export const settlementAdjustments = pgTable(
  'settlement_adjustments',
  {
    id: serial('id').primaryKey(),
    batchId: integer('batch_id')
      .references(() => reconBatches.id, { onDelete: 'cascade' })
      .notNull(),
    adjustmentKey: text('adjustment_key').notNull(),
    settlementId: text('settlement_id').notNull(),
    orderId: text('order_id').notNull().default(''),
    utrNumber: text('utr_number').notNull().default(''),
    gateway: text('gateway').notNull(),
    adjustmentType: text('adjustment_type').notNull(),
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull().default(0),
    gstPaise: bigint('gst_paise', { mode: 'number' }).notNull().default(0),
    settlementDate: text('settlement_date').notNull(),
    bankConfirmed: boolean('bank_confirmed').notNull().default(false),
    bankAccount: text('bank_account').notNull().default(''), // Audit #19
    chargebackCaseId: integer('chargeback_case_id'), // Audit #14
    erpPostedAt: timestamp('erp_posted_at'), // Audit #1
    erpExportRef: text('erp_export_ref'),
    notes: text('notes').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('settlement_adj_key_uidx').on(t.adjustmentKey),
    index('settlement_adj_batch_idx').on(t.batchId),
    index('settlement_adj_utr_idx').on(t.utrNumber),
    index('settlement_adj_type_idx').on(t.adjustmentType),
  ],
);

// --- 3. Durable Cross-Batch Ticketing, Exceptions, Comments, Maker-Checker & Chargebacks ---

export const reconTickets = pgTable(
  'recon_tickets',
  {
    id: serial('id').primaryKey(),
    ticketKey: text('ticket_key').notNull().unique(), // Audit #2: stable cross-batch key (e.g. EXC_TYPE::ORDER_ID)
    orderId: text('order_id').notNull(),
    utrNumbers: text('utr_numbers').notNull().default(''),
    gateway: text('gateway').notNull().default('unknown'),
    rail: text('rail').notNull(),
    cardNetwork: text('card_network').notNull().default('standard'),
    exceptionType: text('exception_type').notNull(),
    exposureSide: text('exposure_side').notNull().default('RECEIVABLE_AT_RISK'),
    variancePaise: bigint('variance_paise', { mode: 'number' }).notNull().default(0),
    exposurePaise: bigint('exposure_paise', { mode: 'number' }).notNull().default(0),
    pendingTimingPaise: bigint('pending_timing_paise', { mode: 'number' }).notNull().default(0),
    workflowStatus: text('workflow_status').notNull().default('Open'),
    assignedTo: text('assigned_to'),
    linkedBankUtr: text('linked_bank_utr'),
    slaSeverity: text('sla_severity').notNull().default('P2'),
    slaHours: integer('sla_hours').notNull().default(24),
    slaDeadlineAt: timestamp('sla_deadline_at').notNull(),
    detectedAt: timestamp('detected_at').defaultNow().notNull(),
    firstBatchId: integer('first_batch_id').notNull(),
    lastSeenBatchId: integer('last_seen_batch_id').notNull(),
    autoClosedByBatchId: integer('auto_closed_by_batch_id'),
    closedAt: timestamp('closed_at'),
    diffJson: jsonb('diff_json').notNull(),
    triageJson: jsonb('triage_json'),
    resolutionNote: text('resolution_note'),
    updatedBy: text('updated_by').notNull().default('system'),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    index('recon_tickets_order_idx').on(t.orderId),
    index('recon_tickets_status_sev_idx').on(t.workflowStatus, t.slaSeverity),
    index('recon_tickets_last_batch_idx').on(t.lastSeenBatchId),
    index('recon_tickets_sla_idx').on(t.slaDeadlineAt),
    index('recon_tickets_assigned_idx').on(t.assignedTo),
  ],
);

export const reconExceptions = pgTable(
  'recon_exceptions',
  {
    id: serial('id').primaryKey(),
    ticketId: integer('ticket_id').references(() => reconTickets.id, { onDelete: 'set null' }),
    ticketKey: text('ticket_key').notNull().default(''),
    exceptionKey: text('exception_key').notNull(),
    batchId: integer('batch_id')
      .references(() => reconBatches.id, { onDelete: 'cascade' })
      .notNull(),
    orderId: text('order_id').notNull(),
    utrNumbers: text('utr_numbers').notNull().default(''),
    gateway: text('gateway').notNull().default('unknown'),
    rail: text('rail').notNull(),
    cardNetwork: text('card_network').notNull().default('standard'),
    exceptionType: text('exception_type').notNull(),
    exposureSide: text('exposure_side').notNull().default('RECEIVABLE_AT_RISK'),
    variancePaise: bigint('variance_paise', { mode: 'number' }).notNull().default(0),
    exposurePaise: bigint('exposure_paise', { mode: 'number' }).notNull().default(0),
    pendingTimingPaise: bigint('pending_timing_paise', { mode: 'number' }).notNull().default(0),
    workflowStatus: text('workflow_status').notNull().default('Open'),
    assignedTo: text('assigned_to'),
    linkedBankUtr: text('linked_bank_utr'),
    slaSeverity: text('sla_severity').notNull().default('P2'),
    slaHours: integer('sla_hours').notNull().default(24),
    slaDeadlineAt: timestamp('sla_deadline_at').notNull(),
    detectedAt: timestamp('detected_at').defaultNow().notNull(),
    autoClosedByBatchId: integer('auto_closed_by_batch_id'),
    diffJson: jsonb('diff_json').notNull(),
    triageJson: jsonb('triage_json'),
    resolutionNote: text('resolution_note'),
    updatedBy: text('updated_by').notNull().default('system'),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    index('recon_exc_batch_idx').on(t.batchId),
    index('recon_exc_ticket_idx').on(t.ticketId),
    index('recon_exc_ticket_key_idx').on(t.ticketKey),
    index('recon_exc_order_idx').on(t.orderId),
    index('recon_exc_status_sev_idx').on(t.workflowStatus, t.slaSeverity),
    index('recon_exc_sla_idx').on(t.slaDeadlineAt),
    index('recon_exc_assigned_idx').on(t.assignedTo),
  ],
);

export const exceptionComments = pgTable(
  'exception_comments',
  {
    id: serial('id').primaryKey(),
    ticketId: integer('ticket_id').references(() => reconTickets.id, { onDelete: 'cascade' }),
    ticketKey: text('ticket_key').notNull().default(''),
    exceptionId: integer('exception_id')
      .references(() => reconExceptions.id, { onDelete: 'cascade' })
      .notNull(),
    batchId: integer('batch_id')
      .references(() => reconBatches.id, { onDelete: 'cascade' })
      .notNull(),
    orderId: text('order_id').notNull(),
    authorUid: text('author_uid').notNull(),
    authorEmail: text('author_email').notNull(),
    authorRole: text('author_role').notNull(),
    body: text('body').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [
    index('exc_comments_exc_idx').on(t.exceptionId),
    index('exc_comments_ticket_idx').on(t.ticketId),
    index('exc_comments_ticket_key_idx').on(t.ticketKey),
  ],
);

export const writeoffApprovals = pgTable(
  'writeoff_approvals',
  {
    id: serial('id').primaryKey(),
    ticketId: integer('ticket_id').references(() => reconTickets.id, { onDelete: 'cascade' }),
    ticketKey: text('ticket_key').notNull().default(''),
    exceptionId: integer('exception_id')
      .references(() => reconExceptions.id, { onDelete: 'cascade' })
      .notNull(),
    batchId: integer('batch_id')
      .references(() => reconBatches.id, { onDelete: 'cascade' })
      .notNull(),
    orderId: text('order_id').notNull(),
    requestType: text('request_type').notNull().default('WRITEOFF'), // 'WRITEOFF' | 'HIGH_VALUE_RESOLUTION'
    targetStatus: text('target_status').notNull().default('Written Off'),
    exposurePaise: bigint('exposure_paise', { mode: 'number' }).notNull(),
    requestedByUid: text('requested_by_uid').notNull(),
    requestedByEmail: text('requested_by_email').notNull(),
    requestNote: text('request_note').notNull(),
    status: text('status').notNull().default('Pending'), // 'Pending' | 'Approved' | 'Rejected'
    reviewedByUid: text('reviewed_by_uid'),
    reviewedByEmail: text('reviewed_by_email'),
    reviewNote: text('review_note'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    reviewedAt: timestamp('reviewed_at'),
  },
  (t) => [
    index('writeoff_approvals_status_idx').on(t.status),
    index('writeoff_approvals_ticket_idx').on(t.ticketId),
  ],
);

export const bankUtrAllocations = pgTable(
  'bank_utr_allocations',
  {
    id: serial('id').primaryKey(),
    utrNumber: text('utr_number').notNull(),
    gateway: text('gateway').notNull().default('unknown'),
    allocationKind: text('allocation_kind').notNull(), // 'MATCHED_LEDGER' | 'MANUAL_EXCEPTION_PROOF'
    referenceKey: text('reference_key').notNull().unique(), // e.g. 'MATCH:ORD-1:STL-1' or 'EXC:TICKET_KEY'
    allocatedPaise: bigint('allocated_paise', { mode: 'number' }).notNull(),
    allocatedBy: text('allocated_by').notNull().default('system'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('bank_utr_allocs_utr_idx').on(t.utrNumber)],
);

export const chargebackCases = pgTable(
  'chargeback_cases',
  {
    id: serial('id').primaryKey(),
    caseCode: text('case_code').notNull().unique(),
    orderId: text('order_id').notNull(),
    settlementId: text('settlement_id').notNull().default(''),
    utrNumber: text('utr_number').notNull().default(''),
    gateway: text('gateway').notNull().default('razorpay'),
    arn: text('arn').notNull().default(''),
    disputeId: text('dispute_id').notNull().default(''),
    reasonCode: text('reason_code').notNull().default(''),
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull().default(0),
    representmentDeadline: text('representment_deadline').notNull(),
    evidenceRef: text('evidence_ref'),
    caseStatus: text('case_status').notNull().default('OPEN'), // 'OPEN' | 'EVIDENCE_SUBMITTED' | 'WON' | 'LOST' | 'ACCEPTED'
    linkedAdjustmentKey: text('linked_adjustment_key'), // Audit #14
    linkedTicketKey: text('linked_ticket_key'), // Audit #14
    reversalUtr: text('reversal_utr'), // Audit #14
    reversalVerifiedAt: timestamp('reversal_verified_at'), // Audit #14
    assignedTo: text('assigned_to'),
    notes: text('notes').notNull().default(''),
    createdBy: text('created_by').notNull().default('system'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    index('chargeback_cases_order_idx').on(t.orderId),
    index('chargeback_cases_status_idx').on(t.caseStatus),
  ],
);

export const ingestionJobs = pgTable(
  'ingestion_jobs',
  {
    id: serial('id').primaryKey(),
    jobCode: text('job_code').notNull().unique(),
    sourceKind: text('source_kind').notNull(), // 'merchant' | 'gateway' | 'bank'
    gateway: text('gateway').notNull().default('custom'),
    format: text('format').notNull().default('csv'), // 'csv' | 'mt940' | 'camt053' | 'xlsx' | 'sftp_api' | 'webhook'
    filename: text('filename').notNull(),
    status: text('status').notNull().default('QUEUED'), // 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'
    totalRows: integer('total_rows').notNull().default(0),
    insertedRows: integer('inserted_rows').notNull().default(0),
    skippedRows: integer('skipped_rows').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    summary: text('summary').notNull().default(''),
    createdBy: text('created_by').notNull().default('system'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    completedAt: timestamp('completed_at'),
  },
  (t) => [index('ingestion_jobs_created_idx').on(t.createdAt)],
);

// --- 4. Tamper-Evident Append-Only Audit Log (Advisory Lock + UNIQUE prev_hash + Canonical Full-Row SHA-256) ---

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    batchId: integer('batch_id'),
    actorUid: text('actor_uid').notNull(),
    actorEmail: text('actor_email').notNull(),
    actorRole: text('actor_role').notNull(),
    action: text('action').notNull(),
    target: text('target').notNull(),
    details: text('details').notNull(),
    prevHash: text('prev_hash').notNull().default('GENESIS'),
    entryHash: text('entry_hash').notNull().default(''),
    hashVersion: integer('hash_version').notNull().default(2), // Audit #22: v2 hashes canonical JSON incl. all forensic fields
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    beforeJson: jsonb('before_json'),
    afterJson: jsonb('after_json'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('audit_logs_prev_hash_uidx').on(t.prevHash), // Audit #22: prevents concurrent hash-chain forks at DB level
    index('audit_logs_created_idx').on(t.createdAt),
    index('audit_logs_actor_idx').on(t.actorEmail),
  ],
);
