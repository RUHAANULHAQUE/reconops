import { and, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  auditLogs,
  exceptionComments,
  gatewayMappings,
  mdrRules,
  policySettings,
  reconBatches,
  reconExceptions,
  users,
  writeoffApprovals,
} from './schema.ts';
import type { DbUserRecord, UserRole } from '../middleware/auth.ts';
import type {
  BankStatementRecord,
  CardNetwork,
  ColumnMappingProfile,
  ExceptionItem,
  GatewayProvider,
  GatewaySettlementRecord,
  GeminiTriageResult,
  MdrRuleTier,
  MerchantOrderRecord,
  PaymentRail,
  PolicySettings,
  ReconResult,
  WorkflowStatus,
} from '../types/recon.ts';
import {
  DEFAULT_MDR_RULES,
  DEFAULT_POLICY_SETTINGS,
} from '../engine/reconEngine.ts';
import { formatINR } from '../utils/formatters.ts';

function wrapDbError(context: string, error: unknown): never {
  console.error(`[DB] ${context}:`, error);
  throw new Error('Database operation failed. Please retry in a moment.', { cause: error });
}

export async function appendAuditLog(params: {
  batchId?: number | null;
  actor: Pick<DbUserRecord, 'uid' | 'email' | 'role'>;
  action: string;
  target: string;
  details: string;
}) {
  try {
    await db.insert(auditLogs).values({
      batchId: params.batchId ?? null,
      actorUid: params.actor.uid,
      actorEmail: params.actor.email,
      actorRole: params.actor.role,
      action: params.action,
      target: params.target,
      details: params.details,
    });
  } catch (error) {
    wrapDbError('appendAuditLog', error);
  }
}

export async function ensureDefaultsSeeded(): Promise<void> {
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
          updatedBy: 'system',
        })
        .onConflictDoNothing();
    }

    const existingRules = await db.select().from(mdrRules).limit(1);
    if (existingRules.length === 0) {
      await db.insert(mdrRules).values(
        DEFAULT_MDR_RULES.map((r) => ({
          rail: r.rail,
          cardNetwork: r.cardNetwork,
          minAmountPaise: r.minAmountPaise,
          maxAmountPaise: r.maxAmountPaise,
          mdrBps: r.mdrBps,
          effectiveFrom: r.effectiveFrom,
          effectiveTo: r.effectiveTo,
          isActive: r.isActive,
          createdBy: 'system',
        })),
      );
    }
  } catch (error) {
    wrapDbError('ensureDefaultsSeeded', error);
  }
}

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
          }
        : DEFAULT_POLICY_SETTINGS,
      rules: ruleRows.map((r) => ({
        id: r.id,
        rail: r.rail as PaymentRail,
        cardNetwork: r.cardNetwork as CardNetwork,
        minAmountPaise: r.minAmountPaise,
        maxAmountPaise: r.maxAmountPaise,
        mdrBps: r.mdrBps,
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
): Promise<PolicySettings> {
  await ensureDefaultsSeeded();
  try {
    const [current] = await db
      .select()
      .from(policySettings)
      .where(eq(policySettings.key, 'default'))
      .limit(1);

    const next: PolicySettings = {
      gstRateBps: patch.gstRateBps ?? current?.gstRateBps ?? 1800,
      tolerancePaise: patch.tolerancePaise ?? current?.tolerancePaise ?? 5,
      slaCutoffHours: patch.slaCutoffHours ?? current?.slaCutoffHours ?? 24,
      writeoffThresholdPaise:
        patch.writeoffThresholdPaise ?? current?.writeoffThresholdPaise ?? 500000,
    };

    await db
      .update(policySettings)
      .set({
        ...next,
        updatedBy: actor.email,
        updatedAt: new Date(),
      })
      .where(eq(policySettings.key, 'default'));

    await appendAuditLog({
      actor,
      action: 'POLICY_UPDATED',
      target: 'policy_settings/default',
      details: `GST=${(next.gstRateBps / 100).toFixed(2)}% TOL=${formatINR(next.tolerancePaise)} SLA=${next.slaCutoffHours}h WRITEOFF_LIMIT=${formatINR(next.writeoffThresholdPaise)}`,
    });

    return next;
  } catch (error) {
    wrapDbError('updatePolicySettingsDb', error);
  }
}

export async function upsertMdrRuleDb(
  rule: Omit<MdrRuleTier, 'id'>,
  actor: DbUserRecord,
): Promise<MdrRuleTier> {
  try {
    const [inserted] = await db
      .insert(mdrRules)
      .values({
        rail: rule.rail,
        cardNetwork: rule.cardNetwork,
        minAmountPaise: rule.minAmountPaise,
        maxAmountPaise: rule.maxAmountPaise,
        mdrBps: rule.mdrBps,
        effectiveFrom: rule.effectiveFrom,
        effectiveTo: rule.effectiveTo,
        isActive: rule.isActive,
        createdBy: actor.email,
      })
      .returning();

    await appendAuditLog({
      actor,
      action: 'MDR_RULE_ADDED',
      target: `${rule.rail}/${rule.cardNetwork}`,
      details: `rate=${(rule.mdrBps / 100).toFixed(2)}% min=${formatINR(rule.minAmountPaise)} max=${rule.maxAmountPaise !== null ? formatINR(rule.maxAmountPaise) : 'UNBOUNDED'} from=${rule.effectiveFrom}`,
    });

    return {
      id: inserted.id,
      rail: inserted.rail as PaymentRail,
      cardNetwork: inserted.cardNetwork as CardNetwork,
      minAmountPaise: inserted.minAmountPaise,
      maxAmountPaise: inserted.maxAmountPaise,
      mdrBps: inserted.mdrBps,
      effectiveFrom: inserted.effectiveFrom,
      effectiveTo: inserted.effectiveTo,
      isActive: inserted.isActive,
    };
  } catch (error) {
    wrapDbError('upsertMdrRuleDb', error);
  }
}

export async function deleteMdrRuleDb(id: number, actor: DbUserRecord): Promise<boolean> {
  try {
    const deleted = await db.delete(mdrRules).where(eq(mdrRules.id, id)).returning();
    if (deleted.length > 0) {
      await appendAuditLog({
        actor,
        action: 'MDR_RULE_DELETED',
        target: `mdr_rule#${id}`,
        details: `Deleted rule ${deleted[0].rail}/${deleted[0].cardNetwork} (${(deleted[0].mdrBps / 100).toFixed(2)}%)`,
      });
      return true;
    }
    return false;
  } catch (error) {
    wrapDbError('deleteMdrRuleDb', error);
  }
}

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

export async function saveBatchAndExceptionsDb(params: {
  batchCode: string;
  label: string;
  cutoffIso: string;
  merchantRows: MerchantOrderRecord[];
  gatewayRows: GatewaySettlementRecord[];
  bankRows: BankStatementRecord[];
  result: ReconResult;
  actor: DbUserRecord;
}) {
  try {
    const uniqueCode = `${params.batchCode}-${Date.now().toString(36).slice(-4).toUpperCase()}`;

    const [batch] = await db
      .insert(reconBatches)
      .values({
        batchCode: uniqueCode,
        label: params.label,
        cutoffIso: params.cutoffIso,
        merchantRowsJson: params.merchantRows,
        gatewayRowsJson: params.gatewayRows,
        bankRowsJson: params.bankRows,
        adjustmentsJson: params.result.adjustments,
        matchedJson: params.result.matched,
        summaryJson: params.result.summary,
        matchedCount: params.result.matched.length,
        exceptionCount: params.result.exceptions.length,
        createdByUid: params.actor.uid,
        createdByEmail: params.actor.email,
      })
      .returning();

    const insertedExceptions: ExceptionItem[] = [];
    if (params.result.exceptions.length > 0) {
      const dbExcRows = await db
        .insert(reconExceptions)
        .values(
          params.result.exceptions.map((e) => ({
            exceptionKey: e.id,
            batchId: batch.id,
            orderId: e.order_id,
            utrNumbers: e.utr_numbers.join(','),
            gateway: e.gateway,
            rail: e.payment_rail,
            cardNetwork: e.card_network,
            exceptionType: e.exception_type,
            variancePaise: e.financial_variance_paise,
            exposurePaise: e.exposure_paise,
            pendingTimingPaise: e.pending_timing_paise,
            workflowStatus: e.workflow_status,
            slaSeverity: e.sla_severity,
            slaHours: e.sla_hours,
            slaDeadlineAt: new Date(e.sla_deadline_at),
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
          triage: (row.triageJson as GeminiTriageResult | null) ?? null,
          resolution_note: row.resolutionNote,
          comments: [],
          updated_at: row.updatedAt.toISOString(),
        });
      }
    }

    await appendAuditLog({
      batchId: batch.id,
      actor: params.actor,
      action: 'BATCH_RECONCILED',
      target: uniqueCode,
      details: `3-Way recon persisted: ${params.merchantRows.length} merchant, ${params.gatewayRows.length} gateway, ${params.bankRows.length} bank rows -> ${params.result.matched.length} matched, ${insertedExceptions.length} exceptions`,
    });

    return {
      batchId: batch.id,
      batchCode: batch.batchCode,
      label: batch.label,
      cutoffIso: batch.cutoffIso,
      createdAt: batch.createdAt.toISOString(),
      merchantRows: params.merchantRows,
      gatewayRows: params.gatewayRows,
      bankRows: params.bankRows,
      result: {
        ...params.result,
        exceptions: insertedExceptions,
      },
    };
  } catch (error) {
    wrapDbError('saveBatchAndExceptionsDb', error);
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
        createdByEmail: reconBatches.createdByEmail,
        createdAt: reconBatches.createdAt,
      })
      .from(reconBatches)
      .orderBy(desc(reconBatches.createdAt))
      .limit(25);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  } catch (error) {
    wrapDbError('listBatchesDb', error);
  }
}

async function hydrateBatch(batch: typeof reconBatches.$inferSelect) {
  const excRows = await db
    .select()
    .from(reconExceptions)
    .where(eq(reconExceptions.batchId, batch.id))
    .orderBy(reconExceptions.id);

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

  const exceptions: ExceptionItem[] = excRows.map((row) => {
    const base = row.diffJson as ExceptionItem;
    const cmts = (commentsByExcId.get(row.id) ?? []).map((c) => ({
      id: c.id,
      order_id: c.orderId,
      author_email: c.authorEmail,
      author_role: c.authorRole as UserRole,
      body: c.body,
      created_at: c.createdAt.toISOString(),
    }));
    return {
      ...base,
      db_id: row.id,
      workflow_status: row.workflowStatus as WorkflowStatus,
      sla_deadline_at: row.slaDeadlineAt.toISOString(),
      triage: (row.triageJson as GeminiTriageResult | null) ?? null,
      resolution_note: row.resolutionNote,
      comments: cmts,
      updated_at: row.updatedAt.toISOString(),
    };
  });

  const summary = batch.summaryJson as ReconResult['summary'];
  const openCount = exceptions.filter(
    (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
  ).length;

  return {
    batchId: batch.id,
    batchCode: batch.batchCode,
    label: batch.label,
    cutoffIso: batch.cutoffIso,
    createdAt: batch.createdAt.toISOString(),
    merchantRows: batch.merchantRowsJson as MerchantOrderRecord[],
    gatewayRows: batch.gatewayRowsJson as GatewaySettlementRecord[],
    bankRows: batch.bankRowsJson as BankStatementRecord[],
    result: {
      matched: batch.matchedJson as ReconResult['matched'],
      adjustments: batch.adjustmentsJson as ReconResult['adjustments'],
      exceptions,
      cutoffIso: batch.cutoffIso,
      summary: {
        ...summary,
        openExceptionsCount: openCount,
      },
    } satisfies ReconResult,
  };
}

export async function getLatestBatchDb() {
  try {
    const [latest] = await db
      .select()
      .from(reconBatches)
      .orderBy(desc(reconBatches.createdAt))
      .limit(1);
    if (!latest) return null;
    return await hydrateBatch(latest);
  } catch (error) {
    wrapDbError('getLatestBatchDb', error);
  }
}

export async function getBatchByCodeDb(batchCode: string) {
  try {
    const [found] = await db
      .select()
      .from(reconBatches)
      .where(eq(reconBatches.batchCode, batchCode))
      .limit(1);
    if (!found) return null;
    return await hydrateBatch(found);
  } catch (error) {
    wrapDbError('getBatchByCodeDb', error);
  }
}

export async function updateExceptionStatusDb(params: {
  exceptionId: number;
  status: WorkflowStatus;
  note?: string;
  actor: DbUserRecord;
}) {
  try {
    const [exc] = await db
      .select()
      .from(reconExceptions)
      .where(eq(reconExceptions.id, params.exceptionId))
      .limit(1);
    if (!exc) return { error: 'Exception not found.', code: 404 as const };

    if (params.status === 'Written Off') {
      return {
        error:
          'Direct write-off is disabled. Use `writeoff request <order_id> --note "..."` to route through maker-checker governance.',
        code: 400 as const,
      };
    }

    if (params.status === 'Resolved' && (!params.note || params.note.trim().length < 4)) {
      return {
        error: 'A resolution note (--note "...") of at least 4 characters is mandatory when resolving.',
        code: 400 as const,
      };
    }

    const [updated] = await db
      .update(reconExceptions)
      .set({
        workflowStatus: params.status,
        resolutionNote: params.note?.trim() || exc.resolutionNote,
        updatedBy: params.actor.email,
        updatedAt: new Date(),
      })
      .where(eq(reconExceptions.id, params.exceptionId))
      .returning();

    await appendAuditLog({
      batchId: exc.batchId,
      actor: params.actor,
      action: 'STATUS_CHANGED',
      target: exc.orderId,
      details: `${exc.workflowStatus} -> ${params.status}${params.note ? ` | note: ${params.note}` : ''}`,
    });

    return { updated, code: 200 as const };
  } catch (error) {
    wrapDbError('updateExceptionStatusDb', error);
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
}) {
  const { policy } = await getPolicyAndRules();
  try {
    const [exc] = await db
      .select()
      .from(reconExceptions)
      .where(eq(reconExceptions.id, params.exceptionId))
      .limit(1);
    if (!exc) return { error: 'Exception not found.', code: 404 as const };

    if (!params.note || params.note.trim().length < 5) {
      return {
        error: 'Mandatory write-off justification (--note "...") of at least 5 characters is required.',
        code: 400 as const,
      };
    }

    const needsChecker = exc.exposurePaise >= policy.writeoffThresholdPaise;

    if (!needsChecker && (params.actor.role === 'finance_manager' || params.actor.role === 'admin')) {
      await db
        .update(reconExceptions)
        .set({
          workflowStatus: 'Written Off',
          resolutionNote: params.note.trim(),
          updatedBy: params.actor.email,
          updatedAt: new Date(),
        })
        .where(eq(reconExceptions.id, exc.id));

      await appendAuditLog({
        batchId: exc.batchId,
        actor: params.actor,
        action: 'WRITEOFF_EXECUTED',
        target: exc.orderId,
        details: `Auto-approved below threshold (${formatINR(exc.exposurePaise)} < ${formatINR(policy.writeoffThresholdPaise)}). Note: ${params.note.trim()}`,
      });

      return {
        code: 200 as const,
        mode: 'DIRECT' as const,
        message: `Order ${exc.orderId} written off (${formatINR(exc.exposurePaise)} below maker-checker threshold ${formatINR(policy.writeoffThresholdPaise)}).`,
      };
    }

    // Check for duplicate pending request
    const existingPending = await db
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

    const [approval] = await db
      .insert(writeoffApprovals)
      .values({
        exceptionId: exc.id,
        batchId: exc.batchId,
        orderId: exc.orderId,
        exposurePaise: exc.exposurePaise,
        requestedByUid: params.actor.uid,
        requestedByEmail: params.actor.email,
        requestNote: params.note.trim(),
        status: 'Pending',
      })
      .returning();

    await db
      .update(reconExceptions)
      .set({
        workflowStatus: 'Pending Approval',
        updatedBy: params.actor.email,
        updatedAt: new Date(),
      })
      .where(eq(reconExceptions.id, exc.id));

    await appendAuditLog({
      batchId: exc.batchId,
      actor: params.actor,
      action: 'WRITEOFF_REQUESTED',
      target: exc.orderId,
      details: `Maker-Checker approval #${approval.id} queued for ${formatINR(exc.exposurePaise)} (threshold ${formatINR(policy.writeoffThresholdPaise)}). Reason: ${params.note.trim()}`,
    });

    return {
      code: 201 as const,
      mode: 'PENDING_APPROVAL' as const,
      approvalId: approval.id,
      message: `Maker-Checker approval #${approval.id} created for ${exc.orderId} (${formatINR(exc.exposurePaise)}). Awaiting Finance Manager/Admin approval.`,
    };
  } catch (error) {
    wrapDbError('requestWriteoffDb', error);
  }
}

export async function listWriteoffApprovalsDb() {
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
}) {
  try {
    const [reqRow] = await db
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

    // Strict Maker-Checker separation: Checker UID must differ from Maker UID unless Admin explicitly invokes --break-glass
    if (reqRow.requestedByUid === params.actor.uid) {
      if (!(params.actor.role === 'admin' && params.breakGlass)) {
        return {
          error:
            'Maker-Checker violation: You cannot approve or reject your own write-off request. Another Finance Manager/Admin must review it (or Admin may pass --break-glass in single-operator audit mode).',
          code: 403 as const,
        };
      }
    }

    const [updatedReq] = await db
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

    const nextStatus: WorkflowStatus =
      params.decision === 'Approved' ? 'Written Off' : 'Investigating';

    await db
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

    const breakGlassTag =
      reqRow.requestedByUid === params.actor.uid && params.breakGlass
        ? ' [ADMIN BREAK-GLASS OVERRIDE]'
        : '';

    await appendAuditLog({
      batchId: reqRow.batchId,
      actor: params.actor,
      action: params.decision === 'Approved' ? 'WRITEOFF_APPROVED' : 'WRITEOFF_REJECTED',
      target: reqRow.orderId,
      details: `Approval #${reqRow.id} ${params.decision} for ${formatINR(reqRow.exposurePaise)}${breakGlassTag}. Note: ${params.reviewNote}`,
    });

    return { code: 200 as const, approval: updatedReq, nextStatus };
  } catch (error) {
    wrapDbError('reviewWriteoffApprovalDb', error);
  }
}

export async function listAuditLogsDb(limit = 40, actorFilter?: string) {
  try {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const rows = actorFilter
      ? await db
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.actorEmail, actorFilter.toLowerCase()))
          .orderBy(desc(auditLogs.createdAt))
          .limit(safeLimit)
      : await db
          .select()
          .from(auditLogs)
          .orderBy(desc(auditLogs.createdAt))
          .limit(safeLimit);

    return rows.map((r) => ({
      id: r.id,
      batch_id: r.batchId,
      actor_email: r.actorEmail,
      actor_role: r.actorRole,
      action: r.action,
      target: r.target,
      details: r.details,
      created_at: r.createdAt.toISOString(),
    }));
  } catch (error) {
    wrapDbError('listAuditLogsDb', error);
  }
}
