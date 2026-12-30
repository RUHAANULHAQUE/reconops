import { inflateRawSync } from 'node:zlib';
import type { BankStatementRecord } from '../types/recon.ts';
import {
  extractMatrixFromRows,
  parseBankStatementMatrix,
  type ParsedCsvResult,
} from './csvParser.ts';

/**
 * Audit #8: Zero-dependency, CVE-free OOXML (.xlsx) multi-sheet corporate bank statement reader
 * for Indian corporate bank Excel exports (ICICI, Axis, SBI, HDFC).
 * Reads ZIP central directory entries via Node's native zlib (stored + deflate).
 */

interface ZipEntry {
  filename: string;
  compressionMethod: number;
  compressedSize: number;
  localHeaderOffset: number;
}

function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backwards
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid .xlsx archive: missing ZIP end-of-central-directory record.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];

  let offset = centralDirOffset;
  for (let i = 0; i < totalEntries && offset + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const filename = buf.toString('utf8', offset + 46, offset + 46 + fileNameLen);

    entries.push({ filename, compressionMethod, compressedSize, localHeaderOffset });
    offset += 46 + fileNameLen + extraLen + commentLen;
  }

  for (const e of entries) {
    if (e.filename.endsWith('/')) continue;
    const lh = e.localHeaderOffset;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) continue;
    const lhNameLen = buf.readUInt16LE(lh + 26);
    const lhExtraLen = buf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + e.compressedSize);
    if (e.compressionMethod === 0) {
      files.set(e.filename, compressed);
    } else if (e.compressionMethod === 8) {
      files.set(e.filename, inflateRawSync(compressed));
    }
  }

  return files;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Z]/gi, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
    const texts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((t) => decodeXmlEntities(t[1]));
    out.push(texts.join(''));
  }
  return out;
}

function parseWorksheetRows(xml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
    const rowCells: string[] = [];
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];
      const refMatch = attrs.match(/\br=["']([A-Z]+\d+)["']/i);
      const typeMatch = attrs.match(/\bt=["']([^"']+)["']/i);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowCells.length;
      const cellType = (typeMatch?.[1] ?? '').trim();

      let val = '';
      if (cellType === 'inlineStr') {
        val = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)]
          .map((t) => decodeXmlEntities(t[1]))
          .join('');
      } else {
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/i);
        const raw = vMatch ? decodeXmlEntities(vMatch[1].trim()) : '';
        if (cellType === 's') {
          val = sharedStrings[Number(raw)] ?? '';
        } else {
          val = raw;
        }
      }
      while (rowCells.length < colIdx) rowCells.push('');
      rowCells[colIdx] = val.trim();
    }
    if (rowCells.some((c) => c !== '')) {
      rows.push(rowCells);
    }
  }
  return rows;
}

/**
 * Parses ALL worksheets in a multi-sheet .xlsx corporate bank statement workbook.
 */
export function parseBankStatementXlsx(
  buffer: Buffer,
  customMap?: Record<string, string>,
): ParsedCsvResult<BankStatementRecord> & { sheetsProcessed: number } {
  const files = readZipEntries(buffer);
  const sharedStringsXml = files.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];

  // Collect all worksheet XML files in deterministic order (sheet1.xml, sheet2.xml, ...)
  const sheetPaths = [...files.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)/i)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)/i)?.[1] ?? 0);
      return na - nb;
    });

  const allRows: BankStatementRecord[] = [];
  const allErrors: string[] = [];
  const allWarnings: string[] = [];
  let combinedHeaders: string[] = [];
  let preambleLinesSkipped = 0;

  for (const sheetPath of sheetPaths) {
    const xml = files.get(sheetPath)?.toString('utf8') ?? '';
    const rawGrid = parseWorksheetRows(xml, sharedStrings);
    if (rawGrid.length === 0) continue;

    const matrix = extractMatrixFromRows(rawGrid);
    const parsed = parseBankStatementMatrix(matrix, customMap, 'xlsx');
    if (combinedHeaders.length === 0) combinedHeaders = parsed.headers;
    preambleLinesSkipped += parsed.preambleLinesSkipped ?? 0;
    allRows.push(...parsed.rows);
    allErrors.push(...parsed.errors.map((e) => `[${sheetPath}] ${e}`));
    allWarnings.push(...parsed.warnings.map((w) => `[${sheetPath}] ${w}`));
  }

  return {
    rows: allRows,
    headers: combinedHeaders,
    errors: allErrors,
    warnings: allWarnings,
    preambleLinesSkipped,
    sheetsProcessed: sheetPaths.length,
  };
}
