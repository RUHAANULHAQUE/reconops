import crypto from 'node:crypto';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { db, pool } from './index.ts';
import {
  auditLogs,
  bankStatements,
  bankUtrAllocations,
  chargebackCases,
  erpConfig,
  exceptionComments,
  gatewayMappings,
  gatewaySettlements,
  ingestionJobs,
  invitedUsers,
  matchedLedger,
  mdrRules,
  merchantOrders,
  policySettings,
  reconBatches,
  reconExceptions,
  reconTickets,
  settlementAdjustments,
  users,
  writeoffApprovals,
} from './schema.ts';
import { adminAuth, hasFirebaseServiceAccount } from '../lib/firebase-admin.ts';
import type { DbUserRecord, UserRole } from '../middleware/auth.ts';
import type {
  AdjustmentLedgerItem,
  AdjustmentType,
  AuditLogEntry,
  BankStatementRecord,
  CardNetwork,
  ChargebackCaseItem,
  ClearingStatus,
  ColumnMappingProfile,
  ErpConfig,
  ExceptionItem,
  ExceptionType,
  ExposureSide,
  FeeBearer,
  FeeMode,
  GatewayEntryType,
  GatewayProvider,
  GatewaySettlementRecord,
  GeminiTriageResult,
  IngestionJobItem,
  InvitedUserItem,
  MatchedLedgerItem,
  MdrRuleTier,
  MerchantOrderRecord,
  PaymentRail,
  PolicySettings,
  ReconResult,
  ReconSummary,
  SlaSeverity,
  WorkflowStatus,
  WriteoffApprovalItem,
} from '../types/recon.ts';
import {
  DEFAULT_MDR_RULES,
  DEFAULT_POLICY_SETTINGS,
  recomputeSummaryForExceptions,
  runThreeWayReconciliation,
} from '../engine/reconEngine.ts';
import { DEFAULT_ERP_CONFIG } from '../utils/erpExporters.ts';
import { formatINR } from '../utils/formatters.ts';

const DB_INSERT_CHUNK_SIZE = 500;

export function chunkArray<T>(items: T[], size = DB_INSERT_CHUNK_SIZE): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function wrapDbError(context: string, error: unknown): never {
  console.error(`[DB] ${context}:`, error);
  throw new Error('Database operation failed. Please retry in a moment.', { cause: error });
}

// --- Concurrency-Safe Canonical Audit Hash Chaining (Audit #22) ---

const AUDIT_CHAIN_LOCK_KEY = 74839201;

export interface AuditHashPayload {
  prevHash: string;
  batchId: number | null;
  actorUid: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  target: string;
  details: string;
  createdAtIso?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  beforeJson?: unknown;
  afterJson?: unknown;
  hashVersion?: number;
}

export function computeAuditHash(payload: AuditHashPayload): string {
  const canonical = [
    payload.prevHash,
    payload.batchId === null ? 'null' : String(payload.batchId),
    payload.actorUid,
    payload.actorEmail,
    payload.actorRole,
    payload.action,
    payload.target,
    payload.details,
  ].join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function computeAuditHashV2(payload: AuditHashPayload): string {
  const canonical = JSON.stringify({
    v: 2,
    prevHash: payload.prevHash,
    batchId: payload.batchId,
    actorUid: payload.actorUid,
    actorEmail: payload.actorEmail,
    actorRole: payload.actorRole,
    action: payload.action,
    target: payload.target,
    details: payload.details,
    createdAt: payload.createdAtIso ?? '',
    ipAddress: payload.ipAddress ?? null,
    userAgent: payload.userAgent ?? null,
    beforeJson: payload.beforeJson ?? null,
    afterJson: payload.afterJson ?? null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function verifyAuditHashChain(
  rows: Array<AuditHashPayload & { id: number; entryHash: string }>,
): { valid: boolean; checked: number; brokenAtId: number | null; reason?: string } {
  let expectedPrev = 'GENESIS';
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.prevHash !== expectedPrev) {
      return {
        valid: false,
        checked: i + 1,
        brokenAtId: row.id,
        reason: `Broken prevHash link at audit_logs#${row.id} (expected ${expectedPrev.slice(0, 12)}, got ${row.prevHash.slice(0, 12)})`,
      };
    }
    const recomputed =
      (row.hashVersion ?? 1) >= 2 ? computeAuditHashV2(row) : computeAuditHash(row);
    if (row.entryHash !== recomputed) {
      return {
        valid: false,
        checked: i + 1,
        brokenAtId: row.id,
        reason: `Hash mismatch at audit_logs#${row.id} (v${row.hashVersion ?? 1}) — row content or forensic metadata was tampered.`,
      };
    }
    expectedPrev = row.entryHash;
  }
  return { valid: true, checked: rows.length, brokenAtId: null };
}

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

async function appendAuditLogInTx(
  exec: DbExecutor,
  params: {
    batchId?: number | null;
    actor: Pick<DbUserRecord, 'uid' | 'email' | 'role'>;
    action: string;
    target: string;
    details: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    beforeJson?: unknown;
    afterJson?: unknown;
  },
) {
  // Serialize chain tip reads/writes across concurrent API workers (Audit #22)
  await exec.execute(sql`SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK_KEY})`);

  const [last] = await exec
    .select({ entryHash: auditLogs.entryHash })
    .from(auditLogs)
    .orderBy(desc(auditLogs.id))
    .limit(1);

  const prevHash = last?.entryHash && last.entryHash.length > 0 ? last.entryHash : 'GENESIS';
  const batchId = params.batchId ?? null;
  const createdAt = new Date();
  const createdAtIso = createdAt.toISOString();
  const ipAddress = params.ipAddress ?? null;
  const userAgent = params.userAgent ?? null;
  const beforeJson = params.beforeJson ?? null;
  const afterJson = params.afterJson ?? null;

  const entryHash = computeAuditHashV2({
    prevHash,
    batchId,
    actorUid: params.actor.uid,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: params.action,
    target: params.target,
    details: params.details,
    createdAtIso,
    ipAddress,
    userAgent,
    beforeJson,
    afterJson,
    hashVersion: 2,
  });

  await exec.insert(auditLogs).values({
    batchId,
    actorUid: params.actor.uid,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: params.action,
    target: params.target,
    details: params.details,
    prevHash,
    entryHash,
    hashVersion: 2,
    ipAddress,
    userAgent,
    beforeJson,
    afterJson,
    createdAt,
  });
}

export async function appendAuditLog(
  params: {
    batchId?: number | null;
    actor: Pick<DbUserRecord, 'uid' | 'email' | 'role'>;
    action: string;
    target: string;
    details: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    beforeJson?: unknown;
    afterJson?: unknown;
  },
  tx?: DbExecutor,
) {
  try {
    if (tx) {
      await appendAuditLogInTx(tx, params);
    } else {
      await db.transaction(async (innerTx) => {
        await appendAuditLogInTx(innerTx, params);
      });
    }
  } catch (error) {
    wrapDbError('appendAuditLog', error);
  }
}

export async function verifyAuditHashChainDb() {
  try {
    const rows = await db
      .select()
      .from(auditLogs)
      .orderBy(asc(auditLogs.id));

    let immutabilityTriggerActive = false;
    try {
      const trig = await pool.query<{ active: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_audit_logs_immutable') AS active`,
      );
      immutabilityTriggerActive = Boolean(trig.rows[0]?.active);
    } catch {
      immutabilityTriggerActive = false;
    }

    return {
      ...verifyAuditHashChain(
        rows.map((r) => ({
          id: r.id,
          prevHash: r.prevHash,
          entryHash: r.entryHash,
          hashVersion: r.hashVersion ?? 1,
          batchId: r.batchId,
          actorUid: r.actorUid,
          actorEmail: r.actorEmail,
          actorRole: r.actorRole,
          action: r.action,
          target: r.target,
          details: r.details,
          createdAtIso: r.createdAt.toISOString(),
          ipAddress: r.ipAddress,
          userAgent: r.userAgent,
          beforeJson: r.beforeJson,
          afterJson: r.afterJson,
        })),
      ),
      immutabilityTriggerActive,
    };
  } catch (error) {
    wrapDbError('verifyAuditHashChainDb', error);
  }
}

let defaultsInitialized = false;

export async function ensureDefaultsSeeded(): Promise<void> {
  if (defaultsInitialized) return;
  try {
    const existingPolicy = await db
      .select()
      .from(policySettings)
      .where(eq(policySettings.key, 'default'))
      .limit(1);

    if (existingPolicy.length === 0) {
      await db
        .insert(policySettings)
        .values({
          key: 'default',
          gstRateBps: DEFAULT_POLICY_SETTINGS.gstRateBps,
          tolerancePaise: DEFAULT_POLICY_SETTINGS.tolerancePaise,
          slaCutoffHours: DEFAULT_POLICY_SETTINGS.slaCutoffHours,
          writeoffThresholdPaise: DEFAULT_POLICY_SETTINGS.writeoffThresholdPaise,
          tdsRateBps: DEFAULT_POLICY_SETTINGS.tdsRateBps,
          reserveCapBps: DEFAULT_POLICY_SETTINGS.reserveCapBps,
          bankSettlementGraceDays: DEFAULT_POLICY_SETTINGS.bankSettlementGraceDays,
          rulesUpdatedAt: new Date(),
          updatedBy: 'system',
        })
        .onConflictDoNothing();
    }

    const existingErp = await db
      .select()
      .from(erpConfig)
      .where(eq(erpConfig.key, 'default'))
      .limit(1);

    if (existingErp.length === 0) {
      await db
        .insert(erpConfig)
        .values({
          key: 'default',
          legalEntityName: DEFAULT_ERP_CONFIG.legalEntityName,
          merchantGstin: DEFAULT_ERP_CONFIG.merchantGstin,
          postingMode: DEFAULT_ERP_CONFIG.postingMode,
          gatewayGstinsJson: DEFAULT_ERP_CONFIG.gatewayGstins,
          gatewayClearingLedgersJson: DEFAULT_ERP_CONFIG.gatewayClearingLedgers,
          bankLedgersJson: DEFAULT_ERP_CONFIG.bankLedgers,
          ledgerMapJson: {
            bankLedgerName: DEFAULT_ERP_CONFIG.bankLedgerName,
            mdrExpenseLedger: DEFAULT_ERP_CONFIG.mdrExpenseLedger,
            salesClearingLedger: DEFAULT_ERP_CONFIG.salesClearingLedger,
            directRevenueLedger: DEFAULT_ERP_CONFIG.directRevenueLedger,
            roundingVarianceLedger: DEFAULT_ERP_CONFIG.roundingVarianceLedger,
            cgstInputLedger: DEFAULT_ERP_CONFIG.cgstInputLedger,
            sgstInputLedger: DEFAULT_ERP_CONFIG.sgstInputLedger,
            igstInputLedger: DEFAULT_ERP_CONFIG.igstInputLedger,
            tdsReceivableLedger: DEFAULT_ERP_CONFIG.tdsReceivableLedger,
            rollingReserveLedger: DEFAULT_ERP_CONFIG.rollingReserveLedger,
            chargebackControlLedger: DEFAULT_ERP_CONFIG.chargebackControlLedger,
            chargebackLossLedger: DEFAULT_ERP_CONFIG.chargebackLossLedger,
            instantRefundFeeLedger: DEFAULT_ERP_CONFIG.instantRefundFeeLedger,
          },
          updatedBy: 'system',
        })
        .onConflictDoNothing();
    }

    const existingRules = await db.select().from(mdrRules).limit(1);
    if (existingRules.length === 0) {
      await db.insert(mdrRules).values(
        DEFAULT_MDR_RULES.map((r) => ({
          gateway: r.gateway,
          rail: r.rail,
          cardNetwork: r.cardNetwork,
          minAmountPaise: r.minAmountPaise,
          maxAmountPaise: r.maxAmountPaise,
          mdrBps: r.mdrBps,
          flatFeePaise: r.flatFeePaise,
          feeMode: r.feeMode,
          feeBearer: r.feeBearer,
          effectiveFrom: r.effectiveFrom,
          effectiveTo: r.effectiveTo,
          isActive: r.isActive,
          createdBy: 'system',
        })),
      );
    }

    defaultsInitialized = true;
  } catch (error) {
    wrapDbError('ensureDefaultsSeeded', error);
  }
}

// --- Policy, MDR Rules & ERP Configuration ---

export async function getPolicyAndRules(): Promise<{
  policy: PolicySettings;
  rules: MdrRuleTier[];
}> {
  await ensureDefaultsSeeded();
  try {
    const [pRow] = await db
      .select()
      .from(policySettings)
      .where(eq(policySettings.key, 'default'))
      .limit(1);
    const ruleRows = await db.select().from(mdrRules).orderBy(mdrRules.id);

    return {
      policy: pRow
        ? {
            gstRateBps: pRow.gstRateBps,
            tolerancePaise: pRow.tolerancePaise,
            slaCutoffHours: pRow.slaCutoffHours,
            writeoffThresholdPaise: pRow.writeoffThresholdPaise,
            tdsRateBps: pRow.tdsRateBps,
            reserveCapBps: pRow.reserveCapBps,
            bankSettlementGraceDays: pRow.bankSettlementGraceDays,
            rulesUpdatedAt: pRow.rulesUpdatedAt.toISOString(),
          }
        : DEFAULT_POLICY_SETTINGS,
      rules: ruleRows.map((r) => ({
        id: r.id,
        gateway: r.gateway as GatewayProvider | 'all',
        rail: r.rail as PaymentRail,
        cardNetwork: r.cardNetwork as CardNetwork,
        minAmountPaise: r.minAmountPaise,
        maxAmountPaise: r.maxAmountPaise,
        mdrBps: r.mdrBps,
        flatFeePaise: r.flatFeePaise,
        feeMode: r.feeMode as FeeMode,
        feeBearer: r.feeBearer as FeeBearer,
        effectiveFrom: r.effectiveFrom,
        effectiveTo: r.effectiveTo,
        isActive: r.isActive,
      })),
    };
  } catch (error) {
    wrapDbError('getPolicyAndRules', error);
  }
}

export async function updatePolicySettingsDb(
  patch: Partial<PolicySettings>,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<PolicySettings> {
  await ensureDefaultsSeeded();
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(policySettings)
        .where(eq(policySettings.key, 'default'))
        .limit(1);

      const now = new Date();
      const next: PolicySettings = {
        gstRateBps: patch.gstRateBps ?? current?.gstRateBps ?? DEFAULT_POLICY_SETTINGS.gstRateBps,
        tolerancePaise:
          patch.tolerancePaise ?? current?.tolerancePaise ?? DEFAULT_POLICY_SETTINGS.tolerancePaise,
        slaCutoffHours:
          patch.slaCutoffHours ?? current?.slaCutoffHours ?? DEFAULT_POLICY_SETTINGS.slaCutoffHours,
        writeoffThresholdPaise:
          patch.writeoffThresholdPaise ??
          current?.writeoffThresholdPaise ??
          DEFAULT_POLICY_SETTINGS.writeoffThresholdPaise,
        tdsRateBps: patch.tdsRateBps ?? current?.tdsRateBps ?? DEFAULT_POLICY_SETTINGS.tdsRateBps,
        reserveCapBps:
          patch.reserveCapBps ?? current?.reserveCapBps ?? DEFAULT_POLICY_SETTINGS.reserveCapBps,
        bankSettlementGraceDays:
          patch.bankSettlementGraceDays ??
          current?.bankSettlementGraceDays ??
          DEFAULT_POLICY_SETTINGS.bankSettlementGraceDays,
        rulesUpdatedAt: now.toISOString(),
      };

      await tx
        .update(policySettings)
        .set({
          gstRateBps: next.gstRateBps,
          tolerancePaise: next.tolerancePaise,
          slaCutoffHours: next.slaCutoffHours,
          writeoffThresholdPaise: next.writeoffThresholdPaise,
          tdsRateBps: next.tdsRateBps,
          reserveCapBps: next.reserveCapBps,
          bankSettlementGraceDays: next.bankSettlementGraceDays,
          rulesUpdatedAt: now,
          updatedBy: actor.email,
          updatedAt: now,
        })
        .where(eq(policySettings.key, 'default'));

      await appendAuditLog(
        {
          actor,
          action: 'POLICY_UPDATED',
          target: 'policy_settings/default',
          details: `GST=${(next.gstRateBps / 100).toFixed(2)}% TDS=${(next.tdsRateBps / 100).toFixed(2)}% TOL=${formatINR(next.tolerancePaise)} SLA=${next.slaCutoffHours}h GRACE=${next.bankSettlementGraceDays}d WRITEOFF=${formatINR(next.writeoffThresholdPaise)}`,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
          beforeJson: current,
          afterJson: next,
        },
        tx,
      );

      return next;
    });
  } catch (error) {
    wrapDbError('updatePolicySettingsDb', error);
  }
}

export async function upsertMdrRuleDb(
  rule: Omit<MdrRuleTier, 'id'>,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<MdrRuleTier> {
  await ensureDefaultsSeeded();
  try {
    return await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(mdrRules)
        .values({
          gateway: rule.gateway || 'all',
          rail: rule.rail,
          cardNetwork: rule.cardNetwork,
          minAmountPaise: rule.minAmountPaise,
          maxAmountPaise: rule.maxAmountPaise,
          mdrBps: rule.mdrBps,
          flatFeePaise: rule.flatFeePaise ?? 0,
          feeMode: rule.feeMode ?? 'bps',
          feeBearer: rule.feeBearer ?? 'MERCHANT',
          effectiveFrom: rule.effectiveFrom,
          effectiveTo: rule.effectiveTo,
          isActive: rule.isActive,
          createdBy: actor.email,
        })
        .returning();

      const now = new Date();
      await tx
        .update(policySettings)
        .set({ rulesUpdatedAt: now, updatedAt: now, updatedBy: actor.email })
        .where(eq(policySettings.key, 'default'));

      await appendAuditLog(
        {
          actor,
          action: 'MDR_RULE_ADDED',
          target: `${inserted.gateway}/${inserted.rail}/${inserted.cardNetwork}`,
          details: `mode=${inserted.feeMode} rate=${(inserted.mdrBps / 100).toFixed(2)}% flat=${formatINR(inserted.flatFeePaise)} bearer=${inserted.feeBearer} from=${inserted.effectiveFrom}`,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
          afterJson: inserted,
        },
        tx,
      );

      return {
        id: inserted.id,
        gateway: inserted.gateway as GatewayProvider | 'all',
        rail: inserted.rail as PaymentRail,
        cardNetwork: inserted.cardNetwork as CardNetwork,
        minAmountPaise: inserted.minAmountPaise,
        maxAmountPaise: inserted.maxAmountPaise,
        mdrBps: inserted.mdrBps,
        flatFeePaise: inserted.flatFeePaise,
        feeMode: inserted.feeMode as FeeMode,
        feeBearer: inserted.feeBearer as FeeBearer,
        effectiveFrom: inserted.effectiveFrom,
        effectiveTo: inserted.effectiveTo,
        isActive: inserted.isActive,
      };
    });
  } catch (error) {
    wrapDbError('upsertMdrRuleDb', error);
  }
}

export async function deleteMdrRuleDb(
  id: number,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const deleted = await tx.delete(mdrRules).where(eq(mdrRules.id, id)).returning();
      if (deleted.length === 0) return false;

      const now = new Date();
      await tx
        .update(policySettings)
        .set({ rulesUpdatedAt: now, updatedAt: now, updatedBy: actor.email })
        .where(eq(policySettings.key, 'default'));

      await appendAuditLog(
        {
          actor,
          action: 'MDR_RULE_DELETED',
          target: `mdr_rule#${id}`,
          details: `Deleted rule ${deleted[0].gateway}/${deleted[0].rail}/${deleted[0].cardNetwork} (${(deleted[0].mdrBps / 100).toFixed(2)}%)`,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
          beforeJson: deleted[0],
        },
        tx,
      );
      return true;
    });
  } catch (error) {
    wrapDbError('deleteMdrRuleDb', error);
  }
}

export async function getErpConfigDb(): Promise<ErpConfig> {
  await ensureDefaultsSeeded();
  try {
    const [row] = await db
      .select()
      .from(erpConfig)
      .where(eq(erpConfig.key, 'default'))
      .limit(1);

    if (!row) return DEFAULT_ERP_CONFIG;
    const ledgers = (row.ledgerMapJson ?? {}) as Partial<ErpConfig>;
    const clearingMap = (row.gatewayClearingLedgersJson ?? {}) as Record<string, string>;
    const bankMap = (row.bankLedgersJson ?? {}) as Record<string, string>;
    return {
      legalEntityName: row.legalEntityName,
      merchantGstin: row.merchantGstin,
      postingMode:
        row.postingMode === 'DIRECT_REVENUE' ? 'DIRECT_REVENUE' : 'CLEARING_RECEIVABLE',
      gatewayGstins: {
        ...DEFAULT_ERP_CONFIG.gatewayGstins,
        ...((row.gatewayGstinsJson ?? {}) as Record<string, string>),
      },
      gatewayClearingLedgers: {
        ...DEFAULT_ERP_CONFIG.gatewayClearingLedgers,
        ...clearingMap,
      },
      bankLedgers: {
        ...DEFAULT_ERP_CONFIG.bankLedgers,
        ...bankMap,
      },
      bankLedgerName: ledgers.bankLedgerName ?? DEFAULT_ERP_CONFIG.bankLedgerName,
      mdrExpenseLedger: ledgers.mdrExpenseLedger ?? DEFAULT_ERP_CONFIG.mdrExpenseLedger,
      salesClearingLedger: ledgers.salesClearingLedger ?? DEFAULT_ERP_CONFIG.salesClearingLedger,
      directRevenueLedger: ledgers.directRevenueLedger ?? DEFAULT_ERP_CONFIG.directRevenueLedger,
      roundingVarianceLedger:
        ledgers.roundingVarianceLedger ?? DEFAULT_ERP_CONFIG.roundingVarianceLedger,
      cgstInputLedger: ledgers.cgstInputLedger ?? DEFAULT_ERP_CONFIG.cgstInputLedger,
      sgstInputLedger: ledgers.sgstInputLedger ?? DEFAULT_ERP_CONFIG.sgstInputLedger,
      igstInputLedger: ledgers.igstInputLedger ?? DEFAULT_ERP_CONFIG.igstInputLedger,
      tdsReceivableLedger: ledgers.tdsReceivableLedger ?? DEFAULT_ERP_CONFIG.tdsReceivableLedger,
      rollingReserveLedger: ledgers.rollingReserveLedger ?? DEFAULT_ERP_CONFIG.rollingReserveLedger,
      chargebackControlLedger:
        ledgers.chargebackControlLedger ?? DEFAULT_ERP_CONFIG.chargebackControlLedger,
      chargebackLossLedger:
        ledgers.chargebackLossLedger ?? DEFAULT_ERP_CONFIG.chargebackLossLedger,
      instantRefundFeeLedger:
        ledgers.instantRefundFeeLedger ?? DEFAULT_ERP_CONFIG.instantRefundFeeLedger,
      updatedBy: row.updatedBy,
      updatedAt: row.updatedAt.toISOString(),
    };
  } catch (error) {
    wrapDbError('getErpConfigDb', error);
  }
}

export async function updateErpConfigDb(
  patch: Partial<ErpConfig>,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<ErpConfig> {
  const current = await getErpConfigDb();
  try {
    return await db.transaction(async (tx) => {
      const next: ErpConfig = {
        ...current,
        ...patch,
        postingMode:
          patch.postingMode === 'DIRECT_REVENUE' || patch.postingMode === 'CLEARING_RECEIVABLE'
            ? patch.postingMode
            : current.postingMode,
        gatewayGstins: {
          ...current.gatewayGstins,
          ...(patch.gatewayGstins ?? {}),
        },
        gatewayClearingLedgers: {
          ...current.gatewayClearingLedgers,
          ...(patch.gatewayClearingLedgers ?? {}),
        },
        bankLedgers: {
          ...current.bankLedgers,
          ...(patch.bankLedgers ?? {}),
        },
        updatedBy: actor.email,
        updatedAt: new Date().toISOString(),
      };

      await tx
        .update(erpConfig)
        .set({
          legalEntityName: next.legalEntityName,
          merchantGstin: next.merchantGstin,
          postingMode: next.postingMode,
          gatewayGstinsJson: next.gatewayGstins,
          gatewayClearingLedgersJson: next.gatewayClearingLedgers,
          bankLedgersJson: next.bankLedgers,
          ledgerMapJson: {
            bankLedgerName: next.bankLedgerName,
            mdrExpenseLedger: next.mdrExpenseLedger,
            salesClearingLedger: next.salesClearingLedger,
            directRevenueLedger: next.directRevenueLedger,
            roundingVarianceLedger: next.roundingVarianceLedger,
            cgstInputLedger: next.cgstInputLedger,
            sgstInputLedger: next.sgstInputLedger,
            igstInputLedger: next.igstInputLedger,
            tdsReceivableLedger: next.tdsReceivableLedger,
            rollingReserveLedger: next.rollingReserveLedger,
            chargebackControlLedger: next.chargebackControlLedger,
            chargebackLossLedger: next.chargebackLossLedger,
            instantRefundFeeLedger: next.instantRefundFeeLedger,
          },
          updatedBy: actor.email,
          updatedAt: new Date(),
        })
        .where(eq(erpConfig.key, 'default'));

      await appendAuditLog(
        {
          actor,
          action: 'ERP_CONFIG_UPDATED',
          target: 'erp_config/default',
          details: `Entity="${next.legalEntityName}" GSTIN=${next.merchantGstin} Mode=${next.postingMode} Bank="${next.bankLedgerName}"`,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
          beforeJson: current,
          afterJson: next,
        },
        tx,
      );

      return next;
    });
  } catch (error) {
    wrapDbError('updateErpConfigDb', error);
  }
}

// --- Gateway Mappings ---

export async function listGatewayMappingsDb(): Promise<ColumnMappingProfile[]> {
  try {
    const rows = await db.select().from(gatewayMappings).orderBy(desc(gatewayMappings.createdAt));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      gatewayType: r.gatewayType as GatewayProvider,
      sourceKind: r.sourceKind as 'merchant' | 'gateway' | 'bank',
      columnMap: (r.columnMapJson ?? {}) as Record<string, string>,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
    }));
  } catch (error) {
    wrapDbError('listGatewayMappingsDb', error);
  }
}

export async function saveGatewayMappingDb(
  profile: Omit<ColumnMappingProfile, 'id' | 'createdAt' | 'createdBy'>,
  actor: DbUserRecord,
): Promise<ColumnMappingProfile> {
  try {
    const [row] = await db
      .insert(gatewayMappings)
      .values({
        name: profile.name,
        gatewayType: profile.gatewayType,
        sourceKind: profile.sourceKind,
        columnMapJson: profile.columnMap,
        createdBy: actor.email,
      })
      .onConflictDoUpdate({
        target: gatewayMappings.name,
        set: {
          gatewayType: profile.gatewayType,
          sourceKind: profile.sourceKind,
          columnMapJson: profile.columnMap,
          createdBy: actor.email,
        },
      })
      .returning();

    await appendAuditLog({
      actor,
      action: 'MAPPING_SAVED',
      target: profile.name,
      details: `Saved ${profile.sourceKind} column map (${profile.gatewayType}) with ${Object.keys(profile.columnMap).length} fields`,
    });

    return {
      id: row.id,
      name: row.name,
      gatewayType: row.gatewayType as GatewayProvider,
      sourceKind: row.sourceKind as 'merchant' | 'gateway' | 'bank',
      columnMap: row.columnMapJson as Record<string, string>,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
    };
  } catch (error) {
    wrapDbError('saveGatewayMappingDb', error);
  }
}

// --- Users & Admin Invite Allowlist (Audit Item #14) ---

export async function listUsersDb() {
  try {
    const rows = await db.select().from(users).orderBy(users.id);
    return rows.map((u) => ({
      id: u.id,
      uid: u.uid,
      email: u.email,
      displayName: u.displayName,
      role: u.role as UserRole,
      disabledAt: u.disabledAt ? u.disabledAt.toISOString() : null,
      createdAt: u.createdAt.toISOString(),
    }));
  } catch (error) {
    wrapDbError('listUsersDb', error);
  }
}

export async function updateUserRoleDb(
  targetEmail: string,
  role: UserRole,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
) {
  try {
    const normalized = targetEmail.trim().toLowerCase();
    const updated = await db
      .update(users)
      .set({ role })
      .where(eq(users.email, normalized))
      .returning();
    if (updated.length === 0) return null;

    await appendAuditLog({
      actor,
      action: 'USER_ROLE_CHANGED',
      target: normalized,
      details: `Role updated to ${role}`,
      ipAddress: meta?.ipAddress,
      userAgent: meta?.userAgent,
    });

    return {
      id: updated[0].id,
      uid: updated[0].uid,
      email: updated[0].email,
      role: updated[0].role as UserRole,
    };
  } catch (error) {
    wrapDbError('updateUserRoleDb', error);
  }
}

export async function listInvitedUsersDb(): Promise<InvitedUserItem[]> {
  try {
    const rows = await db.select().from(invitedUsers).orderBy(desc(invitedUsers.createdAt));
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      role: r.role as UserRole,
      invitedBy: r.invitedBy,
      revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    }));
  } catch (error) {
    wrapDbError('listInvitedUsersDb', error);
  }
}

export async function inviteUserDb(
  email: string,
  role: UserRole,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<InvitedUserItem> {
  const normalized = email.trim().toLowerCase();
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(invitedUsers)
        .values({
          email: normalized,
          role,
          invitedBy: actor.email,
          revokedAt: null,
        })
        .onConflictDoUpdate({
          target: invitedUsers.email,
          set: { role, invitedBy: actor.email, revokedAt: null },
        })
        .returning();

      // Re-enable user account if it was previously disabled
      await tx
        .update(users)
        .set({ disabledAt: null, disabledBy: null, role })
        .where(eq(users.email, normalized));

      await appendAuditLog(
        {
          actor,
          action: 'USER_INVITED',
          target: normalized,
          details: `Pre-invited ${normalized} with role=${role}`,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
        },
        tx,
      );

      return {
        id: row.id,
        email: row.email,
        role: row.role as UserRole,
        invitedBy: row.invitedBy,
        revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
      };
    });
  } catch (error) {
    wrapDbError('inviteUserDb', error);
  }
}

/**
 * Audit #20: Instant Offboarding — revokes invite, disables users row, AND revokes Firebase refresh tokens.
 */
export async function revokeInviteDb(
  email: string,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<{ revoked: boolean; tokensRevoked: boolean }> {
  const normalized = email.trim().toLowerCase();
  try {
    const result = await db.transaction(async (tx) => {
      const now = new Date();
      const updatedInv = await tx
        .update(invitedUsers)
        .set({ revokedAt: now })
        .where(eq(invitedUsers.email, normalized))
        .returning();

      const disabledUsers = await tx
        .update(users)
        .set({ disabledAt: now, disabledBy: actor.email })
        .where(eq(users.email, normalized))
        .returning({ uid: users.uid, email: users.email });

      if (updatedInv.length === 0 && disabledUsers.length === 0) {
        return { revoked: false, uids: [] as string[] };
      }

      await appendAuditLog(
        {
          actor,
          action: 'USER_OFFBOARDED_REVOKED',
          target: normalized,
          details: `Revoked invite & disabled active account for ${normalized} (Firebase refresh token revocation triggered)`,
          ipAddress: meta?.ipAddress,
          userAgent: meta?.userAgent,
        },
        tx,
      );
      return { revoked: true, uids: disabledUsers.map((u) => u.uid) };
    });

    let tokensRevoked = false;
    if (hasFirebaseServiceAccount) {
      for (const uid of result.uids) {
        try {
          await adminAuth.revokeRefreshTokens(uid);
          tokensRevoked = true;
        } catch (err) {
          console.warn(`[Auth] Could not revoke Firebase refresh tokens for uid=${uid}:`, err);
        }
      }
    }
    return { revoked: result.revoked, tokensRevoked };
  } catch (error) {
    wrapDbError('revokeInviteDb', error);
  }
}

// --- Normalized Rolling T+N Staging & Ingestion Jobs (Audit Items #1, #2, #3, #6, #23) ---

export async function createIngestionJobDb(params: {
  sourceKind: 'merchant' | 'gateway' | 'bank';
  gateway: string;
  format: 'csv' | 'mt940' | 'camt053' | 'xlsx' | 'sftp_api' | 'webhook';
  filename: string;
  actor: DbUserRecord;
}): Promise<IngestionJobItem> {
  const jobCode = `JOB-${params.sourceKind.toUpperCase().slice(0, 3)}-${Date.now().toString(36).toUpperCase()}`;
  try {
    const [row] = await db
      .insert(ingestionJobs)
      .values({
        jobCode,
        sourceKind: params.sourceKind,
        gateway: params.gateway,
        format: params.format,
        filename: params.filename,
        status: 'RUNNING',
        createdBy: params.actor.email,
      })
      .returning();
    return mapIngestionJob(row);
  } catch (error) {
    wrapDbError('createIngestionJobDb', error);
  }
}

export async function completeIngestionJobDb(params: {
  jobId: number;
  status: 'COMPLETED' | 'FAILED';
  totalRows: number;
  insertedRows: number;
  skippedRows: number;
  errorCount: number;
  summary: string;
}): Promise<IngestionJobItem | null> {
  try {
    const [row] = await db
      .update(ingestionJobs)
      .set({
        status: params.status,
        totalRows: params.totalRows,
        insertedRows: params.insertedRows,
        skippedRows: params.skippedRows,
        errorCount: params.errorCount,
        summary: params.summary,
        completedAt: new Date(),
      })
      .where(eq(ingestionJobs.id, params.jobId))
      .returning();
    return row ? mapIngestionJob(row) : null;
  } catch (error) {
    wrapDbError('completeIngestionJobDb', error);
  }
}

function mapIngestionJob(r: typeof ingestionJobs.$inferSelect): IngestionJobItem {
  return {
    id: r.id,
    job_code: r.jobCode,
    source_kind: r.sourceKind as 'merchant' | 'gateway' | 'bank',
    gateway: r.gateway,
    format: r.format as IngestionJobItem['format'],
    filename: r.filename,
    status: r.status as 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED',
    total_rows: r.totalRows,
    inserted_rows: r.insertedRows,
    skipped_rows: r.skippedRows,
    error_count: r.errorCount,
    summary: r.summary,
    created_by: r.createdBy,
    created_at: r.createdAt.toISOString(),
    completed_at: r.completedAt ? r.completedAt.toISOString() : null,
  };
}

export async function listIngestionJobsDb(limit = 25): Promise<IngestionJobItem[]> {
  try {
    const rows = await db
      .select()
      .from(ingestionJobs)
      .orderBy(desc(ingestionJobs.createdAt))
      .limit(Math.min(Math.max(limit, 1), 100));
    return rows.map(mapIngestionJob);
  } catch (error) {
    wrapDbError('listIngestionJobsDb', error);
  }
}

export async function stageMerchantOrdersDb(
  rows: MerchantOrderRecord[],
  actor: DbUserRecord,
  options?: { resetPool?: boolean; resetDuplicates?: boolean },
): Promise<{ total: number; upserted: number; duplicatesInFile: number }> {
  try {
    const countMap = new Map<string, number>();
    const deduped = new Map<string, MerchantOrderRecord>();
    let duplicatesInFile = 0;
    for (const r of rows) {
      const prev = countMap.get(r.order_id) ?? 0;
      countMap.set(r.order_id, prev + 1);
      if (prev > 0) duplicatesInFile += 1;
      deduped.set(r.order_id, r);
    }

    const uniqueRows = Array.from(deduped.values());

    await db.transaction(async (tx) => {
      if (options?.resetPool) {
        await tx.delete(merchantOrders);
      }
      for (const chunk of chunkArray(uniqueRows, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .insert(merchantOrders)
          .values(
            chunk.map((r) => ({
              orderId: r.order_id,
              merchantTxnId: r.merchant_txn_id,
              gateway: r.gateway,
              paymentRail: r.payment_rail,
              cardNetwork: r.card_network,
              grossAmountPaise: r.gross_amount_paise,
              convenienceFeePaise: r.convenience_fee_paise ?? 0,
              refundAmountPaise: r.refund_amount_paise,
              expectedNetPaise: r.expected_net_paise,
              settledGrossPaise: r.settled_gross_paise ?? 0,
              txnTimestamp: r.txn_timestamp,
              orderStatus: r.order_status,
              clearingStatus: r.clearing_status ?? 'CAPTURED_UNSETTLED',
              duplicateCount: countMap.get(r.order_id) ?? 1,
            })),
          )
          .onConflictDoUpdate({
            target: merchantOrders.orderId,
            set: {
              merchantTxnId: sql`excluded.merchant_txn_id`,
              gateway: sql`excluded.gateway`,
              paymentRail: sql`excluded.payment_rail`,
              cardNetwork: sql`excluded.card_network`,
              grossAmountPaise: sql`excluded.gross_amount_paise`,
              convenienceFeePaise: sql`excluded.convenience_fee_paise`,
              refundAmountPaise: sql`excluded.refund_amount_paise`,
              expectedNetPaise: sql`excluded.expected_net_paise`,
              txnTimestamp: sql`excluded.txn_timestamp`,
              orderStatus: sql`excluded.order_status`,
              // Audit #8: Allow corrected OMS re-uploads with resetDuplicates=true to clear sticky duplicateCount
              duplicateCount: options?.resetDuplicates
                ? sql`excluded.duplicate_count`
                : sql`GREATEST(${merchantOrders.duplicateCount}, excluded.duplicate_count)`,
              updatedAt: new Date(),
            },
          });
      }

      await appendAuditLog(
        {
          actor,
          action: 'MERCHANT_ORDERS_STAGED',
          target: 'merchant_orders',
          details: `Staged ${uniqueRows.length} merchant orders (${duplicatesInFile} duplicate order_ids flagged${options?.resetDuplicates ? ', duplicate counters reset' : ''})`,
        },
        tx,
      );
    });

    return { total: rows.length, upserted: uniqueRows.length, duplicatesInFile };
  } catch (error) {
    wrapDbError('stageMerchantOrdersDb', error);
  }
}

export async function stageGatewaySettlementsDb(
  rows: GatewaySettlementRecord[],
  actor: DbUserRecord,
  options?: { resetPool?: boolean },
): Promise<{ total: number; upserted: number }> {
  try {
    const deduped = new Map<string, GatewaySettlementRecord>();
    for (const r of rows) {
      deduped.set(r.settlement_id, r);
    }
    const uniqueRows = Array.from(deduped.values());

    await db.transaction(async (tx) => {
      if (options?.resetPool) {
        await tx.delete(gatewaySettlements);
      }
      for (const chunk of chunkArray(uniqueRows, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .insert(gatewaySettlements)
          .values(
            chunk.map((r) => ({
              settlementId: r.settlement_id,
              payoutBatchId: r.payout_batch_id ?? '',
              orderId: r.order_id,
              utrNumber: r.utr_number,
              gateway: r.gateway,
              paymentRail: r.payment_rail,
              cardNetwork: r.card_network,
              entryType: r.entry_type,
              grossAmountPaise: r.gross_amount_paise,
              refundAmountPaise: r.refund_amount_paise,
              mdrFeePaise: r.mdr_fee_paise,
              gstOnMdrPaise: r.gst_on_mdr_paise,
              tdsPaise: r.tds_paise,
              reservePaise: r.reserve_paise,
              adjustmentPaise: r.adjustment_paise,
              netSettledPaise: r.net_settled_paise,
              settlementDate: r.settlement_date,
              gatewayStatus: r.gateway_status,
              notes: r.notes ?? null,
              clearingStatus: r.clearing_status ?? 'GATEWAY_SETTLED_PENDING_BANK',
            })),
          )
          .onConflictDoUpdate({
            target: gatewaySettlements.settlementId,
            set: {
              payoutBatchId: sql`excluded.payout_batch_id`,
              orderId: sql`excluded.order_id`,
              utrNumber: sql`excluded.utr_number`,
              gateway: sql`excluded.gateway`,
              paymentRail: sql`excluded.payment_rail`,
              cardNetwork: sql`excluded.card_network`,
              entryType: sql`excluded.entry_type`,
              grossAmountPaise: sql`excluded.gross_amount_paise`,
              refundAmountPaise: sql`excluded.refund_amount_paise`,
              mdrFeePaise: sql`excluded.mdr_fee_paise`,
              gstOnMdrPaise: sql`excluded.gst_on_mdr_paise`,
              tdsPaise: sql`excluded.tds_paise`,
              reservePaise: sql`excluded.reserve_paise`,
              adjustmentPaise: sql`excluded.adjustment_paise`,
              netSettledPaise: sql`excluded.net_settled_paise`,
              settlementDate: sql`excluded.settlement_date`,
              gatewayStatus: sql`excluded.gateway_status`,
              notes: sql`excluded.notes`,
              updatedAt: new Date(),
            },
          });
      }

      await appendAuditLog(
        {
          actor,
          action: 'GATEWAY_SETTLEMENTS_STAGED',
          target: 'gateway_settlements',
          details: `Staged ${uniqueRows.length} gateway settlement rows (line-level IDs + multi-gateway merge preserved)`,
        },
        tx,
      );
    });

    return { total: rows.length, upserted: uniqueRows.length };
  } catch (error) {
    wrapDbError('stageGatewaySettlementsDb', error);
  }
}

export async function stageBankStatementsDb(
  rows: BankStatementRecord[],
  actor: DbUserRecord,
  options?: { resetPool?: boolean },
): Promise<{ total: number; upserted: number }> {
  try {
    const deduped = new Map<string, BankStatementRecord>();
    for (const r of rows) {
      deduped.set(r.bank_txn_id, r);
    }
    const uniqueRows = Array.from(deduped.values());

    await db.transaction(async (tx) => {
      if (options?.resetPool) {
        await tx.delete(bankStatements);
      }
      for (const chunk of chunkArray(uniqueRows, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .insert(bankStatements)
          .values(
            chunk.map((r) => ({
              bankTxnId: r.bank_txn_id,
              valueDate: r.value_date,
              utrNumber: r.utr_number,
              creditPaise: r.credit_paise,
              debitPaise: r.debit_paise,
              narration: r.narration,
              bankAccount: r.bank_account,
              currency: r.currency ?? 'INR',
              sourceFormat: r.source_format ?? 'csv',
            })),
          )
          .onConflictDoUpdate({
            target: bankStatements.bankTxnId,
            set: {
              valueDate: sql`excluded.value_date`,
              utrNumber: sql`excluded.utr_number`,
              creditPaise: sql`excluded.credit_paise`,
              debitPaise: sql`excluded.debit_paise`,
              narration: sql`excluded.narration`,
              bankAccount: sql`excluded.bank_account`,
              currency: sql`excluded.currency`,
              sourceFormat: sql`excluded.source_format`,
            },
          });
      }

      await appendAuditLog(
        {
          actor,
          action: 'BANK_STATEMENTS_STAGED',
          target: 'bank_statements',
          details: `Staged ${uniqueRows.length} bank statement rows`,
        },
        tx,
      );
    });

    return { total: rows.length, upserted: uniqueRows.length };
  } catch (error) {
    wrapDbError('stageBankStatementsDb', error);
  }
}

export async function getStagedPoolCountsDb() {
  try {
    const [mCount] = await db.select({ c: sql<number>`count(*)::int` }).from(merchantOrders);
    const [gCount] = await db.select({ c: sql<number>`count(*)::int` }).from(gatewaySettlements);
    const [bCount] = await db.select({ c: sql<number>`count(*)::int` }).from(bankStatements);
    const [unsettled] = await db
      .select({ c: sql<number>`count(*)::int` })
      .from(merchantOrders)
      .where(
        notInArray(merchantOrders.clearingStatus, [
          'THREE_WAY_MATCHED',
          'WRITTEN_OFF',
          'RESOLVED_CLOSED',
          'NON_CAPTURE_EXCLUDED',
        ]),
      );
    const [pendingBank] = await db
      .select({ c: sql<number>`count(*)::int` })
      .from(gatewaySettlements)
      .where(eq(gatewaySettlements.clearingStatus, 'GATEWAY_SETTLED_PENDING_BANK'));

    return {
      merchantOrders: mCount?.c ?? 0,
      gatewaySettlements: gCount?.c ?? 0,
      bankStatements: bCount?.c ?? 0,
      unsettledOrders: unsettled?.c ?? 0,
      pendingBankSettlements: pendingBank?.c ?? 0,
    };
  } catch (error) {
    wrapDbError('getStagedPoolCountsDb', error);
  }
}

function dbOrderToRecord(r: typeof merchantOrders.$inferSelect): MerchantOrderRecord {
  return {
    order_id: r.orderId,
    merchant_txn_id: r.merchantTxnId,
    gateway: r.gateway as GatewayProvider,
    payment_rail: r.paymentRail as PaymentRail,
    card_network: r.cardNetwork as CardNetwork,
    gross_amount_paise: r.grossAmountPaise,
    convenience_fee_paise: r.convenienceFeePaise,
    refund_amount_paise: r.refundAmountPaise,
    expected_net_paise: r.expectedNetPaise,
    settled_gross_paise: r.settledGrossPaise,
    txn_timestamp: r.txnTimestamp,
    order_status: r.orderStatus,
    clearing_status: r.clearingStatus as ClearingStatus,
    duplicate_count: r.duplicateCount,
  };
}

function dbGatewayToRecord(r: typeof gatewaySettlements.$inferSelect): GatewaySettlementRecord {
  return {
    settlement_id: r.settlementId,
    payout_batch_id: r.payoutBatchId ?? undefined,
    order_id: r.orderId,
    utr_number: r.utrNumber,
    gateway: r.gateway as GatewayProvider,
    payment_rail: r.paymentRail as PaymentRail,
    card_network: r.cardNetwork as CardNetwork,
    entry_type: r.entryType as GatewayEntryType,
    gross_amount_paise: r.grossAmountPaise,
    refund_amount_paise: r.refundAmountPaise,
    mdr_fee_paise: r.mdrFeePaise,
    gst_on_mdr_paise: r.gstOnMdrPaise,
    tds_paise: r.tdsPaise,
    reserve_paise: r.reservePaise,
    adjustment_paise: r.adjustmentPaise,
    net_settled_paise: r.netSettledPaise,
    settlement_date: r.settlementDate,
    gateway_status: r.gatewayStatus,
    notes: r.notes ?? undefined,
    clearing_status: r.clearingStatus as ClearingStatus,
  };
}

function dbBankToRecord(r: typeof bankStatements.$inferSelect): BankStatementRecord {
  return {
    bank_txn_id: r.bankTxnId,
    value_date: r.valueDate,
    utr_number: r.utrNumber,
    credit_paise: r.creditPaise,
    debit_paise: r.debitPaise,
    narration: r.narration,
    bank_account: r.bankAccount,
    currency: r.currency ?? 'INR',
    source_format: (r.sourceFormat as BankStatementRecord['source_format']) ?? 'csv',
  };
}

/**
 * Incremental Rolling T+N 3-Way Reconciliation over the normalized PostgreSQL clearing pool.
 * - Audit #1: Defaults to `reconcileFullPool = false`, excluding already-locked THREE_WAY_MATCHED,
 *   WRITTEN_OFF, and RESOLVED_CLOSED rows so daily runs are O(open_pool) and never double-book ERP.
 * - Audit #2: Maintains durable cross-batch `recon_tickets` so workflow status, owner, comments,
 *   AI triage, and pending approvals survive across daily batches without amnesia.
 * - Audit #14: Auto-registers/links chargeback cases and stamps bank-verified reversal UTRs.
 * - Audit #21: Records `bank_utr_allocations` for matched ledger & confirmed adjustments.
 */
export async function runRollingReconciliationDb(params: {
  batchCode: string;
  label: string;
  cutoffIso: string;
  actor: DbUserRecord;
  reconcileFullPool?: boolean;
}) {
  await ensureDefaultsSeeded();
  const { policy, rules } = await getPolicyAndRules();
  const fullPool = params.reconcileFullPool === true;

  try {
    const closedStatuses = ['THREE_WAY_MATCHED', 'WRITTEN_OFF', 'RESOLVED_CLOSED'];

    // Incremental active clearing pool (rolling carry-forward of open unsettled & pending-bank rows)
    const mRowsDb = fullPool
      ? await db.select().from(merchantOrders)
      : await db
          .select()
          .from(merchantOrders)
          .where(notInArray(merchantOrders.clearingStatus, closedStatuses));

    const gRowsDb = fullPool
      ? await db.select().from(gatewaySettlements)
      : await db
          .select()
          .from(gatewaySettlements)
          .where(notInArray(gatewaySettlements.clearingStatus, closedStatuses));

    const allBankRowsDb = await db.select().from(bankStatements);
    let bRowsDb = allBankRowsDb;

    if (!fullPool) {
      // Only include bank UTRs that either match an active open gateway row OR have never been
      // reconciled/allocated in a prior incremental batch (prevents false UNMATCHED_BANK_CREDIT on historical UTRs)
      const openGwUtrs = new Set(
        gRowsDb.map((g) => g.utrNumber.trim().toUpperCase()).filter(Boolean),
      );
      const [matchedUtrRows, adjUtrRows, allocUtrRows] = await Promise.all([
        db.selectDistinct({ utr: matchedLedger.utrNumber }).from(matchedLedger),
        db
          .selectDistinct({ utr: settlementAdjustments.utrNumber })
          .from(settlementAdjustments)
          .where(eq(settlementAdjustments.bankConfirmed, true)),
        db.selectDistinct({ utr: bankUtrAllocations.utrNumber }).from(bankUtrAllocations),
      ]);
      const historicalLockedUtrs = new Set<string>();
      for (const r of matchedUtrRows) {
        if (r.utr) historicalLockedUtrs.add(r.utr.trim().toUpperCase());
      }
      for (const r of adjUtrRows) {
        if (r.utr) historicalLockedUtrs.add(r.utr.trim().toUpperCase());
      }
      for (const r of allocUtrRows) {
        if (r.utr) historicalLockedUtrs.add(r.utr.trim().toUpperCase());
      }
      bRowsDb = allBankRowsDb.filter((b) => {
        const key = b.utrNumber.trim().toUpperCase();
        return openGwUtrs.has(key) || !historicalLockedUtrs.has(key);
      });
    }

    // Expand duplicate_count > 1 so engine flags DUPLICATE_MERCHANT_ORDER
    const merchantRecords: MerchantOrderRecord[] = [];
    for (const r of mRowsDb) {
      const rec = dbOrderToRecord(r);
      merchantRecords.push(rec);
      if (r.duplicateCount > 1) {
        for (let d = 1; d < r.duplicateCount; d++) {
          merchantRecords.push({ ...rec });
        }
      }
    }

    const gatewayRecords = gRowsDb.map(dbGatewayToRecord);
    const bankRecords = bRowsDb.map(dbBankToRecord);
    const existingChargebacks = await listChargebacksDb();

    const result = runThreeWayReconciliation(
      merchantRecords,
      gatewayRecords,
      bankRecords,
      rules,
      policy,
      params.cutoffIso,
      Date.now(),
      existingChargebacks,
    );

    const uniqueCode = `${params.batchCode}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    const rulesVersionAt = policy.rulesUpdatedAt ? new Date(policy.rulesUpdatedAt) : new Date();

    const persisted = await db.transaction(async (tx) => {
      const [batch] = await tx
        .insert(reconBatches)
        .values({
          batchCode: uniqueCode,
          label: params.label,
          cutoffIso: params.cutoffIso,
          summaryJson: result.summary,
          matchedCount: result.matched.length,
          exceptionCount: result.exceptions.length,
          adjustmentCount: result.adjustments.length,
          rulesVersionAt,
          createdByUid: params.actor.uid,
          createdByEmail: params.actor.email,
        })
        .returning();

      // Chunked idempotent insert into matched_ledger (Audit #1: unique(order_id, settlement_id))
      for (const chunk of chunkArray(result.matched, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .insert(matchedLedger)
          .values(
            chunk.map((m) => ({
              batchId: batch.id,
              orderId: m.order_id,
              merchantTxnId: m.merchant_txn_id,
              settlementId: m.settlement_id,
              utrNumber: m.utr_number,
              refundSettlementId: m.refund_settlement_id ?? '',
              refundUtrNumber: m.refund_utr_number ?? '',
              gateway: m.gateway,
              paymentRail: m.payment_rail,
              cardNetwork: m.card_network,
              appliedMdrBps: m.applied_mdr_bps,
              grossAmountPaise: m.gross_amount_paise,
              convenienceFeePaise: m.convenience_fee_paise ?? 0,
              refundAmountPaise: m.refund_amount_paise,
              expectedMdrPaise: m.expected_mdr_paise,
              expectedGstPaise: m.expected_gst_paise,
              actualMdrPaise: m.actual_mdr_paise,
              actualGstPaise: m.actual_gst_paise,
              expectedNetPaise: m.expected_net_paise,
              actualNetSettledPaise: m.actual_net_settled_paise,
              variancePaise: m.variance_paise,
              bankTxnId: m.bank_txn_id,
              bankAccount: m.bank_account ?? '',
              bankValueDate: m.bank_value_date,
              bankUtrCreditPaise: m.bank_utr_credit_paise,
              threeWayVerified: m.three_way_verified,
              txnTimestamp: m.txn_timestamp,
              settlementDate: m.settlement_date,
            })),
          )
          .onConflictDoNothing({
            target: [matchedLedger.orderId, matchedLedger.settlementId],
          });

        // Audit #21: Record UTR allocations for matched ledger rows so already-settled UTRs cannot be reused
        const allocRows = chunk
          .filter((m) => Boolean(m.utr_number && m.utr_number.trim()))
          .map((m) => ({
            utrNumber: m.utr_number.trim().toUpperCase(),
            gateway: m.gateway,
            allocationKind: 'MATCHED_LEDGER',
            referenceKey: `MATCH:${m.order_id}:${m.settlement_id}`,
            allocatedPaise: m.actual_net_settled_paise,
            allocatedBy: params.actor.email,
          }));
        if (allocRows.length > 0) {
          await tx
            .insert(bankUtrAllocations)
            .values(allocRows)
            .onConflictDoNothing({ target: bankUtrAllocations.referenceKey });
        }
      }

      // Chunked idempotent insert into settlement_adjustments (Audit #1: unique(adjustment_key))
      for (const chunk of chunkArray(result.adjustments, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .insert(settlementAdjustments)
          .values(
            chunk.map((a) => ({
              batchId: batch.id,
              adjustmentKey: a.id,
              settlementId: a.settlement_id,
              orderId: a.order_id,
              utrNumber: a.utr_number,
              gateway: a.gateway,
              adjustmentType: a.adjustment_type,
              amountPaise: a.amount_paise,
              gstPaise: a.gst_paise,
              settlementDate: a.settlement_date,
              bankConfirmed: a.bank_confirmed,
              bankAccount: a.bank_account ?? '',
              chargebackCaseId: a.chargeback_case_id ?? null,
              notes: a.notes,
            })),
          )
          .onConflictDoNothing({ target: settlementAdjustments.adjustmentKey });

        const adjAllocs = chunk
          .filter((a) => a.bank_confirmed && Boolean(a.utr_number && a.utr_number.trim()))
          .map((a) => ({
            utrNumber: a.utr_number.trim().toUpperCase(),
            gateway: a.gateway,
            allocationKind: 'SETTLEMENT_ADJUSTMENT',
            referenceKey: `ADJ:${a.id}`,
            allocatedPaise: a.amount_paise,
            allocatedBy: params.actor.email,
          }));
        if (adjAllocs.length > 0) {
          await tx
            .insert(bankUtrAllocations)
            .values(adjAllocs)
            .onConflictDoNothing({ target: bankUtrAllocations.referenceKey });
        }
      }

      // Audit #2: Durable cross-batch ticketing (`recon_tickets`)
      const ticketKeys = Array.from(
        new Set(
          result.exceptions.map(
            (e) => e.ticket_key || `${e.exception_type}::${e.order_id}`,
          ),
        ),
      );
      const existingTicketsByKey = new Map<string, typeof reconTickets.$inferSelect>();
      for (const keyChunk of chunkArray(ticketKeys, DB_INSERT_CHUNK_SIZE)) {
        const rows = await tx
          .select()
          .from(reconTickets)
          .where(inArray(reconTickets.ticketKey, keyChunk));
        for (const r of rows) {
          existingTicketsByKey.set(r.ticketKey, r);
        }
      }

      const resolvedTicketsByKey = new Map<string, typeof reconTickets.$inferSelect>();
      for (const e of result.exceptions) {
        const tKey = e.ticket_key || `${e.exception_type}::${e.order_id}`;
        if (resolvedTicketsByKey.has(tKey)) continue;
        const existing = existingTicketsByKey.get(tKey);
        if (existing) {
          // Preserve durable workflow state, owner, triage, resolution note, and original SLA deadline
          const [updatedTicket] = await tx
            .update(reconTickets)
            .set({
              lastSeenBatchId: batch.id,
              utrNumbers: e.utr_numbers.join(','),
              variancePaise: e.financial_variance_paise,
              exposurePaise: e.exposure_paise,
              pendingTimingPaise: e.pending_timing_paise,
              diffJson: e,
              updatedAt: new Date(),
            })
            .where(eq(reconTickets.id, existing.id))
            .returning();
          resolvedTicketsByKey.set(tKey, updatedTicket);
        } else {
          const [insertedTicket] = await tx
            .insert(reconTickets)
            .values({
              ticketKey: tKey,
              orderId: e.order_id,
              utrNumbers: e.utr_numbers.join(','),
              gateway: e.gateway,
              rail: e.payment_rail,
              cardNetwork: e.card_network,
              exceptionType: e.exception_type,
              exposureSide: e.exposure_side,
              variancePaise: e.financial_variance_paise,
              exposurePaise: e.exposure_paise,
              pendingTimingPaise: e.pending_timing_paise,
              workflowStatus: e.workflow_status,
              assignedTo: e.assigned_to ?? null,
              linkedBankUtr: e.linked_bank_utr ?? null,
              slaSeverity: e.sla_severity,
              slaHours: e.sla_hours,
              slaDeadlineAt: new Date(e.sla_deadline_at),
              detectedAt: e.detected_at ? new Date(e.detected_at) : new Date(),
              firstBatchId: batch.id,
              lastSeenBatchId: batch.id,
              diffJson: e,
              triageJson: e.triage ?? null,
              resolutionNote: e.resolution_note ?? null,
              updatedBy: params.actor.email,
            })
            .returning();
          resolvedTicketsByKey.set(tKey, insertedTicket);
        }
      }

      // Fetch cross-batch comments for any pre-existing tickets
      const ticketIds = Array.from(resolvedTicketsByKey.values()).map((t) => t.id);
      const commentsByTicketId = new Map<number, Array<typeof exceptionComments.$inferSelect>>();
      for (const idChunk of chunkArray(ticketIds, DB_INSERT_CHUNK_SIZE)) {
        const cmts = await tx
          .select()
          .from(exceptionComments)
          .where(inArray(exceptionComments.ticketId, idChunk))
          .orderBy(exceptionComments.createdAt);
        for (const c of cmts) {
          if (c.ticketId != null) {
            const list = commentsByTicketId.get(c.ticketId) ?? [];
            list.push(c);
            commentsByTicketId.set(c.ticketId, list);
          }
        }
      }

      // Chunked insert into recon_exceptions inheriting durable ticket state
      const insertedExceptions: ExceptionItem[] = [];
      for (const chunk of chunkArray(result.exceptions, DB_INSERT_CHUNK_SIZE)) {
        const dbExcRows = await tx
          .insert(reconExceptions)
          .values(
            chunk.map((e) => {
              const tKey = e.ticket_key || `${e.exception_type}::${e.order_id}`;
              const tkt = resolvedTicketsByKey.get(tKey);
              return {
                ticketId: tkt?.id ?? null,
                ticketKey: tKey,
                exceptionKey: e.id,
                batchId: batch.id,
                orderId: e.order_id,
                utrNumbers: e.utr_numbers.join(','),
                gateway: e.gateway,
                rail: e.payment_rail,
                cardNetwork: e.card_network,
                exceptionType: e.exception_type,
                exposureSide: e.exposure_side,
                variancePaise: e.financial_variance_paise,
                exposurePaise: e.exposure_paise,
                pendingTimingPaise: e.pending_timing_paise,
                workflowStatus: tkt?.workflowStatus ?? e.workflow_status,
                assignedTo: tkt?.assignedTo ?? e.assigned_to ?? null,
                linkedBankUtr: tkt?.linkedBankUtr ?? e.linked_bank_utr ?? null,
                slaSeverity: e.sla_severity,
                slaHours: e.sla_hours,
                slaDeadlineAt: tkt?.slaDeadlineAt ?? new Date(e.sla_deadline_at),
                detectedAt:
                  tkt?.detectedAt ?? (e.detected_at ? new Date(e.detected_at) : new Date()),
                diffJson: e,
                triageJson: tkt?.triageJson ?? e.triage ?? null,
                resolutionNote: tkt?.resolutionNote ?? e.resolution_note ?? null,
                updatedBy: tkt?.updatedBy ?? params.actor.email,
              };
            }),
          )
          .returning();

        for (const row of dbExcRows) {
          const cmts = row.ticketId != null ? commentsByTicketId.get(row.ticketId) ?? [] : [];
          insertedExceptions.push(hydrateExceptionRow(row, cmts));
        }
      }

      // Persist rolling clearing status + settledGrossPaise updates on merchant_orders (Audit #1, #13)
      const orderStatusGroups = new Map<ClearingStatus, string[]>();
      const partialGrossUpdates: Array<{
        orderId: string;
        clearingStatus: ClearingStatus;
        settledGrossPaise: number;
      }> = [];
      for (const upd of result.orderClearingUpdates) {
        if (upd.settledGrossPaise !== undefined) {
          partialGrossUpdates.push({
            orderId: upd.orderId,
            clearingStatus: upd.clearingStatus,
            settledGrossPaise: upd.settledGrossPaise,
          });
        } else {
          const list = orderStatusGroups.get(upd.clearingStatus) ?? [];
          list.push(upd.orderId);
          orderStatusGroups.set(upd.clearingStatus, list);
        }
      }
      for (const [status, ids] of orderStatusGroups.entries()) {
        for (const idChunk of chunkArray(ids, DB_INSERT_CHUNK_SIZE)) {
          await tx
            .update(merchantOrders)
            .set({ clearingStatus: status, lastBatchId: batch.id, updatedAt: new Date() })
            .where(inArray(merchantOrders.orderId, idChunk));
        }
      }
      for (const upd of partialGrossUpdates) {
        await tx
          .update(merchantOrders)
          .set({
            clearingStatus: upd.clearingStatus,
            settledGrossPaise: upd.settledGrossPaise,
            lastBatchId: batch.id,
            updatedAt: new Date(),
          })
          .where(eq(merchantOrders.orderId, upd.orderId));
      }

      const gwStatusGroups = new Map<ClearingStatus, string[]>();
      for (const upd of result.gatewayClearingUpdates) {
        const list = gwStatusGroups.get(upd.clearingStatus) ?? [];
        list.push(upd.settlementId);
        gwStatusGroups.set(upd.clearingStatus, list);
      }
      for (const [status, ids] of gwStatusGroups.entries()) {
        for (const idChunk of chunkArray(ids, DB_INSERT_CHUNK_SIZE)) {
          await tx
            .update(gatewaySettlements)
            .set({ clearingStatus: status, lastBatchId: batch.id, updatedAt: new Date() })
            .where(inArray(gatewaySettlements.settlementId, idChunk));
        }
      }

      // Auto-close durable tickets & prior-batch carry-forward exceptions ONLY when order reaches THREE_WAY_MATCHED
      let autoClosedCarryForwardCount = 0;
      const fullyMatchedOrderIds = Array.from(
        new Set(
          result.orderClearingUpdates
            .filter((u) => u.clearingStatus === 'THREE_WAY_MATCHED')
            .map((u) => u.orderId),
        ),
      );
      if (fullyMatchedOrderIds.length > 0) {
        const carryTypes = [
          'TIMING_CUTOFF_DELAY',
          'MISSING_IN_GATEWAY',
          'BANK_CREDIT_MISSING',
          'PARTIAL_CAPTURE_PENDING',
        ];
        for (const idChunk of chunkArray(fullyMatchedOrderIds, DB_INSERT_CHUNK_SIZE)) {
          const closedTickets = await tx
            .update(reconTickets)
            .set({
              workflowStatus: 'Resolved',
              autoClosedByBatchId: batch.id,
              closedAt: new Date(),
              resolutionNote: `Auto-closed by rolling T+N batch ${uniqueCode} upon 3-way bank UTR verification.`,
              updatedBy: 'system-rolling-recon',
              updatedAt: new Date(),
            })
            .where(
              and(
                inArray(reconTickets.orderId, idChunk),
                inArray(reconTickets.exceptionType, carryTypes),
                inArray(reconTickets.workflowStatus, ['Open', 'Investigating']),
              ),
            )
            .returning({ id: reconTickets.id });

          const closedExc = await tx
            .update(reconExceptions)
            .set({
              workflowStatus: 'Resolved',
              autoClosedByBatchId: batch.id,
              resolutionNote: `Auto-closed by rolling T+N batch ${uniqueCode} upon 3-way bank UTR verification.`,
              updatedBy: 'system-rolling-recon',
              updatedAt: new Date(),
            })
            .where(
              and(
                ne(reconExceptions.batchId, batch.id),
                inArray(reconExceptions.orderId, idChunk),
                inArray(reconExceptions.exceptionType, carryTypes),
                inArray(reconExceptions.workflowStatus, ['Open', 'Investigating']),
              ),
            )
            .returning({ id: reconExceptions.id });

          autoClosedCarryForwardCount += Math.max(closedTickets.length, closedExc.length);
        }
      }

      // Audit #14: Auto-register & link Chargeback Cases and verify bank-confirmed Reversal UTRs
      const signals = result.chargebackSignals ?? [];
      for (const sig of signals) {
        if (sig.type === 'DEBIT') {
          const caseCode = `CB-${sig.orderId}`;
          const deadlineDate = new Date(
            new Date(sig.settlementDate || params.cutoffIso).getTime() + 7 * 24 * 3600 * 1000,
          )
            .toISOString()
            .slice(0, 10);
          const ticketKey = `CHARGEBACK_DISPUTE::${sig.orderId}`;

          const [existingCase] = await tx
            .select()
            .from(chargebackCases)
            .where(eq(chargebackCases.caseCode, caseCode))
            .limit(1);

          let cbCaseId = existingCase?.id;
          if (!existingCase) {
            const [createdCase] = await tx
              .insert(chargebackCases)
              .values({
                caseCode,
                orderId: sig.orderId,
                settlementId: sig.settlementId,
                utrNumber: sig.utrNumber,
                gateway: sig.gateway,
                arn: `ARN${sig.settlementId.replace(/[^A-Z0-9]/gi, '').slice(-10).toUpperCase()}`,
                disputeId: `DSP-${sig.settlementId}`,
                reasonCode: '10.4 - Fraud / Goods Not Received',
                amountPaise: Math.abs(sig.amountPaise),
                representmentDeadline: deadlineDate,
                caseStatus: 'OPEN',
                linkedAdjustmentKey: sig.adjustmentKey,
                linkedTicketKey: ticketKey,
                notes: `Auto-linked from settlement ${sig.settlementId}`,
                createdBy: params.actor.email,
              })
              .returning({ id: chargebackCases.id });
            cbCaseId = createdCase?.id;
          } else if (!existingCase.linkedAdjustmentKey || !existingCase.linkedTicketKey) {
            await tx
              .update(chargebackCases)
              .set({
                linkedAdjustmentKey: existingCase.linkedAdjustmentKey ?? sig.adjustmentKey,
                linkedTicketKey: existingCase.linkedTicketKey ?? ticketKey,
                updatedAt: new Date(),
              })
              .where(eq(chargebackCases.id, existingCase.id));
          }

          if (cbCaseId != null) {
            await tx
              .update(settlementAdjustments)
              .set({ chargebackCaseId: cbCaseId })
              .where(eq(settlementAdjustments.adjustmentKey, sig.adjustmentKey));
          }
        } else if (sig.type === 'REVERSAL' && sig.bankConfirmed && sig.utrNumber) {
          await tx
            .update(chargebackCases)
            .set({
              reversalUtr: sig.utrNumber,
              reversalVerifiedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(chargebackCases.orderId, sig.orderId));
        }
      }

      // Recompute live summary using durable hydrated exceptions
      const recomputedSummary = recomputeSummaryForExceptions(result.summary, insertedExceptions);
      const finalSummary: ReconSummary = {
        ...recomputedSummary,
        autoClosedCarryForwardCount,
      };
      await tx
        .update(reconBatches)
        .set({ summaryJson: finalSummary })
        .where(eq(reconBatches.id, batch.id));

      await appendAuditLog(
        {
          batchId: batch.id,
          actor: params.actor,
          action: 'BATCH_RECONCILED',
          target: uniqueCode,
          details: `${fullPool ? 'Full-Pool' : 'Incremental Rolling'} 3-Way recon: ${merchantRecords.length} merchant, ${gatewayRecords.length} gateway, ${bankRecords.length} bank -> ${result.matched.length} matched, ${insertedExceptions.length} exceptions, ${autoClosedCarryForwardCount} prior T+N carry-forwards auto-closed`,
        },
        tx,
      );

      return {
        batchId: batch.id,
        batchCode: batch.batchCode,
        label: batch.label,
        cutoffIso: batch.cutoffIso,
        rulesVersionAt: batch.rulesVersionAt.toISOString(),
        rulesStale: false,
        createdAt: batch.createdAt.toISOString(),
        result: {
          ...result,
          summary: finalSummary,
          exceptions: insertedExceptions,
        } satisfies ReconResult,
      };
    });

    return persisted;
  } catch (error) {
    wrapDbError('runRollingReconciliationDb', error);
  }
}

export async function listBatchesDb() {
  try {
    const rows = await db
      .select({
        id: reconBatches.id,
        batchCode: reconBatches.batchCode,
        label: reconBatches.label,
        cutoffIso: reconBatches.cutoffIso,
        matchedCount: reconBatches.matchedCount,
        exceptionCount: reconBatches.exceptionCount,
        adjustmentCount: reconBatches.adjustmentCount,
        rulesVersionAt: reconBatches.rulesVersionAt,
        createdByEmail: reconBatches.createdByEmail,
        createdAt: reconBatches.createdAt,
      })
      .from(reconBatches)
      .orderBy(desc(reconBatches.createdAt))
      .limit(25);
    return rows.map((r) => ({
      ...r,
      rulesVersionAt: r.rulesVersionAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
    }));
  } catch (error) {
    wrapDbError('listBatchesDb', error);
  }
}

function mapMatchedRow(m: typeof matchedLedger.$inferSelect): MatchedLedgerItem {
  return {
    order_id: m.orderId,
    merchant_txn_id: m.merchantTxnId,
    settlement_id: m.settlementId,
    utr_number: m.utrNumber,
    refund_settlement_id: m.refundSettlementId || undefined,
    refund_utr_number: m.refundUtrNumber || undefined,
    gateway: m.gateway as GatewayProvider,
    payment_rail: m.paymentRail as PaymentRail,
    card_network: m.cardNetwork as CardNetwork,
    applied_mdr_bps: m.appliedMdrBps,
    gross_amount_paise: m.grossAmountPaise,
    convenience_fee_paise: m.convenienceFeePaise || undefined,
    refund_amount_paise: m.refundAmountPaise,
    expected_mdr_paise: m.expectedMdrPaise,
    expected_gst_paise: m.expectedGstPaise,
    actual_mdr_paise: m.actualMdrPaise,
    actual_gst_paise: m.actualGstPaise,
    expected_net_paise: m.expectedNetPaise,
    actual_net_settled_paise: m.actualNetSettledPaise,
    variance_paise: m.variancePaise,
    bank_txn_id: m.bankTxnId,
    bank_account: m.bankAccount || undefined,
    bank_value_date: m.bankValueDate,
    bank_utr_credit_paise: m.bankUtrCreditPaise,
    three_way_verified: m.threeWayVerified,
    txn_timestamp: m.txnTimestamp,
    settlement_date: m.settlementDate,
    erp_posted_at: m.erpPostedAt ? m.erpPostedAt.toISOString() : null,
    erp_export_ref: m.erpExportRef ?? null,
  };
}

function mapAdjustmentRow(
  a: typeof settlementAdjustments.$inferSelect,
  caseStatus?: ChargebackCaseItem['case_status'],
): AdjustmentLedgerItem {
  return {
    id: a.adjustmentKey,
    settlement_id: a.settlementId,
    order_id: a.orderId,
    utr_number: a.utrNumber,
    gateway: a.gateway as GatewayProvider,
    adjustment_type: a.adjustmentType as AdjustmentType,
    amount_paise: a.amountPaise,
    gst_paise: a.gstPaise,
    settlement_date: a.settlementDate,
    bank_confirmed: a.bankConfirmed,
    bank_account: a.bankAccount || undefined,
    chargeback_case_id: a.chargebackCaseId ?? null,
    case_status: caseStatus,
    erp_posted_at: a.erpPostedAt ? a.erpPostedAt.toISOString() : null,
    erp_export_ref: a.erpExportRef ?? null,
    notes: a.notes,
  };
}

function hydrateExceptionRow(
  row: typeof reconExceptions.$inferSelect,
  comments: Array<typeof exceptionComments.$inferSelect>,
): ExceptionItem {
  const base = row.diffJson as ExceptionItem;
  return {
    ...base,
    db_id: row.id,
    ticket_id: row.ticketId ?? undefined,
    ticket_key: row.ticketKey || `${row.exceptionType}::${row.orderId}`,
    exposure_side: (row.exposureSide as ExposureSide) ?? base.exposure_side ?? 'RECEIVABLE_AT_RISK',
    workflow_status: row.workflowStatus as WorkflowStatus,
    assigned_to: row.assignedTo ?? null,
    linked_bank_utr: row.linkedBankUtr ?? null,
    sla_deadline_at: row.slaDeadlineAt.toISOString(),
    detected_at: row.detectedAt.toISOString(),
    triage: (row.triageJson as GeminiTriageResult | null) ?? null,
    resolution_note: row.resolutionNote,
    comments: comments.map((c) => ({
      id: c.id,
      order_id: c.orderId,
      author_email: c.authorEmail,
      author_role: c.authorRole as UserRole,
      body: c.body,
      created_at: c.createdAt.toISOString(),
    })),
    updated_at: row.updatedAt.toISOString(),
  };
}

async function fetchCommentsForExceptions(
  rows: Array<typeof reconExceptions.$inferSelect>,
): Promise<Map<number, Array<typeof exceptionComments.$inferSelect>>> {
  const out = new Map<number, Array<typeof exceptionComments.$inferSelect>>();
  if (rows.length === 0) return out;
  const excIds = rows.map((r) => r.id);
  const ticketIds = Array.from(
    new Set(rows.map((r) => r.ticketId).filter((id): id is number => id != null)),
  );

  const cmts = await db
    .select()
    .from(exceptionComments)
    .where(
      ticketIds.length > 0
        ? or(
            inArray(exceptionComments.exceptionId, excIds),
            inArray(exceptionComments.ticketId, ticketIds),
          )
        : inArray(exceptionComments.exceptionId, excIds),
    )
    .orderBy(exceptionComments.createdAt);

  for (const row of rows) {
    const matched = cmts.filter(
      (c) =>
        c.exceptionId === row.id ||
        (row.ticketId != null && c.ticketId === row.ticketId),
    );
    // Deduplicate by comment id
    const seen = new Set<number>();
    const deduped: Array<typeof exceptionComments.$inferSelect> = [];
    for (const c of matched) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        deduped.push(c);
      }
    }
    out.set(row.id, deduped);
  }
  return out;
}

async function hydrateBatchSummaryAndSlice(
  batch: typeof reconBatches.$inferSelect,
  includeFullLedgers = false,
) {
  const { policy } = await getPolicyAndRules();
  const rulesUpdatedAt = policy.rulesUpdatedAt ? new Date(policy.rulesUpdatedAt).getTime() : 0;
  const rulesStale = rulesUpdatedAt > batch.rulesVersionAt.getTime() + 1000;

  const excLimit = includeFullLedgers ? 5000 : 250;
  const matchedLimit = includeFullLedgers ? 10000 : 250;

  const excRows = await db
    .select()
    .from(reconExceptions)
    .where(eq(reconExceptions.batchId, batch.id))
    .orderBy(reconExceptions.id)
    .limit(excLimit);

  const commentsByExcId = await fetchCommentsForExceptions(excRows);

  const exceptions = excRows.map((row) =>
    hydrateExceptionRow(row, commentsByExcId.get(row.id) ?? []),
  );

  const matchedRowsDb = await db
    .select()
    .from(matchedLedger)
    .where(eq(matchedLedger.batchId, batch.id))
    .orderBy(matchedLedger.id)
    .limit(matchedLimit);

  const matched: MatchedLedgerItem[] = matchedRowsDb.map(mapMatchedRow);

  const adjRowsDb = await db
    .select()
    .from(settlementAdjustments)
    .where(eq(settlementAdjustments.batchId, batch.id))
    .orderBy(settlementAdjustments.id);

  const cbRows = await db.select().from(chargebackCases);
  const cbStatusById = new Map<number, ChargebackCaseItem['case_status']>();
  const cbStatusByOrder = new Map<string, ChargebackCaseItem['case_status']>();
  for (const cb of cbRows) {
    cbStatusById.set(cb.id, cb.caseStatus as ChargebackCaseItem['case_status']);
    cbStatusByOrder.set(cb.orderId, cb.caseStatus as ChargebackCaseItem['case_status']);
  }

  const adjustments: AdjustmentLedgerItem[] = adjRowsDb.map((a) =>
    mapAdjustmentRow(
      a,
      (a.chargebackCaseId != null ? cbStatusById.get(a.chargebackCaseId) : undefined) ??
        cbStatusByOrder.get(a.orderId),
    ),
  );

  const summary = batch.summaryJson as ReconSummary;

  return {
    batchId: batch.id,
    batchCode: batch.batchCode,
    label: batch.label,
    cutoffIso: batch.cutoffIso,
    rulesVersionAt: batch.rulesVersionAt.toISOString(),
    rulesStale,
    createdAt: batch.createdAt.toISOString(),
    result: {
      matched,
      adjustments,
      exceptions,
      orderClearingUpdates: [],
      gatewayClearingUpdates: [],
      cutoffIso: batch.cutoffIso,
      summary,
    } satisfies ReconResult,
  };
}

export async function getLatestBatchDb(includeFullLedgers = false) {
  try {
    const [latest] = await db
      .select()
      .from(reconBatches)
      .orderBy(desc(reconBatches.createdAt))
      .limit(1);
    if (!latest) return null;
    return await hydrateBatchSummaryAndSlice(latest, includeFullLedgers);
  } catch (error) {
    wrapDbError('getLatestBatchDb', error);
  }
}

export async function getBatchByCodeDb(batchCode: string, includeFullLedgers = false) {
  try {
    const [found] = await db
      .select()
      .from(reconBatches)
      .where(eq(reconBatches.batchCode, batchCode))
      .limit(1);
    if (!found) return null;
    return await hydrateBatchSummaryAndSlice(found, includeFullLedgers);
  } catch (error) {
    wrapDbError('getBatchByCodeDb', error);
  }
}

/**
 * Audit #1 & #15: Full server-side uncapped ERP export dataset.
 * By default returns ONLY unposted (`erp_posted_at IS NULL`) matched ledger & bank-confirmed adjustments
 * so daily exports never double-book historical settlements in Tally/Zoho/NetSuite.
 */
export async function getErpExportDatasetDb(params: {
  batchId?: number;
  includePosted?: boolean;
}) {
  try {
    let targetBatch: typeof reconBatches.$inferSelect | undefined;
    if (params.batchId) {
      const [b] = await db
        .select()
        .from(reconBatches)
        .where(eq(reconBatches.id, params.batchId))
        .limit(1);
      targetBatch = b;
    } else {
      const [b] = await db
        .select()
        .from(reconBatches)
        .orderBy(desc(reconBatches.createdAt))
        .limit(1);
      targetBatch = b;
    }

    const matchedConditions = [];
    const adjConditions = [eq(settlementAdjustments.bankConfirmed, true)];

    if (params.batchId) {
      matchedConditions.push(eq(matchedLedger.batchId, params.batchId));
      adjConditions.push(eq(settlementAdjustments.batchId, params.batchId));
    }
    if (!params.includePosted) {
      matchedConditions.push(isNull(matchedLedger.erpPostedAt));
      adjConditions.push(isNull(settlementAdjustments.erpPostedAt));
    }

    const matchedRows =
      matchedConditions.length > 0
        ? await db
            .select()
            .from(matchedLedger)
            .where(and(...matchedConditions))
            .orderBy(asc(matchedLedger.id))
        : await db.select().from(matchedLedger).orderBy(asc(matchedLedger.id));

    const adjRows = await db
      .select()
      .from(settlementAdjustments)
      .where(and(...adjConditions))
      .orderBy(asc(settlementAdjustments.id));

    const cbRows = await db.select().from(chargebackCases);
    const cbStatusById = new Map<number, ChargebackCaseItem['case_status']>();
    const cbStatusByOrder = new Map<string, ChargebackCaseItem['case_status']>();
    for (const cb of cbRows) {
      cbStatusById.set(cb.id, cb.caseStatus as ChargebackCaseItem['case_status']);
      cbStatusByOrder.set(cb.orderId, cb.caseStatus as ChargebackCaseItem['case_status']);
    }

    return {
      batchId: targetBatch?.id ?? null,
      batchCode: targetBatch?.batchCode ?? `ERP-${new Date().toISOString().slice(0, 10)}`,
      cutoffIso: targetBatch?.cutoffIso ?? new Date().toISOString(),
      matchedIds: matchedRows.map((m) => m.id),
      adjustmentIds: adjRows.map((a) => a.id),
      matched: matchedRows.map(mapMatchedRow),
      adjustments: adjRows.map((a) =>
        mapAdjustmentRow(
          a,
          (a.chargebackCaseId != null ? cbStatusById.get(a.chargebackCaseId) : undefined) ??
            cbStatusByOrder.get(a.orderId),
        ),
      ),
    };
  } catch (error) {
    wrapDbError('getErpExportDatasetDb', error);
  }
}

export async function markErpExportedDb(params: {
  batchId?: number | null;
  matchedIds: number[];
  adjustmentIds: number[];
  exportRef: string;
  format: string;
  actor: DbUserRecord;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  try {
    const now = new Date();
    await db.transaction(async (tx) => {
      for (const idChunk of chunkArray(params.matchedIds, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .update(matchedLedger)
          .set({ erpPostedAt: now, erpExportRef: params.exportRef })
          .where(inArray(matchedLedger.id, idChunk));
      }
      for (const idChunk of chunkArray(params.adjustmentIds, DB_INSERT_CHUNK_SIZE)) {
        await tx
          .update(settlementAdjustments)
          .set({ erpPostedAt: now, erpExportRef: params.exportRef })
          .where(inArray(settlementAdjustments.id, idChunk));
      }
      await appendAuditLog(
        {
          batchId: params.batchId ?? null,
          actor: params.actor,
          action: 'ERP_JOURNAL_POSTED',
          target: params.exportRef,
          details: `Exported ${params.format.toUpperCase()} journal: stamped erp_posted_at on ${params.matchedIds.length} matched rows & ${params.adjustmentIds.length} adjustments`,
          ipAddress: params.meta?.ipAddress,
          userAgent: params.meta?.userAgent,
        },
        tx,
      );
    });
  } catch (error) {
    wrapDbError('markErpExportedDb', error);
  }
}

/**
 * Audit #15: Uncapped full batch report for server-side `export recon csv|json|md`.
 */
export async function getFullBatchReportDb(batchId?: number) {
  try {
    const [batch] = batchId
      ? await db.select().from(reconBatches).where(eq(reconBatches.id, batchId)).limit(1)
      : await db.select().from(reconBatches).orderBy(desc(reconBatches.createdAt)).limit(1);
    if (!batch) return null;

    const [excRows, matchedRows, adjRows, cbRows] = await Promise.all([
      db
        .select()
        .from(reconExceptions)
        .where(eq(reconExceptions.batchId, batch.id))
        .orderBy(asc(reconExceptions.id)),
      db
        .select()
        .from(matchedLedger)
        .where(eq(matchedLedger.batchId, batch.id))
        .orderBy(asc(matchedLedger.id)),
      db
        .select()
        .from(settlementAdjustments)
        .where(eq(settlementAdjustments.batchId, batch.id))
        .orderBy(asc(settlementAdjustments.id)),
      db.select().from(chargebackCases),
    ]);

    const commentsByExcId = await fetchCommentsForExceptions(excRows);
    const cbStatusByOrder = new Map<string, ChargebackCaseItem['case_status']>();
    for (const cb of cbRows) {
      cbStatusByOrder.set(cb.orderId, cb.caseStatus as ChargebackCaseItem['case_status']);
    }

    return {
      batchId: batch.id,
      batchCode: batch.batchCode,
      label: batch.label,
      cutoffIso: batch.cutoffIso,
      createdAt: batch.createdAt.toISOString(),
      result: {
        matched: matchedRows.map(mapMatchedRow),
        adjustments: adjRows.map((a) => mapAdjustmentRow(a, cbStatusByOrder.get(a.orderId))),
        exceptions: excRows.map((row) =>
          hydrateExceptionRow(row, commentsByExcId.get(row.id) ?? []),
        ),
        orderClearingUpdates: [],
        gatewayClearingUpdates: [],
        cutoffIso: batch.cutoffIso,
        summary: batch.summaryJson as ReconSummary,
      } satisfies ReconResult,
    };
  } catch (error) {
    wrapDbError('getFullBatchReportDb', error);
  }
}

/**
 * Audit #25: Direct PostgreSQL target resolver so status/assign/comment/writeoff/triage
 * never fail on exceptions beyond row #250 of the browser slice.
 */
export async function resolveExceptionTargetDb(
  target: string,
  batchId?: number,
): Promise<(typeof reconExceptions.$inferSelect) | null> {
  const clean = target.trim();
  if (!clean) return null;
  try {
    // 1. Numeric DB id
    if (/^\d+$/.test(clean)) {
      const idNum = Number(clean);
      const [byId] = await db
        .select()
        .from(reconExceptions)
        .where(eq(reconExceptions.id, idNum))
        .limit(1);
      if (byId) return byId;
    }

    // 2. Ticket ID syntax TKT-<id>
    const tktMatch = clean.match(/^TKT-(\d+)$/i);
    if (tktMatch) {
      const tktId = Number(tktMatch[1]);
      const [byTicket] = await db
        .select()
        .from(reconExceptions)
        .where(
          batchId
            ? and(eq(reconExceptions.ticketId, tktId), eq(reconExceptions.batchId, batchId))
            : eq(reconExceptions.ticketId, tktId),
        )
        .orderBy(desc(reconExceptions.id))
        .limit(1);
      if (byTicket) return byTicket;
    }

    // 3. Match by orderId, exceptionKey, or ticketKey (scoped to batchId if provided, else latest)
    const matchClause = or(
      ilike(reconExceptions.orderId, clean),
      ilike(reconExceptions.exceptionKey, clean),
      ilike(reconExceptions.ticketKey, clean),
    );
    if (batchId) {
      const [inBatch] = await db
        .select()
        .from(reconExceptions)
        .where(and(eq(reconExceptions.batchId, batchId), matchClause))
        .orderBy(desc(reconExceptions.id))
        .limit(1);
      if (inBatch) return inBatch;
    }

    const [latest] = await db
      .select()
      .from(reconExceptions)
      .where(matchClause)
      .orderBy(desc(reconExceptions.id))
      .limit(1);
    return latest ?? null;
  } catch (error) {
    wrapDbError('resolveExceptionTargetDb', error);
  }
}

// --- Server-Side Paginated Queries & Autocomplete (Audit Items #2, #4, #22, #25) ---

export async function queryExceptionsPaginatedDb(params: {
  batchId: number;
  page?: number;
  limit?: number;
  type?: string;
  status?: string;
  rail?: string;
  gateway?: string;
  sev?: string;
  assignedTo?: string;
  search?: string;
  minExposurePaise?: number;
  slaState?: 'breached' | 'ok';
}) {
  try {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(Math.max(params.limit ?? 25, 1), 200);
    const offset = (page - 1) * limit;

    const conditions = [eq(reconExceptions.batchId, params.batchId)];
    if (params.type) {
      conditions.push(ilike(reconExceptions.exceptionType, `%${params.type}%`));
    }
    if (params.status) {
      conditions.push(ilike(reconExceptions.workflowStatus, `%${params.status}%`));
    }
    if (params.rail) {
      conditions.push(ilike(reconExceptions.rail, `%${params.rail}%`));
    }
    if (params.gateway) {
      conditions.push(ilike(reconExceptions.gateway, `%${params.gateway}%`));
    }
    if (params.sev) {
      conditions.push(eq(reconExceptions.slaSeverity, params.sev.toUpperCase()));
    }
    if (params.assignedTo) {
      conditions.push(ilike(reconExceptions.assignedTo, `%${params.assignedTo}%`));
    }
    if (params.minExposurePaise != null && Number.isFinite(params.minExposurePaise)) {
      conditions.push(gte(reconExceptions.exposurePaise, Math.round(params.minExposurePaise)));
    }
    if (params.slaState === 'breached') {
      conditions.push(lt(reconExceptions.slaDeadlineAt, new Date()));
      conditions.push(
        notInArray(reconExceptions.workflowStatus, ['Resolved', 'Written Off']),
      );
    } else if (params.slaState === 'ok') {
      conditions.push(gte(reconExceptions.slaDeadlineAt, new Date()));
    }
    if (params.search) {
      conditions.push(
        or(
          ilike(reconExceptions.orderId, `%${params.search}%`),
          ilike(reconExceptions.utrNumbers, `%${params.search}%`),
          ilike(reconExceptions.ticketKey, `%${params.search}%`),
        )!,
      );
    }

    const whereClause = and(...conditions);
    const [countRow] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(reconExceptions)
      .where(whereClause);

    const rows = await db
      .select()
      .from(reconExceptions)
      .where(whereClause)
      .orderBy(asc(reconExceptions.slaDeadlineAt), desc(reconExceptions.exposurePaise))
      .limit(limit)
      .offset(offset);

    const byExc = await fetchCommentsForExceptions(rows);

    const total = countRow?.total ?? 0;
    return {
      items: rows.map((r) => hydrateExceptionRow(r, byExc.get(r.id) ?? [])),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  } catch (error) {
    wrapDbError('queryExceptionsPaginatedDb', error);
  }
}

export async function queryMatchedPaginatedDb(params: {
  batchId: number;
  page?: number;
  limit?: number;
  rail?: string;
  gateway?: string;
  utr?: string;
}) {
  try {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(Math.max(params.limit ?? 25, 1), 200);
    const offset = (page - 1) * limit;

    const conditions = [eq(matchedLedger.batchId, params.batchId)];
    if (params.rail) conditions.push(ilike(matchedLedger.paymentRail, `%${params.rail}%`));
    if (params.gateway) conditions.push(ilike(matchedLedger.gateway, `%${params.gateway}%`));
    if (params.utr) conditions.push(ilike(matchedLedger.utrNumber, `%${params.utr}%`));

    const whereClause = and(...conditions);
    const [countRow] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(matchedLedger)
      .where(whereClause);

    const rows = await db
      .select()
      .from(matchedLedger)
      .where(whereClause)
      .orderBy(asc(matchedLedger.id))
      .limit(limit)
      .offset(offset);

    const total = countRow?.total ?? 0;
    return {
      items: rows.map(mapMatchedRow),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  } catch (error) {
    wrapDbError('queryMatchedPaginatedDb', error);
  }
}

export async function inspectOrderOrUtrDb(params: { batchId: number; query: string }) {
  const q = params.query.trim();
  try {
    // 1. Check if it matches a UTR in bankStatements, gatewaySettlements, matchedLedger, or exceptions
    const bankHits = await db
      .select()
      .from(bankStatements)
      .where(ilike(bankStatements.utrNumber, q));

    const gwByUtr = await db
      .select()
      .from(gatewaySettlements)
      .where(ilike(gatewaySettlements.utrNumber, q));

    const excByUtr = await db
      .select()
      .from(reconExceptions)
      .where(
        and(
          eq(reconExceptions.batchId, params.batchId),
          ilike(reconExceptions.utrNumbers, `%${q}%`),
        ),
      );

    const matchedByUtr = await db
      .select()
      .from(matchedLedger)
      .where(
        and(
          eq(matchedLedger.batchId, params.batchId),
          ilike(matchedLedger.utrNumber, q),
        ),
      );

    if (bankHits.length > 0 || gwByUtr.length > 1 || matchedByUtr.length > 1) {
      const allocs = await db
        .select()
        .from(bankUtrAllocations)
        .where(ilike(bankUtrAllocations.utrNumber, q));
      const totalAllocatedPaise = allocs.reduce((s, a) => s + a.allocatedPaise, 0);
      return {
        kind: 'UTR_CONSOLIDATED' as const,
        utr: q.toUpperCase(),
        bankRecords: bankHits.map(dbBankToRecord),
        gatewaySettlements: gwByUtr.map(dbGatewayToRecord),
        matchedCount: matchedByUtr.length,
        matchedOrderIds: matchedByUtr.slice(0, 50).map((m) => m.orderId),
        allocatedPaise: totalAllocatedPaise,
        exceptions: excByUtr.map((r) => hydrateExceptionRow(r, [])),
      };
    }

    // 2. Otherwise inspect by Order ID or Ticket ID
    const excRow = await resolveExceptionTargetDb(q, params.batchId);
    if (excRow && excRow.batchId === params.batchId) {
      const cmtsMap = await fetchCommentsForExceptions([excRow]);
      return {
        kind: 'EXCEPTION' as const,
        exception: hydrateExceptionRow(excRow, cmtsMap.get(excRow.id) ?? []),
      };
    }

    const [matchedRow] = await db
      .select()
      .from(matchedLedger)
      .where(
        and(
          eq(matchedLedger.batchId, params.batchId),
          ilike(matchedLedger.orderId, q),
        ),
      )
      .limit(1);

    if (matchedRow) {
      return {
        kind: 'MATCHED' as const,
        matched: mapMatchedRow(matchedRow),
      };
    }

    // Fallback: search historical matchedLedger across batches if already cleared in an earlier batch
    const [historicalMatch] = await db
      .select()
      .from(matchedLedger)
      .where(ilike(matchedLedger.orderId, q))
      .orderBy(desc(matchedLedger.id))
      .limit(1);
    if (historicalMatch) {
      return {
        kind: 'MATCHED' as const,
        matched: mapMatchedRow(historicalMatch),
      };
    }

    return null;
  } catch (error) {
    wrapDbError('inspectOrderOrUtrDb', error);
  }
}

export async function searchIdentifiersDb(params: {
  batchId?: number;
  prefix: string;
  limit?: number;
}): Promise<string[]> {
  const q = params.prefix.trim();
  const limit = Math.min(Math.max(params.limit ?? 12, 1), 30);
  if (!q) return [];
  try {
    const out = new Set<string>();
    const excHits = await db
      .select({ orderId: reconExceptions.orderId })
      .from(reconExceptions)
      .where(
        params.batchId
          ? and(
              eq(reconExceptions.batchId, params.batchId),
              ilike(reconExceptions.orderId, `${q}%`),
            )
          : ilike(reconExceptions.orderId, `${q}%`),
      )
      .limit(limit);
    for (const r of excHits) out.add(r.orderId);

    if (out.size < limit) {
      const utrHits = await db
        .select({ utrNumber: bankStatements.utrNumber })
        .from(bankStatements)
        .where(ilike(bankStatements.utrNumber, `${q}%`))
        .limit(limit - out.size);
      for (const r of utrHits) out.add(r.utrNumber);
    }

    if (out.size < limit) {
      const orderHits = await db
        .select({ orderId: merchantOrders.orderId })
        .from(merchantOrders)
        .where(ilike(merchantOrders.orderId, `${q}%`))
        .limit(limit - out.size);
      for (const r of orderHits) out.add(r.orderId);
    }

    return Array.from(out).slice(0, limit);
  } catch (error) {
    wrapDbError('searchIdentifiersDb', error);
  }
}

// --- Pure Maker-Checker Governance Guard (Audit Item #15 & #21) ---

export interface StatusTransitionPolicyInput {
  currentStatus: WorkflowStatus;
  targetStatus: WorkflowStatus;
  slaSeverity: SlaSeverity;
  exposurePaise: number;
  writeoffThresholdPaise: number;
  note?: string;
  hasVerifiedBankUtrProof: boolean;
}

export type StatusTransitionPolicyDecision =
  | { action: 'DENY'; code: 400 | 409; error: string }
  | { action: 'REQUIRE_CHECKER_APPROVAL'; reason: string }
  | { action: 'ALLOW' };

export function evaluateStatusTransitionPolicy(
  input: StatusTransitionPolicyInput,
): StatusTransitionPolicyDecision {
  if (input.currentStatus === 'Pending Approval') {
    return {
      action: 'DENY',
      code: 409,
      error:
        'Maker-Checker lock: Exception is Pending Approval and cannot be directly mutated. A Checker must approve or reject the pending approval request first.',
    };
  }

  if (input.targetStatus === 'Written Off') {
    return {
      action: 'DENY',
      code: 400,
      error:
        'Direct write-off is disabled. Use `writeoff request <order_id> --note "..."` to route through maker-checker governance.',
    };
  }

  if (input.targetStatus === 'Resolved') {
    if (!input.note || input.note.trim().length < 4) {
      return {
        action: 'DENY',
        code: 400,
        error:
          'A resolution note (--note "...") of at least 4 characters is mandatory when resolving.',
      };
    }

    const isHighRisk =
      input.slaSeverity === 'P0' || input.exposurePaise >= input.writeoffThresholdPaise;
    if (isHighRisk && !input.hasVerifiedBankUtrProof) {
      return {
        action: 'REQUIRE_CHECKER_APPROVAL',
        reason: `High-value/P0 resolution (${input.slaSeverity}, ${formatINR(input.exposurePaise)}) requires either verified unallocated Bank UTR proof (--bank-utr <UTR> with sufficient unallocated funds in bank_statements) or Finance Manager/Admin Checker approval.`,
      };
    }
  }

  return { action: 'ALLOW' };
}

async function recomputeAndPersistBatchSummary(batchId: number, tx: DbExecutor) {
  const [batch] = await tx
    .select()
    .from(reconBatches)
    .where(eq(reconBatches.id, batchId))
    .limit(1);
  if (!batch) return;

  const excRows = await tx
    .select()
    .from(reconExceptions)
    .where(eq(reconExceptions.batchId, batchId));

  const hydrated = excRows.map((r) => hydrateExceptionRow(r, []));
  const nextSummary = recomputeSummaryForExceptions(
    batch.summaryJson as ReconSummary,
    hydrated,
  );

  await tx
    .update(reconBatches)
    .set({ summaryJson: nextSummary })
    .where(eq(reconBatches.id, batchId));
}

/**
 * Audit #2 & #3: Atomically close the durable ticket, all cross-batch exception rows for that ticket,
 * AND lock the underlying `merchant_orders` + `gateway_settlements` clearing_status (`WRITTEN_OFF`
 * or `RESOLVED_CLOSED`) so closed items NEVER resurrect as zombies on future daily runs!
 */
async function syncTicketAndClearingOnClosure(
  tx: DbExecutor,
  exc: typeof reconExceptions.$inferSelect,
  workflowStatus: 'Resolved' | 'Written Off',
  clearingStatus: 'RESOLVED_CLOSED' | 'WRITTEN_OFF',
  note: string,
  verifiedUtr: string | null,
  actorEmail: string,
) {
  const now = new Date();
  const tKey = exc.ticketKey || `${exc.exceptionType}::${exc.orderId}`;

  // 1. Update durable ticket
  if (exc.ticketId != null) {
    await tx
      .update(reconTickets)
      .set({
        workflowStatus,
        linkedBankUtr: verifiedUtr ?? exc.linkedBankUtr,
        resolutionNote: note,
        closedAt: now,
        updatedBy: actorEmail,
        updatedAt: now,
      })
      .where(eq(reconTickets.id, exc.ticketId));
  } else {
    await tx
      .update(reconTickets)
      .set({
        workflowStatus,
        linkedBankUtr: verifiedUtr ?? exc.linkedBankUtr,
        resolutionNote: note,
        closedAt: now,
        updatedBy: actorEmail,
        updatedAt: now,
      })
      .where(eq(reconTickets.ticketKey, tKey));
  }

  // 2. Update ALL recon_exceptions rows linked to this durable ticket across batches
  const affectedBatches = new Set<number>([exc.batchId]);
  const updatedExcRows = await tx
    .update(reconExceptions)
    .set({
      workflowStatus,
      linkedBankUtr: verifiedUtr ?? exc.linkedBankUtr,
      resolutionNote: note,
      updatedBy: actorEmail,
      updatedAt: now,
    })
    .where(
      exc.ticketId != null
        ? eq(reconExceptions.ticketId, exc.ticketId)
        : eq(reconExceptions.id, exc.id),
    )
    .returning({ batchId: reconExceptions.batchId });

  for (const r of updatedExcRows) {
    affectedBatches.add(r.batchId);
  }

  // 3. Audit #3: Lock clearing_status on merchant_orders & gateway_settlements so zombies never resurrect
  const orderId = exc.orderId.trim();
  if (orderId && !orderId.startsWith('UTR-') && !orderId.startsWith('BNK-')) {
    await tx
      .update(merchantOrders)
      .set({ clearingStatus, updatedAt: now })
      .where(eq(merchantOrders.orderId, orderId));

    await tx
      .update(gatewaySettlements)
      .set({ clearingStatus, updatedAt: now })
      .where(eq(gatewaySettlements.orderId, orderId));
  } else if (exc.utrNumbers) {
    const utrs = exc.utrNumbers
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (utrs.length > 0) {
      await tx
        .update(gatewaySettlements)
        .set({ clearingStatus, updatedAt: now })
        .where(inArray(gatewaySettlements.utrNumber, utrs));
    }
  }

  for (const bId of affectedBatches) {
    await recomputeAndPersistBatchSummary(bId, tx);
  }
}

const KNOWN_GATEWAY_KEYWORDS: Array<{ gateway: GatewayProvider; regex: RegExp }> = [
  { gateway: 'razorpay', regex: /RAZORPAY|RZP/i },
  { gateway: 'cashfree', regex: /CASHFREE/i },
  { gateway: 'payu', regex: /PAYU|PAYUBIZ/i },
  { gateway: 'paytm', regex: /PAYTM/i },
  { gateway: 'billdesk', regex: /BILLDESK/i },
  { gateway: 'phonepe', regex: /PHONEPE/i },
];

function detectNarrationGatewayConflict(
  excGateway: string,
  narration: string,
): GatewayProvider | null {
  if (!excGateway || excGateway === 'unknown' || excGateway === 'custom') return null;
  for (const { gateway, regex } of KNOWN_GATEWAY_KEYWORDS) {
    if (regex.test(narration) && gateway !== excGateway.toLowerCase()) {
      return gateway;
    }
  }
  return null;
}

export async function updateExceptionStatusDb(params: {
  exceptionId: number;
  status: WorkflowStatus;
  note?: string;
  linkedBankUtr?: string;
  actor: DbUserRecord;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  const { policy } = await getPolicyAndRules();
  try {
    return await db.transaction(async (tx) => {
      const [exc] = await tx
        .select()
        .from(reconExceptions)
        .where(eq(reconExceptions.id, params.exceptionId))
        .limit(1);
      if (!exc) return { error: 'Exception not found.', code: 404 as const };

      let verifiedUtr: string | null = null;
      let utrRequiredAllocationPaise = 0;

      if (params.linkedBankUtr && params.linkedBankUtr.trim()) {
        const utrClean = params.linkedBankUtr.trim().toUpperCase();
        const bankMatches = await tx
          .select()
          .from(bankStatements)
          .where(ilike(bankStatements.utrNumber, utrClean));

        const totalBankNetPaise = bankMatches.reduce(
          (s, b) => s + b.creditPaise - b.debitPaise,
          0,
        );
        if (bankMatches.length === 0 || totalBankNetPaise <= 0) {
          return {
            error: `Bank UTR proof verification failed: ${utrClean} was not found with a positive net credit in bank_statements.`,
            code: 400 as const,
          };
        }

        // Audit #21: Check gateway compatibility against bank narration
        const combinedNarration = bankMatches.map((b) => b.narration).join(' ');
        const conflictingGw = detectNarrationGatewayConflict(exc.gateway, combinedNarration);
        if (conflictingGw) {
          return {
            error: `Bank UTR gateway mismatch: UTR ${utrClean} narration belongs to '${conflictingGw}', which conflicts with exception gateway '${exc.gateway}'.`,
            code: 400 as const,
          };
        }

        // Audit #21: Compute remaining unallocated balance on this UTR from bank_utr_allocations
        const allocRows = await tx
          .select()
          .from(bankUtrAllocations)
          .where(ilike(bankUtrAllocations.utrNumber, utrClean));

        let alreadyAllocatedPaise = allocRows.reduce((s, a) => s + a.allocatedPaise, 0);
        if (allocRows.length === 0) {
          // Back-compat safety check for pre-allocation matched rows on this UTR
          const legacyMatched = await tx
            .select({ net: matchedLedger.actualNetSettledPaise })
            .from(matchedLedger)
            .where(ilike(matchedLedger.utrNumber, utrClean));
          alreadyAllocatedPaise = legacyMatched.reduce((s, m) => s + m.net, 0);
        }

        const availablePaise = totalBankNetPaise - alreadyAllocatedPaise;
        const requiredPaise = Math.max(1, exc.exposurePaise);
        if (availablePaise < requiredPaise) {
          return {
            error: `Bank UTR exhaustion guard: UTR ${utrClean} has only ${formatINR(Math.max(0, availablePaise))} unallocated (Bank credit ${formatINR(totalBankNetPaise)} - already allocated ${formatINR(alreadyAllocatedPaise)}), which is insufficient to prove ${formatINR(requiredPaise)} exposure. Already-settled UTRs cannot be reused to bypass Maker-Checker.`,
            code: 400 as const,
          };
        }

        verifiedUtr = bankMatches[0].utrNumber.trim().toUpperCase();
        utrRequiredAllocationPaise = exc.exposurePaise;
      }

      const decision = evaluateStatusTransitionPolicy({
        currentStatus: exc.workflowStatus as WorkflowStatus,
        targetStatus: params.status,
        slaSeverity: exc.slaSeverity as SlaSeverity,
        exposurePaise: exc.exposurePaise,
        writeoffThresholdPaise: policy.writeoffThresholdPaise,
        note: params.note,
        hasVerifiedBankUtrProof: Boolean(verifiedUtr),
      });

      if (decision.action === 'DENY') {
        return { error: decision.error, code: decision.code };
      }

      if (decision.action === 'REQUIRE_CHECKER_APPROVAL') {
        const [approval] = await tx
          .insert(writeoffApprovals)
          .values({
            ticketId: exc.ticketId ?? null,
            ticketKey: exc.ticketKey || `${exc.exceptionType}::${exc.orderId}`,
            exceptionId: exc.id,
            batchId: exc.batchId,
            orderId: exc.orderId,
            requestType: 'HIGH_VALUE_RESOLUTION',
            targetStatus: 'Resolved',
            exposurePaise: exc.exposurePaise,
            requestedByUid: params.actor.uid,
            requestedByEmail: params.actor.email,
            requestNote: params.note?.trim() ?? 'High-value resolution requested',
            status: 'Pending',
          })
          .returning();

        if (exc.ticketId != null) {
          await tx
            .update(reconTickets)
            .set({
              workflowStatus: 'Pending Approval',
              updatedBy: params.actor.email,
              updatedAt: new Date(),
            })
            .where(eq(reconTickets.id, exc.ticketId));
        }

        await tx
          .update(reconExceptions)
          .set({
            workflowStatus: 'Pending Approval',
            updatedBy: params.actor.email,
            updatedAt: new Date(),
          })
          .where(
            exc.ticketId != null
              ? eq(reconExceptions.ticketId, exc.ticketId)
              : eq(reconExceptions.id, exc.id),
          );

        await recomputeAndPersistBatchSummary(exc.batchId, tx);

        await appendAuditLog(
          {
            batchId: exc.batchId,
            actor: params.actor,
            action: 'HIGH_VALUE_RESOLUTION_REQUESTED',
            target: exc.orderId,
            details: `Approval #${approval.id} queued for ${exc.slaSeverity} resolution (${formatINR(exc.exposurePaise)}). ${decision.reason}`,
            ipAddress: params.meta?.ipAddress,
            userAgent: params.meta?.userAgent,
          },
          tx,
        );

        return {
          code: 202 as const,
          mode: 'PENDING_APPROVAL' as const,
          approvalId: approval.id,
          status: 'Pending Approval' as WorkflowStatus,
          message: `High-value/P0 resolution queued as Maker-Checker approval #${approval.id} (pass --bank-utr <UTR> with unallocated bank funds, or ask a Finance Manager/Admin Checker to approve).`,
        };
      }

      // Audit #21: Consume unallocated UTR proof funds atomically inside the transaction
      if (verifiedUtr && utrRequiredAllocationPaise > 0) {
        const refKey = `EXC:${exc.ticketKey || exc.exceptionKey}:${exc.id}`;
        await tx
          .insert(bankUtrAllocations)
          .values({
            utrNumber: verifiedUtr,
            gateway: exc.gateway,
            allocationKind: 'MANUAL_EXCEPTION_PROOF',
            referenceKey: refKey,
            allocatedPaise: utrRequiredAllocationPaise,
            allocatedBy: params.actor.email,
          })
          .onConflictDoNothing({ target: bankUtrAllocations.referenceKey });
      }

      if (params.status === 'Resolved') {
        await syncTicketAndClearingOnClosure(
          tx,
          exc,
          'Resolved',
          'RESOLVED_CLOSED',
          params.note?.trim() || exc.resolutionNote || 'Resolved',
          verifiedUtr,
          params.actor.email,
        );
      } else {
        if (exc.ticketId != null) {
          await tx
            .update(reconTickets)
            .set({
              workflowStatus: params.status,
              linkedBankUtr: verifiedUtr ?? exc.linkedBankUtr,
              resolutionNote: params.note?.trim() || exc.resolutionNote,
              updatedBy: params.actor.email,
              updatedAt: new Date(),
            })
            .where(eq(reconTickets.id, exc.ticketId));
        }

        await tx
          .update(reconExceptions)
          .set({
            workflowStatus: params.status,
            linkedBankUtr: verifiedUtr ?? exc.linkedBankUtr,
            resolutionNote: params.note?.trim() || exc.resolutionNote,
            updatedBy: params.actor.email,
            updatedAt: new Date(),
          })
          .where(
            exc.ticketId != null
              ? eq(reconExceptions.ticketId, exc.ticketId)
              : eq(reconExceptions.id, params.exceptionId),
          );

        await recomputeAndPersistBatchSummary(exc.batchId, tx);
      }

      const [updated] = await tx
        .select()
        .from(reconExceptions)
        .where(eq(reconExceptions.id, params.exceptionId))
        .limit(1);

      await appendAuditLog(
        {
          batchId: exc.batchId,
          actor: params.actor,
          action: 'STATUS_CHANGED',
          target: exc.orderId,
          details: `${exc.workflowStatus} -> ${params.status}${verifiedUtr ? ` [Verified Bank UTR: ${verifiedUtr}, Allocated: ${formatINR(utrRequiredAllocationPaise)}]` : ''}${params.note ? ` | note: ${params.note}` : ''}`,
          ipAddress: params.meta?.ipAddress,
          userAgent: params.meta?.userAgent,
          beforeJson: { workflowStatus: exc.workflowStatus },
          afterJson: { workflowStatus: params.status, linkedBankUtr: verifiedUtr },
        },
        tx,
      );

      return { updated, status: params.status, code: 200 as const };
    });
  } catch (error) {
    wrapDbError('updateExceptionStatusDb', error);
  }
}

export async function bulkUpdateExceptionsDb(params: {
  batchId: number;
  filterType?: string;
  filterSev?: string;
  filterStatus?: string;
  targetStatus: WorkflowStatus;
  note?: string;
  actor: DbUserRecord;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  if (params.targetStatus === 'Written Off' || params.targetStatus === 'Resolved') {
    return {
      code: 400 as const,
      error:
        'Bulk status transition only allows Open | Investigating | Escalated. Resolving or Writing Off requires per-exception evidence or Maker-Checker approval.',
    };
  }
  try {
    return await db.transaction(async (tx) => {
      const conditions = [
        eq(reconExceptions.batchId, params.batchId),
        ne(reconExceptions.workflowStatus, 'Pending Approval'),
        ne(reconExceptions.workflowStatus, 'Written Off'),
        ne(reconExceptions.workflowStatus, 'Resolved'),
      ];
      if (params.filterType) {
        conditions.push(ilike(reconExceptions.exceptionType, `%${params.filterType}%`));
      }
      if (params.filterSev) {
        conditions.push(eq(reconExceptions.slaSeverity, params.filterSev.toUpperCase()));
      }
      if (params.filterStatus) {
        conditions.push(ilike(reconExceptions.workflowStatus, `%${params.filterStatus}%`));
      }

      const updated = await tx
        .update(reconExceptions)
        .set({
          workflowStatus: params.targetStatus,
          resolutionNote: params.note?.trim() || undefined,
          updatedBy: params.actor.email,
          updatedAt: new Date(),
        })
        .where(and(...conditions))
        .returning({
          id: reconExceptions.id,
          ticketId: reconExceptions.ticketId,
          orderId: reconExceptions.orderId,
        });

      const tktIds = Array.from(
        new Set(updated.map((u) => u.ticketId).filter((id): id is number => id != null)),
      );
      if (tktIds.length > 0) {
        for (const idChunk of chunkArray(tktIds, DB_INSERT_CHUNK_SIZE)) {
          await tx
            .update(reconTickets)
            .set({
              workflowStatus: params.targetStatus,
              resolutionNote: params.note?.trim() || undefined,
              updatedBy: params.actor.email,
              updatedAt: new Date(),
            })
            .where(inArray(reconTickets.id, idChunk));
        }
      }

      await recomputeAndPersistBatchSummary(params.batchId, tx);

      await appendAuditLog(
        {
          batchId: params.batchId,
          actor: params.actor,
          action: 'BULK_STATUS_CHANGED',
          target: `batch#${params.batchId}`,
          details: `Bulk moved ${updated.length} exceptions -> ${params.targetStatus} (filters: type=${params.filterType ?? '*'} sev=${params.filterSev ?? '*'})`,
          ipAddress: params.meta?.ipAddress,
          userAgent: params.meta?.userAgent,
        },
        tx,
      );

      return { code: 200 as const, updatedCount: updated.length };
    });
  } catch (error) {
    wrapDbError('bulkUpdateExceptionsDb', error);
  }
}

export async function assignExceptionDb(params: {
  exceptionId: number;
  assigneeEmail: string;
  actor: DbUserRecord;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  try {
    const [exc] = await db
      .select()
      .from(reconExceptions)
      .where(eq(reconExceptions.id, params.exceptionId))
      .limit(1);
    if (!exc) return null;

    const normalized = params.assigneeEmail.trim().toLowerCase();
    await db.transaction(async (tx) => {
      if (exc.ticketId != null) {
        await tx
          .update(reconTickets)
          .set({ assignedTo: normalized, updatedBy: params.actor.email, updatedAt: new Date() })
          .where(eq(reconTickets.id, exc.ticketId));
      }
      await tx
        .update(reconExceptions)
        .set({ assignedTo: normalized, updatedBy: params.actor.email, updatedAt: new Date() })
        .where(
          exc.ticketId != null
            ? eq(reconExceptions.ticketId, exc.ticketId)
            : eq(reconExceptions.id, exc.id),
        );

      await appendAuditLog(
        {
          batchId: exc.batchId,
          actor: params.actor,
          action: 'EXCEPTION_ASSIGNED',
          target: exc.orderId,
          details: `Assigned ${exc.orderId} to ${normalized}`,
          ipAddress: params.meta?.ipAddress,
          userAgent: params.meta?.userAgent,
        },
        tx,
      );
    });

    return { orderId: exc.orderId, assignedTo: normalized };
  } catch (error) {
    wrapDbError('assignExceptionDb', error);
  }
}

export async function saveExceptionTriageDb(
  exceptionId: number,
  triage: GeminiTriageResult,
  actor: DbUserRecord,
) {
  try {
    const [exc] = await db
      .select()
      .from(reconExceptions)
      .where(eq(reconExceptions.id, exceptionId))
      .limit(1);
    if (!exc) return null;

    await db.transaction(async (tx) => {
      if (exc.ticketId != null) {
        await tx
          .update(reconTickets)
          .set({
            triageJson: triage,
            updatedBy: actor.email,
            updatedAt: new Date(),
          })
          .where(eq(reconTickets.id, exc.ticketId));
      }
      await tx
        .update(reconExceptions)
        .set({
          triageJson: triage,
          updatedBy: actor.email,
          updatedAt: new Date(),
        })
        .where(
          exc.ticketId != null
            ? eq(reconExceptions.ticketId, exc.ticketId)
            : eq(reconExceptions.id, exceptionId),
        );

      await appendAuditLog(
        {
          batchId: exc.batchId,
          actor,
          action: 'AI_TRIAGE_SAVED',
          target: exc.orderId,
          details: `Severity=${triage.severity} Owner=${triage.owner_team} SLA=${triage.sla_hours}h`,
        },
        tx,
      );
    });
    return true;
  } catch (error) {
    wrapDbError('saveExceptionTriageDb', error);
  }
}

export async function addExceptionCommentDb(params: {
  exceptionId: number;
  body: string;
  actor: DbUserRecord;
}) {
  try {
    const [exc] = await db
      .select()
      .from(reconExceptions)
      .where(eq(reconExceptions.id, params.exceptionId))
      .limit(1);
    if (!exc) return null;

    const [cmt] = await db
      .insert(exceptionComments)
      .values({
        ticketId: exc.ticketId ?? null,
        ticketKey: exc.ticketKey || `${exc.exceptionType}::${exc.orderId}`,
        exceptionId: exc.id,
        batchId: exc.batchId,
        orderId: exc.orderId,
        authorUid: params.actor.uid,
        authorEmail: params.actor.email,
        authorRole: params.actor.role,
        body: params.body.trim(),
      })
      .returning();

    await appendAuditLog({
      batchId: exc.batchId,
      actor: params.actor,
      action: 'COMMENT_ADDED',
      target: exc.orderId,
      details: params.body.trim().slice(0, 180),
    });

    return {
      id: cmt.id,
      order_id: cmt.orderId,
      author_email: cmt.authorEmail,
      author_role: cmt.authorRole as UserRole,
      body: cmt.body,
      created_at: cmt.createdAt.toISOString(),
    };
  } catch (error) {
    wrapDbError('addExceptionCommentDb', error);
  }
}

export async function requestWriteoffDb(params: {
  exceptionId: number;
  note: string;
  actor: DbUserRecord;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  const { policy } = await getPolicyAndRules();
  try {
    return await db.transaction(async (tx) => {
      const [exc] = await tx
        .select()
        .from(reconExceptions)
        .where(eq(reconExceptions.id, params.exceptionId))
        .limit(1);
      if (!exc) return { error: 'Exception not found.', code: 404 as const };

      if (
        exc.workflowStatus === 'Resolved' ||
        exc.workflowStatus === 'Written Off' ||
        exc.workflowStatus === 'Pending Approval'
      ) {
        return {
          error: `Cannot request write-off for ${exc.orderId}: current workflow status is already '${exc.workflowStatus}'.`,
          code: 409 as const,
        };
      }

      if (!params.note || params.note.trim().length < 5) {
        return {
          error:
            'Mandatory write-off justification (--note "...") of at least 5 characters is required.',
          code: 400 as const,
        };
      }

      const needsChecker = exc.exposurePaise >= policy.writeoffThresholdPaise;

      if (
        !needsChecker &&
        (params.actor.role === 'finance_manager' || params.actor.role === 'admin')
      ) {
        // Audit #3: Lock clearing_status='WRITTEN_OFF' on merchant_orders & gateway_settlements + close durable ticket
        await syncTicketAndClearingOnClosure(
          tx,
          exc,
          'Written Off',
          'WRITTEN_OFF',
          params.note.trim(),
          null,
          params.actor.email,
        );

        await appendAuditLog(
          {
            batchId: exc.batchId,
            actor: params.actor,
            action: 'WRITEOFF_EXECUTED',
            target: exc.orderId,
            details: `Auto-approved below threshold (${formatINR(exc.exposurePaise)} < ${formatINR(policy.writeoffThresholdPaise)}); locked clearing_status=WRITTEN_OFF. Note: ${params.note.trim()}`,
            ipAddress: params.meta?.ipAddress,
            userAgent: params.meta?.userAgent,
          },
          tx,
        );

        return {
          code: 200 as const,
          mode: 'DIRECT' as const,
          message: `Order ${exc.orderId} written off (${formatINR(exc.exposurePaise)} below maker-checker threshold ${formatINR(policy.writeoffThresholdPaise)}) and locked from future re-matching.`,
        };
      }

      const existingPending = await tx
        .select()
        .from(writeoffApprovals)
        .where(
          and(
            exc.ticketId != null
              ? or(
                  eq(writeoffApprovals.ticketId, exc.ticketId),
                  eq(writeoffApprovals.exceptionId, exc.id),
                )
              : eq(writeoffApprovals.exceptionId, exc.id),
            eq(writeoffApprovals.status, 'Pending'),
          ),
        )
        .limit(1);
      if (existingPending.length > 0) {
        return {
          error: `Approval request #${existingPending[0].id} is already Pending for ${exc.orderId}.`,
          code: 409 as const,
        };
      }

      const [approval] = await tx
        .insert(writeoffApprovals)
        .values({
          ticketId: exc.ticketId ?? null,
          ticketKey: exc.ticketKey || `${exc.exceptionType}::${exc.orderId}`,
          exceptionId: exc.id,
          batchId: exc.batchId,
          orderId: exc.orderId,
          requestType: 'WRITEOFF',
          targetStatus: 'Written Off',
          exposurePaise: exc.exposurePaise,
          requestedByUid: params.actor.uid,
          requestedByEmail: params.actor.email,
          requestNote: params.note.trim(),
          status: 'Pending',
        })
        .returning();

      if (exc.ticketId != null) {
        await tx
          .update(reconTickets)
          .set({
            workflowStatus: 'Pending Approval',
            updatedBy: params.actor.email,
            updatedAt: new Date(),
          })
          .where(eq(reconTickets.id, exc.ticketId));
      }

      await tx
        .update(reconExceptions)
        .set({
          workflowStatus: 'Pending Approval',
          updatedBy: params.actor.email,
          updatedAt: new Date(),
        })
        .where(
          exc.ticketId != null
            ? eq(reconExceptions.ticketId, exc.ticketId)
            : eq(reconExceptions.id, exc.id),
        );

      await recomputeAndPersistBatchSummary(exc.batchId, tx);

      await appendAuditLog(
        {
          batchId: exc.batchId,
          actor: params.actor,
          action: 'WRITEOFF_REQUESTED',
          target: exc.orderId,
          details: `Maker-Checker approval #${approval.id} queued for ${formatINR(exc.exposurePaise)} (threshold ${formatINR(policy.writeoffThresholdPaise)}). Reason: ${params.note.trim()}`,
          ipAddress: params.meta?.ipAddress,
          userAgent: params.meta?.userAgent,
        },
        tx,
      );

      return {
        code: 201 as const,
        mode: 'PENDING_APPROVAL' as const,
        approvalId: approval.id,
        message: `Maker-Checker approval #${approval.id} created for ${exc.orderId} (${formatINR(exc.exposurePaise)}). Awaiting Finance Manager/Admin approval.`,
      };
    });
  } catch (error) {
    wrapDbError('requestWriteoffDb', error);
  }
}

export async function listWriteoffApprovalsDb(): Promise<WriteoffApprovalItem[]> {
  try {
    const rows = await db
      .select()
      .from(writeoffApprovals)
      .orderBy(desc(writeoffApprovals.createdAt))
      .limit(50);
    return rows.map((r) => ({
      id: r.id,
      exception_id: r.exceptionId,
      batch_id: r.batchId,
      order_id: r.orderId,
      request_type: (r.requestType as 'WRITEOFF' | 'HIGH_VALUE_RESOLUTION') ?? 'WRITEOFF',
      target_status: (r.targetStatus as WorkflowStatus) ?? 'Written Off',
      exposure_paise: r.exposurePaise,
      requested_by_uid: r.requestedByUid,
      requested_by_email: r.requestedByEmail,
      request_note: r.requestNote,
      status: r.status as 'Pending' | 'Approved' | 'Rejected',
      reviewed_by_uid: r.reviewedByUid,
      reviewed_by_email: r.reviewedByEmail,
      review_note: r.reviewNote,
      created_at: r.createdAt.toISOString(),
      reviewed_at: r.reviewedAt ? r.reviewedAt.toISOString() : null,
    }));
  } catch (error) {
    wrapDbError('listWriteoffApprovalsDb', error);
  }
}

export async function reviewWriteoffApprovalDb(params: {
  approvalId: number;
  decision: 'Approved' | 'Rejected';
  reviewNote: string;
  actor: DbUserRecord;
  breakGlass?: boolean;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  try {
    return await db.transaction(async (tx) => {
      const [reqRow] = await tx
        .select()
        .from(writeoffApprovals)
        .where(eq(writeoffApprovals.id, params.approvalId))
        .limit(1);

      if (!reqRow) return { error: `Approval #${params.approvalId} not found.`, code: 404 as const };
      if (reqRow.status !== 'Pending') {
        return {
          error: `Approval #${params.approvalId} is already ${reqRow.status}.`,
          code: 409 as const,
        };
      }

      if (reqRow.requestedByUid === params.actor.uid) {
        if (!(params.actor.role === 'admin' && params.breakGlass)) {
          return {
            error:
              'Maker-Checker violation: You cannot approve or reject your own request. Another Finance Manager/Admin must review it (or Admin may pass --break-glass in single-operator audit mode).',
            code: 403 as const,
          };
        }
      }

      const [updatedReq] = await tx
        .update(writeoffApprovals)
        .set({
          status: params.decision,
          reviewedByUid: params.actor.uid,
          reviewedByEmail: params.actor.email,
          reviewNote: params.reviewNote.trim() || `${params.decision} by ${params.actor.email}`,
          reviewedAt: new Date(),
        })
        .where(eq(writeoffApprovals.id, params.approvalId))
        .returning();

      const approvedTarget: 'Resolved' | 'Written Off' =
        reqRow.requestType === 'HIGH_VALUE_RESOLUTION' ? 'Resolved' : 'Written Off';
      const nextStatus: WorkflowStatus =
        params.decision === 'Approved' ? approvedTarget : 'Investigating';

      const [excRow] = await tx
        .select()
        .from(reconExceptions)
        .where(eq(reconExceptions.id, reqRow.exceptionId))
        .limit(1);

      const finalNote =
        params.decision === 'Approved'
          ? `[Approved #${reqRow.id}] ${reqRow.requestNote} | Checker: ${params.reviewNote}`
          : `[Rejected #${reqRow.id}] ${params.reviewNote}`;

      if (params.decision === 'Approved' && excRow) {
        // Audit #2 & #3: Close durable ticket across ALL batches + lock clearing_status on merchant & gateway rows
        await syncTicketAndClearingOnClosure(
          tx,
          excRow,
          approvedTarget,
          approvedTarget === 'Written Off' ? 'WRITTEN_OFF' : 'RESOLVED_CLOSED',
          finalNote,
          null,
          params.actor.email,
        );
      } else {
        const ticketIdToSync = reqRow.ticketId ?? excRow?.ticketId ?? null;
        if (ticketIdToSync != null) {
          await tx
            .update(reconTickets)
            .set({
              workflowStatus: nextStatus,
              resolutionNote: finalNote,
              updatedBy: params.actor.email,
              updatedAt: new Date(),
            })
            .where(eq(reconTickets.id, ticketIdToSync));
        }
        const updatedRows = await tx
          .update(reconExceptions)
          .set({
            workflowStatus: nextStatus,
            resolutionNote: finalNote,
            updatedBy: params.actor.email,
            updatedAt: new Date(),
          })
          .where(
            ticketIdToSync != null
              ? eq(reconExceptions.ticketId, ticketIdToSync)
              : eq(reconExceptions.id, reqRow.exceptionId),
          )
          .returning({ batchId: reconExceptions.batchId });

        const affected = new Set<number>([reqRow.batchId]);
        for (const r of updatedRows) affected.add(r.batchId);
        for (const bId of affected) {
          await recomputeAndPersistBatchSummary(bId, tx);
        }
      }

      const breakGlassTag =
        reqRow.requestedByUid === params.actor.uid && params.breakGlass
          ? ' [ADMIN BREAK-GLASS OVERRIDE]'
          : '';

      await appendAuditLog(
        {
          batchId: reqRow.batchId,
          actor: params.actor,
          action:
            params.decision === 'Approved'
              ? reqRow.requestType === 'HIGH_VALUE_RESOLUTION'
                ? 'HIGH_VALUE_RESOLUTION_APPROVED'
                : 'WRITEOFF_APPROVED'
              : 'APPROVAL_REJECTED',
          target: reqRow.orderId,
          details: `Approval #${reqRow.id} (${reqRow.requestType}) ${params.decision} for ${formatINR(reqRow.exposurePaise)}${breakGlassTag}. Note: ${params.reviewNote}`,
          ipAddress: params.meta?.ipAddress,
          userAgent: params.meta?.userAgent,
        },
        tx,
      );

      return { code: 200 as const, approval: updatedReq, nextStatus };
    });
  } catch (error) {
    wrapDbError('reviewWriteoffApprovalDb', error);
  }
}

// --- Chargeback Representment Lifecycle (Audit Item #14 & #23) ---

function mapChargeback(r: typeof chargebackCases.$inferSelect): ChargebackCaseItem {
  return {
    id: r.id,
    case_code: r.caseCode,
    order_id: r.orderId,
    settlement_id: r.settlementId,
    utr_number: r.utrNumber,
    gateway: r.gateway as GatewayProvider,
    arn: r.arn,
    dispute_id: r.disputeId,
    reason_code: r.reasonCode,
    amount_paise: r.amountPaise,
    representment_deadline: r.representmentDeadline,
    evidence_ref: r.evidenceRef,
    case_status: r.caseStatus as ChargebackCaseItem['case_status'],
    linked_adjustment_key: r.linkedAdjustmentKey ?? null,
    linked_ticket_key: r.linkedTicketKey ?? null,
    reversal_utr: r.reversalUtr ?? null,
    reversal_verified_at: r.reversalVerifiedAt ? r.reversalVerifiedAt.toISOString() : null,
    assigned_to: r.assignedTo,
    notes: r.notes,
    updated_at: r.updatedAt.toISOString(),
  };
}

export async function listChargebacksDb(statusFilter?: string): Promise<ChargebackCaseItem[]> {
  try {
    const rows = statusFilter
      ? await db
          .select()
          .from(chargebackCases)
          .where(ilike(chargebackCases.caseStatus, statusFilter))
          .orderBy(asc(chargebackCases.representmentDeadline))
      : await db
          .select()
          .from(chargebackCases)
          .orderBy(asc(chargebackCases.representmentDeadline));
    return rows.map(mapChargeback);
  } catch (error) {
    wrapDbError('listChargebacksDb', error);
  }
}

export async function updateChargebackCaseDb(params: {
  caseCodeOrOrderId: string;
  caseStatus?: ChargebackCaseItem['case_status'];
  evidenceRef?: string;
  arn?: string;
  reasonCode?: string;
  assignedTo?: string;
  reversalUtr?: string;
  notes?: string;
  actor: DbUserRecord;
}): Promise<ChargebackCaseItem | null> {
  const key = params.caseCodeOrOrderId.trim();
  try {
    const [existing] = await db
      .select()
      .from(chargebackCases)
      .where(
        or(
          ilike(chargebackCases.caseCode, key),
          ilike(chargebackCases.orderId, key),
        ),
      )
      .limit(1);
    if (!existing) return null;

    let reversalUtr = existing.reversalUtr;
    let reversalVerifiedAt = existing.reversalVerifiedAt;
    const nextStatus = params.caseStatus ?? (existing.caseStatus as ChargebackCaseItem['case_status']);

    // Audit #14: Verify bank-confirmed CHARGEBACK_REVERSAL credit when marking WON
    if (nextStatus === 'WON' && !reversalVerifiedAt) {
      if (params.reversalUtr && params.reversalUtr.trim()) {
        const cleanUtr = params.reversalUtr.trim().toUpperCase();
        const bankRows = await db
          .select()
          .from(bankStatements)
          .where(ilike(bankStatements.utrNumber, cleanUtr));
        if (bankRows.some((b) => b.creditPaise > 0)) {
          reversalUtr = cleanUtr;
          reversalVerifiedAt = new Date();
        }
      } else {
        const [revAdj] = await db
          .select()
          .from(settlementAdjustments)
          .where(
            and(
              eq(settlementAdjustments.orderId, existing.orderId),
              eq(settlementAdjustments.adjustmentType, 'CHARGEBACK_REVERSAL'),
              eq(settlementAdjustments.bankConfirmed, true),
            ),
          )
          .limit(1);
        if (revAdj && revAdj.utrNumber) {
          reversalUtr = revAdj.utrNumber;
          reversalVerifiedAt = new Date();
        }
      }
    }

    const [updated] = await db
      .update(chargebackCases)
      .set({
        caseStatus: nextStatus,
        evidenceRef: params.evidenceRef ?? existing.evidenceRef,
        arn: params.arn ?? existing.arn,
        reasonCode: params.reasonCode ?? existing.reasonCode,
        assignedTo: params.assignedTo ?? existing.assignedTo,
        reversalUtr,
        reversalVerifiedAt,
        notes: params.notes ? `${existing.notes} | ${params.notes}`.trim() : existing.notes,
        updatedAt: new Date(),
      })
      .where(eq(chargebackCases.id, existing.id))
      .returning();

    await appendAuditLog({
      actor: params.actor,
      action: 'CHARGEBACK_UPDATED',
      target: updated.caseCode,
      details: `status=${updated.caseStatus} evidence=${updated.evidenceRef ?? 'none'} arn=${updated.arn}${reversalUtr ? ` reversalUtr=${reversalUtr}` : ''}`,
    });

    return mapChargeback(updated);
  } catch (error) {
    wrapDbError('updateChargebackCaseDb', error);
  }
}

// --- Audit Logs (Paginated + Full Export for Audit #22) ---

export async function listAuditLogsDb(params?: {
  page?: number;
  limit?: number;
  actor?: string;
  action?: string;
}): Promise<{ items: AuditLogEntry[]; page: number; limit: number; total: number; totalPages: number }> {
  try {
    const page = Math.max(1, params?.page ?? 1);
    const limit = Math.min(Math.max(params?.limit ?? 40, 1), 200);
    const offset = (page - 1) * limit;

    const conditions = [];
    if (params?.actor) {
      conditions.push(ilike(auditLogs.actorEmail, `%${params.actor}%`));
    }
    if (params?.action) {
      conditions.push(ilike(auditLogs.action, `%${params.action}%`));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [countRow] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(auditLogs)
      .where(whereClause);

    const rows = await db
      .select()
      .from(auditLogs)
      .where(whereClause)
      .orderBy(desc(auditLogs.id))
      .limit(limit)
      .offset(offset);

    const total = countRow?.total ?? 0;
    return {
      items: rows.map((r) => ({
        id: r.id,
        batch_id: r.batchId,
        actor_email: r.actorEmail,
        actor_role: r.actorRole,
        action: r.action,
        target: r.target,
        details: r.details,
        prev_hash: r.prevHash,
        entry_hash: r.entryHash,
        hash_version: r.hashVersion,
        ip_address: r.ipAddress,
        user_agent: r.userAgent,
        before_json: r.beforeJson,
        after_json: r.afterJson,
        created_at: r.createdAt.toISOString(),
      })),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  } catch (error) {
    wrapDbError('listAuditLogsDb', error);
  }
}

export async function exportAllAuditLogsDb(): Promise<AuditLogEntry[]> {
  try {
    const rows = await db.select().from(auditLogs).orderBy(asc(auditLogs.id));
    return rows.map((r) => ({
      id: r.id,
      batch_id: r.batchId,
      actor_email: r.actorEmail,
      actor_role: r.actorRole,
      action: r.action,
      target: r.target,
      details: r.details,
      prev_hash: r.prevHash,
      entry_hash: r.entryHash,
      hash_version: r.hashVersion,
      ip_address: r.ipAddress,
      user_agent: r.userAgent,
      before_json: r.beforeJson,
      after_json: r.afterJson,
      created_at: r.createdAt.toISOString(),
    }));
  } catch (error) {
    wrapDbError('exportAllAuditLogsDb', error);
  }
}

