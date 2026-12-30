import { authFetch } from '../lib/firebase.ts';
import {
  buildDemoThreeWayDataset,
  generateGatewayNativeCsv,
  generateRealisticHdfcBankCsv,
  generateSampleMt940,
} from '../engine/demoDataset.ts';
import {
  EXCEPTION_LABELS,
  recomputeSummaryForExceptions,
  runThreeWayReconciliation,
} from '../engine/reconEngine.ts';
import {
  buildDeterministicLocalTriage,
  requestAiTriage,
  requestAiTriageByTarget,
  requestBatchAiTriage,
} from '../services/triageService.ts';
import type {
  CardNetwork,
  ChargebackCaseItem,
  ErpConfig,
  ErpPostingMode,
  ExceptionItem,
  FeeBearer,
  FeeMode,
  GatewayProvider,
  MatchedLedgerItem,
  PaymentRail,
  WorkflowStatus,
} from '../types/recon.ts';
import { evaluateSlaRemaining, formatAsciiTable } from '../utils/asciiTable.ts';
import {
  BUILTIN_GATEWAY_MAPS,
  normalizeCardNetwork,
  normalizeGateway,
  normalizePaymentRail,
  parseGatewayCsv,
} from '../utils/csvParser.ts';
import {
  buildAuditCsv,
  buildDisputeEmailEml,
  buildJiraPayloadJson,
  buildNetSuiteCsv,
  buildReconReportExport,
  buildSlackBlockKitJson,
  buildTallyXml,
  buildZohoBooksCsv,
  detectGstTaxRegime,
} from '../utils/erpExporters.ts';
import {
  formatINR,
  formatPaiseRaw,
  formatSignedINR,
  formatTimestampIST,
  rupeesToPaise,
} from '../utils/formatters.ts';
import { parseCommandLine } from './commandParser.ts';
import type { TerminalActions, TerminalTone } from './types.ts';

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function flagBool(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true;
}

function csvEscapeCell(val: string | number | null | undefined): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function appendLocalAudit(
  actions: TerminalActions,
  action: string,
  target: string,
  details: string,
) {
  actions.setState((prev) => ({
    ...prev,
    localAudit: [
      {
        id: prev.localAudit.length + 1,
        batch_id: prev.batchId,
        actor_email: prev.user?.email ?? 'local-sandbox@tty1',
        actor_role: prev.user?.role ?? 'analyst',
        action,
        target,
        details,
        created_at: new Date().toISOString(),
      },
      ...prev.localAudit,
    ],
  }));
}

function findExceptionByQuery(exceptions: ExceptionItem[], query: string): ExceptionItem | undefined {
  const q = query.trim().toLowerCase();
  return exceptions.find(
    (e) =>
      e.order_id.toLowerCase() === q ||
      e.id.toLowerCase() === q ||
      e.utr_numbers.some((u) => u.toLowerCase() === q),
  );
}

export function deriveChargebacksFromAdjustments(
  adjustments: NonNullable<ReturnType<TerminalActions['getState']>['recon']>['adjustments'],
  existing: ChargebackCaseItem[],
): ChargebackCaseItem[] {
  const byCode = new Map<string, ChargebackCaseItem>();
  for (const c of existing) byCode.set(c.case_code, c);
  let seq = existing.length + 1;
  for (const adj of adjustments) {
    if (adj.adjustment_type !== 'CHARGEBACK_DEBIT') continue;
    const code = `CB-${adj.order_id}`;
    if (byCode.has(code)) continue;
    const deadline = new Date(new Date(adj.settlement_date).getTime() + 7 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);
    byCode.set(code, {
      id: seq++,
      case_code: code,
      order_id: adj.order_id,
      settlement_id: adj.settlement_id,
      utr_number: adj.utr_number,
      gateway: adj.gateway,
      arn: `ARN${adj.settlement_id.replace(/[^A-Z0-9]/gi, '').slice(-10).toUpperCase()}`,
      dispute_id: `DSP-${adj.settlement_id}`,
      reason_code: '10.4 - Fraud / Goods Not Received',
      amount_paise: Math.abs(adj.amount_paise),
      representment_deadline: deadline,
      evidence_ref: null,
      case_status: 'OPEN',
      assigned_to: null,
      notes: adj.notes,
      updated_at: new Date().toISOString(),
    });
  }
  return Array.from(byCode.values());
}

export async function refreshCloudState(actions: TerminalActions): Promise<void> {
  try {
    const [rulesRes, mapRes, batchRes, appRes, erpRes, cbRes, jobsRes] = await Promise.all([
      authFetch('/api/rules'),
      authFetch('/api/mappings'),
      authFetch('/api/batches/latest'),
      authFetch('/api/approvals'),
      authFetch('/api/config/erp'),
      authFetch('/api/chargebacks'),
      authFetch('/api/jobs?limit=15'),
    ]);

    const rulesData = rulesRes.ok ? await rulesRes.json() : null;
    const mapData = mapRes.ok ? await mapRes.json() : null;
    const batchData = batchRes.ok ? await batchRes.json() : null;
    const appData = appRes.ok ? await appRes.json() : null;
    const erpData = erpRes.ok ? await erpRes.json() : null;
    const cbData = cbRes.ok ? await cbRes.json() : null;
    const jobsData = jobsRes.ok ? await jobsRes.json() : null;

    actions.setState((prev) => {
      const next = { ...prev };
      if (rulesData?.policy) next.policy = rulesData.policy;
      if (Array.isArray(rulesData?.rules)) next.rules = rulesData.rules;
      if (Array.isArray(mapData?.mappings)) next.mappings = mapData.mappings;
      if (Array.isArray(appData?.approvals)) next.approvals = appData.approvals;
      if (erpData?.config) next.erpConfig = erpData.config;
      if (Array.isArray(cbData?.cases)) next.chargebacks = cbData.cases;
      if (Array.isArray(jobsData?.jobs)) next.jobs = jobsData.jobs;
      if (batchData?.poolCounts) next.stagedCounts = batchData.poolCounts;
      if (batchData?.batch) {
        next.batchId = batchData.batch.batchId;
        next.batchCode = batchData.batch.batchCode;
        next.batchLabel = batchData.batch.label;
        next.cutoffIso = batchData.batch.cutoffIso;
        next.rulesStale = Boolean(batchData.batch.rulesStale);
        next.recon = batchData.batch.result;
      }
      return next;
    });
  } catch (err) {
    actions.print(
      `[WARN] Could not sync Cloud SQL state: ${err instanceof Error ? err.message : String(err)}`,
      'warn',
    );
  }
}

export async function persistAndReconcile(
  actions: TerminalActions,
  overrides?: {
    batchCode?: string;
    label?: string;
    cutoffIso?: string;
    reconcileFullPool?: boolean;
    merchantRows?: ReturnType<TerminalActions['getState']>['merchantRows'];
    gatewayRows?: ReturnType<TerminalActions['getState']>['gatewayRows'];
    bankRows?: ReturnType<TerminalActions['getState']>['bankRows'];
  },
): Promise<void> {
  const st = actions.getState();
  const batchCode = overrides?.batchCode ?? st.batchCode ?? 'BATCH-2612-3WAY';
  const label = overrides?.label ?? st.batchLabel ?? 'Rolling T+N 3-Way Reconciliation';
  const cutoffIso = overrides?.cutoffIso ?? st.cutoffIso;
  // Audit #1: Default to incremental active clearing pool (reconcileFullPool = false)
  const reconcileFullPool = overrides?.reconcileFullPool ?? false;

  if (st.user) {
    actions.print(
      `Running ${reconcileFullPool ? 'FULL-POOL' : 'INCREMENTAL'} rolling T+N 3-way reconciliation over Cloud SQL clearing pool...`,
      'muted',
    );
    const res = await authFetch('/api/recon/run', {
      method: 'POST',
      body: JSON.stringify({ batchCode, label, cutoffIso, reconcileFullPool }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Reconciliation API failed (HTTP ${res.status})`);
    }
    const b = data.batch;
    actions.setState((prev) => ({
      ...prev,
      batchId: b.batchId,
      batchCode: b.batchCode,
      batchLabel: b.label,
      cutoffIso: b.cutoffIso,
      rulesStale: false,
      stagedCounts: data.poolCounts ?? prev.stagedCounts,
      recon: b.result,
    }));
    actions.print(
      `[OK] Persisted ${reconcileFullPool ? 'full-pool' : 'incremental'} rolling batch ${b.batchCode} (${b.result.summary.matchedCount} 3-way matched, ${b.result.summary.totalExceptionsCount} exceptions, ${b.result.adjustments.length} adjustments, ${b.result.summary.autoClosedCarryForwardCount} prior T+N carry-forwards auto-closed).`,
      'bright',
    );
    return;
  }

  // Unauthenticated local sandbox mode
  const merchantRows = overrides?.merchantRows ?? st.merchantRows;
  const gatewayRows = overrides?.gatewayRows ?? st.gatewayRows;
  const bankRows = overrides?.bankRows ?? st.bankRows;
  const recon = runThreeWayReconciliation(
    merchantRows,
    gatewayRows,
    bankRows,
    st.rules,
    st.policy,
    cutoffIso,
  );
  actions.setState((prev) => ({
    ...prev,
    batchCode,
    batchLabel: label,
    cutoffIso,
    rulesStale: false,
    merchantRows,
    gatewayRows,
    bankRows,
    stagedCounts: {
      merchantOrders: merchantRows.length,
      gatewaySettlements: gatewayRows.length,
      bankStatements: bankRows.length,
      unsettledOrders: recon.orderClearingUpdates.filter((u) => u.clearingStatus === 'CAPTURED_UNSETTLED').length,
      pendingBankSettlements: recon.summary.rollingPendingBankCount,
    },
    recon,
    chargebacks: deriveChargebacksFromAdjustments(recon.adjustments, prev.chargebacks),
  }));
  appendLocalAudit(
    actions,
    'BATCH_RECONCILED',
    batchCode,
    `3-Way local recon: ${recon.matched.length} matched, ${recon.exceptions.length} exceptions`,
  );
  actions.print(
    `[OK] Reconciled ${batchCode} in local sandbox (${recon.matched.length} 3-way matched, ${recon.exceptions.length} exceptions, ${recon.summary.rollingPendingBankCount} in T+N bank grace window). Run \`login\` for Cloud SQL.`,
    'bright',
  );
}

function renderHelp(actions: TerminalActions, topic?: string) {
  if (topic === 'export') {
    actions.print(
      [
        'EXPORT & BALANCED DOUBLE-ENTRY ERP COMMANDS (Per-Gateway GSTR-2B ITC + Auto IGST/CGST+SGST)',
        '  export tally [--dry-run] [--repost] [--stdout]    Tally Prime XML (stamps erp_posted_at unless --dry-run)',
        '  export zoho [--dry-run] [--repost] [--stdout]     Zoho Books Manual Journal CSV (per-gateway + per-bank)',
        '  export netsuite [--dry-run] [--repost] [--stdout] NetSuite Journal Entry CSV (per-gateway + per-bank)',
        '  export jira <order_id> [--stdout]                 Jira REST v3 issue JSON payload',
        '  export slack <order_id> [--stdout]                Slack Block Kit JSON payload',
        '  export email <order_id> [--stdout]                RFC-5322 gateway dispute .eml draft',
        '  export recon --format csv|json|md [--stdout]      Uncapped full 3-way reconciliation report',
        '  export audit [--stdout]                           Uncapped hash-chained forensic audit CSV',
      ],
      'normal',
    );
    return;
  }

  actions.print(
    [
      'RECONOPS TTY — COMMAND REFERENCE (Rolling T+N 3-Way INR Reconciliation)',
      '----------------------------------------------------------------------------------------------------',
      'AUTH, ACCESS CONTROL & ROLES (Cloud SQL + Firebase Auth)',
      '  login | logout | whoami                  Sign in/out or inspect operator UID, role & storage mode',
      '  users list | users invites               List operators or pending Admin invite allowlist',
      '  users invite <email> [role]              Pre-invite internal user (Admin only)',
      '  users revoke <email>                     Offboard user: revoke invite, disable user & revoke tokens',
      '  users role <email> <analyst|finance_manager|admin>   Assign role (Admin only)',
      '',
      'INGESTION, STREAMING UPLOADS & CONNECTORS (Drag-and-drop .csv / .xlsx / .mt940 / .sta / .xml)',
      '  demo load                                Seed & run 3-day multi-gateway 3-way Indian FinTech dataset',
      '  batches list | batches load <code>       List or switch saved Cloud SQL reconciliation batches',
      '  ingest merchant|gateway|bank [--gw ...] [--map <name>] [--auto-recon] [--reset-duplicates] [--reset-pool]',
      '  jobs [list]                              View server ingestion job status & staging pool counts',
      '  sync gateway <razorpay|cashfree|payu|paytm> | sync bank <hdfc|icici|axis|sbi>   (Live API/SFTP)',
      '  mapping list | show <name> | create <name> --gw <gw> --kind <merchant|gateway|bank>',
      '  sample csv <merchant|bank|razorpay|cashfree|payu|billdesk|paytm> | sample hdfc | sample mt940',
      '',
      'TIERED MDR RULES, STATUTORY POLICY & ERP CONFIG',
      '  rules show [--rail cc|dc|upi|nb] [--gw <gw>]   Active policy & gateway/slab/flat/surcharge MDR rules',
      '  rules set gst|tds|reserve-cap|tolerance|sla-window|grace-days|writeoff-threshold <num>',
      '  rules add mdr --rail <...> --network <...> --rate <pct> [--gw all] [--mode bps|flat|max_flat_bps|flat_plus_bps] [--flat <inr>] [--bearer merchant|customer] [--from YYYY-MM-DD]',
      '  rules del <rule_id>                      Delete custom MDR tier (marks active batch [STALE RULES])',
      '  config erp [show | set --posting-mode clearing|direct --entity "..." --gstin <15-char> --bank-ledger "..." --bank-ledger-map acct=Ledger --gw-gstin razorpay=<GSTIN>]',
      '',
      '3-WAY ROLLING RECONCILIATION, CHARGEBACKS & LIVE SLA',
      '  recon run [--full] | recon status        Run incremental rolling T+N engine (--full forces full re-eval)',
      '  summary                                  3-way cash bridge, Receivable At-Risk vs Unallocated Cash Liability',
      '  exceptions [--page 1] [--limit 25] [--type ...] [--rail ...] [--gw ...] [--sev P0|P1|P2|P3] [--status ...] [--min-inr N] [--sla breached|due]',
      '  inspect <order_id | utr>                 Full 3-way paise diff OR consolidated multi-order bulk UTR view',
      '  adjustments [--type chargeback|reserve|tds|fee_adjustment|instant_refund]   Non-sale adjustments & GST ITC',
      '  chargebacks list | chargebacks update <case|order> --status <OPEN|EVIDENCE_SUBMITTED|WON|LOST|ACCEPTED> [--evidence "..."] [--arn "..."] [--reversal-utr <UTR>]',
      '  matched [--page 1] [--limit 25] [--rail ...] [--gw ...] [--utr ...]',
      '  sla [--watch] [--page 1]                 Real-timestamp SLA countdown monitor (--watch ticks every 1s)',
      '',
      'WORKFLOW, BULK OPS, AI TRIAGE & MAKER-CHECKER GOVERNANCE',
      '  triage <order_id> | triage --batch [--limit 5]   PII-scrubbed AI triage (deterministic in local sandbox)',
      '  status <order_id> <open|investigating|escalated|resolved> [--note "..."] [--bank-utr <UTR>]',
      '  status --bulk --type <TYPE> --to <open|investigating|escalated> [--sev P2]',
      '  assign <order_id> <email>                Assign exception to an ops analyst',
      '  comment <order_id> "<note>"              Append persisted ops comment',
      '  writeoff request <order_id> --note "..." Queue Maker-Checker write-off approval',
      '  approvals list | approve <id> --note "..." [--break-glass] | reject <id> --note "..."',
      '  audit [--page 1] [--limit 25] [--actor email] | audit verify | export ... (`help export`)',
      '----------------------------------------------------------------------------------------------------',
      'TIP: TAB = server autocomplete | UP/DOWN = history | CTRL+L = clear | CTRL+C = abort wizard/watch.',
    ],
    'normal',
  );
}

export async function executeTerminalCommand(
  rawInput: string,
  actions: TerminalActions,
): Promise<void> {
  const parsed = parseCommandLine(rawInput);
  if (!parsed.cmd) return;

  const { cmd, args, flags } = parsed;
  const st = actions.getState();

  try {
    // --- Shell Utilities ---
    if (cmd === 'help' || cmd === '?') {
      renderHelp(actions, args[0]?.toLowerCase());
      return;
    }
    if (cmd === 'clear' || cmd === 'cls') {
      actions.clear();
      return;
    }
    if (cmd === 'history') {
      const hist = actions.getHistory();
      if (hist.length === 0) {
        actions.print('No commands in session history.', 'muted');
        return;
      }
      actions.print(hist.map((h, i) => `  ${String(i + 1).padStart(3, ' ')}  ${h}`), 'normal');
      return;
    }

    // --- Authentication, RBAC & Invite Allowlist ---
    if (cmd === 'login') {
      actions.print('Opening Google Sign-In popup for Firebase Authentication...', 'muted');
      const profile = await actions.triggerLogin();
      if (profile) {
        actions.print(
          `[AUTH OK] Signed in as ${profile.email} | role=${profile.role.toUpperCase()} | uid=${profile.uid}`,
          'bright',
        );
        await refreshCloudState(actions);
        const updated = actions.getState();
        if (updated.batchId) {
          actions.print(
            `[CLOUD SQL] Restored latest batch ${updated.batchCode} (${updated.recon?.summary.matchedCount ?? 0} matched, ${updated.recon?.summary.totalExceptionsCount ?? 0} exceptions).`,
            'normal',
          );
        } else {
          actions.print(
            '[CLOUD SQL] Connected. No saved batches yet — run `demo load` to seed & persist a 3-way batch.',
            'muted',
          );
        }
      }
      return;
    }

    if (cmd === 'logout') {
      await actions.triggerLogout();
      actions.print('[AUTH] Signed out. Switched to local sandbox mode.', 'warn');
      return;
    }

    if (cmd === 'whoami') {
      if (!st.user) {
        actions.print(
          'operator=guest | mode=LOCAL_SANDBOX | role=analyst (run `login` for Cloud SQL & RBAC)',
          'warn',
        );
        return;
      }
      actions.print(
        `email=${st.user.email} | role=${st.user.role.toUpperCase()} | uid=${st.user.uid} | storage=CLOUD_SQL_POSTGRES`,
        'bright',
      );
      return;
    }

    if (cmd === 'users') {
      if (!st.user) {
        actions.print('[ERR] Cloud SQL authentication required. Run `login` first.', 'error');
        return;
      }
      const sub = args[0]?.toLowerCase() ?? 'list';
      if (sub === 'list') {
        const res = await authFetch('/api/users');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to list users');
        const rows = (data.users as Array<{ id: number; email: string; role: string; createdAt: string }>).map(
          (u) => [String(u.id), u.email, u.role.toUpperCase(), formatTimestampIST(u.createdAt)],
        );
        actions.print(
          formatAsciiTable(
            [
              { header: 'ID', align: 'right' },
              { header: 'EMAIL' },
              { header: 'ROLE' },
              { header: 'REGISTERED (IST)' },
            ],
            rows,
          ),
        );
        return;
      }
      if (sub === 'invites') {
        const res = await authFetch('/api/users/invites');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to list invites');
        const list = data.invites as Array<{
          email: string;
          role: string;
          invitedBy: string;
          revokedAt: string | null;
          createdAt: string;
        }>;
        if (list.length === 0) {
          actions.print('No invited users in allowlist. Use `users invite <email> [role]`.', 'muted');
          return;
        }
        actions.print(
          formatAsciiTable(
            [
              { header: 'EMAIL' },
              { header: 'ROLE' },
              { header: 'INVITED BY' },
              { header: 'STATUS' },
              { header: 'CREATED (IST)' },
            ],
            list.map((i) => [
              i.email,
              i.role.toUpperCase(),
              i.invitedBy,
              i.revokedAt ? 'REVOKED' : 'ACTIVE',
              formatTimestampIST(i.createdAt),
            ]),
          ),
        );
        return;
      }
      if (sub === 'invite') {
        const email = args[1];
        const role = (args[2] ?? 'analyst').toLowerCase();
        if (!email) {
          actions.print('Usage: users invite <email> [analyst|finance_manager|admin]', 'warn');
          return;
        }
        const res = await authFetch('/api/users/invites', {
          method: 'POST',
          body: JSON.stringify({ email, role }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Invite failed');
        actions.print(
          `[OK] Invited ${data.invite.email} (role=${data.invite.role.toUpperCase()}). They may now run \`login\`.`,
          'bright',
        );
        return;
      }
      if (sub === 'revoke') {
        const email = args[1];
        if (!email) {
          actions.print('Usage: users revoke <email>', 'warn');
          return;
        }
        const res = await authFetch('/api/users/revoke', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Revoke failed');
        actions.print(
          `[OK] Offboarded ${data.revoked} (invite revoked${data.disabledUser ? ', account disabled' : ''}${data.tokensRevoked ? ', Firebase refresh tokens revoked' : ''}).`,
          'bright',
        );
        return;
      }
      if (sub === 'role') {
        const email = args[1];
        const role = args[2]?.toLowerCase();
        if (!email || !role) {
          actions.print('Usage: users role <email> <analyst|finance_manager|admin>', 'warn');
          return;
        }
        const res = await authFetch('/api/users/role', {
          method: 'PATCH',
          body: JSON.stringify({ email, role }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Role update failed');
        actions.print(`[OK] Updated ${data.user.email} -> role=${data.user.role.toUpperCase()}`, 'bright');
        return;
      }
      actions.print('Usage: users list | users invites | users invite <email> [role] | users revoke <email> | users role <email> <role>', 'warn');
      return;
    }

    // --- Demo & Batch Management ---
    if (cmd === 'demo') {
      const sub = args[0]?.toLowerCase() ?? 'load';
      if (sub !== 'load') {
        actions.print('Usage: demo load', 'warn');
        return;
      }
      if (st.user) {
        actions.print('Seeding realistic 3-day multi-gateway dataset into normalized PostgreSQL tables...', 'muted');
        const res = await authFetch('/api/demo/load', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Demo load failed');
        const b = data.batch;
        actions.setState((prev) => ({
          ...prev,
          batchId: b.batchId,
          batchCode: b.batchCode,
          batchLabel: b.label,
          cutoffIso: b.cutoffIso,
          rulesStale: false,
          stagedCounts: data.poolCounts ?? prev.stagedCounts,
          recon: b.result,
        }));
        actions.print(
          `[OK] Seeded & reconciled ${b.batchCode} (${b.result.summary.matchedCount} 3-way matched, ${b.result.summary.totalExceptionsCount} exceptions, ${b.result.adjustments.length} adjustments).`,
          'bright',
        );
        await refreshCloudState(actions);
        return;
      }
      const demo = buildDemoThreeWayDataset();
      await persistAndReconcile(actions, {
        batchCode: demo.batchCode,
        label: demo.label,
        cutoffIso: demo.cutoffIso,
        merchantRows: demo.merchantRows,
        gatewayRows: demo.gatewayRows,
        bankRows: demo.bankRows,
      });
      actions.print('Run `summary`, `exceptions`, `adjustments`, `chargebacks`, or `sla` to inspect results.', 'muted');
      return;
    }

    if (cmd === 'batches') {
      if (!st.user) {
        actions.print('[ERR] Saved batch history requires Cloud SQL sign-in. Run `login` first.', 'error');
        return;
      }
      const sub = args[0]?.toLowerCase() ?? 'list';
      if (sub === 'list') {
        const res = await authFetch('/api/batches');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to list batches');
        const list = data.batches as Array<{
          batchCode: string;
          label: string;
          matchedCount: number;
          exceptionCount: number;
          createdByEmail: string;
          createdAt: string;
        }>;
        if (list.length === 0) {
          actions.print('No saved batches in Cloud SQL yet. Run `demo load` or `ingest` + `recon run`.', 'muted');
          return;
        }
        actions.print(
          formatAsciiTable(
            [
              { header: 'BATCH CODE' },
              { header: 'MATCHED', align: 'right' },
              { header: 'EXC', align: 'right' },
              { header: 'OPERATOR' },
              { header: 'CREATED (IST)' },
            ],
            list.map((b) => [
              b.batchCode,
              String(b.matchedCount),
              String(b.exceptionCount),
              b.createdByEmail,
              formatTimestampIST(b.createdAt),
            ]),
          ),
        );
        return;
      }
      if (sub === 'load' && args[1]) {
        const res = await authFetch(`/api/batches/${encodeURIComponent(args[1])}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Batch not found');
        const b = data.batch;
        actions.setState((prev) => ({
          ...prev,
          batchId: b.batchId,
          batchCode: b.batchCode,
          batchLabel: b.label,
          cutoffIso: b.cutoffIso,
          rulesStale: Boolean(b.rulesStale),
          recon: b.result,
        }));
        actions.print(`[OK] Loaded Cloud SQL batch ${b.batchCode} (${b.label}).`, 'bright');
        return;
      }
      actions.print('Usage: batches list | batches load <batch_code>', 'warn');
      return;
    }

    // --- File Ingestion, Jobs, Sync Adapters & Column Mappings ---
    if (cmd === 'ingest') {
      const kind = args[0]?.toLowerCase();
      if (kind !== 'merchant' && kind !== 'gateway' && kind !== 'bank') {
        actions.print(
          'Usage: ingest merchant | ingest gateway [--gw razorpay|cashfree|payu|billdesk|paytm|custom] [--map <name>] | ingest bank [--auto-recon] [--reset-duplicates] [--reset-pool]',
          'warn',
        );
        return;
      }
      const gw = normalizeGateway(flagStr(flags, 'gw') ?? flagStr(flags, 'gateway') ?? 'razorpay');
      const mappingName = flagStr(flags, 'map');
      const autoRecon = flagBool(flags, 'auto-recon');
      const resetDuplicates = flagBool(flags, 'reset-duplicates');
      const resetPool = flagBool(flags, 'reset-pool');
      actions.print(
        `Opening file picker for ${kind.toUpperCase()} (${kind === 'bank' ? 'CSV / XLSX / MT940 / CAMT.053 XML' : 'CSV'}${kind === 'gateway' ? `, adapter=${gw}${mappingName ? `, map=${mappingName}` : ''}` : ''})... Files stage & merge without wiping other gateways.${autoRecon ? ' [--auto-recon]' : ''}${resetDuplicates ? ' [--reset-duplicates]' : ''}${resetPool ? ' [--reset-pool]' : ''}`,
        'muted',
      );
      actions.triggerFilePicker({
        sourceKind: kind,
        gateway: gw,
        mappingName,
        autoRecon,
        resetDuplicates,
        resetPool,
      });
      return;
    }

    if (cmd === 'jobs') {
      if (st.user) {
        const res = await authFetch('/api/jobs?limit=20');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to list jobs');
        const jobs = data.jobs as typeof st.jobs;
        const pc = data.poolCounts as typeof st.stagedCounts;
        actions.setState((prev) => ({ ...prev, jobs, stagedCounts: pc }));
        actions.print(
          [
            `CLEARING POOL: Merchant=${pc.merchantOrders} (Unsettled=${pc.unsettledOrders}) | Gateway=${pc.gatewaySettlements} (Pending Bank=${pc.pendingBankSettlements}) | Bank=${pc.bankStatements}`,
            '',
            ...(jobs.length > 0
              ? formatAsciiTable(
                  [
                    { header: 'JOB CODE' },
                    { header: 'KIND' },
                    { header: 'FMT' },
                    { header: 'STATUS' },
                    { header: 'ROWS', align: 'right' },
                    { header: 'ERR', align: 'right' },
                    { header: 'FILENAME', maxWidth: 28 },
                  ],
                  jobs.map((j) => [
                    j.job_code,
                    `${j.source_kind}/${j.gateway}`,
                    j.format.toUpperCase(),
                    j.status,
                    String(j.inserted_rows),
                    String(j.error_count),
                    j.filename,
                  ]),
                )
              : ['No ingestion jobs recorded yet.']),
          ],
        );
        return;
      }
      actions.print(
        `LOCAL STAGING POOL: Merchant=${st.merchantRows.length} | Gateway=${st.gatewayRows.length} | Bank=${st.bankRows.length} (run \`login\` for async Cloud SQL ingestion jobs).`,
        'muted',
      );
      return;
    }

    if (cmd === 'sync') {
      const first = args[0]?.toLowerCase();
      let kind: 'gateway' | 'bank' = 'gateway';
      let connector = '';
      if (first === 'pull') {
        kind = 'gateway';
        connector = (flagStr(flags, 'gw') ?? flagStr(flags, 'gateway') ?? args[1] ?? '').toLowerCase();
      } else if (first === 'gateway' || first === 'bank') {
        kind = first;
        connector = (args[1] ?? flagStr(flags, 'gw') ?? flagStr(flags, 'bank') ?? '').toLowerCase();
      }
      if (!connector) {
        actions.print(
          'Usage: sync gateway <razorpay|cashfree|payu|billdesk|paytm> | sync bank <hdfc|icici|axis|sbi> | sync pull --gw <gateway>',
          'warn',
        );
        return;
      }

      if (st.user) {
        const res = await authFetch(`/api/sync/${kind}/${encodeURIComponent(connector)}`, {
          method: 'POST',
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Sync failed');
        actions.setState((prev) => ({
          ...prev,
          stagedCounts: data.poolCounts ?? prev.stagedCounts,
        }));
        actions.print(
          `[SYNC OK] Job ${data.job.job_code}: staged ${data.insertedRows} ${kind} rows from ${connector.toUpperCase()} SFTP/API connector. Run \`recon run\` to reconcile.`,
          'bright',
        );
        return;
      }

      if (kind === 'gateway') {
        const gw = normalizeGateway(connector);
        const nativeCsv = generateGatewayNativeCsv(gw);
        const parsedGw = parseGatewayCsv(nativeCsv, gw);
        actions.setState((prev) => {
          const existingIds = new Set(parsedGw.rows.map((r) => r.settlement_id));
          const others = prev.gatewayRows.filter(
            (r) => r.gateway !== gw && !existingIds.has(r.settlement_id),
          );
          return { ...prev, gatewayRows: [...others, ...parsedGw.rows] };
        });
        actions.print(
          `[SYNC OK] Pulled ${parsedGw.rows.length} rows from ${gw.toUpperCase()} adapter (merged without wiping other gateways). Run \`recon run\` to reconcile.`,
          'bright',
        );
      } else {
        const demo = buildDemoThreeWayDataset();
        actions.setState((prev) => {
          const map = new Map(prev.bankRows.map((b) => [b.bank_txn_id, b]));
          for (const b of demo.bankRows) map.set(b.bank_txn_id, b);
          return { ...prev, bankRows: Array.from(map.values()) };
        });
        actions.print(
          `[SYNC OK] Pulled bank statement feed from ${connector.toUpperCase()} corporate SFTP. Run \`recon run\` to reconcile.`,
          'bright',
        );
      }
      return;
    }

    if (cmd === 'mapping') {
      const sub = args[0]?.toLowerCase() ?? 'list';
      if (sub === 'list') {
        const builtinRows = Object.entries(BUILTIN_GATEWAY_MAPS).map(([gw, map]) => [
          `builtin:${gw}`,
          gw.toUpperCase(),
          'gateway',
          `${Object.keys(map).length} cols`,
          'SYSTEM',
        ]);
        const customRows = st.mappings.map((m) => [
          m.name,
          m.gatewayType.toUpperCase(),
          m.sourceKind,
          `${Object.keys(m.columnMap).length} cols`,
          m.createdBy ?? 'operator',
        ]);
        actions.print(
          formatAsciiTable(
            [
              { header: 'PROFILE NAME' },
              { header: 'GATEWAY' },
              { header: 'SOURCE' },
              { header: 'FIELDS' },
              { header: 'OWNER' },
            ],
            [...builtinRows, ...customRows],
          ),
        );
        return;
      }
      if (sub === 'show' && args[1]) {
        const name = args[1];
        const builtinKey = name.replace(/^builtin:/, '') as keyof typeof BUILTIN_GATEWAY_MAPS;
        const map =
          BUILTIN_GATEWAY_MAPS[builtinKey] ??
          st.mappings.find((m) => m.name === name)?.columnMap;
        if (!map) {
          actions.print(`[ERR] Mapping profile "${name}" not found.`, 'error');
          return;
        }
        actions.print(
          formatAsciiTable(
            [{ header: 'CANONICAL FIELD' }, { header: 'SOURCE CSV HEADER' }],
            Object.entries(map).map(([k, v]) => [k, v]),
          ),
        );
        return;
      }
      if (sub === 'create' && args[1]) {
        const name = args[1];
        const gw = normalizeGateway(flagStr(flags, 'gw') ?? 'custom', 'custom');
        const kindRaw = (flagStr(flags, 'kind') ?? 'gateway').toLowerCase();
        const sourceKind: 'merchant' | 'gateway' | 'bank' =
          kindRaw === 'merchant' || kindRaw === 'bank' ? kindRaw : 'gateway';
        const fields =
          sourceKind === 'merchant'
            ? ['order_id', 'payment_rail', 'card_network', 'gross_amount_inr', 'refund_amount_inr', 'txn_timestamp']
            : sourceKind === 'bank'
              ? ['bank_txn_id', 'value_date', 'utr_number', 'credit_inr', 'debit_inr', 'narration']
              : ['settlement_id', 'order_id', 'utr_number', 'payment_rail', 'card_network', 'entry_type', 'gross_amount_inr', 'mdr_fee_inr', 'gst_on_mdr_inr', 'net_settled_inr', 'settlement_date'];

        actions.print(
          [
            `Starting interactive column-mapping wizard for profile "${name}" (${sourceKind}/${gw}).`,
            'Enter the exact CSV column header for each canonical field (press ENTER to keep default, CTRL+C to abort):',
          ],
          'bright',
        );
        actions.startMappingWizard({
          kind: 'mapping',
          name,
          gatewayType: gw,
          sourceKind,
          fields,
          stepIndex: 0,
          collected: {},
        });
        return;
      }
      actions.print('Usage: mapping list | mapping show <name> | mapping create <name> --gw <gw> --kind <merchant|gateway|bank>', 'warn');
      return;
    }

    if (cmd === 'sample') {
      const sub = (args[0] ?? '').toLowerCase();
      const target = (args[1] ?? args[0] ?? '').toLowerCase();
      if (sub === 'hdfc' || target === 'hdfc') {
        const csv = generateRealisticHdfcBankCsv();
        actions.downloadFile('hdfc_corporate_statement_sample.csv', csv, 'text/csv');
        actions.print(
          '[DOWNLOAD] Saved hdfc_corporate_statement_sample.csv (7-line bank preamble, DD/MM/YYYY dates, UTR embedded in Narration).',
          'bright',
        );
        return;
      }
      if (sub === 'mt940' || target === 'mt940') {
        const mt = generateSampleMt940();
        actions.downloadFile('hdfc_statement_sample.mt940', mt, 'text/plain');
        actions.print('[DOWNLOAD] Saved hdfc_statement_sample.mt940 (SWIFT MT940 :61:/:86: statement).', 'bright');
        return;
      }
      const demo = buildDemoThreeWayDataset();
      if (target === 'merchant') {
        const header =
          'order_id,merchant_txn_id,gateway,payment_rail,card_network,gross_amount_inr,refund_amount_inr,expected_net_inr,txn_timestamp,order_status';
        const csv = [
          header,
          ...demo.merchantRows.map((m) =>
            [
              csvEscapeCell(m.order_id),
              csvEscapeCell(m.merchant_txn_id),
              csvEscapeCell(m.gateway),
              csvEscapeCell(m.payment_rail),
              csvEscapeCell(m.card_network),
              (m.gross_amount_paise / 100).toFixed(2),
              (m.refund_amount_paise / 100).toFixed(2),
              (m.expected_net_paise / 100).toFixed(2),
              csvEscapeCell(m.txn_timestamp),
              csvEscapeCell(m.order_status),
            ].join(','),
          ),
        ].join('\n');
        actions.downloadFile('merchant_ledger_sample.csv', csv, 'text/csv');
        actions.print('[DOWNLOAD] Saved merchant_ledger_sample.csv', 'bright');
        return;
      }
      if (target === 'bank') {
        const header = 'bank_txn_id,value_date,utr_number,credit_inr,debit_inr,narration,bank_account';
        const csv = [
          header,
          ...demo.bankRows.map((b) =>
            [
              csvEscapeCell(b.bank_txn_id),
              csvEscapeCell(b.value_date),
              csvEscapeCell(b.utr_number),
              (b.credit_paise / 100).toFixed(2),
              (b.debit_paise / 100).toFixed(2),
              csvEscapeCell(b.narration),
              csvEscapeCell(b.bank_account),
            ].join(','),
          ),
        ].join('\n');
        actions.downloadFile('bank_statement_sample.csv', csv, 'text/csv');
        actions.print('[DOWNLOAD] Saved bank_statement_sample.csv', 'bright');
        return;
      }
      if (['razorpay', 'cashfree', 'payu', 'billdesk', 'paytm'].includes(target)) {
        const csv = generateGatewayNativeCsv(target as GatewayProvider);
        actions.downloadFile(`${target}_settlement_sample.csv`, csv, 'text/csv');
        actions.print(`[DOWNLOAD] Saved ${target}_settlement_sample.csv (native ${target.toUpperCase()} columns)`, 'bright');
        return;
      }
      actions.print('Usage: sample csv <merchant|bank|razorpay|cashfree|payu|billdesk|paytm> | sample hdfc | sample mt940', 'warn');
      return;
    }

    // --- Tiered Effective-Dated MDR Rules & Policy ---
    if (cmd === 'rules') {
      const sub = args[0]?.toLowerCase() ?? 'show';
      if (sub === 'show') {
        const railFilter = flagStr(flags, 'rail')
          ? normalizePaymentRail(flagStr(flags, 'rail')!)
          : undefined;
        const netFilter = flagStr(flags, 'network')?.toLowerCase();
        const gwFilter = flagStr(flags, 'gw')?.toLowerCase();
        const filtered = st.rules.filter((r) => {
          if (railFilter && r.rail !== railFilter) return false;
          if (netFilter && !r.cardNetwork.toLowerCase().includes(netFilter)) return false;
          if (gwFilter && r.gateway !== gwFilter && r.gateway !== 'all') return false;
          return true;
        });

        actions.print(
          [
            `POLICY: GST=${(st.policy.gstRateBps / 100).toFixed(2)}% | TDS u/s 194O=${(st.policy.tdsRateBps / 100).toFixed(2)}% | Reserve Cap=${(st.policy.reserveCapBps / 100).toFixed(2)}% | Tol=${formatINR(st.policy.tolerancePaise)} | SLA=${st.policy.slaCutoffHours}h | Bank Grace=${st.policy.bankSettlementGraceDays}d | Write-Off Limit=${formatINR(st.policy.writeoffThresholdPaise)}`,
            ...(st.rulesStale
              ? ['[WARN] [STALE RULES — run recon] Rules/policy modified after active batch snapshot.']
              : []),
            '',
            ...formatAsciiTable(
              [
                { header: 'ID', align: 'right' },
                { header: 'GW' },
                { header: 'RAIL' },
                { header: 'NETWORK' },
                { header: 'MODE / FEE' },
                { header: 'BEARER' },
                { header: 'SLAB RANGE' },
                { header: 'EFFECTIVE' },
              ],
              filtered.map((r) => {
                const feeStr =
                  r.feeMode === 'flat'
                    ? `FLAT ${formatINR(r.flatFeePaise)}`
                    : r.feeMode === 'max_flat_bps'
                      ? `MAX(${formatINR(r.flatFeePaise)}, ${(r.mdrBps / 100).toFixed(2)}%)`
                      : r.feeMode === 'flat_plus_bps'
                        ? `${formatINR(r.flatFeePaise)}+${(r.mdrBps / 100).toFixed(2)}%`
                        : `${(r.mdrBps / 100).toFixed(2)}%`;
                return [
                  String(r.id ?? '-'),
                  r.gateway.toUpperCase(),
                  r.rail,
                  r.cardNetwork,
                  feeStr,
                  r.feeBearer,
                  `${formatINR(r.minAmountPaise)}..${r.maxAmountPaise !== null ? formatINR(r.maxAmountPaise) : 'INF'}`,
                  `${r.effectiveFrom}..${r.effectiveTo ?? 'OPEN'}`,
                ];
              }),
            ),
          ],
        );
        return;
      }

      if (sub === 'set') {
        const key = args[1]?.toLowerCase();
        const valNum = Number(args[2]);
        if (!key || !Number.isFinite(valNum) || valNum < 0) {
          actions.print(
            'Usage: rules set <gst|tds|reserve-cap|tolerance|sla-window|grace-days|writeoff-threshold> <number>',
            'warn',
          );
          return;
        }
        const patch: Partial<typeof st.policy> = {};
        if (key === 'gst') patch.gstRateBps = Math.round(valNum * 100);
        else if (key === 'tds') patch.tdsRateBps = Math.round(valNum * 100);
        else if (key === 'reserve-cap') patch.reserveCapBps = Math.round(valNum * 100);
        else if (key === 'tolerance') patch.tolerancePaise = rupeesToPaise(valNum);
        else if (key === 'sla-window') patch.slaCutoffHours = Math.round(valNum);
        else if (key === 'grace-days') patch.bankSettlementGraceDays = Math.round(valNum);
        else if (key === 'writeoff-threshold') patch.writeoffThresholdPaise = rupeesToPaise(valNum);
        else {
          actions.print(
            'Unknown policy key. Use: gst | tds | reserve-cap | tolerance | sla-window | grace-days | writeoff-threshold',
            'error',
          );
          return;
        }

        if (st.user) {
          const res = await authFetch('/api/rules/policy', {
            method: 'PATCH',
            body: JSON.stringify(patch),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Policy update failed');
          actions.setState((prev) => ({ ...prev, policy: data.policy, rulesStale: true }));
        } else {
          actions.setState((prev) => ({
            ...prev,
            policy: { ...prev.policy, ...patch, rulesUpdatedAt: new Date().toISOString() },
            rulesStale: true,
          }));
          appendLocalAudit(actions, 'POLICY_UPDATED', key, `Set ${key}=${valNum}`);
        }
        actions.print(
          `[OK] Updated policy ${key}=${valNum}. [STALE RULES — run recon] to re-evaluate the active batch.`,
          'warn',
        );
        return;
      }

      if (sub === 'add' && args[1]?.toLowerCase() === 'mdr') {
        const railRaw = flagStr(flags, 'rail');
        const rateRaw = flagStr(flags, 'rate') ?? '0';
        if (!railRaw || !Number.isFinite(Number(rateRaw))) {
          actions.print(
            'Usage: rules add mdr --rail <upi|cc|dc|nb> --network <...> --rate <pct> [--gw all|razorpay|...] [--mode bps|flat|max_flat_bps|flat_plus_bps] [--flat <inr>] [--bearer merchant|customer] [--min <inr>] [--max <inr>] [--from YYYY-MM-DD]',
            'warn',
          );
          return;
        }
        const rail: PaymentRail = normalizePaymentRail(railRaw);
        if (rail === 'UNKNOWN') {
          actions.print(`[ERR] Unrecognized payment rail "${railRaw}". Use upi|cc|dc|nb.`, 'error');
          return;
        }
        const gateway = (flagStr(flags, 'gw')?.toLowerCase() || 'all') as GatewayProvider | 'all';
        const cardNetwork: CardNetwork = normalizeCardNetwork(flagStr(flags, 'network') ?? 'standard', rail);
        const minAmountPaise = rupeesToPaise(Number(flagStr(flags, 'min') ?? 0));
        const maxStr = flagStr(flags, 'max');
        const maxAmountPaise = maxStr ? rupeesToPaise(Number(maxStr)) : null;
        const mdrBps = Math.round(Number(rateRaw) * 100);
        const flatFeePaise = rupeesToPaise(Number(flagStr(flags, 'flat') ?? 0));
        const feeMode = (flagStr(flags, 'mode')?.toLowerCase() || 'bps') as FeeMode;
        const feeBearer = (flagStr(flags, 'bearer')?.toUpperCase() === 'CUSTOMER' ? 'CUSTOMER' : 'MERCHANT') as FeeBearer;
        const effectiveFrom = flagStr(flags, 'from') ?? '2024-01-01';
        const effectiveTo = flagStr(flags, 'to') ?? null;

        if (st.user) {
          const res = await authFetch('/api/rules/mdr', {
            method: 'POST',
            body: JSON.stringify({
              gateway,
              rail,
              cardNetwork,
              minAmountPaise,
              maxAmountPaise,
              mdrBps,
              flatFeePaise,
              feeMode,
              feeBearer,
              effectiveFrom,
              effectiveTo,
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to add MDR rule');
          actions.setState((prev) => ({
            ...prev,
            rules: [...prev.rules, data.rule],
            rulesStale: true,
          }));
          actions.print(
            `[OK] Persisted MDR rule #${data.rule.id}: ${gateway}/${rail}/${cardNetwork} (${feeMode}). [STALE RULES — run recon]`,
            'warn',
          );
        } else {
          const nextId = Math.max(0, ...st.rules.map((r) => r.id ?? 0)) + 1;
          actions.setState((prev) => ({
            ...prev,
            rulesStale: true,
            rules: [
              ...prev.rules,
              {
                id: nextId,
                gateway,
                rail,
                cardNetwork,
                minAmountPaise,
                maxAmountPaise,
                mdrBps,
                flatFeePaise,
                feeMode,
                feeBearer,
                effectiveFrom,
                effectiveTo,
                isActive: true,
              },
            ],
          }));
          appendLocalAudit(actions, 'MDR_RULE_ADDED', `${gateway}/${rail}/${cardNetwork}`, `${(mdrBps / 100).toFixed(2)}%`);
          actions.print(`[OK] Added local MDR rule #${nextId}. [STALE RULES — run recon]`, 'warn');
        }
        return;
      }

      if (sub === 'del' && args[1]) {
        const id = Number(args[1]);
        if (!Number.isInteger(id)) {
          actions.print('Usage: rules del <rule_id>', 'warn');
          return;
        }
        if (st.user) {
          const res = await authFetch(`/api/rules/mdr/${id}`, { method: 'DELETE' });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Delete failed');
        }
        actions.setState((prev) => ({
          ...prev,
          rulesStale: true,
          rules: prev.rules.filter((r) => r.id !== id),
        }));
        actions.print(`[OK] Removed MDR rule #${id}. [STALE RULES — run recon]`, 'warn');
        return;
      }

      actions.print('Usage: rules show | rules set <key> <val> | rules add mdr ... | rules del <id>', 'warn');
      return;
    }

    // --- Configurable ERP Chart of Accounts, Posting Mode & Multi-Bank Ledgers (Audits #16, #17, #19) ---
    if (cmd === 'config') {
      const sub = args[0]?.toLowerCase();
      if (sub !== 'erp') {
        actions.print(
          'Usage: config erp [show | set --posting-mode clearing|direct --entity "..." --gstin <GSTIN> --bank-ledger "..." --bank-ledger-map acct=Ledger --gw-clearing gw=Ledger --gw-gstin razorpay=<GSTIN>]',
          'warn',
        );
        return;
      }
      const action = args[1]?.toLowerCase() ?? 'show';
      if (action === 'set') {
        const patch: Partial<ErpConfig> = {};
        const modeRaw = flagStr(flags, 'posting-mode')?.toLowerCase();
        if (modeRaw) {
          if (modeRaw === 'clearing' || modeRaw === 'clearing_receivable') {
            patch.postingMode = 'CLEARING_RECEIVABLE' as ErpPostingMode;
          } else if (modeRaw === 'direct' || modeRaw === 'direct_revenue') {
            patch.postingMode = 'DIRECT_REVENUE' as ErpPostingMode;
          } else {
            actions.print('[ERR] Invalid --posting-mode. Use: clearing | direct', 'error');
            return;
          }
        }
        if (flagStr(flags, 'entity')) patch.legalEntityName = flagStr(flags, 'entity')!;
        if (flagStr(flags, 'gstin')) patch.merchantGstin = flagStr(flags, 'gstin')!.toUpperCase();
        if (flagStr(flags, 'bank-ledger')) patch.bankLedgerName = flagStr(flags, 'bank-ledger')!;
        if (flagStr(flags, 'mdr-ledger')) patch.mdrExpenseLedger = flagStr(flags, 'mdr-ledger')!;
        if (flagStr(flags, 'sales-ledger')) patch.salesClearingLedger = flagStr(flags, 'sales-ledger')!;
        if (flagStr(flags, 'direct-revenue-ledger')) {
          patch.directRevenueLedger = flagStr(flags, 'direct-revenue-ledger')!;
        }
        if (flagStr(flags, 'cb-loss-ledger')) {
          patch.chargebackLossLedger = flagStr(flags, 'cb-loss-ledger')!;
        }
        const gwGstinPair = flagStr(flags, 'gw-gstin');
        if (gwGstinPair && gwGstinPair.includes('=')) {
          const [gwKey, gstinVal] = gwGstinPair.split('=');
          patch.gatewayGstins = {
            ...st.erpConfig.gatewayGstins,
            [gwKey.trim().toLowerCase()]: gstinVal.trim().toUpperCase(),
          };
        }
        const gwClearPair = flagStr(flags, 'gw-clearing');
        if (gwClearPair && gwClearPair.includes('=')) {
          const eq = gwClearPair.indexOf('=');
          const gwKey = gwClearPair.slice(0, eq).trim().toLowerCase();
          const ledgerVal = gwClearPair.slice(eq + 1).trim();
          patch.gatewayClearingLedgers = {
            ...st.erpConfig.gatewayClearingLedgers,
            [gwKey]: ledgerVal,
          };
        }
        const bankMapPair = flagStr(flags, 'bank-ledger-map');
        if (bankMapPair && bankMapPair.includes('=')) {
          const eq = bankMapPair.indexOf('=');
          const acctKey = bankMapPair.slice(0, eq).trim();
          const ledgerVal = bankMapPair.slice(eq + 1).trim();
          patch.bankLedgers = {
            ...st.erpConfig.bankLedgers,
            [acctKey]: ledgerVal,
          };
        }
        if (Object.keys(patch).length === 0) {
          actions.print(
            'Specify at least one flag: --posting-mode, --entity, --gstin, --bank-ledger, --bank-ledger-map acct=Ledger, --gw-clearing gw=Ledger, --mdr-ledger, --gw-gstin gw=GSTIN',
            'warn',
          );
          return;
        }
        if (st.user) {
          const res = await authFetch('/api/config/erp', {
            method: 'PATCH',
            body: JSON.stringify(patch),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to update ERP config');
          actions.setState((prev) => ({ ...prev, erpConfig: data.config }));
        } else {
          actions.setState((prev) => ({
            ...prev,
            erpConfig: {
              ...prev.erpConfig,
              ...patch,
              gatewayGstins: { ...prev.erpConfig.gatewayGstins, ...(patch.gatewayGstins ?? {}) },
              gatewayClearingLedgers: {
                ...prev.erpConfig.gatewayClearingLedgers,
                ...(patch.gatewayClearingLedgers ?? {}),
              },
              bankLedgers: { ...prev.erpConfig.bankLedgers, ...(patch.bankLedgers ?? {}) },
            },
          }));
          appendLocalAudit(actions, 'ERP_CONFIG_UPDATED', 'erp_config', JSON.stringify(patch));
        }
        actions.print('[OK] Updated ERP Chart of Accounts, Posting Mode & GSTIN configuration.', 'bright');
        return;
      }

      const cfg = st.erpConfig;
      const bankEntries = Object.entries(cfg.bankLedgers ?? {});
      actions.print([
        `=== ERP CONFIGURATION, POSTING MODE & GST TAX REGIME AUTO-DETECTION ===`,
        `Legal Entity   : ${cfg.legalEntityName}`,
        `Posting Mode   : ${cfg.postingMode} (${cfg.postingMode === 'CLEARING_RECEIVABLE' ? 'Accrual Books: Credits Gateway Clearing A/c' : 'Cash-Basis: Credits Direct Revenue A/c'})`,
        `Merchant GSTIN : ${cfg.merchantGstin} (State Code: ${cfg.merchantGstin.slice(0, 2)})`,
        `Default Bank   : ${cfg.bankLedgerName}`,
        `MDR / Clearing : ${cfg.mdrExpenseLedger} | ${cfg.salesClearingLedger}`,
        `Direct Revenue : ${cfg.directRevenueLedger} | Chargeback Loss: ${cfg.chargebackLossLedger}`,
        `Variance Acct  : ${cfg.roundingVarianceLedger}`,
        `GST Ledgers    : ${cfg.igstInputLedger} | ${cfg.cgstInputLedger} + ${cfg.sgstInputLedger}`,
        '',
        ...formatAsciiTable(
          [
            { header: 'GATEWAY' },
            { header: 'VENDOR GSTIN (GSTR-2B)' },
            { header: 'REGIME' },
            { header: 'GATEWAY CLEARING LEDGER' },
          ],
          Object.entries(cfg.gatewayGstins).map(([gw, gstin]) => [
            gw.toUpperCase(),
            gstin,
            detectGstTaxRegime(cfg.merchantGstin, gstin),
            cfg.gatewayClearingLedgers?.[gw] ?? cfg.salesClearingLedger,
          ]),
        ),
        ...(bankEntries.length > 0
          ? [
              '',
              ...formatAsciiTable(
                [{ header: 'BANK ACCOUNT' }, { header: 'MAPPED ERP BANK LEDGER' }],
                bankEntries.map(([acct, ledger]) => [acct, ledger]),
              ),
            ]
          : []),
      ]);
      return;
    }

    // --- Reconcile Run & Staging Pool Status ---
    if (cmd === 'recon') {
      const sub = args[0]?.toLowerCase() ?? 'run';
      if (sub === 'status') {
        const pc = st.stagedCounts;
        actions.print(
          `CLEARING POOL: Merchant=${pc.merchantOrders} (Unsettled=${pc.unsettledOrders}) | Gateway=${pc.gatewaySettlements} (Pending Bank=${pc.pendingBankSettlements}) | Bank=${pc.bankStatements} | RulesStale=${st.rulesStale ? 'YES' : 'NO'}`,
          st.rulesStale ? 'warn' : 'bright',
        );
        return;
      }
      if (!st.user && st.merchantRows.length === 0 && st.gatewayRows.length === 0 && st.bankRows.length === 0) {
        actions.print('[WARN] No data staged. Run `demo load` or `ingest merchant|gateway|bank` first.', 'warn');
        return;
      }
      await persistAndReconcile(actions, { reconcileFullPool: flagBool(flags, 'full') });
      return;
    }

    // Guard commands requiring an active reconciled batch
    const recon = st.recon;
    if (!recon) {
      actions.print('[WARN] No active batch loaded. Run `demo load` or `ingest` + `recon run` first.', 'warn');
      return;
    }

    // --- Summary & 3-Way Cash Bridge (Signed Exposure Separation) ---
    if (cmd === 'summary') {
      const s = recon.summary;
      const nowMs = Date.now();
      const breached = recon.exceptions.filter(
        (e) =>
          e.workflow_status !== 'Resolved' &&
          e.workflow_status !== 'Written Off' &&
          evaluateSlaRemaining(e.sla_deadline_at, nowMs).state === 'BREACHED',
      ).length;

      actions.print(
        [
          `=== 3-WAY ROLLING RECONCILIATION SUMMARY : ${st.batchCode} ===`,
          `Batch Label : ${st.batchLabel}${st.rulesStale ? '  [STALE RULES — run recon]' : ''}`,
          `Cutoff Ref  : ${formatTimestampIST(recon.cutoffIso)} | SLA: ${st.policy.slaCutoffHours}h | Bank Grace: ${st.policy.bankSettlementGraceDays}bd | Tol: ${formatINR(st.policy.tolerancePaise)} | GST: ${(st.policy.gstRateBps / 100).toFixed(2)}% | TDS: ${(st.policy.tdsRateBps / 100).toFixed(2)}%`,
          '',
          '--- 3-WAY CASH BRIDGE (INTEGER PAISE EXACT) ---',
          ...formatAsciiTable(
            [
              { header: 'LEDGER LEG' },
              { header: 'RECORDS', align: 'right' },
              { header: 'AMOUNT (INR)', align: 'right' },
              { header: 'NOTES' },
            ],
            [
              ['1. Merchant Captured Gross', `${s.capturedMerchantOrders} (excl ${s.nonCapturedExcludedCount})`, formatINR(s.totalMerchantGrossPaise), 'Non-captured FAILED/PENDING excluded'],
              ['2. Merchant Expected Net', String(s.capturedMerchantOrders), formatINR(s.totalMerchantExpectedNetPaise), 'Less refunds, tiered MDR & GST'],
              ['3. Gateway Net Settled', String(s.totalGatewayRows), formatINR(s.totalGatewayNetSettledPaise), `Incl. adjustments ${formatSignedINR(s.totalAdjustmentsNetPaise)}`],
              ['4. Bank Statement Credits', String(s.totalBankRows), formatINR(s.totalBankCreditedPaise), 'Confirmed UTR bank inflows'],
              ['Leg 1 Variance (GW - Merch)', '-', formatSignedINR(s.leg1VariancePaise), 'Order / fee / refund / dup variance'],
              ['Leg 2 Variance (Bank - GW)', '-', formatSignedINR(s.leg2BankVariancePaise), 'Missing bank UTR / short credit'],
              ['Receivable At-Risk (Open)', String(s.openExceptionsCount), formatINR(s.receivableAtRiskPaise), `Money owed to us | P0/P1: ${s.p0HighCount} | Breached: ${breached}`],
              ['Unallocated Cash Liability', '-', formatINR(s.unallocatedCashLiabilityPaise), 'Unexplained bank credits / orphans (never netted)'],
              ['Rolling Pending Bank (T+N)', String(s.rollingPendingBankCount), formatINR(s.rollingPendingBankPaise), 'Within NEFT/RTGS business-day grace window'],
              ['3-Way Verified Match Rate', `${s.threeWayVerifiedCount}/${s.capturedMerchantOrders}`, `${s.threeWayRatePct.toFixed(1)}%`, `Carry-forwards auto-closed: ${s.autoClosedCarryForwardCount}`],
            ],
          ),
          '',
          '--- EXCEPTION BREAKDOWN BY CATEGORY ---',
          ...formatAsciiTable(
            [
              { header: 'EXCEPTION TYPE' },
              { header: 'COUNT', align: 'right' },
              { header: 'EXPOSURE (INR)', align: 'right' },
              { header: 'TIMING MONITOR', align: 'right' },
            ],
            s.byCategory
              .filter((c) => c.count > 0)
              .map((c) => [
                c.type,
                String(c.count),
                formatINR(c.exposurePaise),
                c.pendingTimingPaise > 0 ? formatINR(c.pendingTimingPaise) : '-',
              ]),
          ),
          '',
          '--- PAYMENT RAIL & MULTI-GATEWAY BREAKDOWN ---',
          ...formatAsciiTable(
            [
              { header: 'PAYMENT RAIL' },
              { header: 'ORDERS', align: 'right' },
              { header: 'MATCH %', align: 'right' },
              { header: 'GROSS VOLUME', align: 'right' },
              { header: 'FEE VARIANCE', align: 'right' },
              { header: 'OPEN EXC', align: 'right' },
            ],
            s.byRail
              .filter((r) => r.orderCount > 0 || r.openExceptions > 0)
              .map((r) => [
                r.rail,
                String(r.orderCount),
                `${r.matchedPct.toFixed(1)}%`,
                formatINR(r.grossVolumePaise),
                formatSignedINR(r.feeVariancePaise),
                String(r.openExceptions),
              ]),
          ),
          '',
          ...formatAsciiTable(
            [
              { header: 'GATEWAY' },
              { header: 'ROWS', align: 'right' },
              { header: 'SALES NET (INR)', align: 'right' },
              { header: 'ADJUSTMENTS', align: 'right' },
              { header: 'OPEN EXC', align: 'right' },
            ],
            s.byGateway.map((g) => [
              g.gateway.toUpperCase(),
              String(g.settlementCount),
              formatINR(g.netSettledPaise),
              formatSignedINR(g.adjustmentsPaise),
              String(g.openExceptions),
            ]),
          ),
        ],
      );
      return;
    }

    // --- Paginated Exceptions Queue ---
    if (cmd === 'exceptions') {
      const page = Math.max(1, Number(flagStr(flags, 'page') ?? 1));
      const limit = Math.min(Math.max(1, Number(flagStr(flags, 'limit') ?? 25)), 100);
      const typeFilter = flagStr(flags, 'type')?.toUpperCase();
      const railFilter = flagStr(flags, 'rail')
        ? normalizePaymentRail(flagStr(flags, 'rail')!)
        : undefined;
      const gwFilter = flagStr(flags, 'gw')?.toLowerCase();
      const statusFilter = flagStr(flags, 'status')?.toLowerCase();
      const sevFilter = flagStr(flags, 'sev')?.toUpperCase();
      const assignedFilter = flagStr(flags, 'assigned')?.toLowerCase();
      const minInr = Number(flagStr(flags, 'min-inr') ?? 0);
      const slaFilter = flagStr(flags, 'sla')?.toLowerCase();
      const nowMs = Date.now();

      let list: ExceptionItem[];
      let total: number;
      let totalPages: number;

      if (st.user && st.batchId) {
        const qs = new URLSearchParams({
          batchId: String(st.batchId),
          page: String(page),
          limit: String(limit),
        });
        if (typeFilter) qs.set('type', typeFilter);
        if (railFilter && railFilter !== 'UNKNOWN') qs.set('rail', railFilter);
        if (gwFilter) qs.set('gateway', gwFilter);
        if (statusFilter) qs.set('status', statusFilter);
        if (sevFilter) qs.set('sev', sevFilter);
        if (assignedFilter) qs.set('assignedTo', assignedFilter);
        if (minInr > 0) qs.set('minInr', String(minInr));
        if (slaFilter === 'breached' || slaFilter === 'ok') qs.set('sla', slaFilter);
        const res = await authFetch(`/api/exceptions?${qs.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to query exceptions');
        list = data.items;
        total = data.total;
        totalPages = data.totalPages;
      } else {
        const filtered = recon.exceptions.filter((e) => {
          if (typeFilter && !e.exception_type.includes(typeFilter)) return false;
          if (railFilter && e.payment_rail !== railFilter) return false;
          if (gwFilter && e.gateway !== gwFilter) return false;
          if (statusFilter && !e.workflow_status.toLowerCase().includes(statusFilter)) return false;
          if (sevFilter && e.sla_severity !== sevFilter) return false;
          if (assignedFilter && !(e.assigned_to ?? '').toLowerCase().includes(assignedFilter)) return false;
          if (minInr > 0 && e.exposure_paise < rupeesToPaise(minInr)) return false;
          if (slaFilter) {
            const sla = evaluateSlaRemaining(e.sla_deadline_at, nowMs);
            if (slaFilter === 'breached' && sla.state !== 'BREACHED') return false;
            if (slaFilter === 'due' && sla.state !== 'DUE_SOON') return false;
          }
          return true;
        });
        total = filtered.length;
        totalPages = Math.max(1, Math.ceil(total / limit));
        list = filtered.slice((page - 1) * limit, page * limit);
      }

      if (list.length === 0) {
        actions.print('No exceptions match the specified filters.', 'muted');
        return;
      }

      const tableLines = formatAsciiTable(
        [
          { header: 'SEV' },
          { header: 'ORDER ID' },
          { header: 'GW' },
          { header: 'EXCEPTION TYPE' },
          { header: 'SIDE' },
          { header: 'VARIANCE', align: 'right' },
          { header: 'STATUS' },
          { header: 'OWNER', maxWidth: 16 },
          { header: 'SLA' },
        ],
        list.map((e) => {
          const sla = evaluateSlaRemaining(e.sla_deadline_at, nowMs);
          const closed = e.workflow_status === 'Resolved' || e.workflow_status === 'Written Off';
          const sideTag =
            e.exposure_side === 'UNALLOCATED_CASH_LIABILITY'
              ? 'LIAB'
              : e.exposure_side === 'TIMING_ONLY'
                ? 'TIME'
                : 'RECV';
          return [
            e.sla_severity,
            e.order_id,
            e.gateway.toUpperCase().slice(0, 8),
            e.exception_type,
            sideTag,
            formatSignedINR(e.financial_variance_paise),
            e.workflow_status,
            e.assigned_to ? e.assigned_to.split('@')[0] : '-',
            closed ? '[CLOSED]' : `${sla.formatted} ${sla.tag}`,
          ];
        }),
      );

      actions.printTyped(
        tableLines.map((line) => {
          let tone: TerminalTone = 'normal';
          if (line.includes('[BREACHED]') || line.includes('| P0 ')) tone = 'error';
          else if (line.includes('[DUE SOON]') || line.includes('Pending Approval')) tone = 'warn';
          else if (line.startsWith('+---') || line.includes('| SEV ')) tone = 'muted';
          return { text: line, tone };
        }),
      );
      actions.print(
        `Page ${page}/${totalPages} (${list.length} shown of ${total} matching). Use \`--page ${Math.min(page + 1, totalPages)}\` or \`inspect <order_id | utr>\`.`,
        'muted',
      );
      return;
    }

    // --- Inspect 3-Way Diff OR Consolidated Multi-Order Bulk UTR View (Audit Item #22) ---
    if (cmd === 'inspect') {
      const target = args[0];
      if (!target) {
        actions.print('Usage: inspect <order_id | utr>', 'warn');
        return;
      }

      let cloudException: ExceptionItem | null = null;
      let cloudMatched: MatchedLedgerItem | null = null;

      if (st.user && st.batchId) {
        const res = await authFetch(
          `/api/inspect/${encodeURIComponent(target)}?batchId=${st.batchId}`,
        );
        if (res.ok) {
          const data = await res.json();
          const insp = data.inspection;
          if (insp.kind === 'UTR_CONSOLIDATED') {
            const totalBank = insp.bankRecords.reduce(
              (s: number, b: { credit_paise: number; debit_paise: number }) => s + b.credit_paise - b.debit_paise,
              0,
            );
            const totalGw = insp.gatewaySettlements.reduce(
              (s: number, g: { net_settled_paise: number }) => s + g.net_settled_paise,
              0,
            );
            const allocPaise = Number(insp.allocatedPaise ?? 0);
            actions.print([
              `=== CONSOLIDATED BULK UTR INSPECTION : ${insp.utr} ===`,
              `Bank Credit Total : ${formatINR(totalBank)} (${insp.bankRecords.length} bank row(s))`,
              `Gateway Sum Total : ${formatINR(totalGw)} (${insp.gatewaySettlements.length} gateway row(s))`,
              `Leg-2 Variance    : ${formatSignedINR(totalBank - totalGw)} | Allocated Proof: ${formatINR(allocPaise)} | Remaining Free: ${formatINR(Math.max(0, totalBank - allocPaise))}`,
              `3-Way Matched     : ${insp.matchedCount} orders${insp.matchedOrderIds.length ? ` (${insp.matchedOrderIds.slice(0, 8).join(', ')}${insp.matchedCount > 8 ? '...' : ''})` : ''}`,
              `Quarantined Exc   : ${insp.exceptions.length} exceptions`,
              '',
              ...formatAsciiTable(
                [
                  { header: 'SETTLEMENT ID' },
                  { header: 'ORDER ID' },
                  { header: 'TYPE' },
                  { header: 'GW' },
                  { header: 'NET SETTLED', align: 'right' },
                  { header: 'DATE' },
                ],
                insp.gatewaySettlements.slice(0, 30).map((g: {
                  settlement_id: string;
                  order_id: string;
                  entry_type: string;
                  gateway: string;
                  net_settled_paise: number;
                  settlement_date: string;
                }) => [
                  g.settlement_id,
                  g.order_id,
                  g.entry_type,
                  g.gateway.toUpperCase(),
                  formatSignedINR(g.net_settled_paise),
                  g.settlement_date,
                ]),
              ),
            ]);
            return;
          }
          if (insp.kind === 'EXCEPTION' && insp.exception) {
            cloudException = insp.exception as ExceptionItem;
          } else if (insp.kind === 'MATCHED' && insp.matched) {
            cloudMatched = insp.matched as MatchedLedgerItem;
          }
        }
      }

      // Local / multi-record UTR check when not already resolved by PostgreSQL
      const qLower = target.toLowerCase();
      if (!cloudException && !cloudMatched) {
      const utrBankRows = st.bankRows.filter((b) => b.utr_number.toLowerCase() === qLower);
      const utrGwRows = st.gatewayRows.filter((g) => g.utr_number.toLowerCase() === qLower);
      const utrMatched = recon.matched.filter((m) => m.utr_number.toLowerCase() === qLower);
      const utrExcs = recon.exceptions.filter((e) =>
        e.utr_numbers.some((u) => u.toLowerCase() === qLower),
      );
      if (utrBankRows.length > 0 || utrGwRows.length > 1 || utrMatched.length > 1) {
        const totalBank = utrBankRows.reduce((s, b) => s + b.credit_paise - b.debit_paise, 0);
        const totalGw = utrGwRows.reduce((s, g) => s + g.net_settled_paise, 0);
        actions.print(
          [
            `=== CONSOLIDATED BULK UTR INSPECTION : ${target.toUpperCase()} ===`,
            `Bank Statement Total : ${formatINR(totalBank)} (${utrBankRows.length} bank row(s))`,
            `Gateway Net Sum      : ${formatINR(totalGw)} (${utrGwRows.length} settlement row(s))`,
            `Leg-2 UTR Variance   : ${formatSignedINR(totalBank - totalGw)}`,
            `3-Way Verified Orders: ${utrMatched.length} | Quarantined Exceptions: ${utrExcs.length}`,
            '',
            ...(utrBankRows.length > 0
              ? [
                  '--- BANK STATEMENT ENTRIES ---',
                  ...formatAsciiTable(
                    [{ header: 'BANK TXN ID' }, { header: 'VALUE DATE' }, { header: 'CREDIT', align: 'right' }, { header: 'NARRATION', maxWidth: 44 }],
                    utrBankRows.map((b) => [b.bank_txn_id, b.value_date, formatINR(b.credit_paise), b.narration]),
                  ),
                  '',
                ]
              : []),
            '--- GATEWAY SETTLEMENTS UNDER THIS UTR ---',
            ...formatAsciiTable(
              [{ header: 'SETTLEMENT ID' }, { header: 'ORDER ID' }, { header: 'TYPE' }, { header: 'GW' }, { header: 'NET SETTLED', align: 'right' }, { header: 'STATUS' }],
              utrGwRows.slice(0, 30).map((g) => [
                g.settlement_id,
                g.order_id,
                g.entry_type,
                g.gateway.toUpperCase(),
                formatSignedINR(g.net_settled_paise),
                utrExcs.some((e) => e.order_id === g.order_id) ? '[QUARANTINED]' : '[VERIFIED]',
              ]),
            ),
          ],
        );
        return;
      }
      }

      const exc = cloudException ?? findExceptionByQuery(recon.exceptions, target);
      if (!exc) {
        const m = cloudMatched ?? recon.matched.find((x) => x.order_id.toLowerCase() === qLower);
        if (m) {
          actions.print(
            [
              `[3-WAY VERIFIED MATCH] ${m.order_id} | Gateway=${m.gateway.toUpperCase()} | Rail=${m.payment_rail} (${m.card_network} @ ${(m.applied_mdr_bps / 100).toFixed(2)}%)`,
              ...formatAsciiTable(
                [{ header: 'FIELD' }, { header: 'VALUE', align: 'right' }],
                [
                  ['Merchant Gross', formatINR(m.gross_amount_paise)],
                  ['Refund', formatINR(m.refund_amount_paise)],
                  ['MDR (Expected / Actual)', `${formatINR(m.expected_mdr_paise)} / ${formatINR(m.actual_mdr_paise)}`],
                  ['GST (Expected / Actual)', `${formatINR(m.expected_gst_paise)} / ${formatINR(m.actual_gst_paise)}`],
                  ['Gateway Net Settled', formatINR(m.actual_net_settled_paise)],
                  ['Bank UTR Credit Confirmed', `${formatINR(m.bank_utr_credit_paise)} (${m.utr_number})`],
                  ['Bank Txn ID / Date', `${m.bank_txn_id} / ${m.bank_value_date}`],
                ],
              ),
            ],
            'bright',
          );
          return;
        }
        actions.print(`[ERR] Order or UTR "${target}" not found in active batch.`, 'error');
        return;
      }

      const sla = evaluateSlaRemaining(exc.sla_deadline_at);
      const out: Array<{ text: string; tone?: TerminalTone }> = [
        {
          text: `=== 3-WAY DETERMINISTIC DIFF : ${exc.order_id} (${EXCEPTION_LABELS[exc.exception_type]}) ===`,
          tone: 'bright',
        },
        {
          text: `Type=${exc.exception_type} | Side=${exc.exposure_side} | Severity=${exc.sla_severity} | SLA=${sla.formatted} ${sla.tag} | Status=${exc.workflow_status}${exc.assigned_to ? ` | Owner=${exc.assigned_to}` : ''}`,
          tone: sla.state === 'BREACHED' ? 'error' : sla.state === 'DUE_SOON' ? 'warn' : 'normal',
        },
        {
          text: `Gateway=${exc.gateway.toUpperCase()} | Rail=${exc.payment_rail} | Network=${exc.card_network} | Applied MDR=${(exc.applied_mdr_bps / 100).toFixed(2)}% | UTRs=${exc.utr_numbers.join(', ') || 'NONE'}${exc.linked_bank_utr ? ` | Proof UTR=${exc.linked_bank_utr}` : ''}`,
          tone: 'muted',
        },
        { text: `Finding: ${exc.deterministic_reason}`, tone: 'normal' },
        { text: '', tone: 'normal' },
      ];

      const diffTable = formatAsciiTable(
        [
          { header: 'LINE ITEM' },
          { header: 'MERCHANT LEG', align: 'right' },
          { header: 'GATEWAY LEG', align: 'right' },
          { header: 'BANK LEG', align: 'right' },
          { header: 'VARIANCE (PAISE)', align: 'right' },
        ],
        [
          [
            'Gross Amount',
            exc.merchant_record ? formatINR(exc.merchant_record.gross_amount_paise) : 'MISSING',
            exc.gateway_records.length > 0
              ? formatINR(exc.gateway_records.reduce((s, r) => s + r.gross_amount_paise, 0))
              : 'MISSING',
            '-',
            '-',
          ],
          [
            'Refund Amount',
            exc.merchant_record ? formatINR(exc.merchant_record.refund_amount_paise) : '-',
            exc.gateway_records.length > 0
              ? formatINR(exc.gateway_records.reduce((s, r) => s + r.refund_amount_paise, 0))
              : '-',
            '-',
            '-',
          ],
          [
            'Contracted vs Actual MDR',
            formatINR(exc.expected_mdr_paise),
            formatINR(exc.actual_mdr_paise),
            '-',
            formatPaiseRaw(exc.expected_mdr_paise - exc.actual_mdr_paise),
          ],
          [
            'Expected vs Actual GST',
            formatINR(exc.expected_gst_paise),
            formatINR(exc.actual_gst_paise),
            '-',
            formatPaiseRaw(exc.expected_gst_paise - exc.actual_gst_paise),
          ],
          [
            'Net Settled / Bank Credit',
            formatINR(exc.expected_net_paise),
            formatINR(exc.actual_net_settled_paise),
            exc.bank_records.length > 0 ? formatINR(exc.bank_credited_paise) : 'UNCREDITED',
            `${formatSignedINR(exc.financial_variance_paise)} (${formatPaiseRaw(exc.financial_variance_paise)})`,
          ],
        ],
      );
      diffTable.forEach((l) => out.push({ text: l, tone: 'normal' }));

      if (exc.resolution_note) {
        out.push({ text: `Resolution Note: ${exc.resolution_note}`, tone: 'bright' });
      }
      if (exc.comments && exc.comments.length > 0) {
        out.push({ text: '', tone: 'normal' });
        out.push({ text: `--- COMMENTS (${exc.comments.length}) ---`, tone: 'muted' });
        exc.comments.forEach((c) => {
          out.push({
            text: `  [${formatTimestampIST(c.created_at)}] ${c.author_email} (${c.author_role}): ${c.body}`,
            tone: 'normal',
          });
        });
      }
      if (exc.triage) {
        out.push({ text: '', tone: 'normal' });
        out.push({ text: `--- GEMINI AI TRIAGE (${exc.triage.model}) ---`, tone: 'bright' });
        out.push({
          text: `Severity: ${exc.triage.severity} | Owner: ${exc.triage.owner_team} | Suggested SLA: ${exc.triage.sla_hours}h`,
          tone: 'warn',
        });
        out.push({ text: `Hypothesis: ${exc.triage.root_cause_hypothesis}`, tone: 'normal' });
        exc.triage.recommended_steps.forEach((s, i) =>
          out.push({ text: `  ${i + 1}. ${s}`, tone: 'normal' }),
        );
      }
      out.push({
        text: `Actions: \`triage ${exc.order_id}\` | \`assign ${exc.order_id} ops@co.in\` | \`status ${exc.order_id} resolved --bank-utr <UTR> --note "..."\` | \`writeoff request ${exc.order_id} --note "..."\``,
        tone: 'muted',
      });
      actions.printTyped(out);
      return;
    }

    // --- Adjustments Ledger ---
    if (cmd === 'adjustments') {
      const typeFilter = flagStr(flags, 'type')?.toUpperCase();
      const rows = recon.adjustments.filter(
        (a) => !typeFilter || a.adjustment_type.includes(typeFilter),
      );
      if (rows.length === 0) {
        actions.print('No settlement adjustments match filter.', 'muted');
        return;
      }
      actions.print(
        formatAsciiTable(
          [
            { header: 'SETTLEMENT ID' },
            { header: 'ORDER ID' },
            { header: 'GW' },
            { header: 'ADJUSTMENT TYPE' },
            { header: 'AMOUNT', align: 'right' },
            { header: 'GST ITC', align: 'right' },
            { header: 'BANK UTR' },
            { header: 'CONFIRMED' },
          ],
          rows.map((a) => [
            a.settlement_id,
            a.order_id,
            a.gateway.toUpperCase(),
            a.adjustment_type,
            formatSignedINR(a.amount_paise),
            a.gst_paise > 0 ? formatINR(a.gst_paise) : '-',
            a.utr_number,
            a.bank_confirmed ? '[BANK OK]' : '[PENDING]',
          ]),
        ),
      );
      return;
    }

    // --- Chargeback Representment Lifecycle (Audit Item #23) ---
    if (cmd === 'chargebacks') {
      const sub = args[0]?.toLowerCase() ?? 'list';
      if (sub === 'list') {
        const statusFilter = flagStr(flags, 'status');
        let list = st.chargebacks;
        if (st.user) {
          const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
          const res = await authFetch(`/api/chargebacks${qs}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to load chargebacks');
          list = data.cases;
          actions.setState((prev) => ({ ...prev, chargebacks: list }));
        } else if (statusFilter) {
          list = list.filter((c) => c.case_status.toLowerCase() === statusFilter.toLowerCase());
        }

        if (list.length === 0) {
          actions.print('No chargeback cases tracked.', 'muted');
          return;
        }
        actions.print(
          formatAsciiTable(
            [
              { header: 'CASE CODE' },
              { header: 'ORDER ID' },
              { header: 'GW' },
              { header: 'ARN' },
              { header: 'AMOUNT', align: 'right' },
              { header: 'DEADLINE' },
              { header: 'STATUS' },
              { header: 'EVIDENCE', maxWidth: 20 },
            ],
            list.map((c) => [
              c.case_code,
              c.order_id,
              c.gateway.toUpperCase(),
              c.arn,
              formatINR(c.amount_paise),
              c.representment_deadline,
              c.case_status,
              c.evidence_ref ?? '-',
            ]),
          ),
        );
        return;
      }

      if (sub === 'update' && args[1]) {
        const key = args[1];
        const caseStatus = flagStr(flags, 'status')?.toUpperCase() as
          | ChargebackCaseItem['case_status']
          | undefined;
        const evidenceRef = flagStr(flags, 'evidence');
        const arn = flagStr(flags, 'arn');
        const reversalUtr = flagStr(flags, 'reversal-utr');
        const notes = flagStr(flags, 'note');

        if (st.user) {
          const res = await authFetch(`/api/chargebacks/${encodeURIComponent(key)}`, {
            method: 'PATCH',
            body: JSON.stringify({ caseStatus, evidenceRef, arn, reversalUtr, notes }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Chargeback update failed');
          actions.setState((prev) => ({
            ...prev,
            chargebacks: prev.chargebacks.map((c) =>
              c.id === data.chargeback.id ? data.chargeback : c,
            ),
          }));
          actions.print(
            `[OK] Chargeback ${data.chargeback.case_code} -> ${data.chargeback.case_status} (evidence=${data.chargeback.evidence_ref ?? '-'}${data.chargeback.reversal_utr ? `, reversalUTR=${data.chargeback.reversal_utr}` : ''}).`,
            'bright',
          );
          return;
        }

        let found = false;
        actions.setState((prev) => ({
          ...prev,
          chargebacks: prev.chargebacks.map((c) => {
            if (
              c.case_code.toLowerCase() === key.toLowerCase() ||
              c.order_id.toLowerCase() === key.toLowerCase()
            ) {
              found = true;
              return {
                ...c,
                case_status: caseStatus ?? c.case_status,
                evidence_ref: evidenceRef ?? c.evidence_ref,
                arn: arn ?? c.arn,
                reversal_utr: reversalUtr ?? c.reversal_utr,
                notes: notes ? `${c.notes} | ${notes}` : c.notes,
                updated_at: new Date().toISOString(),
              };
            }
            return c;
          }),
        }));
        if (!found) {
          actions.print(`[ERR] Chargeback "${key}" not found.`, 'error');
          return;
        }
        appendLocalAudit(actions, 'CHARGEBACK_UPDATED', key, `status=${caseStatus ?? 'UNCHANGED'}`);
        actions.print(`[OK] Updated chargeback case ${key}.`, 'bright');
        return;
      }

      actions.print('Usage: chargebacks list [--status OPEN] | chargebacks update <case|order> --status EVIDENCE_SUBMITTED --evidence "POD-123" [--reversal-utr <UTR>]', 'warn');
      return;
    }

    // --- Paginated Matched 3-Way Ledger ---
    if (cmd === 'matched') {
      const page = Math.max(1, Number(flagStr(flags, 'page') ?? 1));
      const limit = Math.min(Math.max(1, Number(flagStr(flags, 'limit') ?? 20)), 100);
      const railFilter = flagStr(flags, 'rail')
        ? normalizePaymentRail(flagStr(flags, 'rail')!)
        : undefined;
      const gwFilter = flagStr(flags, 'gw')?.toLowerCase();
      const utrFilter = flagStr(flags, 'utr');

      let list: MatchedLedgerItem[];
      let total: number;
      let totalPages: number;

      if (st.user && st.batchId) {
        const qs = new URLSearchParams({
          batchId: String(st.batchId),
          page: String(page),
          limit: String(limit),
        });
        if (railFilter && railFilter !== 'UNKNOWN') qs.set('rail', railFilter);
        if (gwFilter) qs.set('gateway', gwFilter);
        if (utrFilter) qs.set('utr', utrFilter);
        const res = await authFetch(`/api/matched?${qs.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to query matched ledger');
        list = data.items;
        total = data.total;
        totalPages = data.totalPages;
      } else {
        const filtered = recon.matched.filter((m) => {
          if (railFilter && m.payment_rail !== railFilter) return false;
          if (gwFilter && m.gateway !== gwFilter) return false;
          if (utrFilter && !m.utr_number.toLowerCase().includes(utrFilter.toLowerCase())) return false;
          return true;
        });
        total = filtered.length;
        totalPages = Math.max(1, Math.ceil(total / limit));
        list = filtered.slice((page - 1) * limit, page * limit);
      }

      actions.print(
        formatAsciiTable(
          [
            { header: 'ORDER ID' },
            { header: 'GW' },
            { header: 'RAIL / NETWORK', maxWidth: 22 },
            { header: 'MDR%', align: 'right' },
            { header: 'GROSS', align: 'right' },
            { header: 'NET SETTLED', align: 'right' },
            { header: 'BANK UTR' },
            { header: '3-WAY' },
          ],
          list.map((m) => [
            m.order_id,
            m.gateway.toUpperCase(),
            `${m.payment_rail}/${m.card_network}`,
            `${(m.applied_mdr_bps / 100).toFixed(2)}%`,
            formatINR(m.gross_amount_paise),
            formatINR(m.actual_net_settled_paise),
            m.utr_number,
            m.three_way_verified ? '[3-WAY OK]' : '[LEG1 ONLY]',
          ]),
        ),
      );
      actions.print(
        `Page ${page}/${totalPages} (${list.length} shown of ${total} 3-way verified orders).`,
        'muted',
      );
      return;
    }

    // --- Live SLA Monitor (Audit #25: Direct PostgreSQL pagination when authenticated) ---
    if (cmd === 'sla') {
      if (flagBool(flags, 'watch')) {
        actions.startWatchSla();
        return;
      }
      const page = Math.max(1, Number(flagStr(flags, 'page') ?? 1));
      const limit = Math.min(Math.max(1, Number(flagStr(flags, 'limit') ?? 25)), 100);
      const nowMs = Date.now();
      let slice: ExceptionItem[];
      if (st.user && st.batchId) {
        const qs = new URLSearchParams({
          batchId: String(st.batchId),
          page: String(page),
          limit: String(limit),
          status: 'Open',
        });
        const res = await authFetch(`/api/exceptions?${qs.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to query SLA queue');
        slice = data.items as ExceptionItem[];
      } else {
        const open = recon.exceptions.filter(
          (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
        );
        slice = open.slice((page - 1) * limit, page * limit);
      }
      const lines = formatAsciiTable(
        [
          { header: 'SEV' },
          { header: 'ORDER ID' },
          { header: 'EXCEPTION TYPE' },
          { header: 'EXPOSURE', align: 'right' },
          { header: 'DEADLINE (IST)' },
          { header: 'REMAINING' },
          { header: 'SLA STATE' },
        ],
        slice.map((e) => {
          const sla = evaluateSlaRemaining(e.sla_deadline_at, nowMs);
          return [
            e.sla_severity,
            e.order_id,
            e.exception_type,
            formatINR(e.exposure_paise),
            formatTimestampIST(e.sla_deadline_at),
            sla.formatted,
            sla.tag,
          ];
        }),
      );
      actions.printTyped(
        lines.map((line) => ({
          text: line,
          tone: line.includes('[BREACHED]')
            ? 'error'
            : line.includes('[DUE SOON]')
              ? 'warn'
              : line.startsWith('+---')
                ? 'muted'
                : 'normal',
        })),
      );
      actions.print('Tip: Run `sla --watch` for live 1-second ticking SLA countdown monitor.', 'muted');
      return;
    }

    // --- PII-Scrubbed Gemini AI Triage & Deterministic Local Sandbox Triage (Audits #23, #25, #26) ---
    if (cmd === 'triage') {
      if (flagBool(flags, 'batch')) {
        const limit = Math.min(Number(flagStr(flags, 'limit') ?? 3), 10);
        const targets = recon.exceptions
          .filter(
            (e) =>
              !e.triage &&
              e.workflow_status !== 'Resolved' &&
              e.workflow_status !== 'Written Off',
          )
          .slice(0, limit);
        if (targets.length === 0) {
          actions.print('No untriaged open exceptions remaining.', 'muted');
          return;
        }
        if (!st.user) {
          actions.print(`Running deterministic local triage on ${targets.length} sandbox exceptions...`, 'muted');
          for (const exc of targets) {
            const triage = buildDeterministicLocalTriage(exc);
            actions.setState((prev) => {
              if (!prev.recon) return prev;
              return {
                ...prev,
                recon: {
                  ...prev.recon,
                  exceptions: prev.recon.exceptions.map((e) =>
                    e.id === exc.id ? { ...e, triage } : e,
                  ),
                },
              };
            });
            actions.print(
              `  [OK] ${exc.order_id} -> ${triage.severity} | Owner: ${triage.owner_team} | ${triage.ops_ticket_title}`,
              'bright',
            );
          }
          return;
        }
        actions.print(`Running PII-scrubbed Gemini batch triage (concurrency=2) on ${targets.length} exceptions...`, 'muted');
        const results = await requestBatchAiTriage(targets);
        for (const r of results) {
          if (r.error || !r.triage) {
            actions.print(`  [ERR] ${r.orderId}: ${r.error || 'Triage failed'}`, 'error');
            continue;
          }
          actions.setState((prev) => {
            if (!prev.recon) return prev;
            return {
              ...prev,
              recon: {
                ...prev.recon,
                exceptions: prev.recon.exceptions.map((e) =>
                  e.order_id === r.orderId ? { ...e, triage: r.triage } : e,
                ),
              },
            };
          });
          actions.print(
            `  [OK] ${r.orderId} -> ${r.triage.severity} | Owner: ${r.triage.owner_team} | ${r.triage.ops_ticket_title}`,
            'bright',
          );
        }
        return;
      }

      const target = args[0];
      if (!target) {
        actions.print('Usage: triage <order_id> | triage --batch [--limit 5]', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (!exc && !st.user) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }

      let triage;
      const displayTarget = exc?.order_id ?? target;
      if (!st.user && exc) {
        actions.print(`Running deterministic local triage (${exc.order_id}) [LOCAL_SANDBOX]...`, 'muted');
        triage = buildDeterministicLocalTriage(exc);
      } else if (exc) {
        actions.print(`Calling PII-scrubbed Gemini triage (${exc.order_id})...`, 'muted');
        triage = await requestAiTriage(exc);
      } else {
        actions.print(`Calling PII-scrubbed Gemini triage via PostgreSQL lookup (${target})...`, 'muted');
        triage = await requestAiTriageByTarget(target, st.batchId);
      }

      if (exc) {
        actions.setState((prev) => {
          if (!prev.recon) return prev;
          return {
            ...prev,
            recon: {
              ...prev.recon,
              exceptions: prev.recon.exceptions.map((e) =>
                e.id === exc.id ? { ...e, triage } : e,
              ),
            },
          };
        });
      }
      actions.print(
        [
          `=== OPERATIONAL TRIAGE : ${displayTarget} (${triage.model}) ===`,
          `Severity   : ${triage.severity} (SLA ${triage.sla_hours}h)`,
          `Owner Team : ${triage.owner_team}`,
          `Hypothesis : ${triage.root_cause_hypothesis}`,
          'Next Steps :',
          ...triage.recommended_steps.map((s, i) => `  ${i + 1}. ${s}`),
          '',
          `Jira Ticket: ${triage.ops_ticket_title}`,
          '--- ESCALATION EMAIL DRAFT ---',
          triage.gateway_escalation_email,
          '------------------------------',
        ],
        'bright',
      );
      return;
    }

    // --- Workflow Status Transitions (Single + Bulk + High-Value UTR/Checker Governance) ---
    if (cmd === 'status') {
      const statusMap: Record<string, WorkflowStatus> = {
        open: 'Open',
        investigating: 'Investigating',
        escalated: 'Escalated',
        resolved: 'Resolved',
        written_off: 'Written Off',
        'written-off': 'Written Off',
      };

      if (flagBool(flags, 'bulk')) {
        const toRaw = (flagStr(flags, 'to') ?? args[0] ?? '').toLowerCase();
        const targetStatus = statusMap[toRaw];
        const filterType = flagStr(flags, 'type')?.toUpperCase();
        const filterSev = flagStr(flags, 'sev')?.toUpperCase();
        const note = flagStr(flags, 'note');
        if (!targetStatus || targetStatus === 'Resolved' || targetStatus === 'Written Off') {
          actions.print(
            'Usage: status --bulk --type <EXCEPTION_TYPE> --to <open|investigating|escalated> [--sev P2] [--note "..."]',
            'warn',
          );
          return;
        }
        if (st.user && st.batchId) {
          const res = await authFetch('/api/exceptions/bulk-status', {
            method: 'PATCH',
            body: JSON.stringify({
              batchId: st.batchId,
              filterType,
              filterSev,
              targetStatus,
              note,
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Bulk update failed');
          actions.print(`[OK] Bulk moved ${data.updatedCount} exceptions -> ${targetStatus}.`, 'bright');
          await refreshCloudState(actions);
          return;
        }
        let count = 0;
        actions.setState((prev) => {
          if (!prev.recon) return prev;
          const updated = prev.recon.exceptions.map((e) => {
            if (
              e.workflow_status === 'Pending Approval' ||
              e.workflow_status === 'Resolved' ||
              e.workflow_status === 'Written Off'
            ) {
              return e;
            }
            if (filterType && !e.exception_type.includes(filterType)) return e;
            if (filterSev && e.sla_severity !== filterSev) return e;
            count++;
            return { ...e, workflow_status: targetStatus };
          });
          return {
            ...prev,
            recon: {
              ...prev.recon,
              exceptions: updated,
              summary: recomputeSummaryForExceptions(prev.recon.summary, updated),
            },
          };
        });
        appendLocalAudit(actions, 'BULK_STATUS_CHANGED', filterType ?? '*', `Moved ${count} -> ${targetStatus}`);
        actions.print(`[OK] Bulk moved ${count} exceptions -> ${targetStatus}.`, 'bright');
        return;
      }

      const target = args[0];
      const rawStatus = args[1]?.toLowerCase();
      const note = flagStr(flags, 'note');
      const bankUtr = flagStr(flags, 'bank-utr');
      const nextStatus = rawStatus ? statusMap[rawStatus] : undefined;

      if (!target || !nextStatus) {
        actions.print(
          'Usage: status <order_id> <open|investigating|escalated|resolved> [--note "..."] [--bank-utr <UTR>]',
          'warn',
        );
        return;
      }

      const exc = findExceptionByQuery(recon.exceptions, target);
      if (st.user) {
        const apiTarget = exc?.db_id ? String(exc.db_id) : target;
        const res = await authFetch(`/api/exceptions/${encodeURIComponent(apiTarget)}/status`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: nextStatus,
            note,
            linkedBankUtr: bankUtr,
            batchId: st.batchId ?? undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Status update failed');
        if (data.mode === 'PENDING_APPROVAL') {
          actions.print(`[MAKER-CHECKER] ${data.message}`, 'warn');
        } else {
          actions.print(`[OK] ${data.orderId ?? target} transitioned to ${data.status}.`, 'bright');
        }
        await refreshCloudState(actions);
        return;
      }

      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }

      // Local sandbox enforces the exact same Maker-Checker governance guards!
      if (exc.workflow_status === 'Pending Approval') {
        actions.print(
          '[POLICY] Exception is Pending Approval and locked until reviewed by a Checker.',
          'error',
        );
        return;
      }
      if (nextStatus === 'Written Off') {
        actions.print(
          '[POLICY] Direct write-off is disabled. Use `writeoff request <order_id> --note "..."`.',
          'warn',
        );
        return;
      }
      if (nextStatus === 'Resolved') {
        if (!note || note.trim().length < 4) {
          actions.print('[ERR] Resolution requires --note "..." (min 4 chars).', 'error');
          return;
        }
        const isHighRisk =
          exc.sla_severity === 'P0' || exc.exposure_paise >= st.policy.writeoffThresholdPaise;
        let verifiedUtr: string | undefined;
        if (bankUtr) {
          const hit = st.bankRows.find(
            (b) => b.utr_number.toLowerCase() === bankUtr.toLowerCase() && b.credit_paise > 0,
          );
          if (!hit) {
            actions.print(
              `[ERR] Bank UTR proof verification failed: "${bankUtr}" not found with positive credit in bank statements.`,
              'error',
            );
            return;
          }
          verifiedUtr = hit.utr_number;
        }
        if (isHighRisk && !verifiedUtr) {
          const nextId = st.approvals.length + 1;
          actions.setState((prev) => {
            if (!prev.recon) return prev;
            const updated = prev.recon.exceptions.map((e) =>
              e.id === exc.id ? { ...e, workflow_status: 'Pending Approval' as WorkflowStatus } : e,
            );
            return {
              ...prev,
              approvals: [
                {
                  id: nextId,
                  exception_id: nextId,
                  batch_id: 0,
                  order_id: exc.order_id,
                  request_type: 'HIGH_VALUE_RESOLUTION',
                  target_status: 'Resolved',
                  exposure_paise: exc.exposure_paise,
                  requested_by_uid: 'local',
                  requested_by_email: 'local-analyst@tty1',
                  request_note: note.trim(),
                  status: 'Pending',
                  reviewed_by_uid: null,
                  reviewed_by_email: null,
                  review_note: null,
                  created_at: new Date().toISOString(),
                  reviewed_at: null,
                },
                ...prev.approvals,
              ],
              recon: {
                ...prev.recon,
                exceptions: updated,
                summary: recomputeSummaryForExceptions(prev.recon.summary, updated),
              },
            };
          });
          appendLocalAudit(actions, 'HIGH_VALUE_RESOLUTION_REQUESTED', exc.order_id, note.trim());
          actions.print(
            `[MAKER-CHECKER #${nextId}] ${exc.order_id} (${exc.sla_severity}, ${formatINR(exc.exposure_paise)}) queued for Checker approval. Pass --bank-utr <UTR> with verified bank credit to resolve directly.`,
            'warn',
          );
          return;
        }
      }

      actions.setState((prev) => {
        if (!prev.recon) return prev;
        const updated = prev.recon.exceptions.map((e) =>
          e.id === exc.id
            ? {
                ...e,
                workflow_status: nextStatus,
                linked_bank_utr: bankUtr ? bankUtr.toUpperCase() : e.linked_bank_utr,
                resolution_note: note ?? e.resolution_note,
              }
            : e,
        );
        return {
          ...prev,
          recon: {
            ...prev.recon,
            exceptions: updated,
            summary: recomputeSummaryForExceptions(prev.recon.summary, updated),
          },
        };
      });
      appendLocalAudit(actions, 'STATUS_CHANGED', exc.order_id, `${exc.workflow_status} -> ${nextStatus}`);
      actions.print(`[OK] ${exc.order_id} transitioned to ${nextStatus}.`, 'bright');
      return;
    }

    // --- Assign Exception Owner (Audit Item #23) ---
    if (cmd === 'assign') {
      const target = args[0];
      const assigneeEmail = args[1];
      if (!target || !assigneeEmail || !assigneeEmail.includes('@')) {
        actions.print('Usage: assign <order_id> <analyst@company.com>', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (st.user) {
        const apiTarget = exc?.db_id ? String(exc.db_id) : target;
        const res = await authFetch(`/api/exceptions/${encodeURIComponent(apiTarget)}/assign`, {
          method: 'PATCH',
          body: JSON.stringify({ assigneeEmail, batchId: st.batchId ?? undefined }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Assign failed');
        if (exc) {
          actions.setState((prev) => {
            if (!prev.recon) return prev;
            return {
              ...prev,
              recon: {
                ...prev.recon,
                exceptions: prev.recon.exceptions.map((e) =>
                  e.id === exc.id ? { ...e, assigned_to: assigneeEmail.toLowerCase() } : e,
                ),
              },
            };
          });
        }
        actions.print(`[OK] Assigned ${data.orderId ?? target} -> ${assigneeEmail.toLowerCase()}.`, 'bright');
        return;
      }
      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }
      appendLocalAudit(actions, 'EXCEPTION_ASSIGNED', exc.order_id, `Assigned to ${assigneeEmail}`);
      actions.setState((prev) => {
        if (!prev.recon) return prev;
        return {
          ...prev,
          recon: {
            ...prev.recon,
            exceptions: prev.recon.exceptions.map((e) =>
              e.id === exc.id ? { ...e, assigned_to: assigneeEmail.toLowerCase() } : e,
            ),
          },
        };
      });
      actions.print(`[OK] Assigned ${exc.order_id} -> ${assigneeEmail.toLowerCase()}.`, 'bright');
      return;
    }

    // --- Persisted Exception Comments (Audit #25: Direct PostgreSQL target lookup) ---
    if (cmd === 'comment') {
      const target = args[0];
      const body = args.slice(1).join(' ').trim();
      if (!target || body.length < 2) {
        actions.print('Usage: comment <order_id> "<ops comment text>"', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (st.user) {
        const apiTarget = exc?.db_id ? String(exc.db_id) : target;
        const res = await authFetch(`/api/exceptions/${encodeURIComponent(apiTarget)}/comments`, {
          method: 'POST',
          body: JSON.stringify({ body, batchId: st.batchId ?? undefined }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save comment');
        const savedComment = data.comment;
        if (exc) {
          actions.setState((prev) => {
            if (!prev.recon) return prev;
            return {
              ...prev,
              recon: {
                ...prev.recon,
                exceptions: prev.recon.exceptions.map((e) =>
                  e.id === exc.id ? { ...e, comments: [...(e.comments ?? []), savedComment] } : e,
                ),
              },
            };
          });
        }
        actions.print(`[OK] Comment attached to ${savedComment?.order_id ?? target}.`, 'bright');
        return;
      }
      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }
      const savedComment = {
        id: Date.now(),
        order_id: exc.order_id,
        author_email: 'local-sandbox@tty1',
        author_role: 'analyst' as const,
        body,
        created_at: new Date().toISOString(),
      };
      appendLocalAudit(actions, 'COMMENT_ADDED', exc.order_id, body);
      actions.setState((prev) => {
        if (!prev.recon) return prev;
        return {
          ...prev,
          recon: {
            ...prev.recon,
            exceptions: prev.recon.exceptions.map((e) =>
              e.id === exc.id ? { ...e, comments: [...(e.comments ?? []), savedComment] } : e,
            ),
          },
        };
      });
      actions.print(`[OK] Comment attached to ${exc.order_id}.`, 'bright');
      return;
    }

    // --- Maker-Checker Write-Off Governance (Audit #25: Direct PostgreSQL target lookup) ---
    if (cmd === 'writeoff') {
      const sub = args[0]?.toLowerCase();
      const target = args[1];
      const note = flagStr(flags, 'note');
      if (sub !== 'request' || !target || !note) {
        actions.print('Usage: writeoff request <order_id> --note "<justification>"', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (st.user) {
        const res = await authFetch('/api/approvals/writeoff', {
          method: 'POST',
          body: JSON.stringify({
            exceptionId: exc?.db_id,
            target,
            batchId: st.batchId ?? undefined,
            note,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Write-off request failed');
        actions.print(
          `[MAKER-CHECKER] ${data.message}`,
          data.mode === 'PENDING_APPROVAL' ? 'warn' : 'bright',
        );
        await refreshCloudState(actions);
        return;
      }

      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }
      if (
        exc.workflow_status === 'Resolved' ||
        exc.workflow_status === 'Written Off' ||
        exc.workflow_status === 'Pending Approval'
      ) {
        actions.print(
          `[POLICY] Cannot request write-off for ${exc.order_id}: status is already '${exc.workflow_status}'.`,
          'error',
        );
        return;
      }

      if (!st.user) {
        const needsChecker = exc.exposure_paise >= st.policy.writeoffThresholdPaise;
        const nextId = st.approvals.length + 1;
        actions.setState((prev) => {
          if (!prev.recon) return prev;
          const nextStatus: WorkflowStatus = needsChecker ? 'Pending Approval' : 'Written Off';
          const updated = prev.recon.exceptions.map((e) =>
            e.id === exc.id ? { ...e, workflow_status: nextStatus, resolution_note: note } : e,
          );
          return {
            ...prev,
            approvals: needsChecker
              ? [
                  {
                    id: nextId,
                    exception_id: nextId,
                    batch_id: 0,
                    order_id: exc.order_id,
                    request_type: 'WRITEOFF',
                    target_status: 'Written Off',
                    exposure_paise: exc.exposure_paise,
                    requested_by_uid: 'local',
                    requested_by_email: 'local-analyst@tty1',
                    request_note: note,
                    status: 'Pending',
                    reviewed_by_uid: null,
                    reviewed_by_email: null,
                    review_note: null,
                    created_at: new Date().toISOString(),
                    reviewed_at: null,
                  },
                  ...prev.approvals,
                ]
              : prev.approvals,
            recon: {
              ...prev.recon,
              exceptions: updated,
              summary: recomputeSummaryForExceptions(prev.recon.summary, updated),
            },
          };
        });
        appendLocalAudit(
          actions,
          needsChecker ? 'WRITEOFF_REQUESTED' : 'WRITEOFF_EXECUTED',
          exc.order_id,
          note,
        );
        actions.print(
          needsChecker
            ? `[PENDING APPROVAL #${nextId}] ${exc.order_id} (${formatINR(exc.exposure_paise)} >= threshold ${formatINR(st.policy.writeoffThresholdPaise)}).`
            : `[OK] ${exc.order_id} written off (below threshold ${formatINR(st.policy.writeoffThresholdPaise)}).`,
          needsChecker ? 'warn' : 'bright',
        );
        return;
      }
      return;
    }

    if (cmd === 'approvals') {
      const sub = args[0]?.toLowerCase() ?? 'list';
      if (sub === 'list') {
        if (st.user) await refreshCloudState(actions);
        const approvals = actions.getState().approvals;
        if (approvals.length === 0) {
          actions.print('Maker-Checker approval queue is empty.', 'muted');
          return;
        }
        actions.print(
          formatAsciiTable(
            [
              { header: 'ID', align: 'right' },
              { header: 'TYPE' },
              { header: 'ORDER ID' },
              { header: 'EXPOSURE', align: 'right' },
              { header: 'MAKER' },
              { header: 'STATUS' },
              { header: 'CHECKER' },
              { header: 'NOTE', maxWidth: 28 },
            ],
            approvals.map((a) => [
              String(a.id),
              a.request_type === 'HIGH_VALUE_RESOLUTION' ? 'RESOLVE' : 'WRITEOFF',
              a.order_id,
              formatINR(a.exposure_paise),
              a.requested_by_email,
              a.status.toUpperCase(),
              a.reviewed_by_email ?? '-',
              a.request_note,
            ]),
          ),
        );
        return;
      }

      if ((sub === 'approve' || sub === 'reject') && args[1]) {
        if (!st.user) {
          actions.print(
            '[ERR] Maker-Checker approval review requires Cloud SQL authentication as Finance Manager or Admin. Run `login` first.',
            'error',
          );
          return;
        }
        const approvalId = Number(args[1]);
        const reviewNote = flagStr(flags, 'note') ?? '';
        const breakGlass = flagBool(flags, 'break-glass');
        if (!Number.isInteger(approvalId)) {
          actions.print('Usage: approvals approve|reject <id> --note "<reason>" [--break-glass]', 'warn');
          return;
        }
        const res = await authFetch(`/api/approvals/${approvalId}/review`, {
          method: 'POST',
          body: JSON.stringify({
            decision: sub === 'approve' ? 'Approved' : 'Rejected',
            reviewNote: reviewNote || `${sub} via ReconOps TTY`,
            breakGlass,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Review failed');
        actions.print(
          `[OK] Approval #${approvalId} ${sub === 'approve' ? `APPROVED -> ${data.status}` : 'REJECTED -> Investigating'}.`,
          'bright',
        );
        await refreshCloudState(actions);
        return;
      }

      actions.print('Usage: approvals list | approvals approve <id> --note "..." | approvals reject <id> --note "..."', 'warn');
      return;
    }

    // --- Tamper-Evident Immutable Audit Log + Hash-Chain Verification ---
    if (cmd === 'audit') {
      const sub = args[0]?.toLowerCase();
      if (sub === 'verify' || flagBool(flags, 'verify')) {
        if (!st.user) {
          actions.print('[INFO] Local sandbox audit log is in-memory only. Run `login` to verify the PostgreSQL SHA-256 hash chain.', 'muted');
          return;
        }
        const res = await authFetch('/api/audit/verify');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Audit verification failed');
        const v = data.verification as {
          valid: boolean;
          checked: number;
          brokenAtId: number | null;
          reason?: string;
          immutabilityTriggerActive?: boolean;
        };
        const trigNote = v.immutabilityTriggerActive
          ? 'DB UPDATE/DELETE trigger active'
          : 'app append-only + SHA-256 chain active';
        actions.print(
          v.valid
            ? `[AUDIT VERIFIED] SHA-256 hash chain intact across ${v.checked} append-only audit_logs entries (${trigNote}).`
            : `[AUDIT TAMPER ALERT] Broken at entry #${v.brokenAtId}: ${v.reason}`,
          v.valid ? 'bright' : 'error',
        );
        return;
      }

      const page = Math.max(1, Number(flagStr(flags, 'page') ?? 1));
      const limit = Math.min(Math.max(1, Number(flagStr(flags, 'limit') ?? 25)), 100);
      const actor = flagStr(flags, 'actor');
      let logs = st.localAudit.slice((page - 1) * limit, page * limit);
      let total = st.localAudit.length;

      if (st.user) {
        const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
        if (actor) qs.set('actor', actor);
        const res = await authFetch(`/api/audit?${qs.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Audit log fetch failed');
        logs = data.logs;
        total = data.total ?? logs.length;
      }

      if (sub === 'export') {
        let csv: string;
        if (st.user) {
          const expRes = await authFetch('/api/export/audit');
          if (!expRes.ok) {
            const errData = await expRes.json().catch(() => ({}));
            throw new Error(errData.error || 'Audit export failed');
          }
          csv = await expRes.text();
        } else {
          csv = buildAuditCsv(st.localAudit);
        }
        if (flagBool(flags, 'stdout')) {
          actions.print(csv.split('\n'), 'normal');
        } else {
          actions.downloadFile(`${st.batchCode}_audit_log.csv`, csv, 'text/csv');
          actions.print('[EXPORT OK] Downloaded full hash-chained forensic audit log CSV.', 'bright');
        }
        return;
      }

      if (logs.length === 0) {
        actions.print('No audit entries recorded yet.', 'muted');
        return;
      }
      actions.print(
        formatAsciiTable(
          [
            { header: 'ID', align: 'right' },
            { header: 'TIMESTAMP (IST)' },
            { header: 'ACTOR' },
            { header: 'ACTION' },
            { header: 'TARGET' },
            { header: 'HASH', maxWidth: 10 },
            { header: 'DETAILS', maxWidth: 40 },
          ],
          logs.map((l) => [
            String(l.id),
            formatTimestampIST(l.created_at),
            `${l.actor_email} (${l.actor_role})`,
            l.action,
            l.target,
            l.entry_hash ? l.entry_hash.slice(0, 10) : 'local',
            l.details,
          ]),
        ),
      );
      actions.print(`Showing ${logs.length} of ${total} audit records. Run \`audit verify\` to validate SHA-256 chain.`, 'muted');
      return;
    }

    // --- Uncapped Server-Side & Local Balanced ERP & Ops Payload Exports (Audits #1, #15-#19, #22) ---
    if (cmd === 'export') {
      const kind = args[0]?.toLowerCase();
      const toStdout = flagBool(flags, 'stdout');
      const dryRun = flagBool(flags, 'dry-run');
      const repost = flagBool(flags, 'repost');

      if (kind === 'tally' || kind === 'zoho' || kind === 'netsuite') {
        const ext = kind === 'tally' ? 'xml' : 'csv';
        const mime = kind === 'tally' ? 'application/xml' : 'text/csv';
        let content: string;
        let summarySuffix = '';

        if (st.user && st.batchId) {
          const qs = new URLSearchParams({
            batchId: String(st.batchId),
            dryRun: String(dryRun),
            repost: String(repost),
          });
          const res = await authFetch(`/api/export/erp/${kind}?${qs.toString()}`);
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `ERP ${kind} export failed (HTTP ${res.status})`);
          }
          content = await res.text();
          const expRef = res.headers.get('X-ReconOps-Export-Ref') ?? st.batchCode;
          const mCount = res.headers.get('X-ReconOps-Matched-Count') ?? '?';
          const aCount = res.headers.get('X-ReconOps-Adj-Count') ?? '?';
          summarySuffix = ` | Ref=${expRef} | Matched=${mCount}, Adj=${aCount} | ${dryRun ? 'DRY-RUN (not stamped)' : repost ? 'REPOST' : 'STAMPED erp_posted_at'}`;
        } else {
          content =
            kind === 'tally'
              ? buildTallyXml(st.batchCode, recon.matched, recon.adjustments, st.erpConfig)
              : kind === 'zoho'
                ? buildZohoBooksCsv(st.batchCode, recon.matched, recon.adjustments, st.erpConfig)
                : buildNetSuiteCsv(st.batchCode, recon.matched, recon.adjustments, st.erpConfig);
          summarySuffix = ` | Mode=${st.erpConfig.postingMode}, GSTIN=${st.erpConfig.merchantGstin}`;
        }

        if (toStdout) {
          actions.print(content.split('\n'), 'normal');
          if (summarySuffix) actions.print(`[EXPORT OK]${summarySuffix}`, 'muted');
        } else {
          const fname = `${st.batchCode}_${kind}_journal.${ext}`;
          actions.downloadFile(fname, content, mime);
          actions.print(`[EXPORT OK] Downloaded ${fname}${summarySuffix}`, 'bright');
        }
        return;
      }

      if (kind === 'audit') {
        let csv: string;
        if (st.user) {
          const res = await authFetch('/api/export/audit');
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || 'Audit export failed');
          }
          csv = await res.text();
        } else {
          csv = buildAuditCsv(st.localAudit);
        }
        if (toStdout) {
          actions.print(csv.split('\n'), 'normal');
        } else {
          actions.downloadFile(`${st.batchCode}_audit_log.csv`, csv, 'text/csv');
          actions.print('[EXPORT OK] Downloaded full forensic audit log CSV.', 'bright');
        }
        return;
      }

      if (kind === 'jira' || kind === 'slack' || kind === 'email') {
        const target = args[1];
        if (!target) {
          actions.print(`Usage: export ${kind} <order_id> [--stdout]`, 'warn');
          return;
        }
        let exc = findExceptionByQuery(recon.exceptions, target);
        if (!exc && st.user && st.batchId) {
          const res = await authFetch(
            `/api/inspect/${encodeURIComponent(target)}?batchId=${st.batchId}`,
          );
          if (res.ok) {
            const data = await res.json();
            if (data.inspection?.kind === 'EXCEPTION' && data.inspection.exception) {
              exc = data.inspection.exception as ExceptionItem;
            }
          }
        }
        if (!exc) {
          actions.print(`[ERR] Exception "${target}" not found.`, 'error');
          return;
        }
        const content =
          kind === 'jira'
            ? buildJiraPayloadJson(exc)
            : kind === 'slack'
              ? buildSlackBlockKitJson(exc)
              : buildDisputeEmailEml(exc);
        const ext = kind === 'email' ? 'eml' : 'json';
        const mime = kind === 'email' ? 'message/rfc822' : 'application/json';
        if (toStdout) {
          actions.print(content.split('\n'), 'normal');
        } else {
          actions.downloadFile(`${exc.order_id}_${kind}_payload.${ext}`, content, mime);
          actions.print(`[EXPORT OK] Downloaded ${exc.order_id}_${kind}_payload.${ext} (add --stdout to inspect inline).`, 'bright');
        }
        return;
      }

      if (kind === 'recon') {
        const fmtRaw = (flagStr(flags, 'format') ?? 'csv').toLowerCase();
        const fmt: 'csv' | 'json' | 'md' = fmtRaw === 'json' || fmtRaw === 'md' ? fmtRaw : 'csv';
        let out: string;
        if (st.user && st.batchId) {
          const res = await authFetch(`/api/export/recon/${fmt}?batchId=${st.batchId}`);
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || 'Recon report export failed');
          }
          out = await res.text();
        } else {
          out = buildReconReportExport(st.batchCode, recon, fmt);
        }
        if (toStdout) {
          actions.print(out.split('\n'), 'normal');
        } else {
          actions.downloadFile(
            `${st.batchCode}_recon_report.${fmt}`,
            out,
            fmt === 'json' ? 'application/json' : fmt === 'md' ? 'text/markdown' : 'text/csv',
          );
          actions.print(`[EXPORT OK] Downloaded uncapped ${st.batchCode}_recon_report.${fmt}`, 'bright');
        }
        return;
      }

      renderHelp(actions, 'export');
      return;
    }

    actions.print(
      `reconops: command not found: ${cmd}. Type \`help\` for available commands.`,
      'error',
    );
  } catch (err) {
    actions.print(`[ERR] ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}
