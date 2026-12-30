import { useMemo, useState } from 'react';
import { Download, FileJson, FileSpreadsheet, FileText } from 'lucide-react';
import { AuditActionType, AuditLogEntry } from '../types/recon';
import { formatTimestampIST } from '../utils/formatters';

interface AuditExportsViewProps {
  auditLog: AuditLogEntry[];
  onExportExceptionCSV: () => void;
  onExportAuditJSON: () => void;
  onExportExecutiveSummaryMD: () => void;
}

const ACTION_LABELS: Record<AuditActionType, string> = {
  DATASET_LOADED: 'Dataset Loaded',
  RECON_EXECUTED: 'Reconciliation Run',
  RULE_UPDATED: 'Policy Rule Updated',
  AI_TRIAGE_RUN: 'AI Triage Executed',
  STATUS_TRANSITION: 'Status Transition',
  EXPORT_DOWNLOADED: 'Export Downloaded',
};

export function AuditExportsView({
  auditLog,
  onExportExceptionCSV,
  onExportAuditJSON,
  onExportExecutiveSummaryMD,
}: AuditExportsViewProps) {
  const [actionFilter, setActionFilter] = useState<AuditActionType | 'ALL'>('ALL');

  const filtered = useMemo(() => {
    if (actionFilter === 'ALL') return auditLog;
    return auditLog.filter((entry) => entry.actionType === actionFilter);
  }, [auditLog, actionFilter]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">
          Audit Log &amp; Exports
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Append-only compliance ledger and institutional exports for Finance, Ops, and Gateway dispute desks.
        </p>
      </div>

      {/* 3 Export Cards */}
      <section aria-label="Reconciliation report exports" className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-slate-900 font-semibold text-sm">
              <FileSpreadsheet className="w-4 h-4 text-[#1B365D]" aria-hidden="true" />
              Full Exception Report (.csv)
            </div>
            <p className="mt-1.5 text-xs text-slate-600 leading-relaxed">
              Includes deterministic paise variances, contracted MDR/GST calculations, workflow status, resolution notes, and AI triage severity/routing fields.
            </p>
          </div>
          <button
            type="button"
            onClick={onExportExceptionCSV}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947] transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Download Exception Report (.csv)
          </button>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-slate-900 font-semibold text-sm">
              <FileJson className="w-4 h-4 text-[#1B365D]" aria-hidden="true" />
              Immutable Audit Trail (.json)
            </div>
            <p className="mt-1.5 text-xs text-slate-600 leading-relaxed">
              Complete chronologically ordered JSON log of dataset loads, policy rule diffs, AI triage executions, and analyst status transitions.
            </p>
          </div>
          <button
            type="button"
            onClick={onExportAuditJSON}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Download Audit Trail (.json)
          </button>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-slate-900 font-semibold text-sm">
              <FileText className="w-4 h-4 text-[#1B365D]" aria-hidden="true" />
              Executive Summary (.md)
            </div>
            <p className="mt-1.5 text-xs text-slate-600 leading-relaxed">
              Structured Markdown executive memo with headline ₹ KPIs, category exposure tables, payment rail compliance, and active exceptions register.
            </p>
          </div>
          <button
            type="button"
            onClick={onExportExecutiveSummaryMD}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Download Executive Summary (.md)
          </button>
        </div>
      </section>

      {/* Append-Only Audit Log Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Immutable Audit Log
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {filtered.length} recorded event{filtered.length === 1 ? '' : 's'} (chronological, append-only)
            </p>
          </div>
          <div className="w-full sm:w-56">
            <label htmlFor="audit-action-filter" className="sr-only">
              Filter audit entries by event type
            </label>
            <select
              id="audit-action-filter"
              value={actionFilter}
              onChange={(e) =>
                setActionFilter(e.target.value as AuditActionType | 'ALL')
              }
              className="w-full px-3 py-1.5 text-xs text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
            >
              <option value="ALL">All Event Types</option>
              {(Object.keys(ACTION_LABELS) as AuditActionType[]).map((key) => (
                <option key={key} value={key}>
                  {ACTION_LABELS[key]}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table
            aria-label="Immutable audit log"
            className="w-full text-left border-collapse"
          >
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pl-5 pr-3 whitespace-nowrap">Timestamp (IST)</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Actor</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Event Type</th>
                <th className="py-2.5 px-3">Summary</th>
                <th className="py-2.5 pl-3 pr-5">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filtered.map((entry) => (
                <tr key={entry.id} className="hover:bg-slate-50/70">
                  <td className="py-3 pl-5 pr-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                    {formatTimestampIST(entry.timestamp)}
                  </td>
                  <td className="py-3 px-3 text-slate-800 font-medium whitespace-nowrap">
                    {entry.actor}
                  </td>
                  <td className="py-3 px-3 whitespace-nowrap">
                    <span className="font-mono text-[11px] font-medium text-slate-700 bg-slate-100 px-2 py-0.5 rounded">
                      {ACTION_LABELS[entry.actionType]}
                    </span>
                  </td>
                  <td className="py-3 px-3 text-slate-900 font-medium">
                    {entry.summary}
                  </td>
                  <td className="py-3 pl-3 pr-5 text-slate-600 font-mono text-[11px] leading-relaxed">
                    {entry.details}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
