import { useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowRight } from 'lucide-react';
import {
  AiTriageResult,
  ExceptionCategory,
  ExceptionWorkflowState,
  ReconResult,
  ReconRules,
} from '../types/recon';
import {
  formatINR,
  formatINRWhole,
  formatPct,
  formatSignedINR,
  formatTimestampIST,
} from '../utils/formatters';

interface OverviewViewProps {
  recon: ReconResult;
  rules: ReconRules;
  workflowMap: Record<string, ExceptionWorkflowState>;
  triageMap: Record<string, AiTriageResult>;
  onJumpToCategory: (category: ExceptionCategory) => void;
  onJumpToQueue: () => void;
}

const CATEGORY_BAR_COLORS: Record<ExceptionCategory, string> = {
  MISSING_IN_GATEWAY: '#BE123C',
  DUPLICATE_DEBIT: '#9F1239',
  ORPHAN_IN_GATEWAY: '#D97706',
  AMOUNT_MISMATCH: '#B45309',
  FEE_OR_GST_VARIANCE: '#1B365D',
  TIMING_CUTOFF_DELAY: '#64748B',
};

export function OverviewView({
  recon,
  rules,
  workflowMap,
  triageMap,
  onJumpToCategory,
  onJumpToQueue,
}: OverviewViewProps) {
  const [chartMetric, setChartMetric] = useState<'exposure' | 'count'>('exposure');

  const openExceptions = recon.exceptions.filter((ex) => {
    const status = workflowMap[ex.id]?.status ?? 'Open';
    return status !== 'Resolved' && status !== 'Written Off';
  });

  const criticalOrHighCount = openExceptions.filter((ex) => {
    const ai = triageMap[ex.id];
    if (ai) {
      return ai.severity === 'P0 - Critical' || ai.severity === 'P1 - High';
    }
    return (
      ex.category === 'DUPLICATE_DEBIT' ||
      ex.category === 'MISSING_IN_GATEWAY' ||
      ex.exposurePaise >= 2_500_000 // >= ₹25,000
    );
  }).length;

  const chartData = recon.categoryBreakdown.map((item) => ({
    category: item.category,
    label: item.label,
    count: item.count,
    exposureInr: item.exposurePaise / 100,
    exposurePaise: item.exposurePaise,
    pendingPaise: item.pendingPaise,
  }));

  // Compute live open exception count per rail respecting workflow status
  const openCountByRail = new Map<string, number>();
  for (const ex of openExceptions) {
    openCountByRail.set(ex.paymentRail, (openCountByRail.get(ex.paymentRail) ?? 0) + 1);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Reconciliation Overview
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Cutoff reference {formatTimestampIST(recon.referenceTimestamp)} · SLA window{' '}
            {rules.slaCutoffHours}h · Rounding tolerance{' '}
            <span className="font-mono tabular-nums">
              {formatINR(rules.roundingTolerancePaise)}
            </span>
          </p>
        </div>
        <button
          type="button"
          onClick={onJumpToQueue}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947] transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
        >
          Open Exception Queue
          <ArrowRight className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* 5 Headline KPI Cards */}
      <section aria-label="Key reconciliation metrics" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Total Merchant Volume</p>
          <p className="mt-2 text-xl font-semibold text-slate-900 font-mono tabular-nums">
            {formatINR(recon.summary.totalMerchantVolumePaise)}
          </p>
          <p className="mt-1.5 text-[11px] text-slate-500 font-mono tabular-nums">
            {recon.summary.totalMerchantOrders} orders · Net{' '}
            {formatINR(recon.summary.totalExpectedNetPaise)}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Total Gateway Settled</p>
          <p className="mt-2 text-xl font-semibold text-slate-900 font-mono tabular-nums">
            {formatINR(recon.summary.totalGatewaySettledPaise)}
          </p>
          <p className="mt-1.5 text-[11px] text-slate-500 font-mono tabular-nums">
            {recon.summary.totalGatewayRows} settlement rows
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Net Financial Variance</p>
          <p
            className={`mt-2 text-xl font-semibold font-mono tabular-nums ${
              recon.summary.netFinancialVariancePaise === 0
                ? 'text-emerald-700'
                : 'text-rose-700'
            }`}
          >
            {formatSignedINR(recon.summary.netFinancialVariancePaise)}
          </p>
          <p className="mt-1.5 text-[11px] text-slate-500 font-mono tabular-nums">
            Gross exposure {formatINR(recon.summary.totalFinancialExposurePaise)}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Auto-Match Rate</p>
          <p className="mt-2 text-xl font-semibold text-emerald-700 font-mono tabular-nums">
            {formatPct(recon.summary.autoMatchRatePct, 1)}
          </p>
          <p className="mt-1.5 text-[11px] text-slate-500 font-mono tabular-nums">
            {recon.summary.matchedCount} of {recon.summary.totalMerchantOrders} exact matches
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <p className="text-xs font-medium text-slate-500">Open Exceptions</p>
          <p className="mt-2 text-xl font-semibold text-slate-900 font-mono tabular-nums">
            {openExceptions.length}
            <span className="ml-1.5 text-xs font-normal text-slate-500">
              / {recon.exceptions.length} total
            </span>
          </p>
          <p className="mt-1.5 text-[11px] text-rose-700 font-medium font-mono tabular-nums">
            {criticalOrHighCount} P0 / High priority
          </p>
        </div>
      </section>

      {/* Exception Breakdown: Chart + Compact Summary Table */}
      <section className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Exception Breakdown by Category
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Click any category bar or row to inspect matching records in the Exception Triage Queue
            </p>
          </div>
          <div
            role="group"
            aria-label="Chart metric view"
            className="inline-flex items-center p-1 bg-slate-100 rounded-md self-start sm:self-auto"
          >
            <button
              type="button"
              onClick={() => setChartMetric('exposure')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                chartMetric === 'exposure'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Financial Exposure (₹)
            </button>
            <button
              type="button"
              onClick={() => setChartMetric('count')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                chartMetric === 'count'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Exception Count
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 pt-5 items-start">
          <div className="xl:col-span-7 h-72 w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartData}
                layout="vertical"
                margin={{ top: 4, right: 44, left: 4, bottom: 4 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" horizontal={false} />
                <XAxis
                  type="number"
                  tick={{ fontSize: 11, fill: '#475569', fontFamily: 'IBM Plex Mono, monospace' }}
                  tickFormatter={(val: number) =>
                    chartMetric === 'exposure' ? formatINRWhole(val * 100) : String(val)
                  }
                  allowDecimals={false}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={160}
                  tick={{ fontSize: 12, fill: '#0F172A' }}
                />
                <Tooltip
                  cursor={{ fill: '#F1F5F9' }}
                  contentStyle={{
                    backgroundColor: '#FFFFFF',
                    borderColor: '#CBD5E1',
                    borderRadius: '6px',
                    fontSize: '12px',
                    fontFamily: 'IBM Plex Mono, monospace',
                  }}
                  formatter={(value: unknown, _name: unknown, props: { payload?: typeof chartData[number] }) => {
                    const row = props.payload;
                    if (!row) return [String(value), ''];
                    if (chartMetric === 'exposure') {
                      return [
                        `${formatINR(row.exposurePaise)} (${row.count} rows)`,
                        'Exposure',
                      ];
                    }
                    return [
                      `${row.count} rows (${formatINR(row.exposurePaise)})`,
                      'Count',
                    ];
                  }}
                />
                <Bar
                  dataKey={chartMetric === 'exposure' ? 'exposureInr' : 'count'}
                  radius={[0, 4, 4, 0]}
                  barSize={22}
                  onClick={(data) => {
                    const payload = (data as { payload?: { category?: ExceptionCategory } })?.payload;
                    if (payload?.category) {
                      onJumpToCategory(payload.category);
                    }
                  }}
                  className="cursor-pointer"
                >
                  {chartData.map((entry) => (
                    <Cell
                      key={entry.category}
                      fill={CATEGORY_BAR_COLORS[entry.category]}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="xl:col-span-5 overflow-x-auto">
            <table
              aria-label="Exception category summary"
              className="w-full text-left border-collapse"
            >
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2 pr-3">Category</th>
                  <th className="py-2 px-2 text-right">Count</th>
                  <th className="py-2 pl-2 text-right">Exposure (₹)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {recon.categoryBreakdown.map((row) => (
                  <tr key={row.category} className="hover:bg-slate-50 transition-colors">
                    <td className="py-2.5 pr-3">
                      <button
                        type="button"
                        onClick={() => onJumpToCategory(row.category)}
                        className="text-left font-medium text-slate-800 hover:text-[#1B365D] hover:underline"
                      >
                        {row.label}
                      </button>
                      {row.category === 'TIMING_CUTOFF_DELAY' && row.pendingPaise > 0 && (
                        <span className="block text-xs text-slate-500 font-mono tabular-nums">
                          Monitor: {formatINR(row.pendingPaise)} pending
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-900">
                      {row.count}
                    </td>
                    <td className="py-2.5 pl-2 text-right font-mono tabular-nums font-medium text-slate-900">
                      {formatINR(row.exposurePaise)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Payment Rail Summary Table */}
      <section className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="pb-4 border-b border-slate-100">
          <h2 className="text-base font-semibold text-slate-900">
            Payment Rail Summary
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Settlement performance, contracted MDR compliance, and open exception load across Indian payment rails
          </p>
        </div>

        <div className="mt-3 overflow-x-auto">
          <table
            aria-label="Payment rail summary"
            className="w-full text-left border-collapse"
          >
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pr-4">Payment Rail</th>
                <th className="py-2.5 px-3 text-right">Contracted MDR</th>
                <th className="py-2.5 px-3 text-right">Merchant Orders</th>
                <th className="py-2.5 px-3 text-right">Gross Volume (₹)</th>
                <th className="py-2.5 px-3 text-right">Matched %</th>
                <th className="py-2.5 px-3 text-right">Fee / GST Variance (₹)</th>
                <th className="py-2.5 pl-3 text-right">Open Exceptions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {recon.railSummary.map((row) => {
                const liveOpen = openCountByRail.get(row.rail) ?? 0;
                return (
                  <tr key={row.rail} className="hover:bg-slate-50 transition-colors">
                    <td className="py-3 pr-4 font-medium text-slate-900">
                      {row.rail}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-600">
                      {rules.mdrRatesPct[row.rail].toFixed(2)}%
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-900">
                      {row.merchantCount}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-900">
                      {formatINR(row.volumePaise)}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums">
                      <span
                        className={
                          row.matchedPct >= 75
                            ? 'text-emerald-700 font-medium'
                            : 'text-amber-700 font-medium'
                        }
                      >
                        {formatPct(row.matchedPct, 1)}
                      </span>
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-mono tabular-nums font-medium ${
                        row.feeVariancePaise === 0 ? 'text-slate-500' : 'text-rose-700'
                      }`}
                    >
                      {formatSignedINR(row.feeVariancePaise)}
                    </td>
                    <td className="py-3 pl-3 text-right font-mono tabular-nums">
                      <span
                        className={
                          liveOpen > 0
                            ? 'text-rose-700 font-semibold'
                            : 'text-emerald-700 font-medium'
                        }
                      >
                        {liveOpen}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
