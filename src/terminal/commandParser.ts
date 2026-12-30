export interface ParsedCommand {
  raw: string;
  cmd: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

/**
 * POSIX-style command tokenizer supporting quoted arguments and --flag value / --flag=value.
 */
export function parseCommandLine(input: string): ParsedCommand {
  const raw = input.trim();
  if (!raw) {
    return { raw: '', cmd: '', args: [], flags: {} };
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        current += quote;
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }

  const cmd = (tokens[0] ?? '').toLowerCase();
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith('--')) {
      const stripped = tok.slice(2);
      const eqIdx = stripped.indexOf('=');
      if (eqIdx !== -1) {
        flags[stripped.slice(0, eqIdx).toLowerCase()] = stripped.slice(eqIdx + 1);
      } else {
        const next = tokens[i + 1];
        if (next && !next.startsWith('--')) {
          flags[stripped.toLowerCase()] = next;
          i++;
        } else {
          flags[stripped.toLowerCase()] = true;
        }
      }
    } else {
      args.push(tok);
    }
  }

  return { raw, cmd, args, flags };
}

export const ALL_COMMANDS = [
  'help',
  'clear',
  'history',
  'login',
  'logout',
  'whoami',
  'users',
  'demo',
  'batches',
  'ingest',
  'sync',
  'mapping',
  'sample',
  'rules',
  'recon',
  'summary',
  'exceptions',
  'inspect',
  'adjustments',
  'matched',
  'sla',
  'triage',
  'status',
  'comment',
  'writeoff',
  'approvals',
  'audit',
  'export',
] as const;

const SUBCOMMANDS: Record<string, string[]> = {
  users: ['list', 'role'],
  demo: ['load'],
  batches: ['list', 'load'],
  ingest: ['merchant', 'gateway', 'bank'],
  sync: ['pull'],
  mapping: ['list', 'show', 'create'],
  sample: ['csv'],
  rules: ['show', 'set', 'add', 'del'],
  recon: ['run'],
  writeoff: ['request'],
  approvals: ['list', 'approve', 'reject'],
  export: ['tally', 'zoho', 'netsuite', 'jira', 'slack', 'email', 'recon'],
};

export function autocompleteInput(
  input: string,
  orderIds: string[],
): { completed: string; matches: string[] } {
  const trimmedLeft = input.replace(/^\s+/, '');
  if (!trimmedLeft) {
    return { completed: '', matches: [...ALL_COMMANDS] };
  }

  const endsWithSpace = /\s$/.test(trimmedLeft);
  const parts = trimmedLeft.split(/\s+/);

  if (parts.length === 1 && !endsWithSpace) {
    const prefix = parts[0].toLowerCase();
    const matches = ALL_COMMANDS.filter((c) => c.startsWith(prefix));
    if (matches.length === 1) {
      return { completed: `${matches[0]} `, matches };
    }
    return { completed: input, matches };
  }

  const cmd = parts[0].toLowerCase();
  const last = endsWithSpace ? '' : parts[parts.length - 1];
  const baseParts = endsWithSpace ? parts : parts.slice(0, -1);

  if (baseParts.length === 1 && SUBCOMMANDS[cmd]) {
    const matches = SUBCOMMANDS[cmd].filter((s) => s.startsWith(last.toLowerCase()));
    if (matches.length === 1) {
      return { completed: `${baseParts.join(' ')} ${matches[0]} `, matches };
    }
    return { completed: input, matches };
  }

  if (
    ['inspect', 'triage', 'status', 'comment'].includes(cmd) ||
    (cmd === 'writeoff' && parts[1] === 'request') ||
    (cmd === 'export' && ['jira', 'slack', 'email'].includes(parts[1] ?? ''))
  ) {
    const matches = orderIds.filter((id) => id.toLowerCase().startsWith(last.toLowerCase()));
    if (matches.length === 1) {
      return { completed: `${baseParts.join(' ')} ${matches[0]} `, matches };
    }
    return { completed: input, matches: matches.slice(0, 12) };
  }

  return { completed: input, matches: [] };
}
