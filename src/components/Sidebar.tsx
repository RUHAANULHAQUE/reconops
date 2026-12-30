import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Database,
  LayoutDashboard,
  Scale,
  X,
} from 'lucide-react';
import { NavView } from '../types/recon';

interface SidebarProps {
  activeView: NavView;
  onSelectView: (view: NavView) => void;
  openExceptionsCount: number;
  matchedCount: number;
  auditCount: number;
  datasetName: string;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function Sidebar({
  activeView,
  onSelectView,
  openExceptionsCount,
  matchedCount,
  auditCount,
  datasetName,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const navItems: Array<{
    id: NavView;
    label: string;
    icon: typeof LayoutDashboard;
    count?: number;
    highlightCount?: boolean;
  }> = [
    { id: 'overview', label: 'Overview & KPIs', icon: LayoutDashboard },
    { id: 'ingestion', label: 'Data Ingestion & Rules', icon: Database },
    {
      id: 'queue',
      label: 'Exception Triage Queue',
      icon: AlertTriangle,
      count: openExceptionsCount,
      highlightCount: openExceptionsCount > 0,
    },
    {
      id: 'ledger',
      label: 'Matched Ledger',
      icon: CheckCircle2,
      count: matchedCount,
    },
    {
      id: 'audit',
      label: 'Audit Log & Exports',
      icon: ClipboardList,
      count: auditCount,
    },
  ];

  const handleSelect = (view: NavView) => {
    onSelectView(view);
    onCloseMobile();
  };

  const sidebarContent = (
    <div className="flex flex-col h-full bg-white border-r border-slate-200 w-64 shrink-0">
      <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-md bg-[#1B365D] flex items-center justify-center shrink-0">
            <Scale className="w-4 h-4 text-white" aria-hidden="true" />
          </div>
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap font-[var(--font-display)]">
            ReconOps
          </span>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <nav aria-label="Primary workbench navigation" className="flex-1 px-3 py-4 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleSelect(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-md text-sm font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-[#1B365D] text-white'
                  : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0 truncate">
                <Icon
                  className={`w-4 h-4 shrink-0 ${
                    isActive ? 'text-white' : 'text-slate-500'
                  }`}
                  aria-hidden="true"
                />
                <span className="truncate">{item.label}</span>
              </span>
              {typeof item.count === 'number' && (
                <span
                  className={`font-mono tabular-nums text-xs shrink-0 ${
                    isActive
                      ? 'text-slate-200'
                      : item.highlightCount
                        ? 'text-rose-700 font-semibold'
                        : 'text-slate-500'
                  }`}
                >
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="p-4 border-t border-slate-200 bg-slate-50/70">
        <p className="text-xs font-medium text-slate-500">Active Batch</p>
        <p className="mt-1 text-xs font-medium text-slate-800 leading-snug">
          {datasetName}
        </p>
        <p className="mt-2 text-xs text-slate-500">
          INR (₹) · Integer Paise Engine
        </p>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:flex h-screen sticky top-0 shrink-0">
        {sidebarContent}
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 flex h-full">{sidebarContent}</aside>
        </div>
      )}
    </>
  );
}
