import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Offline R1 primitives. The trusted adapter must authenticate the actor, apply
// audience filters in SQL before ranking/counting, and supply complete snapshots.
// This module cannot establish database authorization or snapshot completeness.
const SOURCES = new Set(['messages', 'work_items', 'decisions', 'documents']);
const MAX_CANDIDATES = 1000;
const HEADER_BYTES = 8192;
const DETAIL_BYTES = 12288;
const EXCERPT_BYTES = 512;
const MAX_DETAIL_BYTES = 2 * 1024 * 1024;
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const digest = (s) => createHash('sha256').update(s).digest('hex');
const serialize = (v) => JSON.stringify(v);

function text(value, label, max) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\0') ||
    bytes(value) > max ||
    Buffer.from(value, 'utf8').toString('utf8') !== value
  ) {
    throw new TypeError(label + ' must be valid nonempty UTF-8 within its byte limit');
  }
  return value;
}

function identity(row) {
  if (!row || !SOURCES.has(row.source)) throw new TypeError('Invalid source');
  const id = text(row.id, 'primary id', 128);
  if (!/^[a-zA-Z0-9_.:-]+$/u.test(id)) throw new TypeError('Invalid primary id');
  return { source: row.source, id };
}

function truncate(value, limit) {
  let result = '';
  for (const point of value) {
    if (bytes(result) + bytes(point) > limit) break;
    result += point;
  }
  return result;
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function createKingRetrievalR1({ cursorKey, authorize }) {
  if (!Buffer.isBuffer(cursorKey) || cursorKey.length < 32) throw new TypeError('A private cursor key is required');
  if (typeof authorize !== 'function') throw new TypeError('A trusted authorization predicate is required');
  const key = Buffer.from(cursorKey);
  const mac = (payload) => createHmac('sha256', key).update(payload).digest();
  function seal(payload) {
    const encoded = Buffer.from(serialize(payload)).toString('base64url');
    return encoded + '.' + mac(encoded).toString('base64url');
  }
  function unseal(cursor, binding, revision) {
    if (cursor === null) return 0;
    text(cursor, 'cursor', 1024);
    const parts = cursor.split('.');
    if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_-]+$/u.test(part))) throw new Error('Invalid cursor');
    const signature = Buffer.from(parts[1], 'base64url');
    if (
      signature.toString('base64url') !== parts[1] ||
      Buffer.from(parts[0], 'base64url').toString('base64url') !== parts[0]
    )
      throw new Error('Invalid cursor');
    const expected = mac(parts[0]);
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected))
      throw new Error('Invalid cursor');
    let payload;
    try {
      payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    } catch {
      throw new Error('Invalid cursor');
    }
    if (
      !Array.isArray(payload) ||
      payload.length !== 4 ||
      payload[0] !== 1 ||
      payload[1] !== binding ||
      payload[2] !== revision ||
      !Number.isSafeInteger(payload[3]) ||
      payload[3] < 0
    )
      throw new Error('Stale or mismatched cursor');
    return payload[3];
  }
  function scopeBinding(scope, operation, input) {
    // scope is an opaque key supplied by the authenticated adapter, never a user filter.
    return digest(serialize([text(scope, 'trusted scope', 512), operation, input]));
  }

  return Object.freeze({
    search({ scope, query, candidates, complete, limit = 10, cursor = null }) {
      text(query, 'query', 256);
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new RangeError('limit must be 1..20');
      if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES)
        throw new RangeError('Invalid candidate set');
      if (typeof complete !== 'boolean') throw new TypeError('Explicit coverage is required');
      const binding = scopeBinding(scope, 'search', query);
      const unique = new Map();
      for (const row of candidates) {
        // Check before reading or validating any metadata from excluded records.
        if (authorize(scope, row) !== true) continue;
        const id = identity(row);
        const revision = text(row.revision, 'revision', 256);
        const title = row.title === '' ? '' : text(row.title, 'title', 4096);
        if (
          typeof row.excerpt !== 'string' ||
          bytes(row.excerpt) > 4096 ||
          Buffer.from(row.excerpt).toString() !== row.excerpt ||
          row.excerpt.includes('\0')
        )
          throw new TypeError('Invalid excerpt');
        if (typeof row.exact !== 'boolean' || !Number.isFinite(row.rank)) throw new TypeError('Invalid rank');
        if (!['current', 'archive', 'unknown'].includes(row.status)) throw new TypeError('Invalid source status');
        const normalized = {
          ...id,
          revision,
          title,
          excerpt: row.excerpt,
          exact: row.exact,
          rank: row.rank,
          status: row.status,
          metadata: row.metadata ?? null,
          titleTruncated: row.titleTruncated === true,
          excerptTruncated: row.excerptTruncated === true,
        };
        const key = serialize([id.source, id.id]);
        const old = unique.get(key);
        if (
          old &&
          (old.revision !== revision ||
            old.title !== title ||
            old.excerpt !== row.excerpt ||
            old.status !== row.status ||
            JSON.stringify(old.metadata) !== JSON.stringify(normalized.metadata) ||
            old.titleTruncated !== normalized.titleTruncated ||
            old.excerptTruncated !== normalized.excerptTruncated)
        ) {
          throw new Error('Conflicting versions of one source record');
        }
        if (!old || (normalized.exact && !old.exact) || (normalized.exact === old.exact && normalized.rank > old.rank))
          unique.set(key, normalized);
      }
      const rows = [...unique.values()].sort(
        (a, b) =>
          Number(b.exact) - Number(a.exact) || b.rank - a.rank || compare(a.source, b.source) || compare(a.id, b.id)
      );
      const snapshot = digest(serialize([complete, rows]));
      const offset = unseal(cursor, binding, snapshot);
      if (offset > rows.length) throw new Error('Invalid cursor offset');
      const output = {
        version: 1,
        complete,
        observedCount: rows.length,
        rows: [],
        next: null,
      };
      for (let i = offset; i < rows.length && output.rows.length < limit; i++) {
        const row = rows[i];
        const header = {
          source: row.source,
          id: row.id,
          revision: row.revision,
          title: Array.from(row.title).slice(0, 180).join(''),
          excerpt: truncate(row.excerpt, EXCERPT_BYTES),
          exact: row.exact,
          status: row.status,
          metadata: row.metadata ?? null,
        };
        header.titleTruncated = row.titleTruncated || header.title !== row.title;
        header.excerptTruncated = row.excerptTruncated || header.excerpt !== row.excerpt;
        output.rows.push(header);
        output.next = i + 1 < rows.length ? seal([1, binding, snapshot, i + 1]) : null;
        if (bytes(serialize(output)) > HEADER_BYTES - 64) {
          output.rows.pop();
          if (!output.rows.length) throw new Error('Header exceeds envelope');
          output.next = seal([1, binding, snapshot, i]);
          break;
        }
      }
      return output;
    },

    detail({ scope, record, cursor = null }) {
      // The adapter supplies the actual record and its audience metadata.
      if (authorize(scope, record) !== true) throw new Error('Record unavailable');
      const key = identity(record);
      const { source, id, revision, content } = record;
      text(revision, 'revision', 256);
      if (
        typeof content !== 'string' ||
        bytes(content) > MAX_DETAIL_BYTES ||
        content.includes('\0') ||
        Buffer.from(content).toString() !== content
      )
        throw new TypeError('Invalid detail content');
      const binding = scopeBinding(scope, 'detail', [source, id, revision]);
      const snapshot = digest(content);
      const offset = unseal(cursor, binding, snapshot);
      if (offset > content.length || (offset > 0 && /[\uDC00-\uDFFF]/u.test(content[offset] ?? ''))) {
        throw new Error('Invalid cursor offset');
      }
      const result = { version: 1, ...key, revision, digest: snapshot, offset, text: '', next: null };
      // Bound the *serialized* envelope, including escaping and continuation token.
      let segment = content.slice(offset, offset + DETAIL_BYTES);
      if (/[\uD800-\uDBFF]$/u.test(segment)) segment = segment.slice(0, -1);
      const points = Array.from(segment);
      let low = 0;
      let high = points.length;
      let best = result;
      let end = offset;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const part = points.slice(0, middle).join('');
        const nextEnd = offset + part.length;
        const candidate = {
          ...result,
          text: part,
          next: nextEnd < content.length ? seal([1, binding, snapshot, nextEnd]) : null,
        };
        if (bytes(serialize(candidate)) <= DETAIL_BYTES) {
          best = candidate;
          end = nextEnd;
          low = middle + 1;
        } else high = middle - 1;
      }
      if (end === offset && end < content.length) throw new Error('Detail envelope cannot make progress');
      result.text = best.text;
      result.next = best.next;
      return result;
    },
  });
}
