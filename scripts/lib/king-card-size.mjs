import { Buffer } from 'node:buffer';

export const MAX_CARD_REPORT_ROWS = 1000;
export const MAX_CARD_REPORT_INPUT_BYTES = 16 * 1_048_576;
export const MAX_CARD_REPORT_TEXT_BYTES = 8 * 1_048_576;
export const CARD_SIZE_LIMITS = Object.freeze({ body: 4096, evidence: 2048 });
export const PICKUP_SIZE_LIMIT_CHARS = 6000;

// PostgreSQL length(text) on UTF-8 counts code points, not code units or bytes.
// NUL and lone surrogates cannot be represented as PostgreSQL UTF-8 text.
function postgresTextLength(text) {
  let chars = 0;
  for (const scalar of text) {
    const cp = scalar.codePointAt(0);
    if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new TypeError('Invalid PostgreSQL UTF-8 text.');
    }
    chars++;
  }
  return chars;
}

// Operates on an already-authorized local snapshot. No database access or mutation.
export function reportCardSizes(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_CARD_REPORT_ROWS) {
    throw new TypeError('Expected a bounded array of cards.');
  }
  const seen = new Set();
  const oversized = [];
  const pickupSize = [];
  let sizeBlockedCount = 0;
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
    const chars = postgresTextLength(row.body) + postgresTextLength(row.evidence ?? '');
    const withinLimit = chars <= PICKUP_SIZE_LIMIT_CHARS;
    if (!withinLimit) sizeBlockedCount++;
    pickupSize.push({ code: row.code, chars, withinLimit, remaining: PICKUP_SIZE_LIMIT_CHARS - chars });
    const fields = [];
    if (bodyBytes > CARD_SIZE_LIMITS.body) fields.push('body');
    if (evidenceBytes > CARD_SIZE_LIMITS.evidence) fields.push('evidence');
    if (fields.length) oversized.push({ code: row.code, bodyBytes, evidenceBytes, fields });
  }
  const byCode = (a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
  oversized.sort(byCode);
  pickupSize.sort(byCode);
  return { total: rows.length, oversized, limitChars: PICKUP_SIZE_LIMIT_CHARS, sizeBlockedCount, pickupSize };
}
