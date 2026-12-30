import {
  EXCEPTION_CATEGORY_LABELS,
  ExceptionCategory,
  TriageSeverity,
  WorkflowStatus,
} from '../types/recon';

const WORKFLOW_STYLES: Record<WorkflowStatus, string> = {
  Open: 'bg-rose-50 text-rose-800 border-rose-200',
  Investigating: 'bg-amber-50 text-amber-800 border-amber-200',
  Escalated: 'bg-rose-100/80 text-rose-900 border-rose-300',
  Resolved: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  'Written Off': 'bg-slate-100 text-slate-700 border-slate-200',
};

const CATEGORY_STYLES: Record<ExceptionCategory, string> = {
  MISSING_IN_GATEWAY: 'bg-rose-50 text-rose-800 border-rose-200',
  ORPHAN_IN_GATEWAY: 'bg-amber-50 text-amber-800 border-amber-200',
  DUPLICATE_DEBIT: 'bg-rose-100/80 text-rose-900 border-rose-300',
  AMOUNT_MISMATCH: 'bg-amber-50 text-amber-800 border-amber-200',
  FEE_OR_GST_VARIANCE: 'bg-slate-100 text-slate-800 border-slate-200',
  TIMING_CUTOFF_DELAY: 'bg-sky-50 text-sky-800 border-sky-200',
};

const SEVERITY_STYLES: Record<TriageSeverity, string> = {
  'P0 - Critical': 'bg-rose-100 text-rose-900 border-rose-300',
  'P1 - High': 'bg-rose-50 text-rose-800 border-rose-200',
  'P2 - Medium': 'bg-amber-50 text-amber-800 border-amber-200',
  'P3 - Low': 'bg-slate-100 text-slate-700 border-slate-200',
};

export function WorkflowStatusBadge({ status }: { status: WorkflowStatus }) {
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded border whitespace-nowrap ${WORKFLOW_STYLES[status]}`}
    >
      {status}
    </span>
  );
}

export function CategoryBadge({ category }: { category: ExceptionCategory }) {
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded border whitespace-nowrap ${CATEGORY_STYLES[category]}`}
    >
      {EXCEPTION_CATEGORY_LABELS[category]}
    </span>
  );
}

export function SeverityBadge({ severity }: { severity: TriageSeverity }) {
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-xs font-semibold rounded border whitespace-nowrap ${SEVERITY_STYLES[severity]}`}
    >
      {severity}
    </span>
  );
}
