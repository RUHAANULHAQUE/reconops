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
  parseCsvMatrix,
  parseGatewayCsv,
  parseMerchantCsv,
} from './utils/csvParser.ts';
import { evaluateSlaRemaining, formatAsciiTable } from './utils/asciiTable.ts';
import { formatINR, formatTimestampIST } from './utils/formatters.ts';
import { autocompleteInput } from './terminal/commandParser.ts';
import {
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
    policy: { ...DEFAULT_POLICY_SETTINGS },
    rules: [...DEFAULT_MDR_RULES],
    mappings: [],
    merchantRows: demo.merchantRows,
    gatewayRows: demo.gatewayRows,
    bankRows: demo.bankRows,
    recon,
    approvals: [],
    localAudit: [
      {
        id: 1,
        batch_id: null,
        actor_email: 'system@tty1',
        actor_role: 'system',
        action: 'DEMO_PRELOADED',
        target: demo.batchCode,
        details: `3-Way multi-gateway batch ready (${recon.matched.length} 3-way matched, ${recon.exceptions.length} exceptions, ${recon.adjustments.length} adjustments)`,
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
      text: 'Deterministic Integer-Paise 3-Way INR Payment Reconciliation Engine (Merchant <-> Gateway <-> Bank)',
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
        ? `3-Way Status : ${s.threeWayVerifiedCount}/${s.totalMerchantOrders} verified (${s.threeWayRatePct.toFixed(1)}%) | Open Exceptions: ${s.openExceptionsCount} (P0/P1: ${s.p0HighCount}) | Exposure: ${formatINR(s.grossExposurePaise)}`
        : '3-Way Status : No batch loaded',
      tone: 'bright',
    },
    {
      text: 'Storage Mode : LOCAL_SANDBOX (run `login` to authenticate with Google & sync Cloud SQL PostgreSQL)',
      tone: 'warn',
    },
    {
      text: 'Quick Start  : `help` | `summary` | `exceptions` | `inspect ORD-2612-9301` | `sla --watch` | `triage ORD-2612-9301` | `export tally`',
      tone: 'muted',
    },
    {
      text: 'CSV Drop     : Drag-and-drop any Merchant, Gateway (Razorpay/Cashfree/PayU/BillDesk/Paytm), or Bank CSV anywhere on this console.',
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
        // Silent fallback to local sandbox if backend auth unavailable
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

  // Process CSV file from picker or drag-and-drop
  const handleCsvFile = useCallback(
    async (file: File, explicitReq?: IngestRequest | null) => {
      const text = await file.text();
      const { headers } = parseCsvMatrix(text);
      if (headers.length === 0) {
        print(`[ERR] File "${file.name}" is empty or unreadable CSV.`, 'error');
        return;
      }

      const detected = detectCsvSource(headers);
      const sourceKind = explicitReq?.sourceKind ?? detected.sourceKind;
      const gateway = explicitReq?.gateway ?? detected.gateway ?? 'razorpay';
      const customProfile = explicitReq?.mappingName
        ? sessionRef.current.mappings.find((m) => m.name === explicitReq.mappingName)
        : undefined;

      if (sourceKind === 'merchant') {
        const res = parseMerchantCsv(text, customProfile?.columnMap);
        updateState((prev) => ({ ...prev, merchantRows: res.rows }));
        print(
          `[INGEST OK] Loaded ${res.rows.length} merchant orders from "${file.name}"${res.errors.length ? ` (${res.errors.length} skipped)` : ''}.`,
          'bright',
        );
      } else if (sourceKind === 'bank') {
        const res = parseBankStatementCsv(text, customProfile?.columnMap);
        updateState((prev) => ({ ...prev, bankRows: res.rows }));
        print(
          `[INGEST OK] Loaded ${res.rows.length} bank statement UTR entries from "${file.name}"${res.errors.length ? ` (${res.errors.length} skipped)` : ''}.`,
          'bright',
        );
      } else {
        const res = parseGatewayCsv(text, gateway, customProfile?.columnMap);
        updateState((prev) => ({ ...prev, gatewayRows: res.rows }));
        print(
          `[INGEST OK] Loaded ${res.rows.length} gateway settlement rows from "${file.name}" (adapter=${(res.detectedGateway ?? gateway).toUpperCase()}${customProfile ? `, profile=${customProfile.name}` : ''}).`,
          'bright',
        );
      }

      setBusy(true);
      try {
        await persistAndReconcile(actionsRef.current!);
      } catch (err) {
        print(`[ERR] ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        setBusy(false);
        setTimeout(() => inputRef.current?.focus(), 0);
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
    await handleCsvFile(file, req);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files).filter((f) =>
      f.name.toLowerCase().endsWith('.csv'),
    );
    if (files.length === 0) {
      print('[WARN] Drop one or more .csv files (Merchant Ledger, Gateway Settlement, or Bank Statement).', 'warn');
      return;
    }
    for (const f of files) {
      print(`[DROP] Detected CSV "${f.name}" — auto-inspecting headers...`, 'muted');
      await handleCsvFile(f, null);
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
    return `${userTag}[${session.batchCode}]:~$ `;
  }, [session.batchCode, session.user, wizard]);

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

    // Complete wizard and save profile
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
      const orderIds = [
        ...(session.recon?.exceptions.map((ex) => ex.order_id) ?? []),
        ...(session.recon?.matched.map((m) => m.order_id) ?? []),
      ];
      const { completed, matches } = autocompleteInput(input, orderIds);
      setInput(completed);
      if (matches.length > 1) {
        setTabHint(matches.join('   '));
      } else {
        setTabHint('');
      }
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
    const open = session.recon.exceptions.filter(
      (e) => e.workflow_status !== 'Resolved' && e.workflow_status !== 'Written Off',
    );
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
        accept=".csv,text/csv"
        className="hidden"
        onChange={handleFileInputChange}
        aria-label="Upload CSV file"
      />

      {dragging && (
        <div className="fixed inset-4 z-50 bg-[#050a05]/95 border border-dashed border-[#33ff66] flex items-center justify-center p-6 pointer-events-none">
          <pre className="text-sm text-[#a6ffbe] text-center leading-6">
{`+-----------------------------------------------------------------------+
|  DROP CSV FILE ONTO RECONOPS TTY                                      |
|  Auto-detects Merchant Ledger, Bank Statement, or Gateway Settlement  |
|  (Razorpay / Cashfree / PayU / BillDesk / Paytm)                      |
+-----------------------------------------------------------------------+`}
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
              className="whitespace-pre text-[#a6ffbe] font-semibold shrink-0"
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
