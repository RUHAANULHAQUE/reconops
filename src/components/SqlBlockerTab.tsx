import { useState, type FormEvent } from 'react';
import { Play, ShieldCheck, AlertOctagon } from 'lucide-react';
import {
  formatGateway,
  type OlapResultDto,
  type RoleMode,
  type WorkspaceSnapshot,
} from '../types/api';

interface SqlBlockerTabProps {
  workspace: WorkspaceSnapshot;
  role: RoleMode;
  onToggleRole: (next: RoleMode) => void;
  onRefreshWorkspace: () => Promise<void>;
}

const PRESET_QUERIES = [
  {
    label: 'Gateway Net Totals',
    sql: 'SELECT gateway, COUNT(*) AS entries, SUM(net_minor) AS net_minor_sum FROM pg_settlements GROUP BY gateway ORDER BY net_minor_sum DESC',
  },
  {
    label: 'All Visible Settlements',
    sql: 'SELECT gateway, order_id, payment_rail, net_minor, utr_number FROM pg_settlements ORDER BY net_minor DESC',
  },
  {
    label: 'Orders (PII Masked for Engineer)',
    sql: 'SELECT order_id, gateway, gross_minor, customer_ref, business_unit FROM orders',
  },
  {
    label: 'Test Guard: read_parquet()',
    sql: "SELECT * FROM read_parquet('/etc/passwd')",
  },
  {
    label: 'Test Guard: DROP TABLE',
    sql: 'DROP TABLE pg_settlements',
  },
];

export function SqlBlockerTab({
  workspace,
  role,
  onToggleRole,
  onRefreshWorkspace,
}: SqlBlockerTabProps) {
  const [sql, setSql] = useState(PRESET_QUERIES[0].sql);
  const [running, setRunning] = useState(false);
  const [queryResult, setQueryResult] = useState<OlapResultDto | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);

  async function executeQuery(queryText: string) {
    setRunning(true);
    setQueryError(null);
    try {
      const res = await fetch('/v2/olap/sql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: queryText, role }),
      });
      const data = await res.json();
      if (!res.ok) {
        setQueryResult(null);
        setQueryError(data.message || 'SQL query rejected.');
      } else {
        setQueryResult(data.result);
        await onRefreshWorkspace();
      }
    } catch {
      setQueryError('Network error executing SQL query.');
    } finally {
      setRunning(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void executeQuery(sql);
  }

  const { activePolicy, blockerPreview } = workspace;

  return (
    <div className="space-y-8">
      {/* Upstream Category Data Blocker Preview */}
      <section aria-labelledby="blocker-heading" className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-slate-200">
          <div>
            <h2 id="blocker-heading" className="text-base font-semibold text-slate-900">
              Upstream Category Data Blocker
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Policy: <span className="font-mono text-slate-800">{activePolicy.name}</span> ·{' '}
              Showing <strong data-testid="blocker-visible-count">{blockerPreview.visibleCount} / {blockerPreview.totalRows}</strong> settlement rows ·{' '}
              Raw Disk Export: {activePolicy.allowRawDiskExport ? 'Allowed' : 'Blocked'}
            </p>
          </div>

          <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => onToggleRole('admin')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                role === 'admin'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Admin Full (9 rows)
            </button>
            <button
              type="button"
              onClick={() => onToggleRole('engineer')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                role === 'engineer'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Payments Engineer (Masked)
            </button>
          </div>
        </div>

        <div className="px-5 py-3 bg-slate-50/70 border-b border-slate-200 text-xs text-slate-600 flex flex-wrap gap-x-6 gap-y-1">
          <span>
            Allowed Gateways:{' '}
            <strong className="font-mono text-slate-800">
              {activePolicy.allowedGateways.length === 0
                ? 'ALL'
                : activePolicy.allowedGateways.join(', ')}
            </strong>
          </span>
          <span>
            Column Masks:{' '}
            <strong className="font-mono text-slate-800">
              {Object.keys(activePolicy.columnMasks).length === 0
                ? 'NONE'
                : Object.entries(activePolicy.columnMasks)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', ')}
            </strong>
          </span>
        </div>

        <div className="overflow-x-auto max-h-64 overflow-y-auto">
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0 z-10">
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-2.5 px-5">Gateway</th>
                <th className="py-2.5 px-4">Order ID</th>
                <th className="py-2.5 px-4">Kind / Rail</th>
                <th className="py-2.5 px-4 text-right">Net Amount</th>
                <th className="py-2.5 px-5">UTR (Blocker Output)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {blockerPreview.rows.map((row) => (
                <tr key={row.id} className="hover:bg-slate-50">
                  <td className="py-2.5 px-5 font-medium whitespace-nowrap text-slate-900">
                    {formatGateway(row.gateway)}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-xs whitespace-nowrap text-slate-700">
                    {row.order_id ?? '—'}
                  </td>
                  <td className="py-2.5 px-4 text-xs whitespace-nowrap text-slate-600">
                    {row.entry_kind} · {row.payment_rail}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums whitespace-nowrap text-slate-900">
                    {row.net_display}
                  </td>
                  <td className="py-2.5 px-5 font-mono text-xs whitespace-nowrap text-slate-700">
                    {row.utr_number ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Guarded Read-Only SQL Workbench */}
      <section aria-labelledby="sql-workbench-heading" className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <h3 id="sql-workbench-heading" className="text-base font-semibold text-slate-900">
              Guarded Read-Only SQL Workbench
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Registered tables: <code className="text-slate-800">orders</code>,{' '}
              <code className="text-slate-800">pg_settlements</code>,{' '}
              <code className="text-slate-800">bank_statements</code> · Blocks DDL/DML, stacked statements, and file-reader functions
            </p>
          </div>
          <div className="inline-flex items-center gap-1.5 text-xs text-emerald-700 font-medium">
            <ShieldCheck className="w-4 h-4" aria-hidden="true" />
            AST Guard Active
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {PRESET_QUERIES.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setSql(p.sql);
                void executeQuery(p.sql);
              }}
              className="px-3 py-1.5 text-xs font-medium rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap"
            >
              {p.label}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <label htmlFor="sql-editor" className="sr-only">
            SQL Query
          </label>
          <textarea
            id="sql-editor"
            rows={3}
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            className="w-full p-3.5 text-sm font-mono bg-slate-950 text-slate-100 rounded-lg border border-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
          <div className="flex items-center justify-between gap-4">
            <span className="text-xs text-slate-500">
              Executing as <span className="font-mono text-slate-800">{activePolicy.name}</span>
            </span>
            <button
              type="submit"
              disabled={running}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Play className="w-4 h-4" aria-hidden="true" />
              {running ? 'Running Query…' : 'Run Guarded SQL'}
            </button>
          </div>
        </form>

        {queryError && (
          <div
            role="alert"
            data-testid="sql-error-banner"
            className="flex items-start gap-2.5 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md px-4 py-3"
          >
            <AlertOctagon className="w-4 h-4 mt-0.5 shrink-0 text-red-600" aria-hidden="true" />
            <span className="font-mono text-xs">{queryError}</span>
          </div>
        )}

        {queryResult && (
          <div className="space-y-3 pt-2 border-t border-slate-200">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-600">
              <span>
                Policy: <strong className="font-mono text-slate-900">{queryResult.policyApplied}</strong>
              </span>
              <span>
                Post-Blocker Scanned:{' '}
                <strong className="font-mono tabular-nums text-slate-900">
                  {queryResult.postRlsRowsScanned}
                </strong>
              </span>
              <span>
                Rows Returned:{' '}
                <strong className="font-mono tabular-nums text-slate-900">
                  {queryResult.rowsReturned}
                </strong>
              </span>
              <span>
                Quota RowsRead Cost:{' '}
                <strong className="font-mono tabular-nums text-blue-700">
                  {queryResult.quotaRowsReadCost}
                </strong>
              </span>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-mono font-medium text-slate-600">
                    {queryResult.columns.map((col) => (
                      <th key={col} className="py-2 px-4">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs font-mono">
                  {queryResult.rows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={Math.max(1, queryResult.columns.length)}
                        className="py-6 text-center text-slate-500 font-sans text-sm"
                      >
                        Query returned 0 rows under active Category Blocker policy.
                      </td>
                    </tr>
                  ) : (
                    queryResult.rows.map((r, idx) => (
                      <tr key={idx} className="hover:bg-slate-50">
                        {queryResult.columns.map((col) => (
                          <td key={col} className="py-2 px-4 tabular-nums text-slate-800">
                            {r[col] === null || r[col] === undefined ? 'NULL' : String(r[col])}
                          </td>
                        ))}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
