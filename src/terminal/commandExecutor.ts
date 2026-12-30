import { authFetch } from '../lib/firebase.ts';
import {
  buildDemoThreeWayDataset,
  generateGatewayNativeCsv,
} from '../engine/demoDataset.ts';
import {
  EXCEPTION_LABELS,
  runThreeWayReconciliation,
} from '../engine/reconEngine.ts';
import { requestAiTriage } from '../services/triageService.ts';
import type {
  CardNetwork,
  ExceptionItem,
  GatewayProvider,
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
  buildDisputeEmailEml,
  buildJiraPayloadJson,
  buildNetSuiteCsv,
  buildReconReportExport,
  buildSlackBlockKitJson,
  buildTallyXml,
  buildZohoBooksCsv,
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

export async function refreshCloudState(actions: TerminalActions): Promise<void> {
  try {
    const [rulesRes, mapRes, batchRes, appRes] = await Promise.all([
      authFetch('/api/rules'),
      authFetch('/api/mappings'),
      authFetch('/api/batches/latest'),
      authFetch('/api/approvals'),
    ]);

    const rulesData = rulesRes.ok ? await rulesRes.json() : null;
    const mapData = mapRes.ok ? await mapRes.json() : null;
    const batchData = batchRes.ok ? await batchRes.json() : null;
    const appData = appRes.ok ? await appRes.json() : null;

    actions.setState((prev) => {
      const next = { ...prev };
      if (rulesData?.policy) next.policy = rulesData.policy;
      if (Array.isArray(rulesData?.rules)) next.rules = rulesData.rules;
      if (Array.isArray(mapData?.mappings)) next.mappings = mapData.mappings;
      if (Array.isArray(appData?.approvals)) next.approvals = appData.approvals;
      if (batchData?.batch) {
        next.batchId = batchData.batch.batchId;
        next.batchCode = batchData.batch.batchCode;
        next.batchLabel = batchData.batch.label;
        next.cutoffIso = batchData.batch.cutoffIso;
        next.merchantRows = batchData.batch.merchantRows;
        next.gatewayRows = batchData.batch.gatewayRows;
        next.bankRows = batchData.batch.bankRows;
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
    merchantRows?: ReturnType<TerminalActions['getState']>['merchantRows'];
    gatewayRows?: ReturnType<TerminalActions['getState']>['gatewayRows'];
    bankRows?: ReturnType<TerminalActions['getState']>['bankRows'];
  },
): Promise<void> {
  const st = actions.getState();
  const merchantRows = overrides?.merchantRows ?? st.merchantRows;
  const gatewayRows = overrides?.gatewayRows ?? st.gatewayRows;
  const bankRows = overrides?.bankRows ?? st.bankRows;
  const batchCode = overrides?.batchCode ?? st.batchCode ?? 'BATCH-2612-3WAY';
  const label = overrides?.label ?? st.batchLabel ?? '3-Way Reconciliation Batch';
  const cutoffIso = overrides?.cutoffIso ?? st.cutoffIso;

  if (st.user) {
    actions.print('Running deterministic 3-way reconciliation & persisting to Cloud SQL...', 'muted');
    const res = await authFetch('/api/batches/reconcile', {
      method: 'POST',
      body: JSON.stringify({
        batchCode,
        label,
        cutoffIso,
        merchantRows,
        gatewayRows,
        bankRows,
      }),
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
      merchantRows: b.merchantRows,
      gatewayRows: b.gatewayRows,
      bankRows: b.bankRows,
      recon: b.result,
    }));
    actions.print(
      `[OK] Persisted batch ${b.batchCode} to Cloud SQL PostgreSQL (${b.result.matched.length} 3-way matched, ${b.result.exceptions.length} exceptions, ${b.result.adjustments.length} adjustments).`,
      'bright',
    );
    return;
  }

  // Unauthenticated sandbox mode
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
    merchantRows,
    gatewayRows,
    bankRows,
    recon,
  }));
  appendLocalAudit(
    actions,
    'BATCH_RECONCILED',
    batchCode,
    `3-Way local recon: ${recon.matched.length} matched, ${recon.exceptions.length} exceptions`,
  );
  actions.print(
    `[OK] Reconciled ${batchCode} in local sandbox (${recon.matched.length} 3-way matched, ${recon.exceptions.length} exceptions). Run \`login\` to persist to Cloud SQL.`,
    'bright',
  );
}

function renderHelp(actions: TerminalActions, topic?: string) {
  if (topic === 'export') {
    actions.print(
      [
        'EXPORT & LOCAL ERP PAYLOAD COMMANDS',
        '  export tally [--stdout]                  Generate Tally Prime TallyXML voucher batch (CGST/SGST split)',
        '  export zoho [--stdout]                   Generate Zoho Books Manual Journal CSV',
        '  export netsuite [--stdout]               Generate NetSuite Journal Entry CSV',
        '  export jira <order_id> [--stdout]        Generate Jira REST v3 issue JSON payload',
        '  export slack <order_id> [--stdout]       Generate Slack Block Kit JSON payload',
        '  export email <order_id> [--stdout]       Generate RFC-5322 gateway dispute .eml draft',
        '  export recon --format csv|json|md        Download full 3-way reconciliation report',
      ],
      'normal',
    );
    return;
  }

  actions.print(
    [
      'RECONOPS TTY — COMMAND REFERENCE (Pure Text 3-Way INR Reconciliation)',
      '----------------------------------------------------------------------------------------------------',
      'AUTH & ROLES (Cloud SQL + Firebase Auth)',
      '  login                                    Sign in with Google to enable Cloud SQL persistence & RBAC',
      '  logout | whoami                          Sign out or inspect current operator UID & role',
      '  users list                               List registered operators and roles',
      '  users role <email> <analyst|finance_manager|admin>   Assign role (Admin only)',
      '',
      'INGESTION, MULTI-GATEWAY & COLUMN MAPPING (or drag-and-drop any .csv onto terminal)',
      '  demo load                                Load 3-day multi-gateway 3-way Indian FinTech dataset',
      '  batches list | batches load <code>       List or switch saved Cloud SQL reconciliation batches',
      '  ingest merchant | bank                   Open file picker for Merchant Ledger or Bank Statement CSV',
      '  ingest gateway [--gw razorpay|cashfree|payu|billdesk|paytm|custom] [--map <name>]',
      '  sync pull --gw <gateway>                 Simulate automated daily gateway settlement adapter pull',
      '  mapping list | mapping show <name>       Inspect built-in & custom column mapping profiles',
      '  mapping create <name> --gw <gw> --kind <merchant|gateway|bank>   Interactive column-map wizard',
      '  sample csv <merchant|bank|razorpay|cashfree|payu|billdesk|paytm> Download test CSV file',
      '',
      'TIERED EFFECTIVE-DATED MDR & GOVERNANCE RULES',
      '  rules show [--rail cc|dc|upi|nb]         Show active policy & tiered network/date MDR schedule',
      '  rules set gst <pct> | tolerance <inr> | sla-window <hrs> | writeoff-threshold <inr>',
      '  rules add mdr --rail <upi|cc|dc|nb> --network <rupay_debit|rupay_credit|visa_mc_domestic|corporate|international|emi|standard> --rate <pct> [--min <inr>] [--max <inr>] [--from YYYY-MM-DD]',
      '  rules del <rule_id>                      Delete custom MDR tier (Finance Manager / Admin)',
      '',
      '3-WAY RECONCILIATION, ADJUSTMENTS & LIVE SLA',
      '  recon run                                Re-run deterministic integer-paise 3-way engine',
      '  summary                                  3-way cash bridge (Merchant -> Gateway -> Bank), rails & gateways',
      '  exceptions [--type ...] [--rail ...] [--gw ...] [--status ...] [--min-inr N] [--sla breached|due]',
      '  inspect <order_id | utr>                 Full 3-way paise diff, adjustments, comments & AI triage',
      '  adjustments [--type chargeback|reserve|tds|instant_refund]   Non-sale adjustment ledger',
      '  matched [--rail ...] [--gw ...] [--limit N]   Verified 3-way bank-confirmed matched ledger',
      '  sla [--watch]                            SLA countdown monitor (--watch live-ticks every 1s)',
      '',
      'AI TRIAGE (Gemini — Unstructured Reasoning Only)',
      '  triage <order_id>                        Generate root cause, severity, ticket & escalation email',
      '  triage --batch [--limit 3]               Run sequential AI triage across untriaged open exceptions',
      '',
      'WORKFLOW, COMMENTS & MAKER-CHECKER APPROVALS',
      '  status <order_id> <open|investigating|escalated|resolved> [--note "..."]',
      '  comment <order_id> "<note>"              Append persisted ops comment to an exception',
      '  writeoff request <order_id> --note "..." Submit write-off (queues Maker-Checker if >= threshold)',
      '  approvals list                           View Maker-Checker approval queue',
      '  approvals approve <id> --note "..." [--break-glass]   Finance Manager / Admin approves write-off',
      '  approvals reject <id> --note "..."       Finance Manager / Admin rejects write-off',
      '',
      'AUDIT LOG & LOCAL ERP / OPS EXPORTS (`help export` for details)',
      '  audit [--limit 25] [--actor email]       Query immutable audit log',
      '  export tally | zoho | netsuite | jira <id> | slack <id> | email <id> | recon --format csv|json|md',
      '  clear | history                          Clear terminal screen or show command history',
      '----------------------------------------------------------------------------------------------------',
      'TIP: Press TAB for autocomplete, UP/DOWN for history, CTRL+L to clear, CTRL+C to abort wizard/watch.',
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

    // --- Authentication & Roles ---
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
            `[CLOUD SQL] Restored latest batch ${updated.batchCode} (${updated.recon?.matched.length ?? 0} matched, ${updated.recon?.exceptions.length ?? 0} exceptions).`,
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
        actions.print('operator=guest | mode=LOCAL_SANDBOX | role=analyst (run `login` for Cloud SQL & RBAC)', 'warn');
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
      actions.print('Usage: users list | users role <email> <analyst|finance_manager|admin>', 'warn');
      return;
    }

    // --- Demo & Batch Management ---
    if (cmd === 'demo') {
      const sub = args[0]?.toLowerCase() ?? 'load';
      if (sub !== 'load') {
        actions.print('Usage: demo load', 'warn');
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
      actions.print('Run `summary`, `exceptions`, `adjustments`, or `sla` to inspect the 3-way results.', 'muted');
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
          merchantRows: b.merchantRows,
          gatewayRows: b.gatewayRows,
          bankRows: b.bankRows,
          recon: b.result,
        }));
        actions.print(`[OK] Loaded Cloud SQL batch ${b.batchCode} (${b.label}).`, 'bright');
        return;
      }
      actions.print('Usage: batches list | batches load <batch_code>', 'warn');
      return;
    }

    // --- File Ingestion, Sync Adapters & Column Mappings ---
    if (cmd === 'ingest') {
      const kind = args[0]?.toLowerCase();
      if (kind !== 'merchant' && kind !== 'gateway' && kind !== 'bank') {
        actions.print(
          'Usage: ingest merchant | ingest gateway [--gw razorpay|cashfree|payu|billdesk|paytm|custom] [--map <name>] | ingest bank',
          'warn',
        );
        return;
      }
      const gw = normalizeGateway(flagStr(flags, 'gw') ?? flagStr(flags, 'gateway') ?? 'razorpay');
      const mappingName = flagStr(flags, 'map');
      actions.print(
        `Opening file picker for ${kind.toUpperCase()} CSV${kind === 'gateway' ? ` (adapter=${gw}${mappingName ? `, map=${mappingName}` : ''})` : ''}... (or drag-and-drop any .csv directly onto the terminal)`,
        'muted',
      );
      actions.triggerFilePicker({ sourceKind: kind, gateway: gw, mappingName });
      return;
    }

    if (cmd === 'sync') {
      const sub = args[0]?.toLowerCase();
      const gwRaw = flagStr(flags, 'gw') ?? flagStr(flags, 'gateway') ?? args[1];
      if (sub !== 'pull' || !gwRaw) {
        actions.print('Usage: sync pull --gw <razorpay|cashfree|payu|billdesk|paytm>', 'warn');
        return;
      }
      const gw = normalizeGateway(gwRaw);
      const nativeCsv = generateGatewayNativeCsv(gw);
      const parsedGw = parseGatewayCsv(nativeCsv, gw);
      actions.setState((prev) => {
        const others = prev.gatewayRows.filter((r) => r.gateway !== gw);
        return { ...prev, gatewayRows: [...others, ...parsedGw.rows] };
      });
      actions.print(
        `[SYNC OK] Pulled ${parsedGw.rows.length} settlement rows from ${gw.toUpperCase()} SFTP/API adapter (native columns normalized: ${parsedGw.headers.slice(0, 6).join(', ')}...).`,
        'bright',
      );
      actions.print('Run `recon run` to reconcile updated staging ledgers.', 'muted');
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
        const builtinKey = name.replace(/^builtin:/, '') as Exclude<GatewayProvider, 'custom'>;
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
      const target = (args[1] ?? args[0] ?? '').toLowerCase();
      const demo = buildDemoThreeWayDataset();
      if (target === 'merchant') {
        const header =
          'order_id,merchant_txn_id,gateway,payment_rail,card_network,gross_amount_inr,refund_amount_inr,expected_net_inr,txn_timestamp,order_status';
        const csv = [
          header,
          ...demo.merchantRows.map((m) =>
            [
              m.order_id,
              m.merchant_txn_id,
              m.gateway,
              m.payment_rail,
              m.card_network,
              (m.gross_amount_paise / 100).toFixed(2),
              (m.refund_amount_paise / 100).toFixed(2),
              (m.expected_net_paise / 100).toFixed(2),
              m.txn_timestamp,
              m.order_status,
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
              b.bank_txn_id,
              b.value_date,
              b.utr_number,
              (b.credit_paise / 100).toFixed(2),
              (b.debit_paise / 100).toFixed(2),
              `"${b.narration}"`,
              b.bank_account,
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
      actions.print('Usage: sample csv <merchant|bank|razorpay|cashfree|payu|billdesk|paytm>', 'warn');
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
        const filtered = st.rules.filter((r) => {
          if (railFilter && r.rail !== railFilter) return false;
          if (netFilter && !r.cardNetwork.toLowerCase().includes(netFilter)) return false;
          return true;
        });

        actions.print(
          [
            `POLICY SETTINGS: GST=${(st.policy.gstRateBps / 100).toFixed(2)}% | Tolerance=${formatINR(st.policy.tolerancePaise)} | SLA Cutoff=${st.policy.slaCutoffHours}h | Maker-Checker Write-Off Threshold=${formatINR(st.policy.writeoffThresholdPaise)}`,
            '',
            ...formatAsciiTable(
              [
                { header: 'ID', align: 'right' },
                { header: 'RAIL' },
                { header: 'CARD NETWORK' },
                { header: 'SLAB MIN', align: 'right' },
                { header: 'SLAB MAX', align: 'right' },
                { header: 'MDR %', align: 'right' },
                { header: 'EFFECTIVE FROM' },
                { header: 'EFFECTIVE TO' },
              ],
              filtered.map((r) => [
                String(r.id ?? '-'),
                r.rail,
                r.cardNetwork,
                formatINR(r.minAmountPaise),
                r.maxAmountPaise !== null ? formatINR(r.maxAmountPaise) : 'UNBOUNDED',
                `${(r.mdrBps / 100).toFixed(2)}%`,
                r.effectiveFrom,
                r.effectiveTo ?? 'OPEN',
              ]),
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
            'Usage: rules set <gst|tolerance|sla-window|writeoff-threshold> <number>',
            'warn',
          );
          return;
        }
        const patch: Partial<typeof st.policy> = {};
        if (key === 'gst') patch.gstRateBps = Math.round(valNum * 100);
        else if (key === 'tolerance') patch.tolerancePaise = rupeesToPaise(valNum);
        else if (key === 'sla-window') patch.slaCutoffHours = Math.round(valNum);
        else if (key === 'writeoff-threshold') patch.writeoffThresholdPaise = rupeesToPaise(valNum);
        else {
          actions.print('Unknown policy key. Use: gst | tolerance | sla-window | writeoff-threshold', 'error');
          return;
        }

        if (st.user) {
          const res = await authFetch('/api/rules/policy', {
            method: 'PATCH',
            body: JSON.stringify(patch),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Policy update failed');
          actions.setState((prev) => ({ ...prev, policy: data.policy }));
        } else {
          actions.setState((prev) => ({ ...prev, policy: { ...prev.policy, ...patch } }));
          appendLocalAudit(actions, 'POLICY_UPDATED', key, `Set ${key}=${valNum}`);
        }
        actions.print(`[OK] Updated policy ${key}=${valNum}. Run \`recon run\` to re-evaluate batch.`, 'bright');
        return;
      }

      if (sub === 'add' && args[1]?.toLowerCase() === 'mdr') {
        const railRaw = flagStr(flags, 'rail');
        const rateRaw = flagStr(flags, 'rate');
        if (!railRaw || !rateRaw || !Number.isFinite(Number(rateRaw))) {
          actions.print(
            'Usage: rules add mdr --rail <upi|cc|dc|nb> --network <...> --rate <pct> [--min <inr>] [--max <inr>] [--from YYYY-MM-DD]',
            'warn',
          );
          return;
        }
        const rail: PaymentRail = normalizePaymentRail(railRaw);
        const cardNetwork: CardNetwork = normalizeCardNetwork(flagStr(flags, 'network') ?? 'standard', rail);
        const minAmountPaise = rupeesToPaise(Number(flagStr(flags, 'min') ?? 0));
        const maxStr = flagStr(flags, 'max');
        const maxAmountPaise = maxStr ? rupeesToPaise(Number(maxStr)) : null;
        const mdrBps = Math.round(Number(rateRaw) * 100);
        const effectiveFrom = flagStr(flags, 'from') ?? '2026-01-01';
        const effectiveTo = flagStr(flags, 'to') ?? null;

        if (st.user) {
          const res = await authFetch('/api/rules/mdr', {
            method: 'POST',
            body: JSON.stringify({
              rail,
              cardNetwork,
              minAmountPaise,
              maxAmountPaise,
              mdrBps,
              effectiveFrom,
              effectiveTo,
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to add MDR rule');
          actions.setState((prev) => ({ ...prev, rules: [...prev.rules, data.rule] }));
          actions.print(`[OK] Persisted MDR rule #${data.rule.id}: ${rail}/${cardNetwork} @ ${(mdrBps / 100).toFixed(2)}% from ${effectiveFrom}.`, 'bright');
        } else {
          const nextId = Math.max(0, ...st.rules.map((r) => r.id ?? 0)) + 1;
          actions.setState((prev) => ({
            ...prev,
            rules: [
              ...prev.rules,
              {
                id: nextId,
                rail,
                cardNetwork,
                minAmountPaise,
                maxAmountPaise,
                mdrBps,
                effectiveFrom,
                effectiveTo,
                isActive: true,
              },
            ],
          }));
          appendLocalAudit(actions, 'MDR_RULE_ADDED', `${rail}/${cardNetwork}`, `${(mdrBps / 100).toFixed(2)}%`);
          actions.print(`[OK] Added local MDR rule #${nextId}. Run \`recon run\` to apply.`, 'bright');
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
        actions.setState((prev) => ({ ...prev, rules: prev.rules.filter((r) => r.id !== id) }));
        actions.print(`[OK] Removed MDR rule #${id}.`, 'bright');
        return;
      }

      actions.print('Usage: rules show | rules set <key> <val> | rules add mdr ... | rules del <id>', 'warn');
      return;
    }

    // --- Reconcile Run ---
    if (cmd === 'recon') {
      if (st.merchantRows.length === 0 && st.gatewayRows.length === 0 && st.bankRows.length === 0) {
        actions.print('[WARN] No data staged. Run `demo load` or `ingest merchant|gateway|bank` first.', 'warn');
        return;
      }
      await persistAndReconcile(actions);
      return;
    }

    // Guard commands requiring an active reconciled batch
    const recon = st.recon;
    if (!recon) {
      actions.print('[WARN] No active batch loaded. Run `demo load` or `ingest` + `recon run` first.', 'warn');
      return;
    }

    // --- Summary & 3-Way Cash Bridge ---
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
          `=== 3-WAY RECONCILIATION SUMMARY : ${st.batchCode} ===`,
          `Batch Label : ${st.batchLabel}`,
          `Cutoff Ref  : ${formatTimestampIST(recon.cutoffIso)} | SLA Window: ${st.policy.slaCutoffHours}h | Tolerance: ${formatINR(st.policy.tolerancePaise)} | GST: ${(st.policy.gstRateBps / 100).toFixed(2)}%`,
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
              ['1. Merchant Order Gross', String(s.totalMerchantOrders), formatINR(s.totalMerchantGrossPaise), 'Captured gross orders'],
              ['2. Merchant Expected Net', String(s.totalMerchantOrders), formatINR(s.totalMerchantExpectedNetPaise), 'Less refunds, tiered MDR & 18% GST'],
              ['3. Gateway Net Settled', String(s.totalGatewayRows), formatINR(s.totalGatewayNetSettledPaise), `Incl. adjustments ${formatSignedINR(s.totalAdjustmentsNetPaise)}`],
              ['4. Bank Statement Credits', String(s.totalBankRows), formatINR(s.totalBankCreditedPaise), 'Confirmed UTR bank inflows'],
              ['Leg 1 Variance (GW - Merch)', '-', formatSignedINR(s.leg1VariancePaise), 'Order / fee / missing / dup variance'],
              ['Leg 2 Variance (Bank - GW)', '-', formatSignedINR(s.leg2BankVariancePaise), 'Missing bank UTR / short credit'],
              ['Gross Exception Exposure', String(s.openExceptionsCount), formatINR(s.grossExposurePaise), `P0/P1: ${s.p0HighCount} | SLA Breached: ${breached}`],
              ['3-Way Verified Match Rate', `${s.threeWayVerifiedCount}/${s.totalMerchantOrders}`, `${s.threeWayRatePct.toFixed(1)}%`, 'Merchant + Gateway + Bank confirmed'],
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
            s.byRail.map((r) => [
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

    // --- Exceptions Queue ---
    if (cmd === 'exceptions') {
      const typeFilter = flagStr(flags, 'type')?.toUpperCase();
      const railFilter = flagStr(flags, 'rail')
        ? normalizePaymentRail(flagStr(flags, 'rail')!)
        : undefined;
      const gwFilter = flagStr(flags, 'gw')?.toLowerCase();
      const statusFilter = flagStr(flags, 'status')?.toLowerCase();
      const minInr = Number(flagStr(flags, 'min-inr') ?? 0);
      const slaFilter = flagStr(flags, 'sla')?.toLowerCase();
      const nowMs = Date.now();

      const list = recon.exceptions.filter((e) => {
        if (typeFilter && !e.exception_type.includes(typeFilter)) return false;
        if (railFilter && e.payment_rail !== railFilter) return false;
        if (gwFilter && e.gateway !== gwFilter) return false;
        if (statusFilter && !e.workflow_status.toLowerCase().includes(statusFilter)) return false;
        if (minInr > 0 && e.exposure_paise < rupeesToPaise(minInr)) return false;
        if (slaFilter) {
          const sla = evaluateSlaRemaining(e.sla_deadline_at, nowMs);
          if (slaFilter === 'breached' && sla.state !== 'BREACHED') return false;
          if (slaFilter === 'due' && sla.state !== 'DUE_SOON') return false;
        }
        return true;
      });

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
          { header: 'RAIL / NET', maxWidth: 20 },
          { header: 'VARIANCE', align: 'right' },
          { header: 'STATUS' },
          { header: 'SLA' },
          { header: 'AI' },
        ],
        list.map((e) => {
          const sla = evaluateSlaRemaining(e.sla_deadline_at, nowMs);
          const closed = e.workflow_status === 'Resolved' || e.workflow_status === 'Written Off';
          return [
            e.sla_severity,
            e.order_id,
            e.gateway.toUpperCase().slice(0, 8),
            e.exception_type,
            `${e.payment_rail}/${e.card_network}`,
            formatSignedINR(e.financial_variance_paise),
            e.workflow_status,
            closed ? '[CLOSED]' : `${sla.formatted} ${sla.tag}`,
            e.triage ? 'YES' : '-',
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
        `Showing ${list.length} of ${recon.exceptions.length} exceptions. Run \`inspect <order_id>\` or \`triage <order_id>\`.`,
        'muted',
      );
      return;
    }

    // --- Inspect 3-Way Deterministic Diff ---
    if (cmd === 'inspect') {
      const target = args[0];
      if (!target) {
        actions.print('Usage: inspect <order_id | utr>', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (!exc) {
        const m = recon.matched.find(
          (x) => x.order_id.toLowerCase() === target.toLowerCase() || x.utr_number.toLowerCase() === target.toLowerCase(),
        );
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
                  ['GST 18% (Expected / Actual)', `${formatINR(m.expected_gst_paise)} / ${formatINR(m.actual_gst_paise)}`],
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
          text: `Type=${exc.exception_type} | Severity=${exc.sla_severity} | SLA=${sla.formatted} ${sla.tag} | Status=${exc.workflow_status}`,
          tone: sla.state === 'BREACHED' ? 'error' : sla.state === 'DUE_SOON' ? 'warn' : 'normal',
        },
        {
          text: `Gateway=${exc.gateway.toUpperCase()} | Rail=${exc.payment_rail} | Network=${exc.card_network} | Applied MDR=${(exc.applied_mdr_bps / 100).toFixed(2)}% | UTRs=${exc.utr_numbers.join(', ') || 'NONE'}`,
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
        out.push({ text: 'Next Steps:', tone: 'muted' });
        exc.triage.recommended_steps.forEach((s, i) =>
          out.push({ text: `  ${i + 1}. ${s}`, tone: 'normal' }),
        );
        out.push({ text: `Jira Title: ${exc.triage.ops_ticket_title}`, tone: 'muted' });
      }
      out.push({
        text: `Actions: \`triage ${exc.order_id}\` | \`status ${exc.order_id} investigating\` | \`writeoff request ${exc.order_id} --note "..."\` | \`export jira ${exc.order_id} --stdout\``,
        tone: 'muted',
      });
      actions.printTyped(out);
      return;
    }

    // --- Adjustments Ledger (Chargebacks, Disputes, Reserves, TDS 194O, Instant Refund Fees) ---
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
            { header: 'AMOUNT (INR)', align: 'right' },
            { header: 'BANK UTR' },
            { header: 'CONFIRMED' },
          ],
          rows.map((a) => [
            a.settlement_id,
            a.order_id,
            a.gateway.toUpperCase(),
            a.adjustment_type,
            formatSignedINR(a.amount_paise),
            a.utr_number,
            a.bank_confirmed ? '[BANK OK]' : '[PENDING]',
          ]),
        ),
      );
      return;
    }

    // --- Matched 3-Way Ledger ---
    if (cmd === 'matched') {
      const railFilter = flagStr(flags, 'rail')
        ? normalizePaymentRail(flagStr(flags, 'rail')!)
        : undefined;
      const gwFilter = flagStr(flags, 'gw')?.toLowerCase();
      const limit = Number(flagStr(flags, 'limit') ?? 20);

      const list = recon.matched
        .filter((m) => {
          if (railFilter && m.payment_rail !== railFilter) return false;
          if (gwFilter && m.gateway !== gwFilter) return false;
          return true;
        })
        .slice(0, Math.max(1, limit));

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
      actions.print(`Showing ${list.length} of ${recon.matched.length} verified matched orders.`, 'muted');
      return;
    }

    // --- Live SLA Monitor ---
    if (cmd === 'sla') {
      if (flagBool(flags, 'watch')) {
        actions.startWatchSla();
        return;
      }
      const nowMs = Date.now();
      const open = recon.exceptions.filter(
        (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
      );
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
        open.map((e) => {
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

    // --- Gemini AI Triage ---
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
        actions.print(`Running Gemini AI triage on ${targets.length} open exceptions...`, 'muted');
        for (const item of targets) {
          actions.print(`  -> Triaging ${item.order_id} (${item.exception_type})...`, 'muted');
          const result = await requestAiTriage(item);
          actions.setState((prev) => {
            if (!prev.recon) return prev;
            return {
              ...prev,
              recon: {
                ...prev.recon,
                exceptions: prev.recon.exceptions.map((e) =>
                  e.id === item.id ? { ...e, triage: result } : e,
                ),
              },
            };
          });
          actions.print(
            `     [OK] ${item.order_id} -> ${result.severity} | Owner: ${result.owner_team} | ${result.ops_ticket_title}`,
            'bright',
          );
        }
        return;
      }

      const target = args[0];
      if (!target) {
        actions.print('Usage: triage <order_id> | triage --batch [--limit 3]', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }
      actions.print(`Calling Gemini (${exc.order_id} deterministic 3-way diff)...`, 'muted');
      const triage = await requestAiTriage(exc);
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
      if (!st.user) {
        appendLocalAudit(actions, 'AI_TRIAGE_RUN', exc.order_id, `${triage.severity} | ${triage.owner_team}`);
      }
      actions.print(
        [
          `=== GEMINI OPERATIONAL TRIAGE : ${exc.order_id} ===`,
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
          `Export local payloads: \`export jira ${exc.order_id}\` | \`export slack ${exc.order_id}\` | \`export email ${exc.order_id}\``,
        ],
        'bright',
      );
      return;
    }

    // --- Workflow Status Transitions ---
    if (cmd === 'status') {
      const target = args[0];
      const rawStatus = args[1]?.toLowerCase();
      const note = flagStr(flags, 'note');
      const statusMap: Record<string, WorkflowStatus> = {
        open: 'Open',
        investigating: 'Investigating',
        escalated: 'Escalated',
        resolved: 'Resolved',
        written_off: 'Written Off',
        'written-off': 'Written Off',
      };
      const nextStatus = rawStatus ? statusMap[rawStatus] : undefined;
      if (!target || !nextStatus) {
        actions.print(
          'Usage: status <order_id> <open|investigating|escalated|resolved> [--note "..."]',
          'warn',
        );
        return;
      }
      if (nextStatus === 'Written Off') {
        actions.print(
          '[POLICY] Direct write-off is blocked. Use `writeoff request <order_id> --note "<justification>"` for Maker-Checker governance.',
          'warn',
        );
        return;
      }
      if (nextStatus === 'Resolved' && (!note || note.trim().length < 4)) {
        actions.print(
          '[ERR] Resolution requires --note "..." (min 4 chars) documenting root cause / UTR settlement.',
          'error',
        );
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }

      if (st.user && exc.db_id) {
        const res = await authFetch(`/api/exceptions/${exc.db_id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus, note }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Status update failed');
      } else {
        appendLocalAudit(actions, 'STATUS_CHANGED', exc.order_id, `${exc.workflow_status} -> ${nextStatus}`);
      }

      actions.setState((prev) => {
        if (!prev.recon) return prev;
        const updated = prev.recon.exceptions.map((e) =>
          e.id === exc.id
            ? { ...e, workflow_status: nextStatus, resolution_note: note ?? e.resolution_note }
            : e,
        );
        const openCount = updated.filter(
          (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
        ).length;
        return {
          ...prev,
          recon: {
            ...prev.recon,
            exceptions: updated,
            summary: { ...prev.recon.summary, openExceptionsCount: openCount },
          },
        };
      });
      actions.print(`[OK] ${exc.order_id} transitioned to ${nextStatus}.`, 'bright');
      return;
    }

    // --- Persisted Exception Comments ---
    if (cmd === 'comment') {
      const target = args[0];
      const body = args.slice(1).join(' ').trim();
      if (!target || body.length < 2) {
        actions.print('Usage: comment <order_id> "<ops comment text>"', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }
      let savedComment = {
        id: Date.now(),
        order_id: exc.order_id,
        author_email: st.user?.email ?? 'local-sandbox@tty1',
        author_role: st.user?.role ?? ('analyst' as const),
        body,
        created_at: new Date().toISOString(),
      };
      if (st.user && exc.db_id) {
        const res = await authFetch(`/api/exceptions/${exc.db_id}/comments`, {
          method: 'POST',
          body: JSON.stringify({ body }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save comment');
        savedComment = data.comment;
      } else {
        appendLocalAudit(actions, 'COMMENT_ADDED', exc.order_id, body);
      }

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

    // --- Maker-Checker Write-Off Governance ---
    if (cmd === 'writeoff') {
      const sub = args[0]?.toLowerCase();
      const target = args[1];
      const note = flagStr(flags, 'note');
      if (sub !== 'request' || !target || !note) {
        actions.print('Usage: writeoff request <order_id> --note "<justification>"', 'warn');
        return;
      }
      const exc = findExceptionByQuery(recon.exceptions, target);
      if (!exc) {
        actions.print(`[ERR] Exception "${target}" not found.`, 'error');
        return;
      }
      if (!st.user || !exc.db_id) {
        // Local sandbox simulation of maker-checker queue
        const needsChecker = exc.exposure_paise >= st.policy.writeoffThresholdPaise;
        const nextId = st.approvals.length + 1;
        if (needsChecker) {
          actions.setState((prev) => ({
            ...prev,
            approvals: [
              {
                id: nextId,
                exception_id: nextId,
                batch_id: 0,
                order_id: exc.order_id,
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
            ],
            recon: prev.recon
              ? {
                  ...prev.recon,
                  exceptions: prev.recon.exceptions.map((e) =>
                    e.id === exc.id ? { ...e, workflow_status: 'Pending Approval' } : e,
                  ),
                }
              : null,
          }));
          appendLocalAudit(actions, 'WRITEOFF_REQUESTED', exc.order_id, `Approval #${nextId} queued`);
          actions.print(
            `[PENDING APPROVAL #${nextId}] ${exc.order_id} (${formatINR(exc.exposure_paise)} >= threshold ${formatINR(st.policy.writeoffThresholdPaise)}). Run \`login\` for Cloud SQL multi-user Maker-Checker enforcement.`,
            'warn',
          );
        } else {
          actions.setState((prev) => ({
            ...prev,
            recon: prev.recon
              ? {
                  ...prev.recon,
                  exceptions: prev.recon.exceptions.map((e) =>
                    e.id === exc.id
                      ? { ...e, workflow_status: 'Written Off', resolution_note: note }
                      : e,
                  ),
                }
              : null,
          }));
          appendLocalAudit(actions, 'WRITEOFF_EXECUTED', exc.order_id, note);
          actions.print(`[OK] ${exc.order_id} written off (below threshold ${formatINR(st.policy.writeoffThresholdPaise)}).`, 'bright');
        }
        return;
      }

      const res = await authFetch('/api/approvals/writeoff', {
        method: 'POST',
        body: JSON.stringify({ exceptionId: exc.db_id, note }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Write-off request failed');
      actions.print(`[MAKER-CHECKER] ${data.message}`, data.mode === 'PENDING_APPROVAL' ? 'warn' : 'bright');
      await refreshCloudState(actions);
      return;
    }

    if (cmd === 'approvals') {
      const sub = args[0]?.toLowerCase() ?? 'list';
      if (sub === 'list') {
        if (st.user) {
          await refreshCloudState(actions);
        }
        const approvals = actions.getState().approvals;
        if (approvals.length === 0) {
          actions.print('Maker-Checker approval queue is empty.', 'muted');
          return;
        }
        actions.print(
          formatAsciiTable(
            [
              { header: 'ID', align: 'right' },
              { header: 'ORDER ID' },
              { header: 'EXPOSURE', align: 'right' },
              { header: 'MAKER' },
              { header: 'STATUS' },
              { header: 'CHECKER' },
              { header: 'NOTE', maxWidth: 34 },
            ],
            approvals.map((a) => [
              String(a.id),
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
          `[OK] Approval #${approvalId} ${sub === 'approve' ? 'APPROVED -> Written Off' : 'REJECTED -> Investigating'}.`,
          'bright',
        );
        await refreshCloudState(actions);
        return;
      }

      actions.print('Usage: approvals list | approvals approve <id> --note "..." | approvals reject <id> --note "..."', 'warn');
      return;
    }

    // --- Immutable Audit Log ---
    if (cmd === 'audit') {
      const limit = Number(flagStr(flags, 'limit') ?? 25);
      const actor = flagStr(flags, 'actor');
      let logs = st.localAudit.slice(0, limit);
      if (st.user) {
        const qs = new URLSearchParams({ limit: String(limit) });
        if (actor) qs.set('actor', actor);
        const res = await authFetch(`/api/audit?${qs.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Audit log fetch failed');
        logs = data.logs;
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
            { header: 'DETAILS', maxWidth: 46 },
          ],
          logs.map((l) => [
            String(l.id),
            formatTimestampIST(l.created_at),
            `${l.actor_email} (${l.actor_role})`,
            l.action,
            l.target,
            l.details,
          ]),
        ),
      );
      return;
    }

    // --- Local ERP & Ops Payload Exports ---
    if (cmd === 'export') {
      const kind = args[0]?.toLowerCase();
      const toStdout = flagBool(flags, 'stdout');

      if (kind === 'tally') {
        const xml = buildTallyXml(st.batchCode, recon.matched, recon.adjustments);
        if (toStdout) {
          actions.print(xml.split('\n'), 'normal');
        } else {
          actions.downloadFile(`${st.batchCode}_tally_vouchers.xml`, xml, 'application/xml');
          actions.print(`[EXPORT OK] Downloaded ${st.batchCode}_tally_vouchers.xml (Tally Prime XML with CGST/SGST split).`, 'bright');
        }
        return;
      }
      if (kind === 'zoho') {
        const csv = buildZohoBooksCsv(st.batchCode, recon.matched, recon.adjustments);
        if (toStdout) {
          actions.print(csv.split('\n'), 'normal');
        } else {
          actions.downloadFile(`${st.batchCode}_zoho_books_journal.csv`, csv, 'text/csv');
          actions.print(`[EXPORT OK] Downloaded ${st.batchCode}_zoho_books_journal.csv (Zoho Books Manual Journal).`, 'bright');
        }
        return;
      }
      if (kind === 'netsuite') {
        const csv = buildNetSuiteCsv(st.batchCode, recon.matched, recon.adjustments);
        if (toStdout) {
          actions.print(csv.split('\n'), 'normal');
        } else {
          actions.downloadFile(`${st.batchCode}_netsuite_journal.csv`, csv, 'text/csv');
          actions.print(`[EXPORT OK] Downloaded ${st.batchCode}_netsuite_journal.csv (NetSuite JE import).`, 'bright');
        }
        return;
      }
      if (kind === 'jira' || kind === 'slack' || kind === 'email') {
        const target = args[1];
        if (!target) {
          actions.print(`Usage: export ${kind} <order_id> [--stdout]`, 'warn');
          return;
        }
        const exc = findExceptionByQuery(recon.exceptions, target);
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
        const out = buildReconReportExport(st.batchCode, recon, fmt);
        if (toStdout) {
          actions.print(out.split('\n'), 'normal');
        } else {
          actions.downloadFile(
            `${st.batchCode}_recon_report.${fmt}`,
            out,
            fmt === 'json' ? 'application/json' : fmt === 'md' ? 'text/markdown' : 'text/csv',
          );
          actions.print(`[EXPORT OK] Downloaded ${st.batchCode}_recon_report.${fmt}`, 'bright');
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
