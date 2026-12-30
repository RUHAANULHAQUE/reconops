import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { auth, authFetch, logOut, signInWithGoogle } from './lib/firebase.ts';
import { buildDemoThreeWayDataset } from './engine/demoDataset.ts';
import {
  DEFAULT_MDR_RULES,
  DEFAULT_POLICY_SETTINGS,
  runThreeWayReconciliation,
} from './engine/reconEngine.ts';
import {
  detectCsvSource,
  parseBankStatementCsv,
  parseCamt053BankStatement,
  parseCsvMatrix,
  parseGatewayCsv,
  parseMerchantCsv,
  parseMt940BankStatement,
} from './utils/csvParser.ts';
import { DEFAULT_ERP_CONFIG } from './utils/erpExporters.ts';
import { evaluateSlaRemaining, formatAsciiTable } from './utils/asciiTable.ts';
import { formatINR, formatTimestampIST } from './utils/formatters.ts';
import { autocompleteInput } from './terminal/commandParser.ts';
import {
  deriveChargebacksFromAdjustments,
  executeTerminalCommand,
  persistAndReconcile,
  refreshCloudState,
} from './terminal/commandExecutor.ts';
import type {
  IngestRequest,
  MappingWizardState,
  TerminalActions,
  TerminalLine,
  TerminalSessionState,
  TerminalTone,
} from './terminal/types.ts';
import type { AuthUserProfile } from './types/recon.ts';

function buildInitialSession(): TerminalSessionState {
  const demo = buildDemoThreeWayDataset();
  const recon = runThreeWayReconciliation(
    demo.merchantRows,
    demo.gatewayRows,
    demo.bankRows,
    DEFAULT_MDR_RULES,
    DEFAULT_POLICY_SETTINGS,
    demo.cutoffIso,
  );
  return {
    user: null,
    batchId: null,
    batchCode: demo.batchCode,
    batchLabel: demo.label,
    cutoffIso: demo.cutoffIso,
    rulesStale: false,
    policy: { ...DEFAULT_POLICY_SETTINGS },
    erpConfig: {
      ...DEFAULT_ERP_CONFIG,
      gatewayGstins: { ...DEFAULT_ERP_CONFIG.gatewayGstins },
      gatewayClearingLedgers: { ...DEFAULT_ERP_CONFIG.gatewayClearingLedgers },
      bankLedgers: { ...DEFAULT_ERP_CONFIG.bankLedgers },
    },
    rules: [...DEFAULT_MDR_RULES],
    mappings: [],
    merchantRows: demo.merchantRows,
    gatewayRows: demo.gatewayRows,
    bankRows: demo.bankRows,
    stagedCounts: {
      merchantOrders: demo.merchantRows.length,
      gatewaySettlements: demo.gatewayRows.length,
      bankStatements: demo.bankRows.length,
      unsettledOrders: recon.orderClearingUpdates.filter(
        (u) => u.clearingStatus === 'CAPTURED_UNSETTLED',
      ).length,
      pendingBankSettlements: recon.summary.rollingPendingBankCount,
    },
    recon,
    approvals: [],
    chargebacks: deriveChargebacksFromAdjustments(recon.adjustments, []),
    jobs: [],
    localAudit: [
      {
        id: 1,
        batch_id: null,
        actor_email: 'system@tty1',
        actor_role: 'system',
        action: 'DEMO_PRELOADED',
        target: demo.batchCode,
        details: `3-Way multi-gateway rolling batch ready (${recon.matched.length} 3-way matched, ${recon.exceptions.length} exceptions, ${recon.adjustments.length} adjustments)`,
        created_at: new Date().toISOString(),
      },
    ],
  };
}

let lineSeq = 1;
function makeLines(items: Array<{ text: string; tone?: TerminalTone }>): TerminalLine[] {
  return items.map((item) => ({
    id: `ln-${lineSeq++}`,
    text: item.text,
    tone: item.tone ?? 'normal',
  }));
}

function getBootBanner(state: TerminalSessionState): TerminalLine[] {
  const s = state.recon?.summary;
  return makeLines([
    { text: 'RECONOPS-TTY (Linux 6.8.0-finops x86_64) tty1', tone: 'bright' },
    {
      text: 'Deterministic Integer-Paise Rolling T+N 3-Way INR Reconciliation Console (Merchant <-> Gateway <-> Bank)',
      tone: 'normal',
    },
    {
      text: '----------------------------------------------------------------------------------------------------',
      tone: 'muted',
    },
    {
      text: `Active Batch : ${state.batchCode} | ${state.batchLabel}`,
      tone: 'normal',
    },
    {
      text: s
        ? `3-Way Status : ${s.threeWayVerifiedCount}/${s.capturedMerchantOrders} verified (${s.threeWayRatePct.toFixed(1)}%) | Open Exc: ${s.openExceptionsCount} (P0/P1: ${s.p0HighCount}) | Pending Bank T+N: ${s.rollingPendingBankCount}`
        : '3-Way Status : No batch loaded',
      tone: 'bright',
    },
    {
      text: s
        ? `Risk Exposure: Receivable At-Risk=${formatINR(s.receivableAtRiskPaise)} | Unallocated Cash Liability=${formatINR(s.unallocatedCashLiabilityPaise)}`
        : 'Risk Exposure: -',
      tone: 'normal',
    },
    {
      text: 'Storage Mode : LOCAL_SANDBOX (run `login` to authenticate with Google & sync Cloud SQL PostgreSQL)',
      tone: 'warn',
    },
    {
      text: 'Quick Start  : `help` | `summary` | `exceptions --page 1` | `inspect HDFCR52026122810001` | `chargebacks` | `config erp` | `export tally --stdout`',
      tone: 'muted',
    },
    {
      text: 'File Drop    : Drag-and-drop .csv, .xlsx (Bank Excel), .mt940, .sta, or .xml (CAMT.053) anywhere — multi-gateway files merge cleanly; run `recon run` when staged.',
      tone: 'muted',
    },
    { text: '', tone: 'normal' },
  ]);
}

const TONE_CLASS: Record<TerminalTone, string> = {
  normal: 'text-[#33ff66]',
  bright: 'text-[#a6ffbe] font-semibold',
  muted: 'text-[#1f8a3c]',
  warn: 'text-[#ffb800]',
  error: 'text-[#ff5252]',
  prompt: 'text-[#a6ffbe]',
};

export default function App() {
  const initialSession = useMemo(() => buildInitialSession(), []);
  const [session, setSession] = useState<TerminalSessionState>(initialSession);
  const sessionRef = useRef<TerminalSessionState>(initialSession);
  sessionRef.current = session;

  const [lines, setLines] = useState<TerminalLine[]>(() => getBootBanner(initialSession));
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const historyRef = useRef<string[]>([]);
  historyRef.current = history;
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [tabHint, setTabHint] = useState<string>('');
  const [dragging, setDragging] = useState(false);
  const [watchSla, setWatchSla] = useState(false);
  const [watchTick, setWatchTick] = useState(() => Date.now());
  const [wizard, setWizard] = useState<MappingWizardState | null>(null);

  const pendingIngestRef = useRef<IngestRequest | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const print = useCallback((textOrLines: string | string[], tone: TerminalTone = 'normal') => {
    const arr = Array.isArray(textOrLines) ? textOrLines : [textOrLines];
    setLines((prev) => [
      ...prev.slice(-1500),
      ...makeLines(arr.map((t) => ({ text: t, tone }))),
    ]);
  }, []);

  const printTyped = useCallback((items: Array<{ text: string; tone?: TerminalTone }>) => {
    setLines((prev) => [...prev.slice(-1500), ...makeLines(items)]);
  }, []);

  const clear = useCallback(() => {
    setLines([]);
  }, []);

  const updateState = useCallback(
    (updater: (prev: TerminalSessionState) => TerminalSessionState) => {
      setSession((prev) => {
        const next = updater(prev);
        sessionRef.current = next;
        return next;
      });
    },
    [],
  );

  const downloadFile = useCallback(
    (filename: string, content: string, mimeType = 'text/plain;charset=utf-8') => {
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    },
    [],
  );

  const syncAuthProfile = useCallback(async (): Promise<AuthUserProfile | null> => {
    const res = await authFetch('/api/auth/me');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Auth sync failed (HTTP ${res.status})`);
    }
    const profile = data.user as AuthUserProfile;
    updateState((prev) => ({ ...prev, user: profile }));
    return profile;
  }, [updateState]);

  const actionsRef = useRef<TerminalActions | null>(null);
  const actions: TerminalActions = useMemo(
    () => ({
      print,
      printTyped,
      clear,
      setState: updateState,
      getState: () => sessionRef.current,
      getHistory: () => historyRef.current,
      triggerLogin: async () => {
        await signInWithGoogle();
        return await syncAuthProfile();
      },
      triggerLogout: async () => {
        await logOut();
        updateState((prev) => ({ ...prev, user: null, batchId: null }));
      },
      triggerFilePicker: (req: IngestRequest) => {
        pendingIngestRef.current = req;
        fileInputRef.current?.click();
      },
      downloadFile,
      startWatchSla: () => {
        setWatchTick(Date.now());
        setWatchSla(true);
      },
      startMappingWizard: (w: MappingWizardState) => {
        setWizard(w);
      },
    }),
    [clear, downloadFile, print, printTyped, syncAuthProfile, updateState],
  );
  actionsRef.current = actions;

  // Auto-restore Firebase session on load if already signed in
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      if (!fbUser) return;
      try {
        const profile = await syncAuthProfile();
        if (profile && actionsRef.current) {
          print(
            `[AUTH RESTORED] ${profile.email} | role=${profile.role.toUpperCase()} | Cloud SQL sync active.`,
            'bright',
          );
          await refreshCloudState(actionsRef.current);
        }
      } catch {
        // Silent fallback to local sandbox if user is not on invite/domain allowlist
      }
    });
    return () => unsub();
  }, [print, syncAuthProfile]);

  // Live 1-second SLA watch mode
  useEffect(() => {
    if (!watchSla) return;
    const timer = setInterval(() => setWatchTick(Date.now()), 1000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'q' || e.key === 'Escape' || (e.ctrlKey && e.key.toLowerCase() === 'c')) {
        e.preventDefault();
        setWatchSla(false);
        print('[WATCH] Exited live SLA monitor.', 'muted');
        setTimeout(() => inputRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [watchSla, print]);

  // Auto-scroll to bottom on new output
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [lines, watchSla]);

  // Process uploaded/dropped file: server-side streaming when logged in; non-destructive merge staging in sandbox (Audit Items #4, #6, #21, #23)
  const handleUploadedFile = useCallback(
    async (file: File, explicitReq?: IngestRequest | null) => {
      const st = sessionRef.current;

      // Authenticated path: stream raw file directly to PostgreSQL ingestion endpoint (zero browser main-thread parsing)
      if (st.user) {
        setBusy(true);
        try {
          const qs = new URLSearchParams({
            filename: file.name,
            kind: explicitReq?.sourceKind ?? 'auto',
            autoRecon: explicitReq?.autoRecon ? 'true' : 'false',
          });
          if (explicitReq?.gateway) qs.set('gateway', explicitReq.gateway);
          if (explicitReq?.mappingName) qs.set('mappingName', explicitReq.mappingName);
          if (explicitReq?.resetDuplicates) qs.set('resetDuplicates', 'true');
          if (explicitReq?.resetPool) qs.set('resetPool', 'true');

          const lower = file.name.toLowerCase();
          const contentType = lower.endsWith('.xlsx')
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : lower.endsWith('.xml')
              ? 'application/xml'
              : lower.endsWith('.mt940') || lower.endsWith('.sta')
                ? 'text/plain'
                : 'text/csv';

          print(`[UPLOAD] Streaming "${file.name}" (${(file.size / 1024).toFixed(1)} KB) to Cloud SQL ingestion worker...`, 'muted');
          const res = await authFetch(`/api/ingest/upload?${qs.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': contentType },
            body: file,
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            print(`[ERR] ${data.error || `Upload failed (HTTP ${res.status})`}`, 'error');
            return;
          }
          if (data.poolCounts) {
            updateState((prev) => ({ ...prev, stagedCounts: data.poolCounts }));
          }
          print(
            `[INGEST OK] Job ${data.job?.job_code ?? '-'}: staged ${data.insertedRows} ${data.sourceKind} rows (${String(data.format).toUpperCase()}${data.preambleLinesSkipped ? `, skipped ${data.preambleLinesSkipped} bank preamble lines` : ''}).`,
            'bright',
          );
          if (Array.isArray(data.warnings) && data.warnings.length > 0) {
            print(`[WARN] ${data.warnings.slice(0, 3).join(' | ')}`, 'warn');
          }
          if (Array.isArray(data.errors) && data.errors.length > 0) {
            print(`[WARN] ${data.errors.length} row errors (first: ${data.errors[0]})`, 'warn');
          }
          if (data.batch) {
            updateState((prev) => ({
              ...prev,
              batchId: data.batch.batchId,
              batchCode: data.batch.batchCode,
              batchLabel: data.batch.label,
              cutoffIso: data.batch.cutoffIso,
              rulesStale: false,
              recon: data.batch.result,
            }));
            print(`[AUTO-RECON OK] Batch ${data.batch.batchCode} reconciled.`, 'bright');
          } else {
            print('Staged into rolling clearing pool (other gateways preserved). Run `recon run` when ready.', 'muted');
          }
        } catch (err) {
          print(`[ERR] ${err instanceof Error ? err.message : String(err)}`, 'error');
        } finally {
          setBusy(false);
          setTimeout(() => inputRef.current?.focus(), 0);
        }
        return;
      }

      // Local sandbox mode: parse CSV / MT940 / CAMT.053 & merge-stage without wiping other gateways or firing 3 redundant recons
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.xlsx')) {
        print(
          '[WARN] Binary .xlsx bank workbooks are parsed server-side with zero-CVE OOXML streaming. Run `login` first, then drop or `ingest bank` your .xlsx file.',
          'warn',
        );
        return;
      }
      const text = await file.text();
      const isMt940 =
        lower.endsWith('.mt940') ||
        lower.endsWith('.sta') ||
        (text.includes(':61:') && text.includes(':20:'));
      const isCamt =
        lower.endsWith('.xml') || text.includes('<BkToCstmrStmt') || text.includes('<Ntry>');

      if (isMt940 || isCamt) {
        const res = isMt940 ? parseMt940BankStatement(text) : parseCamt053BankStatement(text);
        updateState((prev) => {
          const map = new Map(prev.bankRows.map((b) => [b.bank_txn_id, b]));
          for (const row of res.rows) map.set(row.bank_txn_id, row);
          const merged = Array.from(map.values());
          return {
            ...prev,
            bankRows: merged,
            stagedCounts: { ...prev.stagedCounts, bankStatements: merged.length },
          };
        });
        print(
          `[INGEST OK] Staged ${res.rows.length} bank entries from "${file.name}" (${isMt940 ? 'SWIFT MT940' : 'ISO 20022 CAMT.053'}${res.errors.length ? `, ${res.errors.length} errors` : ''}). Run \`recon run\` to reconcile.`,
          'bright',
        );
        return;
      }

      const { headers } = parseCsvMatrix(text);
      if (headers.length === 0) {
        print(`[ERR] File "${file.name}" is empty or unreadable.`, 'error');
        return;
      }

      const detected = detectCsvSource(headers);
      const sourceKind = explicitReq?.sourceKind ?? detected.sourceKind;
      if (sourceKind === 'unknown') {
        print(
          `[ERR] Could not auto-detect CSV source from headers [${headers.slice(0, 6).join(', ')}]. Use \`ingest merchant|gateway|bank\`.`,
          'error',
        );
        return;
      }

      const gateway = explicitReq?.gateway ?? detected.gateway;
      const customProfile = explicitReq?.mappingName
        ? sessionRef.current.mappings.find((m) => m.name === explicitReq.mappingName)
        : undefined;

      if (sourceKind === 'merchant') {
        const res = parseMerchantCsv(text, customProfile?.columnMap);
        updateState((prev) => {
          const map = new Map(prev.merchantRows.map((m) => [m.order_id, m]));
          for (const row of res.rows) map.set(row.order_id, row);
          const merged = Array.from(map.values());
          return {
            ...prev,
            merchantRows: merged,
            stagedCounts: { ...prev.stagedCounts, merchantOrders: merged.length },
          };
        });
        print(
          `[INGEST OK] Merged ${res.rows.length} merchant orders from "${file.name}"${res.warnings.length ? ` (${res.warnings.length} warnings)` : ''}.`,
          'bright',
        );
      } else if (sourceKind === 'bank') {
        const res = parseBankStatementCsv(text, customProfile?.columnMap);
        updateState((prev) => {
          const map = new Map(prev.bankRows.map((b) => [b.bank_txn_id, b]));
          for (const row of res.rows) map.set(row.bank_txn_id, row);
          const merged = Array.from(map.values());
          return {
            ...prev,
            bankRows: merged,
            stagedCounts: { ...prev.stagedCounts, bankStatements: merged.length },
          };
        });
        print(
          `[INGEST OK] Merged ${res.rows.length} bank UTR entries from "${file.name}"${res.preambleLinesSkipped ? ` (skipped ${res.preambleLinesSkipped} bank preamble lines)` : ''}${res.errors.length ? ` (${res.errors.length} skipped)` : ''}.`,
          'bright',
        );
      } else {
        const res = parseGatewayCsv(text, gateway, customProfile?.columnMap);
        if (res.errors.length > 0 && res.rows.length === 0) {
          print(`[ERR] ${res.errors[0]}`, 'error');
          return;
        }
        // Audit Item #6: MERGE by settlement_id instead of wiping other gateways!
        updateState((prev) => {
          const map = new Map(prev.gatewayRows.map((g) => [g.settlement_id, g]));
          for (const row of res.rows) map.set(row.settlement_id, row);
          const merged = Array.from(map.values());
          return {
            ...prev,
            gatewayRows: merged,
            stagedCounts: { ...prev.stagedCounts, gatewaySettlements: merged.length },
          };
        });
        print(
          `[INGEST OK] Merged ${res.rows.length} gateway settlement rows from "${file.name}" (adapter=${(res.detectedGateway ?? gateway ?? 'custom').toUpperCase()}, existing gateways preserved).`,
          'bright',
        );
      }

      if (explicitReq?.autoRecon) {
        setBusy(true);
        try {
          await persistAndReconcile(actionsRef.current!);
        } catch (err) {
          print(`[ERR] ${err instanceof Error ? err.message : String(err)}`, 'error');
        } finally {
          setBusy(false);
          setTimeout(() => inputRef.current?.focus(), 0);
        }
      } else {
        print('Staging updated. Drop additional gateway/bank files or run `recon run` to reconcile.', 'muted');
      }
    },
    [print, updateState],
  );

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const req = pendingIngestRef.current;
    pendingIngestRef.current = null;
    if (!file) {
      print('[INGEST] File selection cancelled.', 'muted');
      return;
    }
    await handleUploadedFile(file, req);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files).filter((f) =>
      /\.(csv|xlsx|mt940|sta|xml)$/i.test(f.name),
    );
    if (files.length === 0) {
      print(
        '[WARN] Drop one or more .csv, .xlsx, .mt940, .sta, or .xml (CAMT.053) files.',
        'warn',
      );
      return;
    }
    for (const f of files) {
      print(`[DROP] Staging "${f.name}"...`, 'muted');
      await handleUploadedFile(f, null);
    }
  };

  const promptLabel = useMemo(() => {
    if (wizard) {
      const field = wizard.fields[wizard.stepIndex];
      return `map[${wizard.name}:${field}]> `;
    }
    const userTag = session.user
      ? `${session.user.email.split('@')[0]}@${session.user.role}`
      : 'guest@sandbox';
    const staleTag = session.rulesStale ? ' [STALE RULES — run recon]' : '';
    return `${userTag}[${session.batchCode}]${staleTag}:~$ `;
  }, [session.batchCode, session.rulesStale, session.user, wizard]);

  const handleWizardSubmit = async (val: string) => {
    if (!wizard) return;
    const field = wizard.fields[wizard.stepIndex];
    const mappedCol = val.trim() || field;
    print(`${promptLabel}${mappedCol}`, 'prompt');

    const nextCollected = { ...wizard.collected, [field]: mappedCol };
    const nextIdx = wizard.stepIndex + 1;

    if (nextIdx < wizard.fields.length) {
      setWizard({ ...wizard, stepIndex: nextIdx, collected: nextCollected });
      return;
    }

    const profile = {
      name: wizard.name,
      gatewayType: wizard.gatewayType,
      sourceKind: wizard.sourceKind,
      columnMap: nextCollected,
    };
    setWizard(null);

    if (sessionRef.current.user) {
      setBusy(true);
      try {
        const res = await authFetch('/api/mappings', {
          method: 'POST',
          body: JSON.stringify(profile),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save mapping');
        updateState((prev) => ({
          ...prev,
          mappings: [data.mapping, ...prev.mappings.filter((m) => m.name !== data.mapping.name)],
        }));
        print(`[OK] Saved column-mapping profile "${profile.name}" to Cloud SQL PostgreSQL.`, 'bright');
      } catch (err) {
        print(`[ERR] ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        setBusy(false);
      }
    } else {
      updateState((prev) => ({
        ...prev,
        mappings: [
          { ...profile, createdBy: 'local-sandbox' },
          ...prev.mappings.filter((m) => m.name !== profile.name),
        ],
      }));
      print(
        `[OK] Saved local column-mapping profile "${profile.name}". Use \`ingest ${profile.sourceKind} --map ${profile.name}\`.`,
        'bright',
      );
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const val = input;
    setInput('');
    setTabHint('');
    setHistoryIdx(-1);

    if (wizard) {
      await handleWizardSubmit(val);
      return;
    }

    const trimmed = val.trim();
    print(`${promptLabel}${trimmed}`, 'prompt');
    if (!trimmed) return;

    setHistory((prev) => {
      const next = prev[prev.length - 1] === trimmed ? prev : [...prev, trimmed];
      historyRef.current = next;
      return next;
    });

    setBusy(true);
    try {
      await executeTerminalCommand(trimmed, actions);
    } finally {
      setBusy(false);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      clear();
      return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      if (wizard) {
        print(`${promptLabel}${input}^C`, 'muted');
        print('[ABORT] Mapping wizard cancelled.', 'warn');
        setWizard(null);
      } else {
        print(`${promptLabel}${input}^C`, 'muted');
      }
      setInput('');
      setTabHint('');
      return;
    }
    if (e.key === 'Tab' && !wizard) {
      e.preventDefault();
      const parts = input.trimStart().split(/\s+/);
      const lastTok = /\s$/.test(input) ? '' : (parts[parts.length - 1] ?? '');

      // Audit Item #4: Server-side indexed prefix autocomplete when signed in (never allocate 100k orderIds!)
      if (session.user && parts.length >= 2 && lastTok.length >= 2) {
        const qs = new URLSearchParams({ q: lastTok });
        if (session.batchId) qs.set('batchId', String(session.batchId));
        authFetch(`/api/search/suggest?${qs.toString()}`)
          .then((r) => (r.ok ? r.json() : { suggestions: [] }))
          .then((d) => {
            const suggestions = Array.isArray(d.suggestions) ? (d.suggestions as string[]) : [];
            const { completed, matches } = autocompleteInput(input, suggestions);
            setInput(completed);
            setTabHint(matches.length > 1 ? matches.join('   ') : '');
          })
          .catch(() => {});
        return;
      }

      // Bounded local candidate list (never iterates 100k rows)
      const localCandidates: string[] = [];
      for (const ex of (session.recon?.exceptions ?? []).slice(0, 80)) {
        localCandidates.push(ex.order_id);
      }
      for (const b of session.bankRows.slice(0, 40)) {
        localCandidates.push(b.utr_number);
      }
      for (const m of (session.recon?.matched ?? []).slice(0, 40)) {
        localCandidates.push(m.order_id);
      }

      const { completed, matches } = autocompleteInput(input, localCandidates);
      setInput(completed);
      setTabHint(matches.length > 1 ? matches.join('   ') : '');
      return;
    }
    if (e.key === 'ArrowUp' && !wizard) {
      e.preventDefault();
      if (history.length === 0) return;
      const nextIdx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(nextIdx);
      setInput(history[nextIdx] ?? '');
      return;
    }
    if (e.key === 'ArrowDown' && !wizard) {
      e.preventDefault();
      if (historyIdx === -1) return;
      const nextIdx = historyIdx + 1;
      if (nextIdx >= history.length) {
        setHistoryIdx(-1);
        setInput('');
      } else {
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx] ?? '');
      }
    }
  };

  const watchTableLines = useMemo(() => {
    if (!watchSla || !session.recon) return [];
    const open = session.recon.exceptions
      .filter((e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off')
      .slice(0, 30);
    return formatAsciiTable(
      [
        { header: 'SEV' },
        { header: 'ORDER ID' },
        { header: 'GATEWAY' },
        { header: 'EXCEPTION TYPE' },
        { header: 'EXPOSURE', align: 'right' },
        { header: 'COUNTDOWN' },
        { header: 'SLA STATE' },
      ],
      open.map((e) => {
        const sla = evaluateSlaRemaining(e.sla_deadline_at, watchTick);
        return [
          e.sla_severity,
          e.order_id,
          e.gateway.toUpperCase(),
          e.exception_type,
          formatINR(e.exposure_paise),
          sla.formatted,
          sla.tag,
        ];
      }),
    );
  }, [watchSla, session.recon, watchTick]);

  return (
    <div
      className="h-dvh w-screen bg-[#050a05] text-[#33ff66] flex flex-col overflow-hidden select-text"
      onClick={() => inputRef.current?.focus()}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".csv,.xlsx,.mt940,.sta,.xml,text/csv,text/plain,application/xml,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        className="hidden"
        onChange={handleFileInputChange}
        aria-label="Upload reconciliation statement file"
      />

      {dragging && (
        <div className="fixed inset-4 z-50 bg-[#050a05]/95 border border-dashed border-[#33ff66] flex items-center justify-center p-6 pointer-events-none">
          <pre className="text-sm text-[#a6ffbe] text-center leading-6">
{`+---------------------------------------------------------------------------+
|  DROP STATEMENT FILE ONTO RECONOPS TTY                                    |
|  Supports .csv, Bank .xlsx, SWIFT .mt940/.sta, & ISO 20022 CAMT.053 .xml  |
|  Multi-gateway uploads merge cleanly into rolling pool — run \`recon run\`  |
+---------------------------------------------------------------------------+`}
          </pre>
        </div>
      )}

      <main
        className="flex-1 overflow-y-auto overflow-x-auto tty-scroll px-4 py-3 text-[13.5px] leading-[1.48]"
        role="log"
        aria-live="polite"
        aria-label="ReconOps Linux Terminal Output"
      >
        {lines.map((line) => (
          <pre
            key={line.id}
            className={`whitespace-pre m-0 font-mono ${TONE_CLASS[line.tone]}`}
          >
            {line.text || ' '}
          </pre>
        ))}

        {watchSla && (
          <div className="my-2 border border-[#1f8a3c] bg-[#0b140b] px-3 py-2">
            <pre className="whitespace-pre m-0 text-[#a6ffbe] font-semibold">
              {`LIVE SLA MONITOR — ${formatTimestampIST(new Date(watchTick).toISOString())} (1s refresh | press 'q' or Ctrl+C to exit)`}
            </pre>
            {watchTableLines.map((row, idx) => (
              <pre
                key={idx}
                className={`whitespace-pre m-0 ${
                  row.includes('[BREACHED]')
                    ? 'text-[#ff5252]'
                    : row.includes('[DUE SOON]')
                      ? 'text-[#ffb800]'
                      : row.startsWith('+---')
                        ? 'text-[#1f8a3c]'
                        : 'text-[#33ff66]'
                }`}
              >
                {row}
              </pre>
            ))}
          </div>
        )}

        {!watchSla && (
          <form onSubmit={handleSubmit} className="flex items-center mt-1">
            <label
              htmlFor="tty-command-input"
              className={`whitespace-pre font-semibold shrink-0 ${
                session.rulesStale ? 'text-[#ffb800]' : 'text-[#a6ffbe]'
              }`}
            >
              {busy ? '[executing...] ' : promptLabel}
            </label>
            <input
              id="tty-command-input"
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                if (tabHint) setTabHint('');
              }}
              onKeyDown={handleKeyDown}
              disabled={busy}
              autoFocus
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label="Terminal command input"
              className="flex-1 min-w-[240px] bg-transparent border-none outline-none text-[#33ff66] caret-[#33ff66] font-mono text-[13.5px] leading-[1.48] p-0 m-0"
            />
          </form>
        )}

        {tabHint && (
          <pre className="whitespace-pre-wrap m-0 mt-1 text-[#1f8a3c] text-[12.5px]">
            {`completions: ${tabHint}`}
          </pre>
        )}

        <div ref={bottomRef} />
      </main>
    </div>
  );
}
