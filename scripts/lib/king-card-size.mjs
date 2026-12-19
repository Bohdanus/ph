import { Buffer } from 'node:buffer';

export const MAX_CARD_REPORT_ROWS = 1000;
export const MAX_CARD_REPORT_INPUT_BYTES = 16 * 1_048_576;
export const MAX_CARD_REPORT_TEXT_BYTES = 8 * 1_048_576;
export const CARD_SIZE_LIMITS = Object.freeze({ body: 4096, evidence: 2048 });

// Operates on an already-authorized local snapshot. No database access or mutation.
export function reportCardSizes(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_CARD_REPORT_ROWS) {
    throw new TypeError('Expected a bounded array of cards.');
  }
  const seen = new Set();
  const oversized = [];
  let totalBytes = 0;
  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      typeof row.code !== 'string' ||
      !/^(?:PEWORK-[1-9][0-9]*|PEWORK-R7)$/.test(row.code) ||
      row.code.length > 64 ||
      typeof row.body !== 'string' ||
      (row.evidence != null && typeof row.evidence !== 'string') ||
      seen.has(row.code)
    ) {
      throw new TypeError('Invalid or duplicate card.');
    }
    seen.add(row.code);
    // UTF-8 byte length is at least the number of UTF-16 code units.
    if (row.body.length + (row.evidence ?? '').length > MAX_CARD_REPORT_TEXT_BYTES - totalBytes) {
      throw new RangeError('Card text exceeds the report limit.');
    }
    const bodyBytes = Buffer.byteLength(row.body, 'utf8');
    const evidenceBytes = Buffer.byteLength(row.evidence ?? '', 'utf8');
    totalBytes += bodyBytes + evidenceBytes;
    if (totalBytes > MAX_CARD_REPORT_TEXT_BYTES) throw new RangeError('Card text exceeds the report limit.');
    const fields = [];
    if (bodyBytes > CARD_SIZE_LIMITS.body) fields.push('body');
    if (evidenceBytes > CARD_SIZE_LIMITS.evidence) fields.push('evidence');
    if (fields.length) oversized.push({ code: row.code, bodyBytes, evidenceBytes, fields });
  }
  oversized.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return { total: rows.length, oversized };
}
