import { useState } from 'react';
import { Copy, Check, Download, FileCode2, ShieldAlert } from 'lucide-react';
import {
  formatGateway,
  type ErpVoucherDto,
  type ExceptionDto,
  type RoleMode,
  type WorkspaceSnapshot,
} from '../types/api';

interface ReconErpTabProps {
  workspace: WorkspaceSnapshot;
  role: RoleMode;
}

export function ReconErpTab({ workspace, role }: ReconErpTabProps) {
  const [subView, setSubView] = useState<'exceptions' | 'erp'>('exceptions');
  const [severityFilter, setSeverityFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedExcId, setSelectedExcId] = useState<string>(workspace.exceptions[0]?.id ?? '');
  const [copiedTicket, setCopiedTicket] = useState(false);

  const [selectedGateway, setSelectedGateway] = useState<string>(
    workspace.erpVouchers.find((v) => v.gateway === 'payu')?.gateway ??
      workspace.erpVouchers[0]?.gateway ??
      '',
  );
  const [exportFormat, setExportFormat] = useState<'tally_xml' | 'zoho_csv' | 'netsuite_csv'>('tally_xml');
  const [exportPreview, setExportPreview] = useState<{ filename: string; content: string } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [loadingExport, setLoadingExport] = useState(false);

  const filteredExceptions = workspace.exceptions.filter((ex) => {
    if (severityFilter !== 'ALL' && ex.severity !== severityFilter) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      const hay = `${ex.exceptionType} ${ex.orderId ?? ''} ${ex.utrNumber ?? ''} ${ex.gateway ?? ''} ${ex.summary} ${ex.triage.rootCauseCode}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const selectedException: ExceptionDto | undefined =
    filteredExceptions.find((e) => e.id === selectedExcId) ?? filteredExceptions[0];

  const selectedVoucher: ErpVoucherDto | undefined =
    workspace.erpVouchers.find((v) => v.gateway === selectedGateway) ?? workspace.erpVouchers[0];

  async function handleCopyTicket(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTicket(true);
      setTimeout(() => setCopiedTicket(false), 1800);
    } catch {
      setCopiedTicket(false);
    }
  }

  async function handleGenerateExport(fmt: 'tally_xml' | 'zoho_csv' | 'netsuite_csv') {
    if (!selectedVoucher) return;
    setExportFormat(fmt);
    setExportError(null);
    setLoadingExport(true);
    try {
      const res = await fetch(
        `/v2/erp/${encodeURIComponent(selectedVoucher.gateway)}/export?format=${fmt}&role=${role}`,
      );
      const data = await res.json();
      if (!res.ok) {
        setExportPreview(null);
        setExportError(data.message || 'Export blocked.');
      } else {
        setExportPreview({ filename: data.filename, content: data.content });
      }
    } catch {
      setExportError('Network error generating ERP export.');
    } finally {
      setLoadingExport(false);
    }
  }

  function handleDownloadFile() {
    if (!exportPreview) return;
    const blob = new Blob([exportPreview.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportPreview.filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function severityStyle(sev: ExceptionDto['severity']) {
    switch (sev) {
      case 'P0_CRITICAL':
        return 'text-red-700 font-semibold';
      case 'P1_HIGH':
        return 'text-amber-700 font-semibold';
      case 'P2_MEDIUM':
        return 'text-blue-700 font-medium';
      default:
        return 'text-slate-600 font-medium';
    }
  }

  return (
    <div className="space-y-6">
      {/* Sub-view Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div
          role="tablist"
          aria-label="Reconciliation and ERP views"
          className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'exceptions'}
            onClick={() => setSubView('exceptions')}
            className={`px-3.5 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              subView === 'exceptions'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Exceptions &amp; Zero-AI Triage ({workspace.exceptions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'erp'}
            onClick={() => setSubView('erp')}
            className={`px-3.5 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              subView === 'erp'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Double-Entry ERP Journals ({workspace.erpVouchers.length})
          </button>
        </div>

        <div className="text-xs text-slate-500">
          Pass-3 Suggested Matches pending Maker-Checker: {workspace.suggestedMatches.length}
        </div>
      </div>

      {subView === 'exceptions' ? (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          {/* Exceptions Grid */}
          <div className="xl:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-200">
              <div className="flex items-center gap-1">
                {(['ALL', 'P0_CRITICAL', 'P1_HIGH', 'P2_MEDIUM', 'P3_LOW'] as const).map((sev) => (
                  <button
                    key={sev}
                    type="button"
                    onClick={() => setSeverityFilter(sev)}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                      severityFilter === sev
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {sev === 'ALL' ? 'All' : sev.split('_')[0]}
                  </button>
                ))}
              </div>
              <input
                type="search"
                aria-label="Filter exceptions"
                placeholder="Search order, UTR, or code…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="h-8 px-3 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 w-52"
              />
            </div>

            {filteredExceptions.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-500">
                No exceptions match the current filter criteria.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-4">Severity</th>
                      <th className="py-2.5 px-3">Exception Type</th>
                      <th className="py-2.5 px-3">Gateway</th>
                      <th className="py-2.5 px-3 text-right">Variance</th>
                      <th className="py-2.5 px-4">Root Cause</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-sm">
                    {filteredExceptions.map((ex) => {
                      const active = selectedException?.id === ex.id;
                      return (
                        <tr
                          key={ex.id}
                          className={`transition-colors ${
                            active ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className={`py-2.5 px-4 text-xs font-mono ${severityStyle(ex.severity)}`}>
                            {ex.severity.split('_')[0]}
                          </td>
                          <td className="py-2.5 px-3">
                            <button
                              type="button"
                              onClick={() => setSelectedExcId(ex.id)}
                              className="text-left font-medium text-slate-900 hover:text-blue-700 cursor-pointer"
                            >
                              {ex.exceptionType}
                            </button>
                            <div className="text-xs text-slate-500 font-mono">
                              {ex.orderId ?? ex.utrNumber ?? '—'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">{formatGateway(ex.gateway)}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap text-slate-900">
                            {ex.varianceDisplay}
                          </td>
                          <td className="py-2.5 px-4 font-mono text-xs text-slate-600">
                            {ex.triage.rootCauseCode}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Deterministic Zero-AI Triage Panel */}
          <div className="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-5">
            {selectedException ? (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-4">
                  <div>
                    <div className="text-xs font-mono text-slate-500">
                      {selectedException.triage.rootCauseCode} · Priority {selectedException.triage.priorityRank}
                    </div>
                    <h3 className="text-base font-semibold text-slate-900 mt-1">
                      {selectedException.exceptionType}
                    </h3>
                    <div className="text-xs text-slate-500 mt-1">
                      {formatGateway(selectedException.gateway)} · {selectedException.exposureSide.replace(/_/g, ' ')}
                    </div>
                  </div>
                  <ShieldAlert className="w-5 h-5 text-slate-400 shrink-0" aria-hidden="true" />
                </div>

                <p className="text-sm text-slate-800">{selectedException.summary}</p>

                <div className="grid grid-cols-3 gap-3 py-3 border-y border-slate-100">
                  <div>
                    <div className="text-xs text-slate-500">Expected</div>
                    <div className="font-mono text-sm font-medium tabular-nums whitespace-nowrap text-slate-900 mt-0.5">
                      {selectedException.expectedDisplay}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Actual</div>
                    <div className="font-mono text-sm font-medium tabular-nums whitespace-nowrap text-slate-900 mt-0.5">
                      {selectedException.actualDisplay}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Variance</div>
                    <div className="font-mono text-sm font-semibold tabular-nums whitespace-nowrap text-red-700 mt-0.5">
                      {selectedException.varianceDisplay}
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-xs font-medium text-slate-500">Probable Cause (Deterministic Rule)</div>
                  <p className="text-sm text-slate-700 mt-1">{selectedException.triage.probableCause}</p>
                </div>

                <div>
                  <div className="text-xs font-medium text-slate-500">Recommended Runbook Action</div>
                  <p className="text-sm text-slate-700 mt-1">
                    {selectedException.triage.recommendedAction}
                  </p>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-xs font-medium text-slate-500">
                      Gateway Escalation Ticket Draft
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyTicket(selectedException.triage.gatewayTicketDraft)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 cursor-pointer"
                    >
                      {copiedTicket ? (
                        <>
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          Copy Draft
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="p-3 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md whitespace-pre-wrap break-words text-slate-800">
                    {selectedException.triage.gatewayTicketDraft}
                  </pre>
                </div>
              </div>
            ) : (
              <p className="text-sm text-slate-500">Select an exception row to inspect deterministic triage diagnostics.</p>
            )}
          </div>
        </div>
      ) : (
        /* Double-Entry ERP Journal Vouchers */
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            {workspace.erpVouchers.map((v) => (
              <button
                key={v.voucherId}
                type="button"
                onClick={() => {
                  setSelectedGateway(v.gateway);
                  setExportPreview(null);
                  setExportError(null);
                }}
                className={`px-3.5 py-2 text-sm font-medium rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
                  selectedVoucher?.gateway === v.gateway
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {formatGateway(v.gateway)}
              </button>
            ))}
          </div>

          {selectedVoucher && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-slate-200">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">
                    {formatGateway(selectedVoucher.gateway)} Settlement Journal ({selectedVoucher.voucherId})
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Date {selectedVoucher.voucherDate} · {selectedVoucher.entryCount} entries ·{' '}
                    {selectedVoucher.intraStateGst
                      ? 'Intra-State GST (50/50 CGST 1311 + SGST 1312)'
                      : 'Inter-State GST (IGST 1310)'}{' '}
                    · {selectedVoucher.isBalanced ? 'Balanced Dr = Cr' : 'Unbalanced'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={loadingExport}
                    onClick={() => handleGenerateExport('tally_xml')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                  >
                    <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Tally Prime XML
                  </button>
                  <button
                    type="button"
                    disabled={loadingExport}
                    onClick={() => handleGenerateExport('zoho_csv')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                  >
                    <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Zoho Books CSV
                  </button>
                  <button
                    type="button"
                    disabled={loadingExport}
                    onClick={() => handleGenerateExport('netsuite_csv')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                  >
                    <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                    NetSuite CSV
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-5">Account Code</th>
                      <th className="py-2.5 px-4">Ledger Account</th>
                      <th className="py-2.5 px-4">Narration</th>
                      <th className="py-2.5 px-4 text-right">Debit</th>
                      <th className="py-2.5 px-5 text-right">Credit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-sm">
                    {selectedVoucher.lines.map((line, idx) => (
                      <tr key={`${line.accountCode}-${idx}`} className="hover:bg-slate-50">
                        <td className="py-3 px-5 font-mono text-xs font-semibold text-slate-800">
                          {line.accountCode}
                        </td>
                        <td className="py-3 px-4 font-medium text-slate-900">{line.accountName}</td>
                        <td className="py-3 px-4 text-slate-600 text-xs">{line.narration}</td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap text-slate-900">
                          {line.debitDisplay}
                        </td>
                        <td className="py-3 px-5 text-right font-mono tabular-nums whitespace-nowrap text-slate-900">
                          {line.creditDisplay}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-slate-200 bg-slate-50 font-semibold text-sm">
                      <td colSpan={3} className="py-3 px-5 text-slate-900">
                        Voucher Totals (Exact Integer Paisa Balance)
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap text-emerald-700">
                        {selectedVoucher.totalDebitDisplay}
                      </td>
                      <td className="py-3 px-5 text-right font-mono tabular-nums whitespace-nowrap text-emerald-700">
                        {selectedVoucher.totalCreditDisplay}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              {exportError && (
                <div
                  role="alert"
                  className="m-5 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-4 py-3"
                >
                  {exportError}
                </div>
              )}

              {exportPreview && (
                <div className="border-t border-slate-200 p-5 bg-slate-50/70 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-mono text-slate-700">
                      {exportPreview.filename} ({exportFormat})
                    </div>
                    <button
                      type="button"
                      onClick={handleDownloadFile}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      Download File
                    </button>
                  </div>
                  <pre className="p-4 text-xs font-mono bg-white border border-slate-200 rounded-md overflow-x-auto max-h-64 text-slate-800">
                    {exportPreview.content}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
