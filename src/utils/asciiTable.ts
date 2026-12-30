export interface AsciiColumn {
  header: string;
  align?: 'left' | 'right';
  maxWidth?: number;
}

function truncate(text: string, max?: number): string {
  if (!max || text.length <= max) return text;
  return max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max);
}

/**
 * Formats rows into a crisp pure-ASCII fixed-width table for Linux TTY output.
 */
export function formatAsciiTable(columns: AsciiColumn[], rows: string[][]): string[] {
  const widths = columns.map((col, idx) => {
    const headerLen = col.header.length;
    const maxDataLen = rows.reduce((max, row) => {
      const cell = truncate(row[idx] ?? '', col.maxWidth);
      return Math.max(max, cell.length);
    }, 0);
    return Math.max(headerLen, maxDataLen);
  });

  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  const formatRow = (cells: string[], isHeader = false) =>
    '|' +
    columns
      .map((col, idx) => {
        const raw = isHeader ? col.header : truncate(cells[idx] ?? '', col.maxWidth);
        const w = widths[idx];
        const padded = col.align === 'right' && !isHeader ? raw.padStart(w, ' ') : raw.padEnd(w, ' ');
        return ` ${padded} `;
      })
      .join('|') +
    '|';

  const lines: string[] = [sep, formatRow([], true), sep];
  for (const row of rows) {
    lines.push(formatRow(row, false));
  }
  lines.push(sep);
  return lines;
}

export interface SlaStatusInfo {
  remainingMs: number;
  state: 'BREACHED' | 'DUE_SOON' | 'OK';
  tag: '[BREACHED]' | '[DUE SOON]' | '[OK]';
  formatted: string;
}

export function evaluateSlaRemaining(deadlineIso: string, nowMs: number = Date.now()): SlaStatusInfo {
  const deadlineMs = new Date(deadlineIso).getTime();
  const diffMs = Number.isFinite(deadlineMs) ? deadlineMs - nowMs : 0;
  const absSec = Math.floor(Math.abs(diffMs) / 1000);
  const hours = Math.floor(absSec / 3600);
  const mins = Math.floor((absSec % 3600) / 60);
  const secs = absSec % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');

  if (diffMs <= 0) {
    return {
      remainingMs: diffMs,
      state: 'BREACHED',
      tag: '[BREACHED]',
      formatted: `-${hh}h:${mm}m:${ss}s`,
    };
  }
  if (diffMs <= 2 * 3600 * 1000) {
    return {
      remainingMs: diffMs,
      state: 'DUE_SOON',
      tag: '[DUE SOON]',
      formatted: `+${hh}h:${mm}m:${ss}s`,
    };
  }
  return {
    remainingMs: diffMs,
    state: 'OK',
    tag: '[OK]',
    formatted: `+${hh}h:${mm}m:${ss}s`,
  };
}
