import { useState, type FormEvent } from 'react';
import { ArrowRight, Plus, CheckCircle2, AlertTriangle } from 'lucide-react';
import { formatGateway, type NavTab, type WorkspaceSnapshot } from '../types/api';

interface OverviewTabProps {
  workspace: WorkspaceSnapshot;
  onNavigate: (tab: NavTab) => void;
  onIngest: (payload: {
    gateway: string;
    orderId: string;
    utrNumber: string;
    paymentRail: string;
    grossRupees: number;
    feeRupees: number;
    taxRupees: number;
    includeMatchingOrder: boolean;
    includeMatchingBank: boolean;
  }) => Promise<void>;
}

export function OverviewTab({ workspace, onNavigate, onIngest }: OverviewTabProps) {
  const { checkpoint, utrStates, erpVouchers } = workspace;
  const [showIngest, setShowIngest] = useState(false);
  const [gateway, setGateway] = useState('razorpay');
  const [orderId, setOrderId] = useState('');
  const [utrNumber, setUtrNumber] = useState('');
  const [paymentRail, setPaymentRail] = useState('UPI');
  const [grossRupees, setGrossRupees] = useState('2500');
  const [feeRupees, setFeeRupees] = useState('0');
  const [taxRupees, setTaxRupees] = useState('0');
  const [includeMatchingOrder, setIncludeMatchingOrder] = useState(true);
  const [includeMatchingBank, setIncludeMatchingBank] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    if (!orderId.trim()) {
      setFormError('Order ID is required.');
      return;
    }
    const gross = Number(grossRupees);
    const fee = Number(feeRupees);
    const tax = Number(taxRupees);
    if (!Number.isFinite(gross) || gross <= 0) {
      setFormError('Gross amount must be greater than zero.');
      return;
    }

    setSubmitting(true);
    try {
      await onIngest({
        gateway,
        orderId: orderId.trim(),
        utrNumber: utrNumber.trim(),
        paymentRail,
        grossRupees: gross,
        feeRupees: Number.isFinite(fee) ? fee : 0,
        taxRupees: Number.isFinite(tax) ? tax : 0,
        includeMatchingOrder,
        includeMatchingBank,
      });
      setFormSuccess(`Ingested settlement for ${orderId.trim()} and recomputed 4-way ledger.`);
      setOrderId('');
      setUtrNumber('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to ingest settlement.');
    } finally {
      setSubmitting(false);
    }
  }

  const p0Count = workspace.exceptions.filter((e) => e.severity === 'P0_CRITICAL').length;

  return (
    <div className="space-y-8">
      {/* Primary Non-Netted Exposure Strip */}
      <section aria-labelledby="exposure-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-4 mb-4">
          <div>
            <h2 id="exposure-heading" className="text-lg font-semibold text-slate-900">
              Non-Netted Exposure &amp; Clearing Position
            </h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Cutoff {checkpoint.cutoffDate} · {workspace.orgSlug} · Surplus bank credits never net against missing receivables
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowIngest((v) => !v)}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-blue-700 text-white hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            {showIngest ? 'Close Ingestion Form' : 'Ingest Settlement'}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs font-medium text-slate-500">Receivable at Risk (Non-Netted)</div>
            <div
              data-testid="metric-receivable-risk"
              className="mt-2 text-2xl font-semibold font-mono tabular-nums text-red-700"
            >
              {checkpoint.receivableAtRiskDisplay}
            </div>
            <div className="mt-2 text-xs text-slate-500">
              Unsettled receivables &amp; fee overcharges
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs font-medium text-slate-500">Unallocated Cash Liability</div>
            <div
              data-testid="metric-unallocated-liability"
              className="mt-2 text-2xl font-semibold font-mono tabular-nums text-amber-700"
            >
              {checkpoint.unallocatedCashLiabilityDisplay}
            </div>
            <div className="mt-2 text-xs text-slate-500">
              Double debits &amp; orphan PG entries
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs font-medium text-slate-500">4-Way Bank Verified Orders</div>
            <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
              {checkpoint.fourWayVerifiedOrders} / {checkpoint.totalOrders}
            </div>
            <div className="mt-2 text-xs text-slate-500">
              {checkpoint.pgEntriesChecked} PG rows · {checkpoint.bankLinesChecked} bank UTR lines
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="text-xs font-medium text-slate-500">Open Exceptions &amp; Pass-3</div>
            <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
              {checkpoint.openExceptions}
            </div>
            <div className="mt-2 text-xs text-slate-500">
              {p0Count} P0 critical · {checkpoint.suggestedMatchesPending} suggested match
            </div>
          </div>
        </div>
      </section>

      {/* Live Settlement Ingestion Drawer */}
      {showIngest && (
        <section
          aria-label="Ingest settlement entry"
          className="bg-white border border-slate-200 rounded-lg p-6"
        >
          <div className="mb-4">
            <h3 className="text-base font-semibold text-slate-900">
              Ingest Settlement Entry into 4-Way Pipeline
            </h3>
            <p className="text-sm text-slate-600 mt-0.5">
              Appends a gateway settlement (and optional OMS order / bank UTR line), recomputes reconciliation &amp; ERP vouchers, and records an immutable JCS audit entry.
            </p>
          </div>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div>
                <label htmlFor="ingest-gw" className="block text-xs font-medium text-slate-700 mb-1">
                  Gateway
                </label>
                <select
                  id="ingest-gw"
                  value={gateway}
                  onChange={(e) => setGateway(e.target.value)}
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="razorpay">Razorpay</option>
                  <option value="cashfree">Cashfree</option>
                  <option value="phonepe">PhonePe</option>
                  <option value="billdesk">BillDesk</option>
                  <option value="paytm">Paytm</option>
                  <option value="payu">PayU</option>
                </select>
              </div>
              <div>
                <label htmlFor="ingest-rail" className="block text-xs font-medium text-slate-700 mb-1">
                  Payment Rail
                </label>
                <select
                  id="ingest-rail"
                  value={paymentRail}
                  onChange={(e) => setPaymentRail(e.target.value)}
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="UPI">UPI</option>
                  <option value="CREDIT_CARD">Credit Card</option>
                  <option value="NETBANKING">Netbanking</option>
                  <option value="RUPAY_DEBIT">RuPay Debit</option>
                </select>
              </div>
              <div>
                <label htmlFor="ingest-order" className="block text-xs font-medium text-slate-700 mb-1">
                  Order ID
                </label>
                <input
                  id="ingest-order"
                  type="text"
                  placeholder="ORD-RZP-208"
                  value={orderId}
                  onChange={(e) => setOrderId(e.target.value)}
                  className="w-full h-10 px-3 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label htmlFor="ingest-utr" className="block text-xs font-medium text-slate-700 mb-1">
                  Bank UTR Reference
                </label>
                <input
                  id="ingest-utr"
                  type="text"
                  placeholder="HDFCN2606150208"
                  value={utrNumber}
                  onChange={(e) => setUtrNumber(e.target.value)}
                  className="w-full h-10 px-3 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label htmlFor="ingest-gross" className="block text-xs font-medium text-slate-700 mb-1">
                  Gross Amount (INR)
                </label>
                <input
                  id="ingest-gross"
                  type="number"
                  step="0.01"
                  value={grossRupees}
                  onChange={(e) => setGrossRupees(e.target.value)}
                  className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label htmlFor="ingest-fee" className="block text-xs font-medium text-slate-700 mb-1">
                  Gateway MDR Fee (INR)
                </label>
                <input
                  id="ingest-fee"
                  type="number"
                  step="0.01"
                  value={feeRupees}
                  onChange={(e) => setFeeRupees(e.target.value)}
                  className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label htmlFor="ingest-tax" className="block text-xs font-medium text-slate-700 mb-1">
                  GST on Fee (INR)
                </label>
                <input
                  id="ingest-tax"
                  type="number"
                  step="0.01"
                  value={taxRupees}
                  onChange={(e) => setTaxRupees(e.target.value)}
                  className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-6 text-sm text-slate-700">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeMatchingOrder}
                  onChange={(e) => setIncludeMatchingOrder(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                Create matching OMS Order
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeMatchingBank}
                  onChange={(e) => setIncludeMatchingBank(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                Create matching Bank Statement UTR credit
              </label>
            </div>

            {formError && (
              <div role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
                {formError}
              </div>
            )}
            {formSuccess && (
              <div className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-3 py-2">
                {formSuccess}
              </div>
            )}

            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {submitting ? 'Ingesting…' : 'Ingest & Reconcile'}
              </button>
              <button
                type="button"
                onClick={() => setShowIngest(false)}
                className="px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Composite UTR Clearing Ledger */}
      <section aria-labelledby="utr-ledger-heading" className="bg-white border border-slate-200 rounded-lg">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-slate-200">
          <div>
            <h3 id="utr-ledger-heading" className="text-base font-semibold text-slate-900">
              Composite (Gateway, UTR) Clearing State
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Incremental 4-way settlement proofs across all 6 Indian payment gateways
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('recon')}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-700 hover:text-blue-800 cursor-pointer whitespace-nowrap"
          >
            Inspect Exceptions &amp; ERP
            <ArrowRight className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-2.5 px-5">Gateway</th>
                <th className="py-2.5 px-4">UTR Reference</th>
                <th className="py-2.5 px-4 text-right">PG Entries</th>
                <th className="py-2.5 px-4 text-right">Expected PG Net</th>
                <th className="py-2.5 px-4 text-right">Bank Confirmed</th>
                <th className="py-2.5 px-5">Clearing Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {utrStates.map((u) => (
                <tr key={u.key} className="hover:bg-slate-50 transition-colors">
                  <td className="py-3 px-5 font-medium whitespace-nowrap text-slate-900">{formatGateway(u.gateway)}</td>
                  <td className="py-3 px-4 font-mono text-xs whitespace-nowrap text-slate-700">{u.utrNumber}</td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap text-slate-600">
                    {u.appliedPgEntryIds.length}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap text-slate-900">
                    {u.expectedPgNetDisplay}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap text-slate-900">
                    {u.confirmedBankDisplay}
                  </td>
                  <td className="py-3 px-5">
                    {u.bankVerified ? (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Bank Verified
                      </span>
                    ) : u.hasNegativeCarryForward ? (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
                        Carry-Forward (2190)
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700">
                        <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                        Pending Bank Credit
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Engine Readiness Summary Row */}
      <section aria-label="Subsystem readiness" className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Balanced ERP Journals</div>
          <div className="mt-1.5 text-base font-semibold text-slate-900">
            {erpVouchers.filter((v) => v.isBalanced).length} of {erpVouchers.length} Gateways Balanced
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Exact paisa Dr=Cr invariant including PayU net-negative carry-forward (2190) and GSTIN state split.
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Encrypted Lua Rule Vault</div>
          <div className="mt-1.5 text-sm font-mono text-slate-900 truncate" title={workspace.encryptedScript.summary}>
            {workspace.encryptedScript.slug} (rev {workspace.encryptedScript.scriptRevision})
          </div>
          <p className="mt-1 text-xs text-slate-600 font-mono truncate">
            {workspace.encryptedScript.summary}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Cryptographic Audit &amp; Merkle</div>
          <div className="mt-1.5 text-base font-semibold text-emerald-700">
            {workspace.audit.verification.chainValid ? 'Chain Verified' : 'Integrity Warning'} ·{' '}
            {workspace.audit.verification.checkedRecords} Records
          </div>
          <p className="mt-1 text-xs text-slate-600">
            {workspace.audit.verification.verifiedCheckpoints} signed Ed25519 RFC 6962 checkpoint(s)
          </p>
        </div>
      </section>
    </div>
  );
}
