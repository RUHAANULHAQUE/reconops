import { useState } from 'react';
import { CheckCircle2, ShieldCheck, Plus } from 'lucide-react';
import type { RoleMode, WorkspaceSnapshot } from '../types/api';

interface AuditMerkleTabProps {
  workspace: WorkspaceSnapshot;
  role: RoleMode;
  onWorkspaceUpdate: (ws: WorkspaceSnapshot) => void;
}

export function AuditMerkleTab({
  workspace,
  role,
  onWorkspaceUpdate,
}: AuditMerkleTabProps) {
  const [minting, setMinting] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const { verification, records, merkleCheckpoints } = workspace.audit;

  async function handleMintCheckpoint() {
    setMinting(true);
    setStatusNotice(null);
    try {
      const res = await fetch('/v2/audit/checkpoint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      const data = await res.json();
      if (res.ok) {
        onWorkspaceUpdate(data.workspace);
        setStatusNotice(
          `Minted & signed Ed25519 Merkle Checkpoint #${data.checkpoint.checkpointSeq} covering ${data.checkpoint.treeSize} records.`,
        );
      }
    } finally {
      setMinting(false);
    }
  }

  async function handleVerifyChain() {
    setVerifying(true);
    setStatusNotice(null);
    try {
      const res = await fetch('/v2/audit/verify');
      const data = await res.json();
      if (res.ok) {
        setStatusNotice(
          data.chainValid
            ? `Verified all ${data.checkedRecords} RFC 8785 JCS audit entries and ${data.verifiedCheckpoints} Ed25519 Merkle checkpoint(s).`
            : `Audit verification failed: ${data.reason}`,
        );
      }
    } finally {
      setVerifying(false);
    }
  }

  return (
    <div className="space-y-8">
      {/* Verification Summary */}
      <section aria-labelledby="audit-summary-heading" className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-5 h-5 text-emerald-600" aria-hidden="true" />
              <h2 id="audit-summary-heading" className="text-base font-semibold text-slate-900">
                RFC 8785 JCS Audit Hash Chain &amp; Ed25519 Merkle Checkpoints
              </h2>
            </div>
            <p className="text-xs text-slate-600 mt-1 font-mono">
              Status: {verification.chainValid ? 'VALID' : 'TAMPERED'} · Checked:{' '}
              {verification.checkedRecords} records · Ed25519 Key:{' '}
              {verification.publicKeyFingerprint} · Tip: {verification.tipHash.slice(0, 16)}…
            </p>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={verifying}
              onClick={handleVerifyChain}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-300 text-slate-800 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
            >
              <ShieldCheck className="w-4 h-4" aria-hidden="true" />
              {verifying ? 'Verifying…' : 'Verify Chain'}
            </button>
            <button
              type="button"
              disabled={minting}
              onClick={handleMintCheckpoint}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 text-white hover:bg-blue-800 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {minting ? 'Minting…' : 'Mint Checkpoint'}
            </button>
          </div>
        </div>

        {statusNotice && (
          <div className="mt-4 text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-3.5 py-2.5">
            {statusNotice}
          </div>
        )}
      </section>

      {/* Signed Ed25519 Merkle Checkpoints */}
      <section aria-labelledby="merkle-heading" className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 id="merkle-heading" className="text-base font-semibold text-slate-900">
            Signed Merkle Checkpoints ({merkleCheckpoints.length})
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            RFC 6962 odd-promotion Merkle roots chained to previous checkpoint and signed with tenant Ed25519 key
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-2.5 px-5">Seq</th>
                <th className="py-2.5 px-4 text-right">Tree Size</th>
                <th className="py-2.5 px-4">Merkle Root</th>
                <th className="py-2.5 px-4">Ed25519 Signature</th>
                <th className="py-2.5 px-5">Verification</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs font-mono">
              {merkleCheckpoints.map((ck) => (
                <tr key={ck.checkpointSeq} className="hover:bg-slate-50">
                  <td className="py-3 px-5 font-semibold text-slate-900">#{ck.checkpointSeq}</td>
                  <td className="py-3 px-4 text-right tabular-nums text-slate-800">{ck.treeSize}</td>
                  <td className="py-3 px-4 text-slate-700">{ck.merkleRootHex.slice(0, 24)}…</td>
                  <td className="py-3 px-4 text-slate-600">{ck.signatureHex.slice(0, 24)}…</td>
                  <td className="py-3 px-5 font-sans text-xs font-medium text-emerald-700">
                    {ck.verified ? 'Ed25519 Verified' : 'Invalid'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Immutable Audit Hash Chain Log */}
      <section aria-labelledby="audit-log-heading" className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 id="audit-log-heading" className="text-base font-semibold text-slate-900">
            Tenant Audit Log ({records.length} Entries)
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Each entry hashes <code className="text-slate-700">org_id | prev_hash | canonical_jcs</code>
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="py-2.5 px-5">Seq</th>
                <th className="py-2.5 px-3">Action</th>
                <th className="py-2.5 px-3">Actor</th>
                <th className="py-2.5 px-3">Entity</th>
                <th className="py-2.5 px-3">Entry Hash</th>
                <th className="py-2.5 px-5">Prev Hash</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs font-mono">
              {[...records].reverse().map((r) => (
                <tr key={r.id} className="hover:bg-slate-50">
                  <td className="py-2.5 px-5 font-semibold text-slate-900">#{r.id}</td>
                  <td className="py-2.5 px-3 text-slate-900">{r.action}</td>
                  <td className="py-2.5 px-3 text-slate-700">{r.actorId}</td>
                  <td className="py-2.5 px-3 text-slate-600">{r.entityId}</td>
                  <td className="py-2.5 px-3 text-blue-700">{r.entryHash.slice(0, 16)}…</td>
                  <td className="py-2.5 px-5 text-slate-500">{r.prevHash.slice(0, 16)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
