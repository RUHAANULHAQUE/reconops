import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  Mail,
  Sparkles,
  Ticket,
  X,
} from 'lucide-react';
import {
  AiTriageResult,
  ExceptionWorkflowState,
  ReconException,
  ReconRules,
  WORKFLOW_STATUSES,
  WorkflowStatus,
} from '../types/recon';
import {
  formatINR,
  formatPaiseRaw,
  formatSignedINR,
  formatTimestampIST,
} from '../utils/formatters';
import {
  CategoryBadge,
  SeverityBadge,
  WorkflowStatusBadge,
} from './StatusText';

interface TriageDrawerProps {
  exception: ReconException | null;
  rules: ReconRules;
  workflowState: ExceptionWorkflowState | undefined;
  triageResult: AiTriageResult | undefined;
  triageLoading: boolean;
  triageError: string | null;
  onClose: () => void;
  onUpdateStatus: (
    exceptionId: string,
    nextStatus: WorkflowStatus,
    resolutionNote: string
  ) => void;
  onRunTriage: (exception: ReconException) => void;
}

export function TriageDrawer({
  exception,
  rules,
  workflowState,
  triageResult,
  triageLoading,
  triageError,
  onClose,
  onUpdateStatus,
  onRunTriage,
}: TriageDrawerProps) {
  const currentStatus: WorkflowStatus = workflowState?.status ?? 'Open';
  const currentNote = workflowState?.resolutionNote ?? '';

  const [draftStatus, setDraftStatus] = useState<WorkflowStatus>(currentStatus);
  const [draftNote, setDraftNote] = useState<string>(currentNote);
  const [statusValidationError, setStatusValidationError] = useState<string | null>(null);
  const [statusSavedMsg, setStatusSavedMsg] = useState<string | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<'jira' | 'email' | null>(null);
  const triageSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraftStatus(currentStatus);
    setDraftNote(currentNote);
    setStatusValidationError(null);
  }, [exception?.id, currentStatus, currentNote]);

  useEffect(() => {
    setStatusSavedMsg(null);
    setCopiedTarget(null);
  }, [exception?.id]);

  useEffect(() => {
    if (triageResult?.generated_at && triageSectionRef.current) {
      triageSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [triageResult?.generated_at]);

  useEffect(() => {
    if (!exception) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exception, onClose]);

  if (!exception) return null;

  const gwGrossTotal = exception.gatewayRows.reduce(
    (s, g) => s + g.gross_amount_paise,
    0
  );
  const gwRefundTotal = exception.gatewayRows.reduce(
    (s, g) => s + g.refund_amount_paise,
    0
  );
  const gwMdrTotal = exception.gatewayRows.reduce(
    (s, g) => s + g.mdr_fee_paise,
    0
  );
  const gwGstTotal = exception.gatewayRows.reduce(
    (s, g) => s + g.gst_on_mdr_paise,
    0
  );
  const gwNetTotal = exception.gatewayRows.reduce(
    (s, g) => s + g.net_settled_paise,
    0
  );

  const hasGateway = exception.gatewayRows.length > 0;
  const requiresNote = draftStatus === 'Resolved' || draftStatus === 'Written Off';

  const handleSaveTransition = (e: React.FormEvent) => {
    e.preventDefault();
    setStatusValidationError(null);
    setStatusSavedMsg(null);

    if (requiresNote && draftNote.trim().length < 5) {
      setStatusValidationError(
        'A resolution note (at least 5 characters) is mandatory when marking an exception as Resolved or Written Off.'
      );
      return;
    }

    onUpdateStatus(exception.id, draftStatus, draftNote.trim());
    setStatusSavedMsg(`Status updated to ${draftStatus} and recorded in Audit Log.`);
  };

  const handleCopy = async (text: string, target: 'jira' | 'email') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTarget(target);
      setTimeout(() => setCopiedTarget(null), 2000);
    } catch {
      // Fallback textarea copy when clipboard API is restricted
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
      setCopiedTarget(target);
      setTimeout(() => setCopiedTarget(null), 2000);
    }
  };

  const fullJiraText = triageResult
    ? `${triageResult.ops_ticket_title}\n\nSeverity: ${triageResult.severity} | SLA: ${triageResult.sla_hours}h | Owner: ${triageResult.owner_team}\n\n${triageResult.ops_ticket_body}`
    : '';

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={`Exception details for ${exception.orderId}`}
    >
      <div
        className="fixed inset-0 bg-slate-900/35"
        onClick={onClose}
        aria-hidden="true"
      />

      <div className="relative z-10 w-full max-w-2xl bg-white h-full shadow-2xl border-l border-slate-200 flex flex-col">
        {/* Drawer Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-start justify-between gap-4 shrink-0">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold text-slate-900 font-mono tabular-nums">
                {exception.orderId}
              </h2>
              <CategoryBadge category={exception.category} />
              <WorkflowStatusBadge status={currentStatus} />
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {exception.paymentRail} ·{' '}
              {exception.merchantRow
                ? `Merchant Txn ${exception.merchantRow.merchant_txn_id}`
                : 'Absent in Merchant Ledger'}{' '}
              · {formatTimestampIST(exception.txnTimestamp)}
              {exception.ageHours !== null ? ` · Age ${exception.ageHours}h` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close exception drawer"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Deterministic Reason Summary */}
          <div className="p-3.5 rounded-md bg-slate-50 border border-slate-200">
            <p className="text-xs font-semibold text-slate-700">
              Deterministic Engine Finding
            </p>
            <p className="mt-1 text-sm text-slate-800 leading-relaxed">
              {exception.deterministicReason}
            </p>
          </div>

          {/* 1. Side-by-Side Deterministic Diff Table */}
          <section>
            <div className="flex items-center justify-between mb-2.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Side-by-Side Deterministic Diff (Integer Paise)
              </h3>
              <span className="text-xs font-mono tabular-nums text-slate-500">
                Policy MDR {rules.mdrRatesPct[exception.paymentRail].toFixed(2)}% · GST{' '}
                {rules.gstOnMdrPct.toFixed(1)}%
              </span>
            </div>

            <div className="border border-slate-200 rounded-md overflow-x-auto">
              <table
                aria-label="Deterministic financial diff"
                className="w-full text-left border-collapse text-xs"
              >
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 pl-3 pr-2">Line Item</th>
                    <th className="py-2.5 px-2 text-right">Merchant Ledger</th>
                    <th className="py-2.5 px-2 text-right">Expected Policy</th>
                    <th className="py-2.5 px-2 text-right">Gateway Settled</th>
                    <th className="py-2.5 pl-2 pr-3 text-right">Exact Variance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  <tr>
                    <td className="py-2 pl-3 pr-2 font-sans font-medium text-slate-700">
                      Gross Amount
                    </td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {exception.merchantRow
                        ? formatINR(exception.merchantRow.gross_amount_paise)
                        : '—'}
                    </td>
                    <td className="py-2 px-2 text-right text-slate-500">
                      {exception.merchantRow
                        ? formatINR(exception.merchantRow.gross_amount_paise)
                        : '—'}
                    </td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {hasGateway ? formatINR(gwGrossTotal) : '—'}
                    </td>
                    <td
                      className={`py-2 pl-2 pr-3 text-right ${
                        exception.grossDiffPaise !== 0
                          ? 'text-rose-700 font-semibold'
                          : 'text-slate-500'
                      }`}
                    >
                      {formatSignedINR(exception.grossDiffPaise)}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2 pl-3 pr-2 font-sans font-medium text-slate-700">
                      Refund Deduction
                    </td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {exception.merchantRow
                        ? formatINR(exception.merchantRow.refund_amount_paise)
                        : '—'}
                    </td>
                    <td className="py-2 px-2 text-right text-slate-500">
                      {exception.merchantRow
                        ? formatINR(exception.merchantRow.refund_amount_paise)
                        : '—'}
                    </td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {hasGateway ? formatINR(gwRefundTotal) : '—'}
                    </td>
                    <td
                      className={`py-2 pl-2 pr-3 text-right ${
                        exception.refundDiffPaise !== 0
                          ? 'text-rose-700 font-semibold'
                          : 'text-slate-500'
                      }`}
                    >
                      {formatSignedINR(exception.refundDiffPaise)}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2 pl-3 pr-2 font-sans font-medium text-slate-700">
                      MDR Fee
                    </td>
                    <td className="py-2 px-2 text-right text-slate-400">n/a</td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {exception.expectedCalc
                        ? formatINR(exception.expectedCalc.expectedMdrPaise)
                        : '—'}
                    </td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {hasGateway ? formatINR(gwMdrTotal) : '—'}
                    </td>
                    <td
                      className={`py-2 pl-2 pr-3 text-right ${
                        exception.mdrVariancePaise !== 0
                          ? 'text-rose-700 font-semibold'
                          : 'text-slate-500'
                      }`}
                    >
                      {formatSignedINR(exception.mdrVariancePaise)}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2 pl-3 pr-2 font-sans font-medium text-slate-700">
                      GST on MDR ({rules.gstOnMdrPct.toFixed(1)}%)
                    </td>
                    <td className="py-2 px-2 text-right text-slate-400">n/a</td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {exception.expectedCalc
                        ? formatINR(exception.expectedCalc.expectedGstPaise)
                        : '—'}
                    </td>
                    <td className="py-2 px-2 text-right text-slate-900">
                      {hasGateway ? formatINR(gwGstTotal) : '—'}
                    </td>
                    <td
                      className={`py-2 pl-2 pr-3 text-right ${
                        exception.gstVariancePaise !== 0
                          ? 'text-rose-700 font-semibold'
                          : 'text-slate-500'
                      }`}
                    >
                      {formatSignedINR(exception.gstVariancePaise)}
                    </td>
                  </tr>
                  <tr className="bg-slate-50/90 font-semibold">
                    <td className="py-2.5 pl-3 pr-2 font-sans text-slate-900">
                      Net Settlement
                    </td>
                    <td className="py-2.5 px-2 text-right text-slate-900">
                      {exception.merchantRow
                        ? formatINR(exception.merchantRow.expected_net_paise)
                        : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right text-slate-900">
                      {exception.expectedCalc
                        ? formatINR(exception.expectedCalc.expectedNetPaise)
                        : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right text-slate-900">
                      {hasGateway ? formatINR(gwNetTotal) : '—'}
                    </td>
                    <td
                      className={`py-2.5 pl-2 pr-3 text-right ${
                        exception.financialVariancePaise === 0
                          ? 'text-slate-700'
                          : 'text-rose-700'
                      }`}
                    >
                      <div>{formatSignedINR(exception.financialVariancePaise)}</div>
                      <div className="text-[10px] font-normal text-slate-500">
                        {formatPaiseRaw(exception.financialVariancePaise)}
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {hasGateway && (
              <div className="mt-3 border border-slate-200 rounded-md overflow-x-auto">
                <table
                  aria-label="Gateway settlement records for this order"
                  className="w-full text-left border-collapse text-xs"
                >
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2 pl-3 pr-2">Settlement ID</th>
                      <th className="py-2 px-2">UTR Number</th>
                      <th className="py-2 px-2">Date</th>
                      <th className="py-2 pl-2 pr-3 text-right">Net Settled</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                    {exception.gatewayRows.map((gw) => (
                      <tr key={gw.settlement_id}>
                        <td className="py-2 pl-3 pr-2 text-slate-800">{gw.settlement_id}</td>
                        <td className="py-2 px-2 text-slate-900 font-medium">{gw.utr_number}</td>
                        <td className="py-2 px-2 text-slate-600">{gw.settlement_date}</td>
                        <td className="py-2 pl-2 pr-3 text-right text-slate-900">
                          {formatINR(gw.net_settled_paise)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 2. Workflow Status Transition Controls */}
          <section className="pt-4 border-t border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900 mb-3">
              Workflow Status Transition
            </h3>
            <form onSubmit={handleSaveTransition} className="space-y-3">
              <div>
                <label
                  htmlFor="drawer-status-select"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Target Status
                </label>
                <select
                  id="drawer-status-select"
                  value={draftStatus}
                  onChange={(e) => {
                    setDraftStatus(e.target.value as WorkflowStatus);
                    setStatusValidationError(null);
                    setStatusSavedMsg(null);
                  }}
                  className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
                >
                  {WORKFLOW_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="drawer-resolution-note"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Resolution / Investigation Note{' '}
                  {requiresNote ? (
                    <span className="text-rose-700">(Required for {draftStatus})</span>
                  ) : (
                    <span className="text-slate-400">(Optional)</span>
                  )}
                </label>
                <textarea
                  id="drawer-resolution-note"
                  rows={2}
                  value={draftNote}
                  onChange={(e) => {
                    setDraftNote(e.target.value);
                    setStatusValidationError(null);
                  }}
                  placeholder="Enter gateway ticket reference, UTR verification, or accounting adjustment rationale..."
                  className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
                />
              </div>

              {statusValidationError && (
                <p role="alert" className="text-xs font-medium text-rose-700">
                  {statusValidationError}
                </p>
              )}
              {statusSavedMsg && (
                <p role="status" className="text-xs font-medium text-emerald-700">
                  {statusSavedMsg}
                </p>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  Save Status Transition
                </button>
              </div>
            </form>
          </section>

          {/* 3. Gemini Structured AI Triage */}
          <section ref={triageSectionRef} className="pt-4 border-t border-slate-200 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Gemini Operational Triage
                </h3>
                <p className="text-xs text-slate-500">
                  Grounded strictly on the deterministic diff above — never alters financial math.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onRunTriage(exception)}
                disabled={triageLoading}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947] disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                {triageLoading ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    Running AI Triage...
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                    {triageResult ? 'Re-run AI Triage' : 'Run AI Triage'}
                  </>
                )}
              </button>
            </div>

            {triageError && (
              <div
                role="alert"
                className="p-3.5 rounded-md bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2.5"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-700" aria-hidden="true" />
                <div>
                  <p className="font-semibold">AI Triage Unavailable</p>
                  <p className="mt-0.5 leading-relaxed">{triageError}</p>
                </div>
              </div>
            )}

            {triageLoading && !triageResult && (
              <div className="space-y-3 animate-pulse">
                <div className="h-12 bg-slate-100 rounded-md" />
                <div className="h-20 bg-slate-100 rounded-md" />
                <div className="h-28 bg-slate-100 rounded-md" />
              </div>
            )}

            {triageResult && (
              <div className="space-y-4">
                {/* Routing Metadata Row */}
                <div className="grid grid-cols-3 gap-3 p-3.5 rounded-md bg-slate-50 border border-slate-200">
                  <div>
                    <p className="text-[11px] font-medium text-slate-500">Severity</p>
                    <div className="mt-1">
                      <SeverityBadge severity={triageResult.severity} />
                    </div>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium text-slate-500">Target SLA</p>
                    <p className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                      {triageResult.sla_hours} hours
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium text-slate-500">Owner Team</p>
                    <p className="mt-1 text-sm font-semibold text-slate-900">
                      {triageResult.owner_team}
                    </p>
                  </div>
                </div>

                {/* Root Cause Hypothesis */}
                <div>
                  <h4 className="text-xs font-semibold text-slate-700 mb-1">
                    Root Cause Hypothesis
                  </h4>
                  <p className="text-sm text-slate-800 leading-relaxed">
                    {triageResult.root_cause_hypothesis}
                  </p>
                </div>

                {/* Recommended Steps */}
                <div>
                  <h4 className="text-xs font-semibold text-slate-700 mb-1.5">
                    Recommended Action Steps
                  </h4>
                  <ol className="list-decimal list-inside space-y-1.5 text-sm text-slate-800">
                    {triageResult.recommended_steps.map((step, idx) => (
                      <li key={idx} className="leading-snug">
                        {step}
                      </li>
                    ))}
                  </ol>
                </div>

                {/* Structured Ops Ticket */}
                <div className="border border-slate-200 rounded-md overflow-hidden">
                  <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <Ticket className="w-3.5 h-3.5 text-[#1B365D]" aria-hidden="true" />
                      Draft Jira Ops Ticket
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy(fullJiraText, 'jira')}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 transition-colors whitespace-nowrap"
                    >
                      {copiedTarget === 'jira' ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-700" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" aria-hidden="true" />
                          Copy Jira Ticket
                        </>
                      )}
                    </button>
                  </div>
                  <div className="p-3.5 space-y-2 bg-white">
                    <p className="text-xs font-semibold text-slate-900">
                      {triageResult.ops_ticket_title}
                    </p>
                    <pre className="text-xs font-mono text-slate-700 whitespace-pre-wrap leading-relaxed bg-slate-50 p-3 rounded border border-slate-100">
                      {triageResult.ops_ticket_body}
                    </pre>
                  </div>
                </div>

                {/* Gateway Escalation Email */}
                <div className="border border-slate-200 rounded-md overflow-hidden">
                  <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <Mail className="w-3.5 h-3.5 text-[#1B365D]" aria-hidden="true" />
                      Gateway Partner Escalation Email
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(triageResult.gateway_escalation_email, 'email')
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 transition-colors whitespace-nowrap"
                    >
                      {copiedTarget === 'email' ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-700" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" aria-hidden="true" />
                          Copy Escalation Email
                        </>
                      )}
                    </button>
                  </div>
                  <div className="p-3.5 bg-white">
                    <pre className="text-xs font-sans text-slate-700 whitespace-pre-wrap leading-relaxed">
                      {triageResult.gateway_escalation_email}
                    </pre>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
