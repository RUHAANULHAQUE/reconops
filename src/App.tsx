import { useCallback, useMemo, useRef, useState } from 'react';
import { Menu, RotateCcw } from 'lucide-react';
import {
  AiTriageResult,
  AuditActionType,
  AuditLogEntry,
  DEFAULT_RECON_RULES,
  ExceptionCategory,
  ExceptionWorkflowState,
  GatewaySettlementRow,
  MerchantLedgerRow,
  NavView,
  PAYMENT_RAILS,
  ReconException,
  ReconRules,
  WorkflowStatus,
} from './types/recon';
import { generateRealisticDemoDataset } from './engine/demoDataset';
import {
  deriveReferenceTimestamp,
  runDeterministicReconciliation,
} from './engine/reconEngine';
import {
  buildExceptionReportCSV,
  buildExecutiveSummaryMarkdown,
  parseGatewaySettlementCSV,
  parseMerchantLedgerCSV,
  serializeGatewaySettlementCSV,
  serializeMerchantLedgerCSV,
  triggerFileDownload,
} from './utils/csvParser';
import { formatINR, formatPct } from './utils/formatters';
import { runExceptionTriage } from './services/triageService';
import { Sidebar } from './components/Sidebar';
import { OverviewView } from './components/OverviewView';
import { IngestionRulesView } from './components/IngestionRulesView';
import {
  ExceptionQueueView,
  QueueFilters,
} from './components/ExceptionQueueView';
import { TriageDrawer } from './components/TriageDrawer';
import { MatchedLedgerView } from './components/MatchedLedgerView';
import { AuditExportsView } from './components/AuditExportsView';

const ACTOR = 'Ops Analyst';

const VIEW_TITLES: Record<NavView, string> = {
  overview: 'Overview & KPIs',
  ingestion: 'Data Ingestion & Rules',
  queue: 'Exception Triage Queue',
  ledger: 'Matched Ledger',
  audit: 'Audit Log & Exports',
};

function makeAuditId(): string {
  return `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

export default function App() {
  // Auto-load realistic demo dataset synchronously on initial render for zero empty-state friction
  const initialDemo = useMemo(() => generateRealisticDemoDataset(), []);

  const [activeView, setActiveView] = useState<NavView>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [datasetName, setDatasetName] = useState<string>(initialDemo.name);
  const [merchantRows, setMerchantRows] = useState<MerchantLedgerRow[]>(
    initialDemo.merchantRows
  );
  const [gatewayRows, setGatewayRows] = useState<GatewaySettlementRow[]>(
    initialDemo.gatewayRows
  );
  const [referenceTimestamp, setReferenceTimestamp] = useState<string>(
    initialDemo.referenceTimestamp
  );
  const [rules, setRules] = useState<ReconRules>(DEFAULT_RECON_RULES);

  const [workflowMap, setWorkflowMap] = useState<
    Record<string, ExceptionWorkflowState>
  >({});
  const [triageMap, setTriageMap] = useState<Record<string, AiTriageResult>>({});
  const [selectedExceptionId, setSelectedExceptionId] = useState<string | null>(
    null
  );

  const [queueFilters, setQueueFilters] = useState<QueueFilters>({
    search: '',
    category: 'ALL',
    rail: 'ALL',
    status: 'ALL',
    minExposureInr: '',
  });

  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);

  const [triageLoadingId, setTriageLoadingId] = useState<string | null>(null);
  const [triageErrorMap, setTriageErrorMap] = useState<Record<string, string>>(
    {}
  );

  const batchAbortRef = useRef(false);
  const [batchState, setBatchState] = useState<{
    running: boolean;
    completed: number;
    total: number;
    failed: number;
    lastError: string | null;
  }>({
    running: false,
    completed: 0,
    total: 0,
    failed: 0,
    lastError: null,
  });

  // Deterministic reconciliation computed strictly in pure TypeScript integer-paise engine
  const recon = useMemo(
    () =>
      runDeterministicReconciliation(
        merchantRows,
        gatewayRows,
        rules,
        referenceTimestamp
      ),
    [merchantRows, gatewayRows, rules, referenceTimestamp]
  );

  // Initialize append-only Audit Log with initial dataset load & reconciliation run
  const [auditLog, setAuditLog] = useState<AuditLogEntry[]>(() => {
    const initialRecon = runDeterministicReconciliation(
      initialDemo.merchantRows,
      initialDemo.gatewayRows,
      DEFAULT_RECON_RULES,
      initialDemo.referenceTimestamp
    );
    const nowIso = new Date().toISOString();
    return [
      {
        id: 'AUD-INIT-02',
        timestamp: nowIso,
        actor: ACTOR,
        actionType: 'RECON_EXECUTED',
        summary: `Deterministic reconciliation completed (${initialRecon.summary.matchedCount} matched, ${initialRecon.summary.totalExceptionsCount} exceptions)`,
        details: `Auto-Match: ${formatPct(initialRecon.summary.autoMatchRatePct, 1)} | Gross Exposure: ${formatINR(initialRecon.summary.totalFinancialExposurePaise)} | SLA Cutoff: ${DEFAULT_RECON_RULES.slaCutoffHours}h`,
      },
      {
        id: 'AUD-INIT-01',
        timestamp: nowIso,
        actor: ACTOR,
        actionType: 'DATASET_LOADED',
        summary: `Preloaded realistic demo dataset (${initialDemo.merchantRows.length} merchant rows, ${initialDemo.gatewayRows.length} gateway rows)`,
        details: initialDemo.name,
      },
    ];
  });

  const appendAudit = useCallback(
    (
      actionType: AuditActionType,
      summary: string,
      details: string,
      orderId?: string
    ) => {
      const entry: AuditLogEntry = {
        id: makeAuditId(),
        timestamp: new Date().toISOString(),
        actor: ACTOR,
        actionType,
        summary,
        details,
        orderId,
      };
      setAuditLog((prev) => [entry, ...prev]);
    },
    []
  );

  const openExceptionsCount = useMemo(() => {
    return recon.exceptions.filter((ex) => {
      const st = workflowMap[ex.id]?.status ?? 'Open';
      return st !== 'Resolved' && st !== 'Written Off';
    }).length;
  }, [recon.exceptions, workflowMap]);

  const selectedException = useMemo(
    () => recon.exceptions.find((e) => e.id === selectedExceptionId) ?? null,
    [recon.exceptions, selectedExceptionId]
  );

  // Handlers
  const handleLoadDemoDataset = useCallback(() => {
    const demo = generateRealisticDemoDataset();
    const nextRecon = runDeterministicReconciliation(
      demo.merchantRows,
      demo.gatewayRows,
      rules,
      demo.referenceTimestamp
    );
    setMerchantRows(demo.merchantRows);
    setGatewayRows(demo.gatewayRows);
    setReferenceTimestamp(demo.referenceTimestamp);
    setDatasetName(demo.name);
    setWorkflowMap({});
    setTriageMap({});
    setTriageErrorMap({});
    setSelectedExceptionId(null);
    setUploadError(null);
    setUploadSuccess(
      `Loaded realistic demo dataset (${demo.merchantRows.length} merchant orders, ${demo.gatewayRows.length} gateway rows).`
    );

    appendAudit(
      'DATASET_LOADED',
      `Loaded realistic demo dataset (${demo.merchantRows.length} merchant, ${demo.gatewayRows.length} gateway)`,
      demo.name
    );
    appendAudit(
      'RECON_EXECUTED',
      `Reconciliation executed (${nextRecon.summary.matchedCount} matched, ${nextRecon.summary.totalExceptionsCount} exceptions)`,
      `Auto-Match: ${formatPct(nextRecon.summary.autoMatchRatePct, 1)} | Gross Exposure: ${formatINR(nextRecon.summary.totalFinancialExposurePaise)}`
    );
  }, [rules, appendAudit]);

  const handleUploadMerchantCSV = useCallback(
    (csvText: string, filename: string) => {
      setUploadError(null);
      setUploadSuccess(null);
      try {
        const parsed = parseMerchantLedgerCSV(csvText);
        const nextRef = deriveReferenceTimestamp(parsed, gatewayRows);
        const nextRecon = runDeterministicReconciliation(
          parsed,
          gatewayRows,
          rules,
          nextRef
        );
        setMerchantRows(parsed);
        setReferenceTimestamp(nextRef);
        setDatasetName(`Custom Upload (${filename})`);
        setWorkflowMap({});
        setTriageMap({});
        setSelectedExceptionId(null);
        setUploadSuccess(
          `Ingested ${parsed.length} merchant ledger rows from ${filename}. Reconciliation updated.`
        );

        appendAudit(
          'DATASET_LOADED',
          `Uploaded Merchant Order Ledger (${parsed.length} rows)`,
          `File: ${filename}`
        );
        appendAudit(
          'RECON_EXECUTED',
          `Reconciliation executed (${nextRecon.summary.matchedCount} matched, ${nextRecon.summary.totalExceptionsCount} exceptions)`,
          `Auto-Match: ${formatPct(nextRecon.summary.autoMatchRatePct, 1)} | Gross Exposure: ${formatINR(nextRecon.summary.totalFinancialExposurePaise)}`
        );
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? `Merchant CSV Error: ${err.message}`
            : 'Failed to parse merchant CSV file.'
        );
      }
    },
    [gatewayRows, rules, appendAudit]
  );

  const handleUploadGatewayCSV = useCallback(
    (csvText: string, filename: string) => {
      setUploadError(null);
      setUploadSuccess(null);
      try {
        const parsed = parseGatewaySettlementCSV(csvText);
        const nextRef = deriveReferenceTimestamp(merchantRows, parsed);
        const nextRecon = runDeterministicReconciliation(
          merchantRows,
          parsed,
          rules,
          nextRef
        );
        setGatewayRows(parsed);
        setReferenceTimestamp(nextRef);
        setDatasetName(`Custom Upload (${filename})`);
        setWorkflowMap({});
        setTriageMap({});
        setSelectedExceptionId(null);
        setUploadSuccess(
          `Ingested ${parsed.length} gateway settlement rows from ${filename}. Reconciliation updated.`
        );

        appendAudit(
          'DATASET_LOADED',
          `Uploaded Gateway Settlement Report (${parsed.length} rows)`,
          `File: ${filename}`
        );
        appendAudit(
          'RECON_EXECUTED',
          `Reconciliation executed (${nextRecon.summary.matchedCount} matched, ${nextRecon.summary.totalExceptionsCount} exceptions)`,
          `Auto-Match: ${formatPct(nextRecon.summary.autoMatchRatePct, 1)} | Gross Exposure: ${formatINR(nextRecon.summary.totalFinancialExposurePaise)}`
        );
      } catch (err) {
        setUploadError(
          err instanceof Error
            ? `Gateway CSV Error: ${err.message}`
            : 'Failed to parse gateway settlement CSV file.'
        );
      }
    },
    [merchantRows, rules, appendAudit]
  );

  const handleSaveRules = useCallback(
    (nextRules: ReconRules) => {
      const diffs: string[] = [];
      for (const rail of PAYMENT_RAILS) {
        if (rules.mdrRatesPct[rail] !== nextRules.mdrRatesPct[rail]) {
          diffs.push(
            `${rail} MDR: ${rules.mdrRatesPct[rail].toFixed(2)}% → ${nextRules.mdrRatesPct[rail].toFixed(2)}%`
          );
        }
      }
      if (rules.gstOnMdrPct !== nextRules.gstOnMdrPct) {
        diffs.push(
          `GST on MDR: ${rules.gstOnMdrPct.toFixed(1)}% → ${nextRules.gstOnMdrPct.toFixed(1)}%`
        );
      }
      if (rules.roundingTolerancePaise !== nextRules.roundingTolerancePaise) {
        diffs.push(
          `Rounding Tolerance: ${formatINR(rules.roundingTolerancePaise)} → ${formatINR(nextRules.roundingTolerancePaise)}`
        );
      }
      if (rules.slaCutoffHours !== nextRules.slaCutoffHours) {
        diffs.push(
          `SLA Cutoff: ${rules.slaCutoffHours}h → ${nextRules.slaCutoffHours}h`
        );
      }

      setRules(nextRules);
      const nextRecon = runDeterministicReconciliation(
        merchantRows,
        gatewayRows,
        nextRules,
        referenceTimestamp
      );

      appendAudit(
        'RULE_UPDATED',
        diffs.length > 0
          ? `Updated ${diffs.length} reconciliation policy parameter${diffs.length === 1 ? '' : 's'}`
          : 'Re-saved reconciliation policy rules (no parameter delta)',
        diffs.length > 0 ? diffs.join(' | ') : 'Policy confirmed unchanged'
      );
      appendAudit(
        'RECON_EXECUTED',
        `Policy re-run completed (${nextRecon.summary.matchedCount} matched, ${nextRecon.summary.totalExceptionsCount} exceptions)`,
        `Auto-Match: ${formatPct(nextRecon.summary.autoMatchRatePct, 1)} | Gross Exposure: ${formatINR(nextRecon.summary.totalFinancialExposurePaise)}`
      );
    },
    [rules, merchantRows, gatewayRows, referenceTimestamp, appendAudit]
  );

  const handleUpdateStatus = useCallback(
    (exceptionId: string, nextStatus: WorkflowStatus, resolutionNote: string) => {
      const prevStatus = workflowMap[exceptionId]?.status ?? 'Open';
      const targetEx = recon.exceptions.find((e) => e.id === exceptionId);
      setWorkflowMap((prev) => ({
        ...prev,
        [exceptionId]: {
          status: nextStatus,
          resolutionNote,
          updatedAt: new Date().toISOString(),
          updatedBy: ACTOR,
        },
      }));

      appendAudit(
        'STATUS_TRANSITION',
        `${targetEx?.orderId ?? exceptionId}: ${prevStatus} → ${nextStatus}`,
        resolutionNote ? `Note: ${resolutionNote}` : 'Status updated without note',
        targetEx?.orderId
      );
    },
    [workflowMap, recon.exceptions, appendAudit]
  );

  const handleRunSingleTriage = useCallback(
    async (exception: ReconException) => {
      setTriageLoadingId(exception.id);
      setTriageErrorMap((prev) => {
        const next = { ...prev };
        delete next[exception.id];
        return next;
      });
      try {
        const result = await runExceptionTriage(
          exception,
          rules,
          recon.referenceTimestamp
        );
        setTriageMap((prev) => ({ ...prev, [exception.id]: result }));
        appendAudit(
          'AI_TRIAGE_RUN',
          `AI Triage completed for ${exception.orderId} (${result.severity})`,
          `Owner: ${result.owner_team} | SLA: ${result.sla_hours}h | Ticket: ${result.ops_ticket_title}`,
          exception.orderId
        );
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Failed to reach AI triage service.';
        setTriageErrorMap((prev) => ({ ...prev, [exception.id]: message }));
      } finally {
        setTriageLoadingId((cur) => (cur === exception.id ? null : cur));
      }
    },
    [rules, recon.referenceTimestamp, appendAudit]
  );

  const handleBatchTriageOpen = useCallback(async () => {
    const openRows = recon.exceptions.filter((ex) => {
      const st = workflowMap[ex.id]?.status ?? 'Open';
      return st !== 'Resolved' && st !== 'Written Off';
    });
    const untriagedOpen = openRows.filter((ex) => !triageMap[ex.id]);
    const targets = untriagedOpen.length > 0 ? untriagedOpen : openRows;
    if (targets.length === 0) return;

    batchAbortRef.current = false;
    setBatchState({
      running: true,
      completed: 0,
      total: targets.length,
      failed: 0,
      lastError: null,
    });

    let completed = 0;
    let failed = 0;
    let lastError: string | null = null;

    for (const ex of targets) {
      if (batchAbortRef.current) break;
      try {
        const result = await runExceptionTriage(
          ex,
          rules,
          recon.referenceTimestamp
        );
        setTriageMap((prev) => ({ ...prev, [ex.id]: result }));
        completed++;
      } catch (err) {
        failed++;
        lastError =
          err instanceof Error ? err.message : 'AI triage request failed.';
      }
      setBatchState({
        running: !batchAbortRef.current,
        completed,
        total: targets.length,
        failed,
        lastError,
      });
    }

    setBatchState((prev) => ({ ...prev, running: false }));
    appendAudit(
      'AI_TRIAGE_RUN',
      `Batch AI Triage finished (${completed}/${targets.length} succeeded${failed > 0 ? `, ${failed} failed` : ''})`,
      lastError ? `Last error: ${lastError}` : 'All targeted open exceptions triaged cleanly.'
    );
  }, [recon.exceptions, recon.referenceTimestamp, workflowMap, triageMap, rules, appendAudit]);

  const handleCancelBatchTriage = useCallback(() => {
    batchAbortRef.current = true;
  }, []);

  // Download handlers
  const handleDownloadSampleMerchant = useCallback(() => {
    const demo = generateRealisticDemoDataset();
    triggerFileDownload(
      'merchant_ledger.csv',
      serializeMerchantLedgerCSV(demo.merchantRows),
      'text/csv;charset=utf-8;'
    );
  }, []);

  const handleDownloadSampleGateway = useCallback(() => {
    const demo = generateRealisticDemoDataset();
    triggerFileDownload(
      'gateway_settlement.csv',
      serializeGatewaySettlementCSV(demo.gatewayRows),
      'text/csv;charset=utf-8;'
    );
  }, []);

  const handleExportExceptionCSV = useCallback(() => {
    const csv = buildExceptionReportCSV(recon, workflowMap, triageMap);
    triggerFileDownload(
      'reconops_exception_report.csv',
      csv,
      'text/csv;charset=utf-8;'
    );
    appendAudit(
      'EXPORT_DOWNLOADED',
      'Exported Full Exception Report (.csv)',
      `${recon.exceptions.length} exception rows exported with deterministic variance and AI triage fields.`
    );
  }, [recon, workflowMap, triageMap, appendAudit]);

  const handleExportAuditJSON = useCallback(() => {
    const payload = JSON.stringify(
      {
        exported_at: new Date().toISOString(),
        dataset: datasetName,
        active_rules: rules,
        entries: auditLog,
      },
      null,
      2
    );
    triggerFileDownload(
      'reconops_audit_trail.json',
      payload,
      'application/json;charset=utf-8;'
    );
    appendAudit(
      'EXPORT_DOWNLOADED',
      'Exported Immutable Audit Trail (.json)',
      `${auditLog.length} audit entries included.`
    );
  }, [auditLog, datasetName, rules, appendAudit]);

  const handleExportExecutiveSummaryMD = useCallback(() => {
    const md = buildExecutiveSummaryMarkdown(
      recon,
      rules,
      workflowMap,
      triageMap,
      auditLog
    );
    triggerFileDownload(
      'reconops_executive_summary.md',
      md,
      'text/markdown;charset=utf-8;'
    );
    appendAudit(
      'EXPORT_DOWNLOADED',
      'Exported Executive Reconciliation Summary (.md)',
      `Summary generated for ${recon.summary.totalMerchantOrders} merchant orders.`
    );
  }, [recon, rules, workflowMap, triageMap, auditLog, appendAudit]);

  const handleJumpToCategory = useCallback((category: ExceptionCategory) => {
    setQueueFilters((prev) => ({
      ...prev,
      category,
      status: 'ALL',
      rail: 'ALL',
      search: '',
      minExposureInr: '',
    }));
    setActiveView('queue');
  }, []);

  return (
    <div className="min-h-screen flex bg-[#F8FAFC] text-slate-900">
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        openExceptionsCount={openExceptionsCount}
        matchedCount={recon.matched.length}
        auditCount={auditLog.length}
        datasetName={datasetName}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 flex flex-col min-w-0">
        {/* Contextual Top Bar (clean breadcrumb left, single primary utility action right) */}
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-2 rounded-md text-slate-600 hover:text-slate-900 hover:bg-slate-100"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0 truncate">
              <span className="text-slate-500 whitespace-nowrap">ReconOps</span>
              <span className="text-slate-300" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-slate-900 truncate">
                {VIEW_TITLES[activeView]}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={handleLoadDemoDataset}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
              Reload Demo Batch
            </button>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 max-w-[1440px] w-full mx-auto">
          {activeView === 'overview' && (
            <OverviewView
              recon={recon}
              rules={rules}
              workflowMap={workflowMap}
              triageMap={triageMap}
              onJumpToCategory={handleJumpToCategory}
              onJumpToQueue={() => setActiveView('queue')}
            />
          )}

          {activeView === 'ingestion' && (
            <IngestionRulesView
              datasetName={datasetName}
              merchantCount={merchantRows.length}
              gatewayCount={gatewayRows.length}
              rules={rules}
              onUploadMerchantCSV={handleUploadMerchantCSV}
              onUploadGatewayCSV={handleUploadGatewayCSV}
              onLoadDemoDataset={handleLoadDemoDataset}
              onDownloadSampleMerchantCSV={handleDownloadSampleMerchant}
              onDownloadSampleGatewayCSV={handleDownloadSampleGateway}
              onSaveRules={handleSaveRules}
              uploadError={uploadError}
              uploadSuccess={uploadSuccess}
            />
          )}

          {activeView === 'queue' && (
            <ExceptionQueueView
              exceptions={recon.exceptions}
              workflowMap={workflowMap}
              triageMap={triageMap}
              filters={queueFilters}
              onChangeFilters={setQueueFilters}
              onSelectException={setSelectedExceptionId}
              selectedExceptionId={selectedExceptionId}
              onBatchTriageOpen={handleBatchTriageOpen}
              onCancelBatchTriage={handleCancelBatchTriage}
              batchState={batchState}
            />
          )}

          {activeView === 'ledger' && (
            <MatchedLedgerView matched={recon.matched} />
          )}

          {activeView === 'audit' && (
            <AuditExportsView
              auditLog={auditLog}
              onExportExceptionCSV={handleExportExceptionCSV}
              onExportAuditJSON={handleExportAuditJSON}
              onExportExecutiveSummaryMD={handleExportExecutiveSummaryMD}
            />
          )}
        </main>
      </div>

      {/* Right-Side Exception Detail & Gemini Triage Drawer */}
      <TriageDrawer
        exception={selectedException}
        rules={rules}
        workflowState={
          selectedException ? workflowMap[selectedException.id] : undefined
        }
        triageResult={
          selectedException ? triageMap[selectedException.id] : undefined
        }
        triageLoading={
          selectedException ? triageLoadingId === selectedException.id : false
        }
        triageError={
          selectedException
            ? triageErrorMap[selectedException.id] ?? null
            : null
        }
        onClose={() => setSelectedExceptionId(null)}
        onUpdateStatus={handleUpdateStatus}
        onRunTriage={handleRunSingleTriage}
      />
    </div>
  );
}
