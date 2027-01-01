import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { KING_SOURCES, KING_R1_SEARCH_SQL, KING_R1_DETAIL_SQL } from './king-retrieval-queries.mjs';
import { createKingRetrievalR1 } from './king-retrieval-r1.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODE = /^(PEMSG|PEWORK|PEDEC)-[1-9][0-9]*$/u;
const MAX_ID = 9223372036854775807n;
const hash = (s) => createHash('sha256').update(s).digest('hex');
const validId = (id) => typeof id === 'string' && /^[1-9][0-9]{0,18}$/u.test(id) && BigInt(id) <= MAX_ID;
function validText(s, max) {
  return (
    typeof s === 'string' &&
    s.length > 0 &&
    !s.includes('\0') &&
    Buffer.byteLength(s) <= max &&
    Buffer.from(s).toString() === s
  );
}
function scopePolicy(value, actor) {
  if (
    !value ||
    value.actorId !== actor ||
    !validText(value.revision, 256) ||
    typeof value.complete !== 'boolean' ||
    !value.allowed
  ) {
    throw new Error('Authorized scope unavailable');
  }
  const allowed = {};
  const statuses = {};
  for (const source of KING_SOURCES) {
    const entries = value.allowed[source] ?? [];
    if (!Array.isArray(entries) || entries.length > 1000) throw new Error('Invalid scope policy');
    const map = new Map();
    for (const entry of entries) {
      if (
        !entry ||
        !validId(entry.id) ||
        !['current', 'archive', 'unknown'].includes(entry.status) ||
        map.has(entry.id)
      ) {
        throw new Error('Invalid scope policy');
      }
      map.set(entry.id, entry.status);
    }
    allowed[source] = [...map.keys()].sort();
    statuses[source] = map;
  }
  if (KING_SOURCES.reduce((n, source) => n + allowed[source].length, 0) > 1000)
    throw new Error('Scope policy exceeds retrieval bound');
  const binding = hash(
    JSON.stringify([
      actor,
      value.revision,
      value.complete,
      KING_SOURCES.map((s) => allowed[s].map((id) => [id, statuses[s].get(id)])),
    ])
  );
  return { allowed, statuses, binding, complete: value.complete };
}
function exactInput(exact) {
  if (exact == null) return [null, null, null, null];
  if (!KING_SOURCES.includes(exact.source)) throw new TypeError('Invalid exact source');
  if (exact.kind === 'id' && validId(exact.value)) return [exact.source, 'id', null, exact.value];
  const prefix = { messages: 'PEMSG', work_items: 'PEWORK', decisions: 'PEDEC' }[exact.source];
  if (
    exact.kind === 'code' &&
    typeof exact.value === 'string' &&
    (CODE.test(exact.value) || (exact.source === 'work_items' && exact.value === 'PEWORK-R7')) &&
    exact.value.startsWith(prefix + '-') &&
    exact.value.length <= 64 &&
    prefix
  ) {
    return [exact.source, 'code', exact.value, null];
  }
  throw new TypeError('Invalid exact identifier');
}

/**
 * The caller supplies an approved runtime and its actor-bound, read-only transport.
 * The transport must enforce a transaction-local statement timeout and bind all
 * parameters. The scope resolver must derive the complete authorized ID policy
 * from trusted runtime policy, never from a user request. No live transport is
 * installed by this module.
 */
export function createKingRetrievalClient({ runtime, transport, cursorKey }) {
  if (
    typeof runtime?.getAuthenticatedIdentity !== 'function' ||
    typeof runtime?.getAuthorizedRetrievalScope !== 'function' ||
    typeof transport?.withReadTransaction !== 'function'
  )
    throw new TypeError('Trusted runtime and transport required');
  if (!Buffer.isBuffer(cursorKey) || cursorKey.length < 32) throw new TypeError('Private cursor key required');
  const key = Buffer.from(cursorKey);
  const mac = (payload) => createHmac('sha256', key).update(payload).digest();
  function seal(payload) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return encoded + '.' + mac(encoded).toString('base64url');
  }
  function open(token, binding) {
    if (token === null) return { offset: 0, revision: null };
    if (typeof token !== 'string' || token.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token))
      throw new Error('Invalid detail cursor');
    const [payload, signature] = token.split('.');
    const sig = Buffer.from(signature, 'base64url');
    const expected = mac(payload);
    if (
      sig.toString('base64url') !== signature ||
      Buffer.from(payload, 'base64url').toString('base64url') !== payload ||
      sig.length !== expected.length ||
      !timingSafeEqual(sig, expected)
    )
      throw new Error('Invalid detail cursor');
    let value;
    try {
      value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    } catch {
      throw new Error('Invalid detail cursor');
    }
    if (
      !Array.isArray(value) ||
      value.length !== 4 ||
      value[0] !== 1 ||
      value[1] !== binding ||
      !/^[a-f0-9]{64}$/u.test(value[2]) ||
      !Number.isSafeInteger(value[3]) ||
      value[3] < 0 ||
      value[3] > 2147483646
    )
      throw new Error('Stale or mismatched detail cursor');
    return { revision: value[2], offset: value[3] };
  }
  const retrieval = createKingRetrievalR1({ cursorKey, authorize: (scope, row) => row?.scopeBinding === scope });
  async function context() {
    const identity = await runtime.getAuthenticatedIdentity();
    if (typeof identity?.agentId !== 'string' || !UUID.test(identity.agentId))
      throw new Error('Authenticated actor unavailable');
    const actor = identity.agentId.toLowerCase();
    const policy = scopePolicy(await runtime.getAuthorizedRetrievalScope(), actor);
    return { actor, ...policy };
  }
  async function transaction(ctx, fn) {
    return transport.withReadTransaction(
      { actorId: ctx.actor, scopeBinding: ctx.binding, statementTimeoutMs: 2000 },
      fn
    );
  }
  return Object.freeze({
    async search({ query, exact = null, limit = 10, cursor = null }) {
      if (!(validText(query, 256) || (query === '' && exact !== null))) throw new TypeError('Invalid query');
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new RangeError('Invalid limit');
      const [source, kind, code, id] = exactInput(exact);
      const ctx = await context();
      // Bind the cursor to every search filter, including exact lookup.
      const searchBinding = [ctx.binding, query, source, kind, code, id];
      return transaction(ctx, async (db) => {
        const { rows } = await db.query(KING_R1_SEARCH_SQL, [
          ctx.actor,
          ...KING_SOURCES.map((s) => ctx.allowed[s]),
          query,
          source,
          kind,
          code,
          id,
        ]);
        if (!Array.isArray(rows) || rows.length > 1000) throw new Error('Invalid search response');
        const total = rows.length ? Number(rows[0].total) : 0;
        if (!Number.isSafeInteger(total) || total < rows.length) throw new Error('Invalid search count');
        const scope = hash(JSON.stringify([...searchBinding, total]));
        const candidates = rows.map((row) => {
          const status = ctx.statuses[row.source]?.get(row.id);
          if (!status || Number(row.total) !== total) throw new Error('Invalid scoped search response');
          return {
            source: row.source,
            id: row.id,
            revision: row.revision,
            title: row.title,
            metadata: {
              code: row.code,
              state: row.state,
              owner: row.owner,
              attempt: row.attempt,
              lane: typeof row.lane === 'string' ? Array.from(row.lane).slice(0, 180).join('') : null,
            },
            titleTruncated: row.title_truncated,
            excerpt: row.excerpt,
            excerptTruncated: row.excerpt_truncated,
            exact: row.exact,
            rank: Number(row.rank),
            status,
            scopeBinding: scope,
          };
        });
        // SQL returns at most 1000 ranked hits. Coverage is explicit when capped.
        const page = retrieval.search({
          scope,
          query: query || ' ',
          candidates,
          complete: ctx.complete && total === rows.length,
          limit,
          cursor,
        });
        const result = { ...page, observedCount: total };
        if (Buffer.byteLength(JSON.stringify(result)) > 8192) throw new Error('Header envelope exceeds limit');
        return result;
      });
    },
    async detail({ source, id, cursor = null }) {
      if (!KING_SOURCES.includes(source) || !validId(id)) throw new TypeError('Invalid detail identifier');
      const ctx = await context();
      if (!ctx.statuses[source].has(id)) throw new Error('Record unavailable');
      const binding = hash(JSON.stringify([ctx.binding, source, id, 'detail-v1']));
      const previous = open(cursor, binding);
      return transaction(ctx, async (db) => {
        const { rows } = await db.query(KING_R1_DETAIL_SQL[source], [
          ctx.actor,
          id,
          ctx.allowed[source],
          previous.offset,
        ]);
        if (rows.length !== 1) throw new Error('Record unavailable');
        const { text, length, revision } = rows[0];
        const count = Array.from(text ?? '').length;
        if (
          typeof text !== 'string' ||
          !Number.isSafeInteger(length) ||
          length < previous.offset + count ||
          !/^[a-f0-9]{64}$/u.test(revision) ||
          (previous.revision && previous.revision !== revision) ||
          (count === 0 && previous.offset < length)
        )
          throw new Error('Stale or invalid detail');
        const end = previous.offset + count;
        const page = {
          version: 1,
          source,
          id,
          revision,
          digest: revision,
          offset: previous.offset,
          text,
          next: end < length ? seal([1, binding, revision, end]) : null,
        };
        if (Buffer.byteLength(JSON.stringify(page)) > 12288) throw new Error('Detail envelope exceeds limit');
        return page;
      });
    },
  });
}

// Never expose database errors or record text in a model-facing error envelope.
export function kingRetrievalError() {
  return { version: 1, ok: false, error: 'retrieval_unavailable', complete: false };
}

export async function readKingRetrieval(client, operation, input) {
  try {
    if (operation !== 'search' && operation !== 'detail') return kingRetrievalError();
    return await client[operation](input);
  } catch {
    return kingRetrievalError();
  }
}
