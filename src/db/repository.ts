import crypto from 'node:crypto';
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { db, pool } from './index.ts';
import {
  auditLogs,
  bankStatements,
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
  settlementAdjustments,
  users,
  writeoffApprovals,
} from './schema.ts';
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

// --- Audit Hash Chaining (Pure + DB) — Audit Item #18 ---

export interface AuditHashPayload {
  prevHash: string;
  batchId: number | null;
  actorUid: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  target: string;
  details: string;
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

export function verifyAuditHashChain(
  rows: Array<AuditHashPayload & { id: number; entryHash: string }>,
): { valid: boolean; checked: number; brokenAtId: number | null; reason?: string } {
  let expectedPrev = 'GENESIS';
  for (const row of rows) {
    if (row.prevHash !== expectedPrev) {
      return {
        valid: false,
        checked: rows.indexOf(row) + 1,
        brokenAtId: row.id,
        reason: `Broken prevHash link at audit_logs#${row.id} (expected ${expectedPrev.slice(0, 12)}, got ${row.prevHash.slice(0, 12)})`,
      };
    }
    const recomputed = computeAuditHash({
      prevHash: row.prevHash,
      batchId: row.batchId,
      actorUid: row.actorUid,
      actorEmail: row.actorEmail,
      actorRole: row.actorRole,
      action: row.action,
      target: row.target,
      details: row.details,
    });
    if (row.entryHash !== recomputed) {
      return {
        valid: false,
        checked: rows.indexOf(row) + 1,
        brokenAtId: row.id,
        reason: `Hash mismatch at audit_logs#${row.id} — row content was tampered.`,
      };
    }
    expectedPrev = row.entryHash;
  }
  return { valid: true, checked: rows.length, brokenAtId: null };
}

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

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
  const exec = tx ?? db;
  try {
    const [last] = await exec
      .select({ entryHash: auditLogs.entryHash })
      .from(auditLogs)
      .orderBy(desc(auditLogs.id))
      .limit(1);

    const prevHash = last?.entryHash && last.entryHash.length > 0 ? last.entryHash : 'GENESIS';
    const batchId = params.batchId ?? null;
    const entryHash = computeAuditHash({
      prevHash,
      batchId,
      actorUid: params.actor.uid,
      actorEmail: params.actor.email,
      actorRole: params.actor.role,
      action: params.action,
      target: params.target,
      details: params.details,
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
      ipAddress: params.ipAddress ?? null,
      userAgent: params.userAgent ?? null,
      beforeJson: params.beforeJson ?? null,
      afterJson: params.afterJson ?? null,
    });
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
          batchId: r.batchId,
          actorUid: r.actorUid,
          actorEmail: r.actorEmail,
          actorRole: r.actorRole,
          action: r.action,
          target: r.target,
          details: r.details,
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
          gatewayGstinsJson: DEFAULT_ERP_CONFIG.gatewayGstins,
          ledgerMapJson: {
            bankLedgerName: DEFAULT_ERP_CONFIG.bankLedgerName,
            mdrExpenseLedger: DEFAULT_ERP_CONFIG.mdrExpenseLedger,
            salesClearingLedger: DEFAULT_ERP_CONFIG.salesClearingLedger,
            roundingVarianceLedger: DEFAULT_ERP_CONFIG.roundingVarianceLedger,
            cgstInputLedger: DEFAULT_ERP_CONFIG.cgstInputLedger,
            sgstInputLedger: DEFAULT_ERP_CONFIG.sgstInputLedger,
            igstInputLedger: DEFAULT_ERP_CONFIG.igstInputLedger,
            tdsReceivableLedger: DEFAULT_ERP_CONFIG.tdsReceivableLedger,
            rollingReserveLedger: DEFAULT_ERP_CONFIG.rollingReserveLedger,
            chargebackControlLedger: DEFAULT_ERP_CONFIG.chargebackControlLedger,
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
    return {
      legalEntityName: row.legalEntityName,
      merchantGstin: row.merchantGstin,
      gatewayGstins: (row.gatewayGstinsJson ?? DEFAULT_ERP_CONFIG.gatewayGstins) as Record<
        string,
        string
      >,
      bankLedgerName: ledgers.bankLedgerName ?? DEFAULT_ERP_CONFIG.bankLedgerName,
      mdrExpenseLedger: ledgers.mdrExpenseLedger ?? DEFAULT_ERP_CONFIG.mdrExpenseLedger,
      salesClearingLedger: ledgers.salesClearingLedger ?? DEFAULT_ERP_CONFIG.salesClearingLedger,
      roundingVarianceLedger:
        ledgers.roundingVarianceLedger ?? DEFAULT_ERP_CONFIG.roundingVarianceLedger,
      cgstInputLedger: ledgers.cgstInputLedger ?? DEFAULT_ERP_CONFIG.cgstInputLedger,
      sgstInputLedger: ledgers.sgstInputLedger ?? DEFAULT_ERP_CONFIG.sgstInputLedger,
      igstInputLedger: ledgers.igstInputLedger ?? DEFAULT_ERP_CONFIG.igstInputLedger,
      tdsReceivableLedger: ledgers.tdsReceivableLedger ?? DEFAULT_ERP_CONFIG.tdsReceivableLedger,
      rollingReserveLedger: ledgers.rollingReserveLedger ?? DEFAULT_ERP_CONFIG.rollingReserveLedger,
      chargebackControlLedger:
        ledgers.chargebackControlLedger ?? DEFAULT_ERP_CONFIG.chargebackControlLedger,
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
        gatewayGstins: {
          ...current.gatewayGstins,
          ...(patch.gatewayGstins ?? {}),
        },
        updatedBy: actor.email,
        updatedAt: new Date().toISOString(),
      };

      await tx
        .update(erpConfig)
        .set({
          legalEntityName: next.legalEntityName,
          merchantGstin: next.merchantGstin,
          gatewayGstinsJson: next.gatewayGstins,
          ledgerMapJson: {
            bankLedgerName: next.bankLedgerName,
            mdrExpenseLedger: next.mdrExpenseLedger,
            salesClearingLedger: next.salesClearingLedger,
            roundingVarianceLedger: next.roundingVarianceLedger,
            cgstInputLedger: next.cgstInputLedger,
            sgstInputLedger: next.sgstInputLedger,
            igstInputLedger: next.igstInputLedger,
            tdsReceivableLedger: next.tdsReceivableLedger,
            rollingReserveLedger: next.rollingReserveLedger,
            chargebackControlLedger: next.chargebackControlLedger,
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
          details: `Entity="${next.legalEntityName}" GSTIN=${next.merchantGstin} Bank="${next.bankLedgerName}"`,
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
    const [row] = await db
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

    await appendAuditLog({
      actor,
      action: 'USER_INVITED',
      target: normalized,
      details: `Pre-invited ${normalized} with role=${role}`,
      ipAddress: meta?.ipAddress,
      userAgent: meta?.userAgent,
    });

    return {
      id: row.id,
      email: row.email,
      role: row.role as UserRole,
      invitedBy: row.invitedBy,
      revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  } catch (error) {
    wrapDbError('inviteUserDb', error);
  }
}

export async function revokeInviteDb(
  email: string,
  actor: DbUserRecord,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  try {
    const updated = await db
      .update(invitedUsers)
      .set({ revokedAt: new Date() })
      .where(eq(invitedUsers.email, normalized))
      .returning();
    if (updated.length === 0) return false;

    await appendAuditLog({
      actor,
      action: 'USER_INVITE_REVOKED',
      target: normalized,
      details: `Revoked invite for ${normalized}`,
      ipAddress: meta?.ipAddress,
      userAgent: meta?.userAgent,
    });
    return true;
  } catch (error) {
    wrapDbError('revokeInviteDb', error);
  }
}

// --- Normalized Rolling T+N Staging & Ingestion Jobs (Audit Items #1, #2, #3, #6, #23) ---

export async function createIngestionJobDb(params: {
  sourceKind: 'merchant' | 'gateway' | 'bank';
  gateway: string;
  format: 'csv' | 'mt940' | 'camt053' | 'sftp_api';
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
    format: r.format as 'csv' | 'mt940' | 'camt053' | 'sftp_api',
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
  options?: { resetPool?: boolean },
): Promise<{ total: number; upserted: number; duplicatesInFile: number }> {
  try {
    // Track duplicate order_ids inside the uploaded file itself (Audit Item #7)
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
              refundAmountPaise: r.refund_amount_paise,
              expectedNetPaise: r.expected_net_paise,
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
              refundAmountPaise: sql`excluded.refund_amount_paise`,
              expectedNetPaise: sql`excluded.expected_net_paise`,
              txnTimestamp: sql`excluded.txn_timestamp`,
              orderStatus: sql`excluded.order_status`,
              duplicateCount: sql`GREATEST(${merchantOrders.duplicateCount}, excluded.duplicate_count)`,
              updatedAt: new Date(),
            },
          });
      }

      await appendAuditLog(
        {
          actor,
          action: 'MERCHANT_ORDERS_STAGED',
          target: 'merchant_orders',
          details: `Staged ${uniqueRows.length} merchant orders (${duplicatesInFile} duplicate order_ids flagged)`,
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
          details: `Staged ${uniqueRows.length} gateway settlement rows (multi-gateway merge preserved)`,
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
      .where(eq(merchantOrders.clearingStatus, 'CAPTURED_UNSETTLED'));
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
    refund_amount_paise: r.refundAmountPaise,
    expected_net_paise: r.expectedNetPaise,
    txn_timestamp: r.txnTimestamp,
    order_status: r.orderStatus,
    clearing_status: r.clearingStatus as ClearingStatus,
    duplicate_count: r.duplicateCount,
  };
}

function dbGatewayToRecord(r: typeof gatewaySettlements.$inferSelect): GatewaySettlementRecord {
  return {
    settlement_id: r.settlementId,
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
    source_format: (r.sourceFormat as 'csv' | 'mt940' | 'camt053') ?? 'csv',
  };
}

/**
 * Rolling T+N 3-Way Reconciliation over the normalized PostgreSQL clearing pool.
 * Executes inside an atomic db.transaction with 500-row chunked inserts (Audit Items #1, #2, #3).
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

  try {
    // Load active clearing pool (rolling carry-forward: includes all open unsettled/pending-bank records)
    const mRowsDb = params.reconcileFullPool
      ? await db.select().from(merchantOrders)
      : await db
          .select()
          .from(merchantOrders)
          .where(ne(merchantOrders.clearingStatus, 'WRITTEN_OFF'));

    const gRowsDb = params.reconcileFullPool
      ? await db.select().from(gatewaySettlements)
      : await db
          .select()
          .from(gatewaySettlements)
          .where(ne(gatewaySettlements.clearingStatus, 'WRITTEN_OFF'));

    const bRowsDb = await db.select().from(bankStatements);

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

    const result = runThreeWayReconciliation(
      merchantRecords,
      gatewayRecords,
      bankRecords,
      rules,
      policy,
      params.cutoffIso,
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

      // Chunked insert into matched_ledger (500 rows/chunk)
      for (const chunk of chunkArray(result.matched, DB_INSERT_CHUNK_SIZE)) {
        await tx.insert(matchedLedger).values(
          chunk.map((m) => ({
            batchId: batch.id,
            orderId: m.order_id,
            merchantTxnId: m.merchant_txn_id,
            settlementId: m.settlement_id,
            utrNumber: m.utr_number,
            gateway: m.gateway,
            paymentRail: m.payment_rail,
            cardNetwork: m.card_network,
            appliedMdrBps: m.applied_mdr_bps,
            grossAmountPaise: m.gross_amount_paise,
            refundAmountPaise: m.refund_amount_paise,
            expectedMdrPaise: m.expected_mdr_paise,
            expectedGstPaise: m.expected_gst_paise,
            actualMdrPaise: m.actual_mdr_paise,
            actualGstPaise: m.actual_gst_paise,
            expectedNetPaise: m.expected_net_paise,
            actualNetSettledPaise: m.actual_net_settled_paise,
            variancePaise: m.variance_paise,
            bankTxnId: m.bank_txn_id,
            bankValueDate: m.bank_value_date,
            bankUtrCreditPaise: m.bank_utr_credit_paise,
            threeWayVerified: m.three_way_verified,
            txnTimestamp: m.txn_timestamp,
            settlementDate: m.settlement_date,
          })),
        );
      }

      // Chunked insert into settlement_adjustments (500 rows/chunk)
      for (const chunk of chunkArray(result.adjustments, DB_INSERT_CHUNK_SIZE)) {
        await tx.insert(settlementAdjustments).values(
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
            notes: a.notes,
          })),
        );
      }

      // Chunked insert into recon_exceptions (500 rows/chunk — prevents 65,535 param crash)
      const insertedExceptions: ExceptionItem[] = [];
      for (const chunk of chunkArray(result.exceptions, DB_INSERT_CHUNK_SIZE)) {
        const dbExcRows = await tx
          .insert(reconExceptions)
          .values(
            chunk.map((e) => ({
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
              workflowStatus: e.workflow_status,
              assignedTo: e.assigned_to ?? null,
              linkedBankUtr: e.linked_bank_utr ?? null,
              slaSeverity: e.sla_severity,
              slaHours: e.sla_hours,
              slaDeadlineAt: new Date(e.sla_deadline_at),
              detectedAt: e.detected_at ? new Date(e.detected_at) : new Date(),
              diffJson: e,
              triageJson: e.triage ?? null,
              resolutionNote: e.resolution_note ?? null,
              updatedBy: params.actor.email,
            })),
          )
          .returning();

        for (const row of dbExcRows) {
          const base = row.diffJson as ExceptionItem;
          insertedExceptions.push({
            ...base,
            db_id: row.id,
            workflow_status: row.workflowStatus as WorkflowStatus,
            assigned_to: row.assignedTo,
            linked_bank_utr: row.linkedBankUtr,
            triage: (row.triageJson as GeminiTriageResult | null) ?? null,
            resolution_note: row.resolutionNote,
            comments: [],
            updated_at: row.updatedAt.toISOString(),
          });
        }
      }

      // Persist rolling clearing status updates grouped by status
      const orderStatusGroups = new Map<ClearingStatus, string[]>();
      for (const upd of result.orderClearingUpdates) {
        const list = orderStatusGroups.get(upd.clearingStatus) ?? [];
        list.push(upd.orderId);
        orderStatusGroups.set(upd.clearingStatus, list);
      }
      for (const [status, ids] of orderStatusGroups.entries()) {
        for (const idChunk of chunkArray(ids, DB_INSERT_CHUNK_SIZE)) {
          await tx
            .update(merchantOrders)
            .set({ clearingStatus: status, lastBatchId: batch.id, updatedAt: new Date() })
            .where(inArray(merchantOrders.orderId, idChunk));
        }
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

      // Auto-close prior-batch TIMING_CUTOFF_DELAY / MISSING_IN_GATEWAY / BANK_CREDIT_MISSING exceptions now 3-way matched
      let autoClosedCarryForwardCount = 0;
      const matchedOrderIds = Array.from(new Set(result.matched.map((m) => m.order_id)));
      if (matchedOrderIds.length > 0) {
        for (const idChunk of chunkArray(matchedOrderIds, DB_INSERT_CHUNK_SIZE)) {
          const closed = await tx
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
                inArray(reconExceptions.exceptionType, [
                  'TIMING_CUTOFF_DELAY',
                  'MISSING_IN_GATEWAY',
                  'BANK_CREDIT_MISSING',
                ]),
                inArray(reconExceptions.workflowStatus, ['Open', 'Investigating']),
              ),
            )
            .returning({ id: reconExceptions.id });
          autoClosedCarryForwardCount += closed.length;
        }
      }

      // Auto-register chargeback cases for any CHARGEBACK_DEBIT adjustments (Audit Item #23)
      for (const adj of result.adjustments) {
        if (adj.adjustment_type === 'CHARGEBACK_DEBIT') {
          const caseCode = `CB-${adj.order_id}`;
          const deadlineDate = new Date(
            new Date(adj.settlement_date || params.cutoffIso).getTime() + 7 * 24 * 3600 * 1000,
          )
            .toISOString()
            .slice(0, 10);
          await tx
            .insert(chargebackCases)
            .values({
              caseCode,
              orderId: adj.order_id,
              settlementId: adj.settlement_id,
              utrNumber: adj.utr_number,
              gateway: adj.gateway,
              arn: `ARN${adj.settlement_id.replace(/[^A-Z0-9]/gi, '').slice(-10).toUpperCase()}`,
              disputeId: `DSP-${adj.settlement_id}`,
              reasonCode: '10.4 - Fraud / Goods Not Received',
              amountPaise: Math.abs(adj.amount_paise),
              representmentDeadline: deadlineDate,
              caseStatus: 'OPEN',
              notes: adj.notes,
              createdBy: params.actor.email,
            })
            .onConflictDoNothing({ target: chargebackCases.caseCode });
        }
      }

      const finalSummary: ReconSummary = {
        ...result.summary,
        autoClosedCarryForwardCount,
      };
      if (autoClosedCarryForwardCount > 0) {
        await tx
          .update(reconBatches)
          .set({ summaryJson: finalSummary })
          .where(eq(reconBatches.id, batch.id));
      }

      await appendAuditLog(
        {
          batchId: batch.id,
          actor: params.actor,
          action: 'BATCH_RECONCILED',
          target: uniqueCode,
          details: `Rolling 3-Way recon: ${merchantRecords.length} merchant, ${gatewayRecords.length} gateway, ${bankRecords.length} bank -> ${result.matched.length} matched, ${insertedExceptions.length} exceptions, ${autoClosedCarryForwardCount} prior T+N carry-forwards auto-closed`,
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

function hydrateExceptionRow(
  row: typeof reconExceptions.$inferSelect,
  comments: Array<typeof exceptionComments.$inferSelect>,
): ExceptionItem {
  const base = row.diffJson as ExceptionItem;
  return {
    ...base,
    db_id: row.id,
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

  const commentRows = await db
    .select()
    .from(exceptionComments)
    .where(eq(exceptionComments.batchId, batch.id))
    .orderBy(exceptionComments.createdAt);

  const commentsByExcId = new Map<number, typeof commentRows>();
  for (const c of commentRows) {
    const list = commentsByExcId.get(c.exceptionId) ?? [];
    list.push(c);
    commentsByExcId.set(c.exceptionId, list);
  }

  const exceptions = excRows.map((row) =>
    hydrateExceptionRow(row, commentsByExcId.get(row.id) ?? []),
  );

  const matchedRowsDb = await db
    .select()
    .from(matchedLedger)
    .where(eq(matchedLedger.batchId, batch.id))
    .orderBy(matchedLedger.id)
    .limit(matchedLimit);

  const matched: MatchedLedgerItem[] = matchedRowsDb.map((m) => ({
    order_id: m.orderId,
    merchant_txn_id: m.merchantTxnId,
    settlement_id: m.settlementId,
    utr_number: m.utrNumber,
    gateway: m.gateway as GatewayProvider,
    payment_rail: m.paymentRail as PaymentRail,
    card_network: m.cardNetwork as CardNetwork,
    applied_mdr_bps: m.appliedMdrBps,
    gross_amount_paise: m.grossAmountPaise,
    refund_amount_paise: m.refundAmountPaise,
    expected_mdr_paise: m.expectedMdrPaise,
    expected_gst_paise: m.expectedGstPaise,
    actual_mdr_paise: m.actualMdrPaise,
    actual_gst_paise: m.actualGstPaise,
    expected_net_paise: m.expectedNetPaise,
    actual_net_settled_paise: m.actualNetSettledPaise,
    variance_paise: m.variancePaise,
    bank_txn_id: m.bankTxnId,
    bank_value_date: m.bankValueDate,
    bank_utr_credit_paise: m.bankUtrCreditPaise,
    three_way_verified: m.threeWayVerified,
    txn_timestamp: m.txnTimestamp,
    settlement_date: m.settlementDate,
  }));

  const adjRowsDb = await db
    .select()
    .from(settlementAdjustments)
    .where(eq(settlementAdjustments.batchId, batch.id))
    .orderBy(settlementAdjustments.id);

  const adjustments: AdjustmentLedgerItem[] = adjRowsDb.map((a) => ({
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
    notes: a.notes,
  }));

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

// --- Server-Side Paginated Queries & Autocomplete (Audit Items #2, #4, #22) ---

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
    if (params.search) {
      conditions.push(
        or(
          ilike(reconExceptions.orderId, `%${params.search}%`),
          ilike(reconExceptions.utrNumbers, `%${params.search}%`),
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

    const excIds = rows.map((r) => r.id);
    const cmts =
      excIds.length > 0
        ? await db
            .select()
            .from(exceptionComments)
            .where(inArray(exceptionComments.exceptionId, excIds))
            .orderBy(exceptionComments.createdAt)
        : [];
    const byExc = new Map<number, typeof cmts>();
    for (const c of cmts) {
      const list = byExc.get(c.exceptionId) ?? [];
      list.push(c);
      byExc.set(c.exceptionId, list);
    }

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
      items: rows.map(
        (m): MatchedLedgerItem => ({
          order_id: m.orderId,
          merchant_txn_id: m.merchantTxnId,
          settlement_id: m.settlementId,
          utr_number: m.utrNumber,
          gateway: m.gateway as GatewayProvider,
          payment_rail: m.paymentRail as PaymentRail,
          card_network: m.cardNetwork as CardNetwork,
          applied_mdr_bps: m.appliedMdrBps,
          gross_amount_paise: m.grossAmountPaise,
          refund_amount_paise: m.refundAmountPaise,
          expected_mdr_paise: m.expectedMdrPaise,
          expected_gst_paise: m.expectedGstPaise,
          actual_mdr_paise: m.actualMdrPaise,
          actual_gst_paise: m.actualGstPaise,
          expected_net_paise: m.expectedNetPaise,
          actual_net_settled_paise: m.actualNetSettledPaise,
          variance_paise: m.variancePaise,
          bank_txn_id: m.bankTxnId,
          bank_value_date: m.bankValueDate,
          bank_utr_credit_paise: m.bankUtrCreditPaise,
          three_way_verified: m.threeWayVerified,
          txn_timestamp: m.txnTimestamp,
          settlement_date: m.settlementDate,
        }),
      ),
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
      return {
        kind: 'UTR_CONSOLIDATED' as const,
        utr: q.toUpperCase(),
        bankRecords: bankHits.map(dbBankToRecord),
        gatewaySettlements: gwByUtr.map(dbGatewayToRecord),
        matchedCount: matchedByUtr.length,
        matchedOrderIds: matchedByUtr.slice(0, 50).map((m) => m.orderId),
        exceptions: excByUtr.map((r) => hydrateExceptionRow(r, [])),
      };
    }

    // 2. Otherwise inspect by Order ID
    const [excRow] = await db
      .select()
      .from(reconExceptions)
      .where(
        and(
          eq(reconExceptions.batchId, params.batchId),
          ilike(reconExceptions.orderId, q),
        ),
      )
      .limit(1);

    if (excRow) {
      const cmts = await db
        .select()
        .from(exceptionComments)
        .where(eq(exceptionComments.exceptionId, excRow.id))
        .orderBy(exceptionComments.createdAt);
      return {
        kind: 'EXCEPTION' as const,
        exception: hydrateExceptionRow(excRow, cmts),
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
        matched: {
          order_id: matchedRow.orderId,
          merchant_txn_id: matchedRow.merchantTxnId,
          settlement_id: matchedRow.settlementId,
          utr_number: matchedRow.utrNumber,
          gateway: matchedRow.gateway as GatewayProvider,
          payment_rail: matchedRow.paymentRail as PaymentRail,
          card_network: matchedRow.cardNetwork as CardNetwork,
          applied_mdr_bps: matchedRow.appliedMdrBps,
          gross_amount_paise: matchedRow.grossAmountPaise,
          refund_amount_paise: matchedRow.refundAmountPaise,
          expected_mdr_paise: matchedRow.expectedMdrPaise,
          expected_gst_paise: matchedRow.expectedGstPaise,
          actual_mdr_paise: matchedRow.actualMdrPaise,
          actual_gst_paise: matchedRow.actualGstPaise,
          expected_net_paise: matchedRow.expectedNetPaise,
          actual_net_settled_paise: matchedRow.actualNetSettledPaise,
          variance_paise: matchedRow.variancePaise,
          bank_txn_id: matchedRow.bankTxnId,
          bank_value_date: matchedRow.bankValueDate,
          bank_utr_credit_paise: matchedRow.bankUtrCreditPaise,
          three_way_verified: matchedRow.threeWayVerified,
          txn_timestamp: matchedRow.txnTimestamp,
          settlement_date: matchedRow.settlementDate,
        } satisfies MatchedLedgerItem,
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

// --- Pure Maker-Checker Governance Guard (Audit Item #15) ---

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

/**
 * Pure, unit-testable Maker-Checker governance guard closing all 3 bypasses (Audit Item #15):
 * 1. Cannot directly overwrite an exception in 'Pending Approval'
 * 2. Cannot directly set 'Written Off'
 * 3. Cannot directly set 'Resolved' on P0 or exposure >= threshold without either verified Bank UTR proof OR Checker approval
 */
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
        reason: `High-value/P0 resolution (${input.slaSeverity}, ${formatINR(input.exposurePaise)}) requires either verified Bank UTR proof (--bank-utr <UTR> confirmed in bank_statements) or Finance Manager/Admin Checker approval.`,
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
      if (params.linkedBankUtr && params.linkedBankUtr.trim()) {
        const utrClean = params.linkedBankUtr.trim().toUpperCase();
        const bankMatch = await tx
          .select()
          .from(bankStatements)
          .where(ilike(bankStatements.utrNumber, utrClean))
          .limit(1);
        if (bankMatch.length === 0 || bankMatch[0].creditPaise <= 0) {
          return {
            error: `Bank UTR proof verification failed: ${utrClean} was not found with a positive credit in bank_statements.`,
            code: 400 as const,
          };
        }
        verifiedUtr = bankMatch[0].utrNumber;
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
        // Queue a HIGH_VALUE_RESOLUTION approval request in writeoff_approvals
        const [approval] = await tx
          .insert(writeoffApprovals)
          .values({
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

        await tx
          .update(reconExceptions)
          .set({
            workflowStatus: 'Pending Approval',
            updatedBy: params.actor.email,
            updatedAt: new Date(),
          })
          .where(eq(reconExceptions.id, exc.id));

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
          message: `High-value/P0 resolution queued as Maker-Checker approval #${approval.id} (pass --bank-utr <UTR> for verified bank proof, or ask a Finance Manager/Admin Checker to approve).`,
        };
      }

      const [updated] = await tx
        .update(reconExceptions)
        .set({
          workflowStatus: params.status,
          linkedBankUtr: verifiedUtr ?? exc.linkedBankUtr,
          resolutionNote: params.note?.trim() || exc.resolutionNote,
          updatedBy: params.actor.email,
          updatedAt: new Date(),
        })
        .where(eq(reconExceptions.id, params.exceptionId))
        .returning();

      await recomputeAndPersistBatchSummary(exc.batchId, tx);

      await appendAuditLog(
        {
          batchId: exc.batchId,
          actor: params.actor,
          action: 'STATUS_CHANGED',
          target: exc.orderId,
          details: `${exc.workflowStatus} -> ${params.status}${verifiedUtr ? ` [Verified Bank UTR: ${verifiedUtr}]` : ''}${params.note ? ` | note: ${params.note}` : ''}`,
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
        .returning({ id: reconExceptions.id, orderId: reconExceptions.orderId });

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
    await db
      .update(reconExceptions)
      .set({ assignedTo: normalized, updatedBy: params.actor.email, updatedAt: new Date() })
      .where(eq(reconExceptions.id, exc.id));

    await appendAuditLog({
      batchId: exc.batchId,
      actor: params.actor,
      action: 'EXCEPTION_ASSIGNED',
      target: exc.orderId,
      details: `Assigned ${exc.orderId} to ${normalized}`,
      ipAddress: params.meta?.ipAddress,
      userAgent: params.meta?.userAgent,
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

    await db
      .update(reconExceptions)
      .set({
        triageJson: triage,
        updatedBy: actor.email,
        updatedAt: new Date(),
      })
      .where(eq(reconExceptions.id, exceptionId));

    await appendAuditLog({
      batchId: exc.batchId,
      actor,
      action: 'AI_TRIAGE_SAVED',
      target: exc.orderId,
      details: `Severity=${triage.severity} Owner=${triage.owner_team} SLA=${triage.sla_hours}h`,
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

      // Bypass #3 closure (Audit Item #15): reject write-off if already Resolved, Written Off, or Pending Approval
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
        await tx
          .update(reconExceptions)
          .set({
            workflowStatus: 'Written Off',
            resolutionNote: params.note.trim(),
            updatedBy: params.actor.email,
            updatedAt: new Date(),
          })
          .where(eq(reconExceptions.id, exc.id));

        await recomputeAndPersistBatchSummary(exc.batchId, tx);

        await appendAuditLog(
          {
            batchId: exc.batchId,
            actor: params.actor,
            action: 'WRITEOFF_EXECUTED',
            target: exc.orderId,
            details: `Auto-approved below threshold (${formatINR(exc.exposurePaise)} < ${formatINR(policy.writeoffThresholdPaise)}). Note: ${params.note.trim()}`,
            ipAddress: params.meta?.ipAddress,
            userAgent: params.meta?.userAgent,
          },
          tx,
        );

        return {
          code: 200 as const,
          mode: 'DIRECT' as const,
          message: `Order ${exc.orderId} written off (${formatINR(exc.exposurePaise)} below maker-checker threshold ${formatINR(policy.writeoffThresholdPaise)}).`,
        };
      }

      const existingPending = await tx
        .select()
        .from(writeoffApprovals)
        .where(
          and(
            eq(writeoffApprovals.exceptionId, exc.id),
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

      await tx
        .update(reconExceptions)
        .set({
          workflowStatus: 'Pending Approval',
          updatedBy: params.actor.email,
          updatedAt: new Date(),
        })
        .where(eq(reconExceptions.id, exc.id));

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

      const approvedTarget: WorkflowStatus =
        reqRow.requestType === 'HIGH_VALUE_RESOLUTION' ? 'Resolved' : 'Written Off';
      const nextStatus: WorkflowStatus =
        params.decision === 'Approved' ? approvedTarget : 'Investigating';

      await tx
        .update(reconExceptions)
        .set({
          workflowStatus: nextStatus,
          resolutionNote:
            params.decision === 'Approved'
              ? `[Approved #${reqRow.id}] ${reqRow.requestNote} | Checker: ${params.reviewNote}`
              : `[Rejected #${reqRow.id}] ${params.reviewNote}`,
          updatedBy: params.actor.email,
          updatedAt: new Date(),
        })
        .where(eq(reconExceptions.id, reqRow.exceptionId));

      await recomputeAndPersistBatchSummary(reqRow.batchId, tx);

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

// --- Chargeback Representment Lifecycle (Audit Item #23) ---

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

    const [updated] = await db
      .update(chargebackCases)
      .set({
        caseStatus: params.caseStatus ?? existing.caseStatus,
        evidenceRef: params.evidenceRef ?? existing.evidenceRef,
        arn: params.arn ?? existing.arn,
        reasonCode: params.reasonCode ?? existing.reasonCode,
        assignedTo: params.assignedTo ?? existing.assignedTo,
        notes: params.notes ? `${existing.notes} | ${params.notes}`.trim() : existing.notes,
        updatedAt: new Date(),
      })
      .where(eq(chargebackCases.id, existing.id))
      .returning();

    await appendAuditLog({
      actor: params.actor,
      action: 'CHARGEBACK_UPDATED',
      target: updated.caseCode,
      details: `status=${updated.caseStatus} evidence=${updated.evidenceRef ?? 'none'} arn=${updated.arn}`,
    });

    return mapChargeback(updated);
  } catch (error) {
    wrapDbError('updateChargebackCaseDb', error);
  }
}

// --- Audit Logs (Paginated) ---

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
        ip_address: r.ipAddress,
        user_agent: r.userAgent,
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
