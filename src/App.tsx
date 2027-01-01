import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Scale,
  Database,
  ShieldCheck,
  FileCheck2,
  Lock,
  Menu,
  X,
} from 'lucide-react';
import { OverviewTab } from './components/OverviewTab';
import { ReconErpTab } from './components/ReconErpTab';
import { SqlBlockerTab } from './components/SqlBlockerTab';
import { GovernanceLuaTab } from './components/GovernanceLuaTab';
import { AuditMerkleTab } from './components/AuditMerkleTab';
import { SessionLockModal } from './components/SessionLockModal';
import type { NavTab, RoleMode, WorkspaceSnapshot } from './types/api';

const NAV_ITEMS: { id: NavTab; label: string; breadcrumb: string; icon: typeof Activity }[] = [
  { id: 'overview', label: 'Streams & Ops', breadcrumb: 'Streams & Ops Overview', icon: Activity },
  { id: 'recon', label: '4-Way Recon & ERP', breadcrumb: '4-Way Reconciliation & ERP', icon: Scale },
  { id: 'sql', label: 'SQL & Blockers', breadcrumb: 'Guarded SQL & Category Blockers', icon: Database },
  { id: 'governance', label: 'Lua & Governance', breadcrumb: 'Encrypted Lua, Quotas & Maker-Checker', icon: ShieldCheck },
  { id: 'audit', label: 'Audit & Merkle', breadcrumb: 'JCS Audit Chain & Merkle Checkpoints', icon: FileCheck2 },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [role, setRole] = useState<RoleMode>('admin');
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const loadWorkspace = useCallback(async (targetRole: RoleMode) => {
    try {
      setError(null);
      const res = await fetch(`/v2/workspace?role=${targetRole}`);
      if (!res.ok) {
        throw new Error(`Workspace request failed (${res.status})`);
      }
      const data: WorkspaceSnapshot = await res.json();
      setWorkspace(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load ReconOps workspace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspace(role);
  }, [role, loadWorkspace]);

  // Keyboard shortcuts matching ReconOps TUI (1-5 tabs, v toggle role, l lock) when not typing
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (locked) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '1') setActiveTab('overview');
      else if (e.key === '2') setActiveTab('recon');
      else if (e.key === '3') setActiveTab('sql');
      else if (e.key === '4') setActiveTab('governance');
      else if (e.key === '5') setActiveTab('audit');
      else if (e.key === 'v') setRole((prev) => (prev === 'admin' ? 'engineer' : 'admin'));
      else if (e.key === 'l') setLocked(true);
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [locked]);

  async function handleIngest(payload: {
    gateway: string;
    orderId: string;
    utrNumber: string;
    paymentRail: string;
    grossRupees: number;
    feeRupees: number;
    taxRupees: number;
    includeMatchingOrder: boolean;
    includeMatchingBank: boolean;
  }) {
    const res = await fetch('/v2/ingest/settlements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, role }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Settlement ingestion failed.');
    }
    setWorkspace(data.workspace);
  }

  const currentNav = NAV_ITEMS.find((n) => n.id === activeTab) ?? NAV_ITEMS[0];

  if (locked) {
    return <SessionLockModal onUnlock={() => setLocked(false)} />;
  }

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 bg-white border-r border-slate-200">
        <div className="h-16 flex items-center px-6 border-b border-slate-200">
          <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap">
            ReconOps
          </span>
        </div>

        <nav aria-label="Primary workspace navigation" className="flex-1 px-3 py-4 space-y-1">
          {NAV_ITEMS.map((item, index) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="text-xs font-mono text-slate-400">{index + 1}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-2">
          <div className="text-xs text-slate-500">Active Blocker Policy</div>
          <div className="text-xs font-mono font-medium text-slate-900">
            {workspace?.activePolicy.name ?? 'admin_full'}
          </div>
          <div className="text-xs text-slate-500">
            Deterministic Engine · Zero AI
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-64 max-w-[80vw] bg-white border-r border-slate-200 flex flex-col">
            <div className="h-14 flex items-center justify-between px-4 border-b border-slate-200">
              <span className="text-base font-bold tracking-tight text-slate-900">ReconOps</span>
              <button
                type="button"
                aria-label="Close navigation menu"
                onClick={() => setMobileNavOpen(false)}
                className="p-2 text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="Mobile navigation" className="p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg cursor-pointer ${
                      active
                        ? 'bg-blue-50 text-blue-800'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar (Contextual Breadcrumb + Role Switch + Lock Action) */}
        <header className="h-16 bg-white border-b border-slate-200 px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-4 shrink-0">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open navigation menu"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 -ml-1.5 text-slate-600 hover:text-slate-900 cursor-pointer shrink-0"
            >
              <Menu className="w-5 h-5" aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="hidden sm:inline text-slate-400">ReconOps</span>
              <span className="hidden sm:inline text-slate-300">/</span>
              <h1 className="font-semibold text-slate-900 truncate">{currentNav.breadcrumb}</h1>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setRole((prev) => (prev === 'admin' ? 'engineer' : 'admin'))}
              className="px-2.5 sm:px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
            >
              <span className="hidden sm:inline">View: </span>
              {role === 'admin' ? 'Admin' : 'Engineer'}
            </button>
            <button
              type="button"
              onClick={() => setLocked(true)}
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                Lock<span className="hidden sm:inline"> Session</span>
              </span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1360px] w-full mx-auto">
          {loading ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-28 bg-white border border-slate-200 rounded-lg animate-pulse" />
                ))}
              </div>
              <div className="h-64 bg-white border border-slate-200 rounded-lg animate-pulse" />
            </div>
          ) : error || !workspace ? (
            <div role="alert" className="bg-white border border-red-200 rounded-lg p-6 space-y-3">
              <h2 className="text-base font-semibold text-red-700">Failed to load workspace</h2>
              <p className="text-sm text-slate-600">{error ?? 'Unknown error.'}</p>
              <button
                type="button"
                onClick={() => void loadWorkspace(role)}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              {activeTab === 'overview' && (
                <OverviewTab
                  workspace={workspace}
                  onNavigate={setActiveTab}
                  onIngest={handleIngest}
                />
              )}
              {activeTab === 'recon' && <ReconErpTab workspace={workspace} role={role} />}
              {activeTab === 'sql' && (
                <SqlBlockerTab
                  workspace={workspace}
                  role={role}
                  onToggleRole={setRole}
                  onRefreshWorkspace={() => loadWorkspace(role)}
                />
              )}
              {activeTab === 'governance' && (
                <GovernanceLuaTab
                  workspace={workspace}
                  role={role}
                  onWorkspaceUpdate={setWorkspace}
                />
              )}
              {activeTab === 'audit' && (
                <AuditMerkleTab
                  workspace={workspace}
                  role={role}
                  onWorkspaceUpdate={setWorkspace}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
