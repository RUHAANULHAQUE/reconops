import { useState, type FormEvent } from 'react';
import { Lock } from 'lucide-react';

interface SessionLockModalProps {
  onUnlock: () => void;
}

export function SessionLockModal({ onUnlock }: SessionLockModalProps) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setChecking(true);
    try {
      const res = await fetch('/v2/session/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || 'Invalid session PIN.');
        setPin('');
      } else {
        onUnlock();
      }
    } catch {
      setError('Unable to reach session lock verifier.');
    } finally {
      setChecking(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="session-lock-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/95 p-6"
    >
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-lg bg-slate-100 text-slate-800 shrink-0">
            <Lock className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <h2 id="session-lock-title" className="text-lg font-semibold text-slate-900">
              ReconOps Session Locked
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              Ledger rendering is paused for shared-workstation hygiene. Enter your session PIN to resume.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="session-pin-input" className="block text-xs font-medium text-slate-700 mb-1.5">
              Session Lock PIN
            </label>
            <input
              id="session-pin-input"
              type="password"
              autoFocus
              inputMode="numeric"
              placeholder="Enter 6-digit PIN (demo: 246810)"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              className="w-full h-10 px-3.5 text-sm font-mono tracking-widest bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          {error && (
            <div role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={checking || pin.length === 0}
            className="w-full h-10 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
          >
            {checking ? 'Verifying PIN…' : 'Unlock Workspace'}
          </button>
        </form>
      </div>
    </div>
  );
}
