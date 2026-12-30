import {
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default(''),
  role: text('role').notNull().default('analyst'), // 'analyst' | 'finance_manager' | 'admin'
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const policySettings = pgTable('policy_settings', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  gstRateBps: integer('gst_rate_bps').notNull().default(1800), // 18.00%
  tolerancePaise: integer('tolerance_paise').notNull().default(5), // ₹0.05
  slaCutoffHours: integer('sla_cutoff_hours').notNull().default(24),
  writeoffThresholdPaise: integer('writeoff_threshold_paise').notNull().default(500000), // ₹5,000.00
  updatedBy: text('updated_by').notNull().default('system'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const mdrRules = pgTable('mdr_rules', {
  id: serial('id').primaryKey(),
  rail: text('rail').notNull(), // 'UPI' | 'Credit Card' | 'Debit Card' | 'NetBanking'
  cardNetwork: text('card_network').notNull().default('standard'), // 'standard' | 'rupay_debit' | 'rupay_credit' | 'visa_mc_domestic' | 'corporate' | 'international' | 'emi'
  minAmountPaise: integer('min_amount_paise').notNull().default(0),
  maxAmountPaise: integer('max_amount_paise'), // null = unbounded
  mdrBps: integer('mdr_bps').notNull(), // basis points (e.g. 180 = 1.80%)
  effectiveFrom: text('effective_from').notNull(), // YYYY-MM-DD
  effectiveTo: text('effective_to'), // YYYY-MM-DD or null
  isActive: boolean('is_active').notNull().default(true),
  createdBy: text('created_by').notNull().default('system'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const gatewayMappings = pgTable('gateway_mappings', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  gatewayType: text('gateway_type').notNull(), // 'razorpay' | 'cashfree' | 'payu' | 'billdesk' | 'paytm' | 'custom'
  sourceKind: text('source_kind').notNull(), // 'merchant' | 'gateway' | 'bank'
  columnMapJson: jsonb('column_map_json').notNull(),
  createdBy: text('created_by').notNull().default('system'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const reconBatches = pgTable('recon_batches', {
  id: serial('id').primaryKey(),
  batchCode: text('batch_code').notNull().unique(),
  label: text('label').notNull(),
  cutoffIso: text('cutoff_iso').notNull(),
  merchantRowsJson: jsonb('merchant_rows_json').notNull(),
  gatewayRowsJson: jsonb('gateway_rows_json').notNull(),
  bankRowsJson: jsonb('bank_rows_json').notNull(),
  adjustmentsJson: jsonb('adjustments_json').notNull(),
  matchedJson: jsonb('matched_json').notNull(),
  summaryJson: jsonb('summary_json').notNull(),
  matchedCount: integer('matched_count').notNull().default(0),
  exceptionCount: integer('exception_count').notNull().default(0),
  createdByUid: text('created_by_uid').notNull().default('system'),
  createdByEmail: text('created_by_email').notNull().default('system'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const reconExceptions = pgTable('recon_exceptions', {
  id: serial('id').primaryKey(),
  exceptionKey: text('exception_key').notNull(),
  batchId: integer('batch_id')
    .references(() => reconBatches.id, { onDelete: 'cascade' })
    .notNull(),
  orderId: text('order_id').notNull(),
  utrNumbers: text('utr_numbers').notNull().default(''),
  gateway: text('gateway').notNull().default('razorpay'),
  rail: text('rail').notNull(),
  cardNetwork: text('card_network').notNull().default('standard'),
  exceptionType: text('exception_type').notNull(),
  variancePaise: integer('variance_paise').notNull().default(0),
  exposurePaise: integer('exposure_paise').notNull().default(0),
  pendingTimingPaise: integer('pending_timing_paise').notNull().default(0),
  workflowStatus: text('workflow_status').notNull().default('Open'),
  slaSeverity: text('sla_severity').notNull().default('P2'),
  slaHours: integer('sla_hours').notNull().default(24),
  slaDeadlineAt: timestamp('sla_deadline_at').notNull(),
  diffJson: jsonb('diff_json').notNull(),
  triageJson: jsonb('triage_json'),
  resolutionNote: text('resolution_note'),
  updatedBy: text('updated_by').notNull().default('system'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const exceptionComments = pgTable('exception_comments', {
  id: serial('id').primaryKey(),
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
});

export const writeoffApprovals = pgTable('writeoff_approvals', {
  id: serial('id').primaryKey(),
  exceptionId: integer('exception_id')
    .references(() => reconExceptions.id, { onDelete: 'cascade' })
    .notNull(),
  batchId: integer('batch_id')
    .references(() => reconBatches.id, { onDelete: 'cascade' })
    .notNull(),
  orderId: text('order_id').notNull(),
  exposurePaise: integer('exposure_paise').notNull(),
  requestedByUid: text('requested_by_uid').notNull(),
  requestedByEmail: text('requested_by_email').notNull(),
  requestNote: text('request_note').notNull(),
  status: text('status').notNull().default('Pending'), // 'Pending' | 'Approved' | 'Rejected'
  reviewedByUid: text('reviewed_by_uid'),
  reviewedByEmail: text('reviewed_by_email'),
  reviewNote: text('review_note'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  reviewedAt: timestamp('reviewed_at'),
});

export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  batchId: integer('batch_id'),
  actorUid: text('actor_uid').notNull(),
  actorEmail: text('actor_email').notNull(),
  actorRole: text('actor_role').notNull(),
  action: text('action').notNull(),
  target: text('target').notNull(),
  details: text('details').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});
