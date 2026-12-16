import { createHash } from 'node:crypto';
import { redactEvidence } from './evidence-redaction.mjs';

const MAX_FAILURES = 50;
const MAX_IDENTITY_BYTES = 512;
const SOURCES = new Set(['vitest-heading', 'playwright-heading']);

function cleanIdentity(value) {
  const clean = redactEvidence(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  if (Buffer.byteLength(clean) <= MAX_IDENTITY_BYTES) return clean;
  const suffix = '…#' + createHash('sha256').update(clean).digest('hex').slice(0, 16);
  let prefix = '';
  for (const character of clean) {
    if (Buffer.byteLength(prefix + character + suffix) > MAX_IDENTITY_BYTES) break;
    prefix += character;
  }
  return prefix + suffix;
}

// Vitest and Playwright repeat headings in their summaries. Extract from the
// complete log before selecting an excerpt, and deduplicate by test identity.
export function namedFailures(log) {
  const lines = String(log ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\^\[\[[0-?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/);
  const found = new Map();
  for (const raw of lines) {
    const line = raw
      .replace(/^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '')
      .replace(/^\s*##\[error\]\s*/, '')
      .trim();
    const vitest = /^FAIL\s+(.+?\.[cm]?[jt]sx?)\s+>\s+(.+)$/.exec(line);
    const playwright = /^\d+\)\s+\[[^\]]+\]\s+›\s+(.+?\.[cm]?[jt]sx?):\d+:\d+\s+›\s+(.+)$/.exec(line);
    const match = vitest ?? playwright;
    if (!match) continue;
    const source = vitest ? 'vitest-heading' : 'playwright-heading';
    const identity = cleanIdentity(match[1].replace(/\\/g, '/') + ' > ' + match[2]);
    if (!found.has(identity)) found.set(identity, { identity, source });
  }
  return { failures: [...found.values()].slice(0, MAX_FAILURES), failuresTruncated: found.size > MAX_FAILURES };
}

// Artifacts may predate named failures or contain malformed entries. Validate
// and redact persisted data before using it as a fingerprint or evidence.
export function readNamedFailures(evidence, fallbackLog = '') {
  if (!Array.isArray(evidence?.failures)) {
    const fallback = namedFailures(fallbackLog);
    return Object.hasOwn(evidence ?? {}, 'failures') ? { ...fallback, invalidEntries: 1 } : fallback;
  }
  const found = new Map();
  let invalidEntries = 0;
  for (const entry of evidence.failures) {
    if (!entry || typeof entry.identity !== 'string' || !SOURCES.has(entry.source)) {
      invalidEntries++;
      continue;
    }
    const identity = cleanIdentity(entry.identity);
    if (!identity) invalidEntries++;
    if (identity && !found.has(identity)) found.set(identity, { identity, source: entry.source });
  }
  let fallbackTruncated = false;
  if (invalidEntries) {
    const fallback = namedFailures(fallbackLog);
    fallbackTruncated = fallback.failuresTruncated;
    for (const entry of fallback.failures) if (!found.has(entry.identity)) found.set(entry.identity, entry);
  }
  return {
    failures: [...found.values()].slice(0, MAX_FAILURES),
    failuresTruncated: evidence.failuresTruncated === true || fallbackTruncated || found.size > MAX_FAILURES,
    invalidEntries,
  };
}
