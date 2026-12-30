import { useMemo } from 'react';
import {
  ChevronRight,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  Square,
} from 'lucide-react';
import {
  AiTriageResult,
  EXCEPTION_CATEGORIES,
  EXCEPTION_CATEGORY_LABELS,
  ExceptionCategory,
  ExceptionWorkflowState,
  PAYMENT_RAILS,
  PaymentRail,
  ReconException,
  WORKFLOW_STATUSES,
  WorkflowStatus,
} from '../types/recon';
import {
  formatINR,
  formatSignedINR,
  rupeesToPaise,
} from '../utils/formatters';
import {
  CategoryBadge,
  SeverityBadge,
  WorkflowStatusBadge,
} from './StatusText';

export interface QueueFilters {
  search: string;
  category: ExceptionCategory | 'ALL';
  rail: PaymentRail | 'ALL';
  status: WorkflowStatus | 'ALL';
  minExposureInr: string;
}

interface ExceptionQueueViewProps {
  exceptions: ReconException[];
  workflowMap: Record<string, ExceptionWorkflowState>;
  triageMap: Record<string, AiTriageResult>;
  filters: QueueFilters;
  onChangeFilters: (next: QueueFilters) => void;
  onSelectException: (exceptionId: string) => void;
  selectedExceptionId: string | null;
  onBatchTriageOpen: () => void;
  onCancelBatchTriage: () => void;
  batchState: {
    running: boolean;
    completed: number;
    total: number;
    failed: number;
    lastError: string | null;
  };
}

export function ExceptionQueueView({
  exceptions,
  workflowMap,
  triageMap,
  filters,
  onChangeFilters,
  onSelectException,
  selectedExceptionId,
  onBatchTriageOpen,
  onCancelBatchTriage,
  batchState,
}: ExceptionQueueViewProps) {
  const minExposurePaise = useMemo(() => {
    const val = Number(filters.minExposureInr);
    return Number.isFinite(val) && val > 0 ? rupeesToPaise(val) : 0;
  }, [filters.minExposureInr]);

  const filtered = useMemo(() => {
    const q = filters.search.trim().toLowerCase();
    return exceptions.filter((ex) => {
      const wfStatus = workflowMap[ex.id]?.status ?? 'Open';
      if (filters.category !== 'ALL' && ex.category !== filters.category) {
        return false;
      }
      if (filters.rail !== 'ALL' && ex.paymentRail !== filters.rail) {
        return false;
      }
      if (filters.status !== 'ALL' && wfStatus !== filters.status) {
        return false;
      }
      if (minExposurePaise > 0 && ex.exposurePaise < minExposurePaise) {
        return false;
      }
      if (q) {
        const utrs = ex.gatewayRows.map((g) => g.utr_number).join(' ');
        const haystack = [
          ex.orderId,
          ex.merchantRow?.merchant_txn_id ?? '',
          utrs,
          ex.paymentRail,
          EXCEPTION_CATEGORY_LABELS[ex.category],
          ex.deterministicReason,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [exceptions, workflowMap, filters, minExposurePaise]);

  const openUntriagedCount = useMemo(() => {
    return exceptions.filter((ex) => {
      const st = workflowMap[ex.id]?.status ?? 'Open';
      return st !== 'Resolved' && st !== 'Written Off' && !triageMap[ex.id];
    }).length;
  }, [exceptions, workflowMap, triageMap]);

  const openTotalCount = useMemo(() => {
    return exceptions.filter((ex) => {
      const st = workflowMap[ex.id]?.status ?? 'Open';
      return st !== 'Resolved' && st !== 'Written Off';
    }).length;
  }, [exceptions, workflowMap]);

  const hasActiveFilters =
    filters.search !== '' ||
    filters.category !== 'ALL' ||
    filters.rail !== 'ALL' ||
    filters.status !== 'ALL' ||
    filters.minExposureInr !== '';

  const resetFilters = () => {
    onChangeFilters({
      search: '',
      category: 'ALL',
      rail: 'ALL',
      status: 'ALL',
      minExposureInr: '',
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Exception Triage Queue
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Showing{' '}
            <span className="font-mono tabular-nums font-medium text-slate-900">
              {filtered.length}
            </span>{' '}
            of{' '}
            <span className="font-mono tabular-nums font-medium text-slate-900">
              {exceptions.length}
            </span>{' '}
            deterministic exceptions · Select any row to inspect paise diff &amp; run structured AI triage.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {batchState.running ? (
            <button
              type="button"
              onClick={onCancelBatchTriage}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-rose-800 bg-rose-50 border border-rose-200 rounded-md hover:bg-rose-100 transition-colors whitespace-nowrap"
            >
              <Square className="w-3.5 h-3.5" aria-hidden="true" />
              Stop Batch ({batchState.completed}/{batchState.total})
            </button>
          ) : (
            <button
              type="button"
              onClick={onBatchTriageOpen}
              disabled={openTotalCount === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <Sparkles className="w-4 h-4" aria-hidden="true" />
              Batch Triage Open Exceptions ({openUntriagedCount > 0 ? openUntriagedCount : openTotalCount})
            </button>
          )}
        </div>
      </div>

      {/* Batch Status Feedback */}
      {batchState.running && (
        <div
          role="status"
          className="p-3.5 rounded-md bg-slate-50 border border-slate-200 flex items-center justify-between gap-3 text-sm text-slate-700"
        >
          <span className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-[#1B365D]" aria-hidden="true" />
            Running structured Gemini triage on open exceptions ({batchState.completed} of{' '}
            {batchState.total} completed
            {batchState.failed > 0 ? `, ${batchState.failed} failed` : ''})...
          </span>
        </div>
      )}
      {!batchState.running && batchState.lastError && (
        <div
          role="alert"
          className="p-3.5 rounded-md bg-rose-50 border border-rose-200 text-sm text-rose-800"
        >
          Batch triage encountered an error: {batchState.lastError} Deterministic exception data remains fully available.
        </div>
      )}

      {/* Filter Toolbar */}
      <section
        aria-label="Filter exceptions"
        className="bg-white border border-slate-200 rounded-lg p-4"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-3">
            <label
              htmlFor="queue-search"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Search Order ID / UTR
            </label>
            <div className="relative">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="queue-search"
                type="text"
                placeholder="ORD-2612-..., UTR..."
                value={filters.search}
                onChange={(e) =>
                  onChangeFilters({ ...filters, search: e.target.value })
                }
                className="w-full pl-9 pr-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
              />
            </div>
          </div>

          <div className="lg:col-span-3">
            <label
              htmlFor="queue-filter-category"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Exception Type
            </label>
            <select
              id="queue-filter-category"
              value={filters.category}
              onChange={(e) =>
                onChangeFilters({
                  ...filters,
                  category: e.target.value as ExceptionCategory | 'ALL',
                })
              }
              className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
            >
              <option value="ALL">All Exception Types</option>
              {EXCEPTION_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {EXCEPTION_CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-2">
            <label
              htmlFor="queue-filter-rail"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Payment Rail
            </label>
            <select
              id="queue-filter-rail"
              value={filters.rail}
              onChange={(e) =>
                onChangeFilters({
                  ...filters,
                  rail: e.target.value as PaymentRail | 'ALL',
                })
              }
              className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
            >
              <option value="ALL">All Rails</option>
              {PAYMENT_RAILS.map((rail) => (
                <option key={rail} value={rail}>
                  {rail}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-2">
            <label
              htmlFor="queue-filter-status"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Workflow Status
            </label>
            <select
              id="queue-filter-status"
              value={filters.status}
              onChange={(e) =>
                onChangeFilters({
                  ...filters,
                  status: e.target.value as WorkflowStatus | 'ALL',
                })
              }
              className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
            >
              <option value="ALL">All Statuses</option>
              {WORKFLOW_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-2">
            <label
              htmlFor="queue-filter-exposure"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Min Exposure (₹)
            </label>
            <input
              id="queue-filter-exposure"
              type="number"
              min="0"
              step="100"
              placeholder="0"
              value={filters.minExposureInr}
              onChange={(e) =>
                onChangeFilters({ ...filters, minExposureInr: e.target.value })
              }
              className="w-full px-3 py-2 text-sm font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
            />
          </div>
        </div>

        {hasActiveFilters && (
          <div className="mt-3 pt-3 border-t border-slate-100 flex items-center justify-between">
            <p className="text-xs text-slate-500">
              Active filters narrowed queue to {filtered.length} exception
              {filtered.length === 1 ? '' : 's'}.
            </p>
            <button
              type="button"
              onClick={resetFilters}
              className="inline-flex items-center gap-1 text-xs font-medium text-[#1B365D] hover:underline"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              Reset Filters
            </button>
          </div>
        )}
      </section>

      {/* Exception Data Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-900">
              No exceptions match the current filters.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Adjust your search criteria or reset filters to view all reconciliation anomalies.
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="mt-4 px-3.5 py-2 text-xs font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947]"
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table
              aria-label="Exception triage queue"
              className="w-full text-left border-collapse"
            >
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-3 pl-4 pr-3">Order ID / UTR</th>
                  <th className="py-3 px-3">Exception Type</th>
                  <th className="py-3 px-3">Rail</th>
                  <th className="py-3 px-3 text-right">Financial Variance (₹)</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-3">AI Triage</th>
                  <th className="py-3 pl-3 pr-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((ex) => {
                  const wf = workflowMap[ex.id]?.status ?? 'Open';
                  const ai = triageMap[ex.id];
                  const isSelected = selectedExceptionId === ex.id;
                  const primaryUtr =
                    ex.gatewayRows.length > 0
                      ? ex.gatewayRows.map((g) => g.utr_number).join(', ')
                      : 'No Gateway UTR';

                  return (
                    <tr
                      key={ex.id}
                      onClick={() => onSelectException(ex.id)}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-slate-100/80' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="py-3 pl-4 pr-3">
                        <div className="font-mono tabular-nums font-medium text-slate-900">
                          {ex.orderId}
                        </div>
                        <div className="font-mono tabular-nums text-xs text-slate-500 truncate max-w-[200px]">
                          {primaryUtr}
                        </div>
                      </td>
                      <td className="py-3 px-3">
                        <CategoryBadge category={ex.category} />
                      </td>
                      <td className="py-3 px-3 text-slate-700 whitespace-nowrap">
                        {ex.paymentRail}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {ex.category === 'TIMING_CUTOFF_DELAY' ? (
                          <div>
                            <div className="text-slate-600 font-medium">₹0.00</div>
                            <div className="text-[11px] text-slate-500">
                              Pending {formatINR(ex.pendingSettlementPaise)}
                            </div>
                          </div>
                        ) : (
                          <div>
                            <div
                              className={`font-semibold ${
                                ex.financialVariancePaise < 0
                                  ? 'text-rose-700'
                                  : 'text-amber-700'
                              }`}
                            >
                              {formatSignedINR(ex.financialVariancePaise)}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              Exp. {formatINR(ex.exposurePaise)}
                            </div>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3">
                        <WorkflowStatusBadge status={wf} />
                      </td>
                      <td className="py-3 px-3">
                        {ai ? (
                          <div className="space-y-0.5">
                            <SeverityBadge severity={ai.severity} />
                            <div className="text-xs text-slate-600 whitespace-nowrap">
                              {ai.owner_team} · {ai.sla_hours}h SLA
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">Not triaged</span>
                        )}
                      </td>
                      <td className="py-3 pl-3 pr-4 text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectException(ex.id);
                          }}
                          aria-label={`Inspect ${ex.orderId}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#1B365D] hover:bg-slate-200/70 rounded transition-colors whitespace-nowrap"
                        >
                          Inspect
                          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
