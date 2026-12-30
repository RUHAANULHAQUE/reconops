import { useEffect, useState } from 'react';
import { Download, RotateCcw, Save, Upload } from 'lucide-react';
import {
  DEFAULT_RECON_RULES,
  PAYMENT_RAILS,
  PaymentRail,
  ReconRules,
} from '../types/recon';
import {
  GATEWAY_CSV_HEADERS,
  MERCHANT_CSV_HEADERS,
} from '../utils/csvParser';
import { formatINR, paiseToRupees, rupeesToPaise } from '../utils/formatters';

interface IngestionRulesViewProps {
  datasetName: string;
  merchantCount: number;
  gatewayCount: number;
  rules: ReconRules;
  onUploadMerchantCSV: (csvText: string, filename: string) => void;
  onUploadGatewayCSV: (csvText: string, filename: string) => void;
  onLoadDemoDataset: () => void;
  onDownloadSampleMerchantCSV: () => void;
  onDownloadSampleGatewayCSV: () => void;
  onSaveRules: (nextRules: ReconRules) => void;
  uploadError: string | null;
  uploadSuccess: string | null;
}

export function IngestionRulesView({
  datasetName,
  merchantCount,
  gatewayCount,
  rules,
  onUploadMerchantCSV,
  onUploadGatewayCSV,
  onLoadDemoDataset,
  onDownloadSampleMerchantCSV,
  onDownloadSampleGatewayCSV,
  onSaveRules,
  uploadError,
  uploadSuccess,
}: IngestionRulesViewProps) {
  const [draftMdr, setDraftMdr] = useState<Record<PaymentRail, string>>({
    UPI: rules.mdrRatesPct.UPI.toFixed(2),
    'Debit Card': rules.mdrRatesPct['Debit Card'].toFixed(2),
    'Credit Card': rules.mdrRatesPct['Credit Card'].toFixed(2),
    NetBanking: rules.mdrRatesPct.NetBanking.toFixed(2),
  });
  const [draftGst, setDraftGst] = useState<string>(rules.gstOnMdrPct.toFixed(1));
  const [draftToleranceInr, setDraftToleranceInr] = useState<string>(
    paiseToRupees(rules.roundingTolerancePaise).toFixed(2)
  );
  const [draftSlaHours, setDraftSlaHours] = useState<number>(rules.slaCutoffHours);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [ruleSavedNotice, setRuleSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    setDraftMdr({
      UPI: rules.mdrRatesPct.UPI.toFixed(2),
      'Debit Card': rules.mdrRatesPct['Debit Card'].toFixed(2),
      'Credit Card': rules.mdrRatesPct['Credit Card'].toFixed(2),
      NetBanking: rules.mdrRatesPct.NetBanking.toFixed(2),
    });
    setDraftGst(rules.gstOnMdrPct.toFixed(1));
    setDraftToleranceInr(paiseToRupees(rules.roundingTolerancePaise).toFixed(2));
    setDraftSlaHours(rules.slaCutoffHours);
  }, [rules]);

  const handleFileChange = (
    e: React.ChangeEvent<HTMLInputElement>,
    target: 'merchant' | 'gateway'
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (target === 'merchant') {
        onUploadMerchantCSV(text, file.name);
      } else {
        onUploadGatewayCSV(text, file.name);
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  };

  const handleSaveRulesSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setRuleError(null);
    setRuleSavedNotice(null);

    const parsedMdr = {} as Record<PaymentRail, number>;
    for (const rail of PAYMENT_RAILS) {
      const num = Number(draftMdr[rail]);
      if (!Number.isFinite(num) || num < 0 || num > 15) {
        setRuleError(`MDR rate for ${rail} must be between 0.00% and 15.00%.`);
        return;
      }
      parsedMdr[rail] = Math.round(num * 100) / 100;
    }

    const parsedGst = Number(draftGst);
    if (!Number.isFinite(parsedGst) || parsedGst < 0 || parsedGst > 50) {
      setRuleError('GST on MDR must be between 0.0% and 50.0%.');
      return;
    }

    const parsedTolInr = Number(draftToleranceInr);
    if (!Number.isFinite(parsedTolInr) || parsedTolInr < 0 || parsedTolInr > 1000) {
      setRuleError('Rounding tolerance must be between ₹0.00 and ₹1,000.00.');
      return;
    }

    if (!Number.isFinite(draftSlaHours) || draftSlaHours < 1 || draftSlaHours > 168) {
      setRuleError('Settlement SLA cutoff window must be between 1 and 168 hours.');
      return;
    }

    onSaveRules({
      mdrRatesPct: parsedMdr,
      gstOnMdrPct: Math.round(parsedGst * 10) / 10,
      roundingTolerancePaise: rupeesToPaise(parsedTolInr),
      slaCutoffHours: Math.round(draftSlaHours),
    });
    setRuleSavedNotice(
      'Reconciliation policy saved. Deterministic matching re-executed and logged to Audit Trail.'
    );
  };

  const handleResetDefaults = () => {
    setRuleError(null);
    onSaveRules(DEFAULT_RECON_RULES);
    setRuleSavedNotice(
      'Contracted default policy restored and reconciliation re-executed.'
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Data Ingestion &amp; Rules
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Upload merchant &amp; gateway CSV files or configure deterministic MDR, GST, and SLA cutoff policies.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onLoadDemoDataset}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947] transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
            Load Realistic Demo Dataset
          </button>
        </div>
      </div>

      {/* Feedback Banners */}
      {uploadError && (
        <div
          role="alert"
          className="p-3.5 rounded-md bg-rose-50 border border-rose-200 text-sm text-rose-800"
        >
          {uploadError}
        </div>
      )}
      {uploadSuccess && (
        <div
          role="status"
          className="p-3.5 rounded-md bg-emerald-50 border border-emerald-200 text-sm text-emerald-800"
        >
          {uploadSuccess}
        </div>
      )}

      {/* Dual CSV Ingestion */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                1. Merchant Order Ledger
              </h2>
              <span className="text-xs font-mono tabular-nums text-slate-600">
                {merchantCount} rows active
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Active source: {datasetName}
            </p>
            <p className="mt-3 text-xs text-slate-600 leading-relaxed">
              Required CSV columns:{' '}
              <span className="font-mono text-[11px] text-slate-700">
                {MERCHANT_CSV_HEADERS.join(', ')}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-3 border-t border-slate-100">
            <label className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer transition-colors whitespace-nowrap">
              <Upload className="w-3.5 h-3.5 text-slate-600" aria-hidden="true" />
              Upload merchant_ledger.csv
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => handleFileChange(e, 'merchant')}
                className="sr-only"
              />
            </label>
            <button
              type="button"
              onClick={onDownloadSampleMerchantCSV}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Download Sample Merchant CSV
            </button>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                2. Gateway Settlement Report
              </h2>
              <span className="text-xs font-mono tabular-nums text-slate-600">
                {gatewayCount} rows active
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Active source: {datasetName}
            </p>
            <p className="mt-3 text-xs text-slate-600 leading-relaxed">
              Required CSV columns:{' '}
              <span className="font-mono text-[11px] text-slate-700">
                {GATEWAY_CSV_HEADERS.join(', ')}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-3 border-t border-slate-100">
            <label className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer transition-colors whitespace-nowrap">
              <Upload className="w-3.5 h-3.5 text-slate-600" aria-hidden="true" />
              Upload gateway_settlement.csv
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => handleFileChange(e, 'gateway')}
                className="sr-only"
              />
            </label>
            <button
              type="button"
              onClick={onDownloadSampleGatewayCSV}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Download Sample Gateway CSV
            </button>
          </div>
        </div>
      </section>

      {/* Configurable Reconciliation Rules Engine */}
      <section className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="pb-4 border-b border-slate-100">
          <h2 className="text-base font-semibold text-slate-900">
            Deterministic Reconciliation Policy Rules
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Saving any rule re-computes all expected MDR, GST, variances, and SLA cutoff classifications in integer paise and records the diff in the immutable Audit Log.
          </p>
        </div>

        <form onSubmit={handleSaveRulesSubmit} className="mt-5 space-y-6">
          <div>
            <h3 className="text-sm font-semibold text-slate-800 mb-3">
              Contracted MDR Rates by Payment Rail (%)
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {PAYMENT_RAILS.map((rail) => {
                const inputId = `mdr-${rail.toLowerCase().replace(/\s+/g, '-')}`;
                return (
                  <div key={rail}>
                    <label
                      htmlFor={inputId}
                      className="block text-xs font-medium text-slate-700 mb-1.5"
                    >
                      {rail} MDR (%)
                    </label>
                    <input
                      id={inputId}
                      type="number"
                      step="0.01"
                      min="0"
                      max="15"
                      value={draftMdr[rail]}
                      onChange={(e) =>
                        setDraftMdr((prev) => ({ ...prev, [rail]: e.target.value }))
                      }
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          <div className="pt-4 border-t border-slate-100">
            <h3 className="text-sm font-semibold text-slate-800 mb-3">
              Taxation, Tolerance &amp; Settlement SLA Cutoff
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label
                  htmlFor="rule-gst-pct"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  GST on MDR (%)
                </label>
                <input
                  id="rule-gst-pct"
                  type="number"
                  step="0.1"
                  min="0"
                  max="50"
                  value={draftGst}
                  onChange={(e) => setDraftGst(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
                />
              </div>

              <div>
                <label
                  htmlFor="rule-tolerance-inr"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Rounding Tolerance (₹ INR)
                </label>
                <input
                  id="rule-tolerance-inr"
                  type="number"
                  step="0.01"
                  min="0"
                  max="1000"
                  value={draftToleranceInr}
                  onChange={(e) => setDraftToleranceInr(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
                />
                <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                  Current: {formatINR(rules.roundingTolerancePaise)} ({rules.roundingTolerancePaise} paise)
                </p>
              </div>

              <div>
                <span className="block text-xs font-medium text-slate-700 mb-1.5">
                  Settlement SLA Cutoff Window
                </span>
                <div className="flex items-center gap-2">
                  <div
                    role="group"
                    aria-label="Settlement SLA preset"
                    className="inline-flex p-1 bg-slate-100 rounded-md"
                  >
                    <button
                      type="button"
                      onClick={() => setDraftSlaHours(24)}
                      className={`px-3 py-1.5 text-xs font-medium rounded transition-colors font-mono tabular-nums ${
                        draftSlaHours === 24
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      24h (T+1)
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftSlaHours(48)}
                      className={`px-3 py-1.5 text-xs font-medium rounded transition-colors font-mono tabular-nums ${
                        draftSlaHours === 48
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      48h (T+2)
                    </button>
                  </div>
                  <label htmlFor="rule-sla-hours" className="sr-only">
                    Custom SLA Cutoff Hours
                  </label>
                  <input
                    id="rule-sla-hours"
                    type="number"
                    min="1"
                    max="168"
                    value={draftSlaHours}
                    onChange={(e) => setDraftSlaHours(Number(e.target.value))}
                    className="w-20 px-2.5 py-2 text-sm font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
                  />
                </div>
              </div>
            </div>
          </div>

          {ruleError && (
            <p role="alert" className="text-sm text-rose-700 font-medium">
              {ruleError}
            </p>
          )}
          {ruleSavedNotice && (
            <p role="status" className="text-sm text-emerald-700 font-medium">
              {ruleSavedNotice}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-100">
            <button
              type="button"
              onClick={handleResetDefaults}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap"
            >
              Reset to Contract Defaults
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-[#1B365D] rounded-md hover:bg-[#142947] transition-colors whitespace-nowrap"
            >
              <Save className="w-4 h-4" aria-hidden="true" />
              Save Rules &amp; Re-Run Reconciliation
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
