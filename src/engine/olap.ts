import { createHash } from 'node:crypto';
import { diffCalendarDays } from './calendar';
import { absBigInt, formatMoney } from './money';
import type {
  BankStatement,
  CategoryBlockerPolicy,
  ColumnMaskRule,
  GatewaySettlement,
  MerchantOrder,
} from './types';

export const ALLOWED_OLAP_TABLES = ['orders', 'pg_settlements', 'bank_statements'] as const;

const FORBIDDEN_FUNCTIONS = [
  'read_parquet',
  'read_csv',
  'read_ndjson',
  'read_json',
  'read_ipc',
  'read_avro',
  'scan_parquet',
  'scan_csv',
  'scan_ndjson',
  'scan_ipc',
  'parquet_scan',
  'csv_scan',
  'ndjson_scan',
  'ipc_scan',
  'glob',
  'read_text',
  'read_blob',
  'load_extension',
  'http_get',
  'http_post',
];

export interface SqlGuardValidation {
  ok: true;
  referencedTables: string[];
  table: string;
}

export interface SqlGuardFailure {
  ok: false;
  code:
    | 'INVALID_STATEMENT_COUNT'
    | 'NON_READ_ONLY'
    | 'FORBIDDEN_FUNCTION'
    | 'UNREGISTERED_TABLE'
    | 'PARSE_ERROR';
  message: string;
}

export function validateReadonlySql(sql: string): SqlGuardValidation | SqlGuardFailure {
  const cleaned = sql.trim().replace(/;+\s*$/, '');
  if (!cleaned) {
    return {
      ok: false,
      code: 'PARSE_ERROR',
      message: 'SQL query cannot be empty.',
    };
  }

  // Reject multi-statement batches (semicolon outside string literals)
  const strippedStrings = cleaned.replace(/'(?:''|[^'])*'/g, "''");
  if (strippedStrings.includes(';')) {
    return {
      ok: false,
      code: 'INVALID_STATEMENT_COUNT',
      message: 'Exactly one SELECT query statement is required; stacked statements are rejected.',
    };
  }

  // Must start with SELECT or WITH
  const upper = strippedStrings.toUpperCase();
  if (!/^(SELECT|WITH)\b/.test(upper)) {
    return {
      ok: false,
      code: 'NON_READ_ONLY',
      message: 'Non-SELECT statement is forbidden in read-only OLAP context.',
    };
  }

  // Reject DDL/DML keywords anywhere as standalone tokens
  const forbiddenKeywords = /\b(DROP|DELETE|INSERT|UPDATE|ALTER|CREATE|TRUNCATE|COPY|ATTACH|DETACH|PRAGMA|GRANT|REVOKE)\b/i;
  const kwMatch = strippedStrings.match(forbiddenKeywords);
  if (kwMatch) {
    return {
      ok: false,
      code: 'NON_READ_ONLY',
      message: `DDL/DML keyword '${kwMatch[1].toUpperCase()}' is forbidden in read-only OLAP context.`,
    };
  }

  // Reject file-reading / external functions anywhere
  for (const fn of FORBIDDEN_FUNCTIONS) {
    const fnRe = new RegExp(`\\b${fn}\\s*\\(`, 'i');
    if (fnRe.test(strippedStrings)) {
      return {
        ok: false,
        code: 'FORBIDDEN_FUNCTION',
        message: `Forbidden file-reading or external function '${fn}' rejected by SQL AST guard.`,
      };
    }
  }
  const genericReadScan = strippedStrings.match(/\b((?:read|scan)_[a-z0-9_]+)\s*\(/i);
  if (genericReadScan) {
    return {
      ok: false,
      code: 'FORBIDDEN_FUNCTION',
      message: `Forbidden file-reading function '${genericReadScan[1].toLowerCase()}' rejected by SQL AST guard.`,
    };
  }

  // Collect CTE aliases if WITH is used
  const cteNames = new Set<string>();
  const cteMatches = strippedStrings.matchAll(/\bWITH\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(|,\s*([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(/gi);
  for (const m of cteMatches) {
    const name = (m[1] || m[2] || '').toLowerCase();
    if (name) cteNames.add(name);
  }

  // Validate all FROM / JOIN table identifiers
  const tableMatches = strippedStrings.matchAll(/\b(?:FROM|JOIN)\s+([a-zA-Z_][a-zA-Z0-9_.]*)/gi);
  const allowed = new Set<string>(ALLOWED_OLAP_TABLES);
  const referenced = new Set<string>();

  for (const m of tableMatches) {
    const tbl = m[1].toLowerCase();
    if (cteNames.has(tbl)) continue;
    if (!allowed.has(tbl)) {
      return {
        ok: false,
        code: 'UNREGISTERED_TABLE',
        message: `Table '${tbl}' is not registered in this isolated OLAP session (allowed: ${ALLOWED_OLAP_TABLES.join(', ')}).`,
      };
    }
    referenced.add(tbl);
  }

  if (referenced.size === 0) {
    return {
      ok: false,
      code: 'PARSE_ERROR',
      message: `Query must reference at least one registered table (${ALLOWED_OLAP_TABLES.join(', ')}).`,
    };
  }

  const referencedTables = Array.from(referenced);
  return {
    ok: true,
    referencedTables,
    table: referencedTables[0],
  };
}

export function maskFieldValue(
  raw: string | null | undefined,
  rule: ColumnMaskRule | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  if (!rule || rule === 'ALLOW') return raw;
  switch (rule) {
    case 'REDACT':
      return '[REDACTED]';
    case 'DROP_COLUMN':
      return null;
    case 'MASK_TAIL4': {
      if (raw.length <= 4) return '****';
      return `${'*'.repeat(Math.min(8, raw.length - 4))}${raw.slice(-4)}`;
    }
    case 'BLAKE3_TOKEN': {
      const digest = createHash('sha256').update(`reconops-tok:${raw}`).digest('hex');
      return `tok_${digest.slice(0, 12)}`;
    }
  }
}

export interface MaskedSettlementRow {
  id: string;
  gateway: string;
  order_id: string | null;
  entry_kind: string;
  payment_rail: string;
  gross_minor: number;
  fee_minor: number;
  tax_minor: number;
  net_minor: number;
  net_display: string;
  utr_number: string | null;
  settled_date: string;
}

export interface MaskedOrderRow {
  id: string;
  order_id: string;
  gateway: string;
  payment_rail: string;
  gross_minor: number;
  gross_display: string;
  order_date: string;
  business_unit: string | null;
  customer_ref: string | null;
  capture_track: string;
  settlement_track: string;
}

export interface MaskedBankRow {
  id: string;
  bank_name: string;
  bank_account: string | null;
  utr_number: string | null;
  direction: string;
  signed_minor: number;
  amount_display: string;
  value_date: string;
  narration: string | null;
}

export function applyBlockerToSettlements(
  policy: CategoryBlockerPolicy,
  asOfDate: string,
  entries: GatewaySettlement[],
): MaskedSettlementRow[] {
  const out: MaskedSettlementRow[] = [];
  for (const e of entries) {
    if (policy.allowedGateways.length > 0 && !policy.allowedGateways.includes(e.gateway)) {
      continue;
    }
    if (policy.maxLookbackDays !== null) {
      const age = diffCalendarDays(e.settledDate, asOfDate);
      if (age > policy.maxLookbackDays) continue;
    }
    if (policy.maxRowAmountMinor !== null && absBigInt(e.grossMinor) > policy.maxRowAmountMinor) {
      continue;
    }
    out.push({
      id: e.id,
      gateway: e.gateway,
      order_id: e.orderId,
      entry_kind: e.entryKind,
      payment_rail: e.paymentRail,
      gross_minor: Number(e.grossMinor),
      fee_minor: Number(e.feeMinor),
      tax_minor: Number(e.taxMinor),
      net_minor: Number(e.netMinor),
      net_display: formatMoney(e.netMinor, e.currency),
      utr_number: maskFieldValue(e.utrNumber, policy.columnMasks.utr_number),
      settled_date: e.settledDate,
    });
  }
  return out;
}

export function applyBlockerToOrders(
  policy: CategoryBlockerPolicy,
  asOfDate: string,
  orders: MerchantOrder[],
): MaskedOrderRow[] {
  const out: MaskedOrderRow[] = [];
  for (const o of orders) {
    if (policy.allowedGateways.length > 0 && !policy.allowedGateways.includes(o.gateway)) {
      continue;
    }
    if (
      policy.allowedBusinessUnits.length > 0 &&
      (!o.businessUnit || !policy.allowedBusinessUnits.includes(o.businessUnit))
    ) {
      continue;
    }
    if (policy.maxLookbackDays !== null) {
      const age = diffCalendarDays(o.orderDate, asOfDate);
      if (age > policy.maxLookbackDays) continue;
    }
    if (policy.maxRowAmountMinor !== null && absBigInt(o.grossMinor) > policy.maxRowAmountMinor) {
      continue;
    }
    out.push({
      id: o.id,
      order_id: o.orderId,
      gateway: o.gateway,
      payment_rail: o.paymentRail,
      gross_minor: Number(o.grossMinor),
      gross_display: formatMoney(o.grossMinor, o.currency),
      order_date: o.orderDate,
      business_unit: o.businessUnit,
      customer_ref: maskFieldValue(o.customerRef, policy.columnMasks.customer_ref),
      capture_track: o.captureTrack,
      settlement_track: o.settlementTrack,
    });
  }
  return out;
}

export function applyBlockerToBankStatements(
  policy: CategoryBlockerPolicy,
  asOfDate: string,
  statements: BankStatement[],
): MaskedBankRow[] {
  const out: MaskedBankRow[] = [];
  for (const s of statements) {
    if (policy.maxLookbackDays !== null) {
      const age = diffCalendarDays(s.valueDate, asOfDate);
      if (age > policy.maxLookbackDays) continue;
    }
    if (policy.maxRowAmountMinor !== null && absBigInt(s.signedMinor) > policy.maxRowAmountMinor) {
      continue;
    }
    out.push({
      id: s.id,
      bank_name: s.bankName,
      bank_account: maskFieldValue(s.bankAccount, policy.columnMasks.bank_account),
      utr_number: maskFieldValue(s.utrNumber, policy.columnMasks.utr_number),
      direction: s.direction,
      signed_minor: Number(s.signedMinor),
      amount_display: formatMoney(s.signedMinor, s.currency),
      value_date: s.valueDate,
      narration: maskFieldValue(s.narration, policy.columnMasks.narration),
    });
  }
  return out;
}

export interface OlapQueryResult {
  columns: string[];
  rows: Record<string, string | number | null>[];
  referencedTables: string[];
  postRlsRowsScanned: number;
  rowsReturned: number;
  quotaRowsReadCost: number;
  policyApplied: string;
}

/**
 * Executes a guarded read-only SQL query over Category-Data-Blocker-filtered in-memory tables.
 * Supports SELECT *, explicit column projection, COUNT(*), SUM(col), WHERE (=, !=, >, <, >=, <=),
 * GROUP BY, ORDER BY ASC/DESC, and LIMIT.
 */
export function executeGuardedSql(
  sql: string,
  policy: CategoryBlockerPolicy,
  asOfDate: string,
  dataset: {
    orders: MerchantOrder[];
    pgSettlements: GatewaySettlement[];
    bankStatements: BankStatement[];
  },
): OlapQueryResult {
  const guard = validateReadonlySql(sql);
  if (!guard.ok) {
    throw new Error(`[${guard.code}] ${guard.message}`);
  }

  const tables: Record<string, Record<string, string | number | null>[]> = {
    orders: applyBlockerToOrders(policy, asOfDate, dataset.orders) as unknown as Record<
      string,
      string | number | null
    >[],
    pg_settlements: applyBlockerToSettlements(
      policy,
      asOfDate,
      dataset.pgSettlements,
    ) as unknown as Record<string, string | number | null>[],
    bank_statements: applyBlockerToBankStatements(
      policy,
      asOfDate,
      dataset.bankStatements,
    ) as unknown as Record<string, string | number | null>[],
  };

  const baseRows = tables[guard.table] ?? [];
  const postRlsRowsScanned = baseRows.length;

  const cleaned = sql.trim().replace(/;+\s*$/, '');
  const selectMatch = cleaned.match(
    /^SELECT\s+([\s\S]+?)\s+FROM\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+(?:AS\s+)?[a-zA-Z_][a-zA-Z0-9_]*)?(?:\s+WHERE\s+([\s\S]+?))?(?:\s+GROUP\s+BY\s+([a-zA-Z0-9_,\s]+?))?(?:\s+ORDER\s+BY\s+([a-zA-Z0-9_,\s]+?))?(?:\s+LIMIT\s+(\d+))?$/i,
  );

  if (!selectMatch) {
    throw new Error(
      'Supported OLAP syntax: SELECT <cols | COUNT(*) | SUM(col)> FROM <table> [WHERE ...] [GROUP BY ...] [ORDER BY ...] [LIMIT n]',
    );
  }

  const [, rawProjection, , rawWhere, rawGroupBy, rawOrderBy, rawLimit] = selectMatch;

  // Apply WHERE filter
  let filtered = [...baseRows];
  if (rawWhere) {
    const predicates = rawWhere.split(/\s+AND\s+/i).map((p) => p.trim());
    filtered = filtered.filter((row) =>
      predicates.every((pred) => evaluateWherePredicate(row, pred)),
    );
  }

  const projItems = rawProjection.split(',').map((s) => s.trim());
  const hasAgg = projItems.some((p) => /^(COUNT|SUM)\s*\(/i.test(p));

  let resultRows: Record<string, string | number | null>[];
  let columns: string[];

  if (hasAgg || rawGroupBy) {
    const groupCols = rawGroupBy
      ? rawGroupBy.split(',').map((c) => c.trim().toLowerCase())
      : [];
    const groups = new Map<string, Record<string, string | number | null>[]>();
    for (const row of filtered) {
      const gKey = groupCols.map((c) => String(row[c] ?? '')).join('\u0000');
      const list = groups.get(gKey) ?? [];
      list.push(row);
      groups.set(gKey, list);
    }
    if (groups.size === 0 && groupCols.length === 0) {
      groups.set('', []);
    }

    resultRows = [];
    columns = [];
    for (const gRows of groups.values()) {
      const outRow: Record<string, string | number | null> = {};
      for (const item of projItems) {
        const aliasMatch = item.match(/^([\s\S]+?)\s+AS\s+([a-zA-Z_][a-zA-Z0-9_]*)$/i);
        const expr = aliasMatch ? aliasMatch[1].trim() : item;
        const colName = aliasMatch ? aliasMatch[2].toLowerCase() : expr.toLowerCase();

        if (!columns.includes(colName)) columns.push(colName);

        const countMatch = expr.match(/^COUNT\s*\(\s*(\*|[a-zA-Z_][a-zA-Z0-9_]*)\s*\)$/i);
        const sumMatch = expr.match(/^SUM\s*\(\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\)$/i);
        if (countMatch) {
          outRow[colName] = gRows.length;
        } else if (sumMatch) {
          const targetCol = sumMatch[1].toLowerCase();
          outRow[colName] = gRows.reduce((acc, r) => acc + Number(r[targetCol] ?? 0), 0);
        } else {
          const targetCol = expr.toLowerCase();
          outRow[colName] = gRows[0]?.[targetCol] ?? null;
        }
      }
      resultRows.push(outRow);
    }
  } else if (projItems.length === 1 && projItems[0] === '*') {
    columns = filtered.length > 0 ? Object.keys(filtered[0]) : Object.keys(baseRows[0] ?? {});
    resultRows = filtered;
  } else {
    columns = [];
    const parsedProj = projItems.map((item) => {
      const aliasMatch = item.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s+([a-zA-Z_][a-zA-Z0-9_]*)$/i);
      const src = (aliasMatch ? aliasMatch[1] : item).toLowerCase();
      const alias = (aliasMatch ? aliasMatch[2] : item).toLowerCase();
      columns.push(alias);
      return { src, alias };
    });
    resultRows = filtered.map((row) => {
      const out: Record<string, string | number | null> = {};
      for (const { src, alias } of parsedProj) {
        out[alias] = row[src] ?? null;
      }
      return out;
    });
  }

  if (rawOrderBy) {
    const [rawCol, rawDir] = rawOrderBy.trim().split(/\s+/);
    const col = rawCol.toLowerCase();
    const desc = (rawDir ?? '').toUpperCase() === 'DESC';
    resultRows.sort((a, b) => {
      const av = a[col];
      const bv = b[col];
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      const cmp =
        typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : String(av).localeCompare(String(bv));
      return desc ? -cmp : cmp;
    });
  }

  if (rawLimit) {
    const limit = Math.max(0, Number.parseInt(rawLimit, 10));
    resultRows = resultRows.slice(0, limit);
  }

  const rowsReturned = resultRows.length;
  const quotaRowsReadCost = Math.max(postRlsRowsScanned, rowsReturned);

  return {
    columns,
    rows: resultRows,
    referencedTables: guard.referencedTables,
    postRlsRowsScanned,
    rowsReturned,
    quotaRowsReadCost,
    policyApplied: policy.name,
  };
}

function evaluateWherePredicate(
  row: Record<string, string | number | null>,
  predicate: string,
): boolean {
  const m = predicate.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(=|!=|<>|>=|<=|>|<)\s*(.+)$/);
  if (!m) return true;
  const col = m[1].toLowerCase();
  const op = m[2];
  const rawVal = m[3].trim();
  const cell = row[col];

  let target: string | number;
  if (
    (rawVal.startsWith("'") && rawVal.endsWith("'")) ||
    (rawVal.startsWith('"') && rawVal.endsWith('"'))
  ) {
    target = rawVal.slice(1, -1);
  } else if (!Number.isNaN(Number(rawVal))) {
    target = Number(rawVal);
  } else {
    target = rawVal;
  }

  if (cell === null || cell === undefined) return false;
  if (typeof target === 'number' && typeof cell === 'number') {
    switch (op) {
      case '=':
        return cell === target;
      case '!=':
      case '<>':
        return cell !== target;
      case '>':
        return cell > target;
      case '>=':
        return cell >= target;
      case '<':
        return cell < target;
      case '<=':
        return cell <= target;
    }
  }
  const cellStr = String(cell).toLowerCase();
  const targetStr = String(target).toLowerCase();
  switch (op) {
    case '=':
      return cellStr === targetStr;
    case '!=':
    case '<>':
      return cellStr !== targetStr;
    case '>':
      return cellStr > targetStr;
    case '>=':
      return cellStr >= targetStr;
    case '<':
      return cellStr < targetStr;
    case '<=':
      return cellStr <= targetStr;
    default:
      return false;
  }
}
