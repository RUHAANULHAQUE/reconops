import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { MatchedRecord, PAYMENT_RAILS, PaymentRail } from '../types/recon';
import { formatINR, formatSignedINR } from '../utils/formatters';

interface MatchedLedgerViewProps {
  matched: MatchedRecord[];
}

export function MatchedLedgerView({ matched }: MatchedLedgerViewProps) {
  const [search, setSearch] = useState('');
  const [railFilter, setRailFilter] = useState<PaymentRail | 'ALL'>('ALL');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return matched.filter((row) => {
      if (railFilter !== 'ALL' && row.merchantRow.payment_rail !== railFilter) {
        return false;
      }
      if (q) {
        const hay = `${row.orderId} ${row.merchantRow.merchant_txn_id} ${row.gatewayRow.utr_number} ${row.gatewayRow.settlement_id}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [matched, search, railFilter]);

  const totalSettledPaise = useMemo(
    () => filtered.reduce((acc, r) => acc + r.gatewayRow.net_settled_paise, 0),
    [filtered]
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Matched Ledger
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            <span className="font-mono tabular-nums font-medium text-slate-900">
              {filtered.length}
            </span>{' '}
            reconciled orders within rounding tolerance · Total net settled{' '}
            <span className="font-mono tabular-nums font-medium text-emerald-700">
              {formatINR(totalSettledPaise)}
            </span>
          </p>
        </div>
      </div>

      <section className="bg-white border border-slate-200 rounded-lg p-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="flex-1">
            <label htmlFor="matched-search" className="sr-only">
              Search matched orders by Order ID or UTR
            </label>
            <div className="relative">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="matched-search"
                type="text"
                placeholder="Search by Order ID, Merchant Txn ID, Settlement ID, or UTR..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
              />
            </div>
          </div>
          <div className="w-full sm:w-48">
            <label htmlFor="matched-rail-filter" className="sr-only">
              Filter by Payment Rail
            </label>
            <select
              id="matched-rail-filter"
              value={railFilter}
              onChange={(e) => setRailFilter(e.target.value as PaymentRail | 'ALL')}
              className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#1B365D]/30 focus:border-[#1B365D]"
            >
              <option value="ALL">All Payment Rails</option>
              {PAYMENT_RAILS.map((rail) => (
                <option key={rail} value={rail}>
                  {rail}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            No matched transactions found for this filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table
              aria-label="Matched transactions ledger"
              className="w-full text-left border-collapse"
            >
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-3 pl-4 pr-3">Order ID</th>
                  <th className="py-3 px-3">Payment Rail</th>
                  <th className="py-3 px-3">UTR Number</th>
                  <th className="py-3 px-3 text-right">Gross (₹)</th>
                  <th className="py-3 px-3 text-right">Refund (₹)</th>
                  <th className="py-3 px-3 text-right">MDR + GST (₹)</th>
                  <th className="py-3 px-3 text-right">Net Settled (₹)</th>
                  <th className="py-3 px-3 text-right">Variance</th>
                  <th className="py-3 pl-3 pr-4 text-right">Settlement Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((row) => {
                  const totalFeePaise =
                    row.gatewayRow.mdr_fee_paise + row.gatewayRow.gst_on_mdr_paise;
                  return (
                    <tr key={row.orderId} className="hover:bg-slate-50 transition-colors">
                      <td className="py-2.5 pl-4 pr-3 font-mono tabular-nums font-medium text-slate-900 whitespace-nowrap">
                        {row.orderId}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                        {row.merchantRow.payment_rail}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-xs text-slate-600 whitespace-nowrap">
                        {row.gatewayRow.utr_number}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                        {formatINR(row.merchantRow.gross_amount_paise)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {formatINR(row.merchantRow.refund_amount_paise)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {formatINR(totalFeePaise)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-medium text-emerald-700 whitespace-nowrap">
                        {formatINR(row.gatewayRow.net_settled_paise)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-xs text-slate-500 whitespace-nowrap">
                        {formatSignedINR(row.netVariancePaise)}
                      </td>
                      <td className="py-2.5 pl-3 pr-4 text-right font-mono tabular-nums text-xs text-slate-600 whitespace-nowrap">
                        {row.gatewayRow.settlement_date}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
