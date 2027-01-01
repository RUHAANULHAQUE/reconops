import { useState, type FormEvent } from 'react';
import { Check, X, KeyRound, Calculator, Send } from 'lucide-react';
import type { RoleMode, WorkspaceSnapshot } from '../types/api';

interface GovernanceLuaTabProps {
  workspace: WorkspaceSnapshot;
  role: RoleMode;
  onWorkspaceUpdate: (ws: WorkspaceSnapshot) => void;
}

interface LuaCalcOutput {
  grossDisplay: string;
  appliedBps: number;
  mdrDisplay: string;
  gstDisplay: string;
  cgstDisplay: string;
  sgstDisplay: string;
  netDisplay: string;
  netMinor: string;
}

export function GovernanceLuaTab({
  workspace,
  role,
  onWorkspaceUpdate,
}: GovernanceLuaTabProps) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Engineer quota refill submission form
  const [reqDimension, setReqDimension] = useState<'REQUESTS' | 'ROWS_READ'>('ROWS_READ');
  const [reqAmount, setReqAmount] = useState('50000');
  const [reqReason, setReqReason] = useState('');

  // Lua deterministic fee calculator
  const [grossRupees, setGrossRupees] = useState('5000');
  const [paymentRail, setPaymentRail] = useState('CREDIT_CARD');
  const [cardNetwork, setCardNetwork] = useState('AMEX');
  const [luaOutput, setLuaOutput] = useState<LuaCalcOutput | null>(null);

  async function handleDecide(requestId: string, approve: boolean) {
    setBusyId(requestId);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await fetch(`/v2/governance/requests/${encodeURIComponent(requestId)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role,
          approve,
          note: approve ? 'Approved live with 4-eyes enforcement' : 'Rejected by Admin Checker',
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setActionError(data.message || 'Decision failed.');
      } else {
        onWorkspaceUpdate(data.workspace);
        setActionMessage(
          approve
            ? `Approved ${requestId} — quota refill or Pass-3 match applied live.`
            : `Rejected ${requestId}.`,
        );
      }
    } catch {
      setActionError('Network error submitting decision.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDirectRefill(keyId: string) {
    setBusyId(keyId);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await fetch(`/v2/admin/keys/${encodeURIComponent(keyId)}/refill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, dimension: 'REQUESTS', addAmount: 500 }),
      });
      const data = await res.json();
      if (!res.ok) {
        setActionError(data.message || 'Refill failed.');
      } else {
        onWorkspaceUpdate(data.workspace);
        setActionMessage('Refilled +500 Requests quota.');
      }
    } catch {
      setActionError('Network error refilling quota.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleKeyStatus(keyId: string, currentStatus: string) {
    setBusyId(keyId);
    setActionError(null);
    setActionMessage(null);
    const nextStatus = currentStatus === 'ACTIVE' ? 'FROZEN' : 'ACTIVE';
    try {
      const res = await fetch(`/v2/admin/keys/${encodeURIComponent(keyId)}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, status: nextStatus }),
      });
      const data = await res.json();
      if (!res.ok) {
        setActionError(data.message || 'Status update failed.');
      } else {
        onWorkspaceUpdate(data.workspace);
        setActionMessage(`Updated API key status to ${nextStatus}.`);
      }
    } catch {
      setActionError('Network error updating key status.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleSubmitRequest(e: FormEvent) {
    e.preventDefault();
    setActionError(null);
    setActionMessage(null);
    if (!reqReason.trim()) {
      setActionError('Please enter a justification reason for the quota request.');
      return;
    }
    const amt = Number(reqAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setActionError('Requested amount must be positive.');
      return;
    }
    try {
      const res = await fetch('/v2/governance/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role,
          apiKeyId: 'key-eng-priya',
          dimension: reqDimension,
          amount: amt,
          reason: reqReason.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setActionError(data.message || 'Failed to submit request.');
      } else {
        onWorkspaceUpdate(data.workspace);
        setReqReason('');
        setActionMessage('Submitted new Maker-Checker quota refill request.');
      }
    } catch {
      setActionError('Network error submitting request.');
    }
  }

  async function handleEvaluateLua(e: FormEvent) {
    e.preventDefault();
    setActionError(null);
    try {
      const res = await fetch('/v2/lua/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grossRupees: Number(grossRupees),
          paymentRail,
          cardNetwork: cardNetwork === 'NONE' ? null : cardNetwork,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setActionError(data.message || 'Fee evaluation failed.');
      } else {
        setLuaOutput(data);
      }
    } catch {
      setActionError('Network error evaluating Lua fee rule.');
    }
  }

  return (
    <div className="space-y-8">
      {actionError && (
        <div role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-4 py-3">
          {actionError}
        </div>
      )}
      {actionMessage && (
        <div className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-4 py-3">
          {actionMessage}
        </div>
      )}

      {/* API Keys & 4D Quotas */}
      <section aria-labelledby="keys-heading" className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div>
            <h2 id="keys-heading" className="text-base font-semibold text-slate-900">
              API Keys &amp; 4-Dimensional Leased Quotas
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Tracks Requests, RowsRead, RowsIngested, and Exports per tenant key
            </p>
          </div>
          <KeyRound className="w-5 h-5 text-slate-400" aria-hidden="true" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-2.5 px-5">Key Label</th>
                <th className="py-2.5 px-3">Category</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3 text-right">Requests</th>
                <th className="py-2.5 px-3 text-right">Rows Read</th>
                <th className="py-2.5 px-5 text-right">Admin Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {workspace.apiKeys.map((k) => {
                const reqExhausted = k.requestsUsed >= k.requestsLimit;
                return (
                  <tr key={k.keyId} className="hover:bg-slate-50">
                    <td className="py-3 px-5 font-mono text-xs font-semibold text-slate-900">
                      {k.label}
                    </td>
                    <td className="py-3 px-3 font-mono text-xs text-slate-600">{k.category}</td>
                    <td className="py-3 px-3 text-xs font-medium">
                      <span
                        className={
                          k.status === 'ACTIVE' ? 'text-emerald-700' : 'text-red-700'
                        }
                      >
                        {k.status}
                      </span>
                    </td>
                    <td
                      data-testid={`quota-req-${k.label}`}
                      className={`py-3 px-3 text-right font-mono text-xs tabular-nums ${
                        reqExhausted ? 'text-red-700 font-semibold' : 'text-slate-800'
                      }`}
                    >
                      {k.requestsUsed.toLocaleString()} / {k.requestsLimit.toLocaleString()}
                    </td>
                    <td className="py-3 px-3 text-right font-mono text-xs tabular-nums text-slate-800">
                      {k.rowsReadUsed.toLocaleString()} / {k.rowsReadLimit.toLocaleString()}
                    </td>
                    <td className="py-3 px-5 text-right">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busyId === k.keyId || role !== 'admin'}
                          onClick={() => handleDirectRefill(k.keyId)}
                          className="px-2.5 py-1 text-xs font-medium rounded border border-slate-300 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                        >
                          +500 Req
                        </button>
                        <button
                          type="button"
                          disabled={busyId === k.keyId || role !== 'admin' || k.keyId === 'key-admin-ops'}
                          onClick={() => handleToggleKeyStatus(k.keyId, k.status)}
                          className="px-2.5 py-1 text-xs font-medium rounded border border-slate-300 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                        >
                          {k.status === 'ACTIVE' ? 'Freeze' : 'Activate'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* 4-Eyes Maker-Checker Queue & Submission */}
      <section aria-labelledby="mc-heading" className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-8 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200">
            <h3 id="mc-heading" className="text-base font-semibold text-slate-900">
              4-Eyes Maker-Checker Approval Queue
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Maker actor cannot self-approve · Approving a quota refill updates the API key limit immediately
            </p>
          </div>
          <div className="divide-y divide-slate-100">
            {workspace.makerCheckerQueue.map((req) => (
              <div
                key={req.requestId}
                className="p-5 flex flex-wrap items-start justify-between gap-4 hover:bg-slate-50/70"
              >
                <div className="space-y-1 max-w-xl">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                    <span className="font-semibold text-slate-900">{req.requestId}</span>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="text-slate-600">{req.actionKind}</span>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span
                      className={
                        req.status === 'APPROVED'
                          ? 'text-emerald-700 font-semibold'
                          : req.status === 'REJECTED'
                            ? 'text-red-700 font-semibold'
                            : 'text-amber-700 font-semibold'
                      }
                    >
                      {req.status}
                    </span>
                  </div>
                  <p className="text-sm text-slate-900">{req.makerReason}</p>
                  <div className="text-xs text-slate-500">
                    Maker: <span className="font-mono text-slate-700">{req.makerActorId}</span>
                    {req.requestedRefillAmount ? (
                      <>
                        {' '}· Requested:{' '}
                        <span className="font-mono text-slate-700">
                          +{req.requestedRefillAmount.toLocaleString()} {req.requestedQuotaDimension}
                        </span>
                      </>
                    ) : null}
                    {req.checkerActorId ? (
                      <>
                        {' '}· Decided by{' '}
                        <span className="font-mono text-slate-700">{req.checkerActorId}</span>
                      </>
                    ) : null}
                  </div>
                </div>

                {req.status === 'PENDING' && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={busyId === req.requestId || role !== 'admin'}
                      onClick={() => handleDecide(req.requestId, true)}
                      aria-label={`Approve ${req.requestId}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                    >
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyId === req.requestId || role !== 'admin'}
                      onClick={() => handleDecide(req.requestId, false)}
                      aria-label={`Reject ${req.requestId}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Submit In-Console Quota Refill Request */}
        <div className="xl:col-span-4 bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-base font-semibold text-slate-900">
            Submit Engineer Quota Request
          </h3>
          <p className="text-xs text-slate-500 mt-0.5 mb-4">
            Creates a PENDING Maker-Checker ticket for <code className="text-slate-700">eng_priya_payments</code>
          </p>
          <form onSubmit={handleSubmitRequest} className="space-y-3.5">
            <div>
              <label htmlFor="mc-dim" className="block text-xs font-medium text-slate-700 mb-1">
                Quota Dimension
              </label>
              <select
                id="mc-dim"
                value={reqDimension}
                onChange={(e) => setReqDimension(e.target.value as 'REQUESTS' | 'ROWS_READ')}
                className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="ROWS_READ">Rows Read</option>
                <option value="REQUESTS">API Requests</option>
              </select>
            </div>
            <div>
              <label htmlFor="mc-amt" className="block text-xs font-medium text-slate-700 mb-1">
                Refill Amount
              </label>
              <input
                id="mc-amt"
                type="number"
                min={1}
                value={reqAmount}
                onChange={(e) => setReqAmount(e.target.value)}
                className="w-full h-9 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div>
              <label htmlFor="mc-reason" className="block text-xs font-medium text-slate-700 mb-1">
                Justification
              </label>
              <input
                id="mc-reason"
                type="text"
                placeholder="Investigating Paytm missing bank UTR batch"
                value={reqReason}
                onChange={(e) => setReqReason(e.target.value)}
                className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <button
              type="submit"
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" aria-hidden="true" />
              Submit for Approval
            </button>
          </form>
        </div>
      </section>

      {/* Encrypted Lua 5.4 Script Vault & Integer Fee Simulator */}
      <section aria-labelledby="lua-vault-heading" className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-7 bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div>
            <h3 id="lua-vault-heading" className="text-base font-semibold text-slate-900">
              AES-256-GCM Encrypted Lua Script Vault
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 font-mono">
              {workspace.encryptedScript.slug} · kv={workspace.encryptedScript.keyVersion} · rev={workspace.encryptedScript.scriptRevision} · digest={workspace.encryptedScript.plaintextDigestHex.slice(0, 16)}…
            </p>
          </div>
          {workspace.encryptedScript.source ? (
            <pre className="p-4 text-xs font-mono bg-slate-950 text-slate-100 rounded-lg overflow-x-auto max-h-72 leading-relaxed">
              {workspace.encryptedScript.source}
            </pre>
          ) : (
            <div className="p-6 text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-md">
              Source decryption is restricted to <span className="font-mono text-slate-900">admin_full</span> keys. Switch to Admin view to inspect plaintext script source.
            </div>
          )}
        </div>

        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Evaluate Integer Fee Rule
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Runs exact BigInt <code className="text-slate-700">compute_fee</code> (zero float math)
              </p>
            </div>
            <Calculator className="w-5 h-5 text-slate-400" aria-hidden="true" />
          </div>

          <form onSubmit={handleEvaluateLua} className="space-y-3">
            <div>
              <label htmlFor="lua-gross" className="block text-xs font-medium text-slate-700 mb-1">
                Transaction Gross (INR)
              </label>
              <input
                id="lua-gross"
                type="number"
                step="0.01"
                value={grossRupees}
                onChange={(e) => setGrossRupees(e.target.value)}
                className="w-full h-9 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="lua-rail" className="block text-xs font-medium text-slate-700 mb-1">
                  Rail
                </label>
                <select
                  id="lua-rail"
                  value={paymentRail}
                  onChange={(e) => setPaymentRail(e.target.value)}
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="CREDIT_CARD">Credit Card</option>
                  <option value="UPI">UPI (Zero MDR)</option>
                  <option value="RUPAY_DEBIT">RuPay Debit (Zero MDR)</option>
                  <option value="NETBANKING">Netbanking</option>
                </select>
              </div>
              <div>
                <label htmlFor="lua-net" className="block text-xs font-medium text-slate-700 mb-1">
                  Card Network
                </label>
                <select
                  id="lua-net"
                  value={cardNetwork}
                  onChange={(e) => setCardNetwork(e.target.value)}
                  className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="AMEX">AMEX (2.95%)</option>
                  <option value="VISA">VISA</option>
                  <option value="MASTERCARD">Mastercard</option>
                  <option value="NONE">None</option>
                </select>
              </div>
            </div>
            <button
              type="submit"
              className="w-full px-4 py-2 text-sm font-medium rounded-lg bg-blue-700 text-white hover:bg-blue-800 cursor-pointer"
            >
              Compute Exact Paisa Breakdown
            </button>
          </form>

          {luaOutput && (
            <dl className="grid grid-cols-2 gap-y-2 gap-x-4 pt-3 border-t border-slate-200 text-xs">
              <dt className="text-slate-500">Applied MDR Rate</dt>
              <dd className="text-right font-mono tabular-nums text-slate-900">
                {(luaOutput.appliedBps / 100).toFixed(2)}% ({luaOutput.appliedBps} bps)
              </dd>
              <dt className="text-slate-500">Base MDR</dt>
              <dd className="text-right font-mono tabular-nums text-slate-900">
                {luaOutput.mdrDisplay}
              </dd>
              <dt className="text-slate-500">GST (18%) · CGST / SGST</dt>
              <dd className="text-right font-mono tabular-nums text-slate-900">
                {luaOutput.gstDisplay} ({luaOutput.cgstDisplay} + {luaOutput.sgstDisplay})
              </dd>
              <dt className="text-slate-900 font-semibold">Expected Net Settlement</dt>
              <dd className="text-right font-mono tabular-nums font-semibold text-emerald-700">
                {luaOutput.netDisplay} ({luaOutput.netMinor}p)
              </dd>
            </dl>
          )}
        </div>
      </section>
    </div>
  );
}
