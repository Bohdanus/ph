import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { createKingRetrievalClient, readKingRetrieval } from '../lib/king-retrieval-client.mjs';
import { KING_R1_INTENTS, scoreKingRetrieval } from '../lib/king-retrieval-evaluation.mjs';
import { createKingReadTransport } from '../lib/king-retrieval-transport.mjs';
import { KING_R1_SEARCH_SQL, KING_R1_DETAIL_SQL } from '../lib/king-retrieval-queries.mjs';

const actor = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const tables = {
  messages:
    'id bigint, code text, from_agent_id uuid, to_kind text, to_agent_id uuid, to_pool text, kind text, subject text, body text, source text, legacy_notion_id text, legacy_url text, reply_to_code text, work_item_code text, pickup text, created_at timestamptz',
  work_items:
    'id bigint, code text, title text, body text, state text, owner_agent_id uuid, claimed_until timestamptz, created_by uuid, source text, legacy_notion_id text, legacy_url text, created_at timestamptz, updated_at timestamptz, lane text, attempt integer, dependencies text[], evidence text, last_owner_response timestamptz, status_requested_at timestamptz',
  decisions:
    'id bigint, code text, title text, body text, state text, authority text, approved_at timestamptz, superseded_by bigint, proposed_by uuid, created_at timestamptz, updated_at timestamptz, source_message_code text, legacy_notion_id text, legacy_url text, evidence text',
  documents:
    'id bigint, title text, kind text, body text, legacy_notion_id text, legacy_url text, created_at timestamptz, updated_at timestamptz',
};
let db;
let policy;
let client;
let queries = [];
beforeAll(async () => {
  db = new PGlite();
  for (const [table, columns] of Object.entries(tables)) {
    const title = table === 'messages' ? 'subject' : 'title';
    await db.exec(`CREATE TABLE public.${table} (${columns},
      search tsvector GENERATED ALWAYS AS
        (setweight(to_tsvector('simple',coalesce(${title},'')), 'A') ||
         setweight(to_tsvector('simple',coalesce(body,'')), 'B')) STORED);
      CREATE INDEX ON public.${table} USING gin(search);`);
  }
  await db.exec(`
    INSERT INTO documents(id,title,body) VALUES
      (1,'needle archive','needle'), (2,'needle archive','needle'), (3,'needle archive','needle');
    INSERT INTO work_items(id,code,title,body,state,attempt,dependencies)
      VALUES (1,'PEWORK-1','needle','scope gates acceptance','Proposed',0,ARRAY['PEWORK-9']);
    INSERT INTO decisions(id,code,title,body) VALUES (1,'PEDEC-1','needle','decision');
    INSERT INTO messages(id,code,from_agent_id,to_kind,to_agent_id,subject,body) VALUES
      (1,'PEMSG-1','${other}','agent','${actor}','needle','direct'),
      (2,'PEMSG-2','${actor}','broadcast',NULL,'needle','self'),
      (3,'PEMSG-3','${actor}','agent','${other}','needle','other'),
      (4,'PEMSG-4','${other}','broadcast',NULL,'needle','broadcast');
  `);
  policy = {
    actorId: actor,
    complete: true,
    revision: 'policy-1',
    allowed: {
      messages: ['1', '2', '3', '4'].map((id) => ({ id, status: 'current' })),
      work_items: [{ id: '1', status: 'current' }],
      decisions: [{ id: '1', status: 'unknown' }],
      documents: [
        { id: '1', status: 'archive' },
        { id: '2', status: 'current' },
      ],
    },
  };
  const transport = createKingReadTransport({
    pool: {
      connect: async () => ({
        query: async (sql, args) => {
          queries.push(sql);
          return db.query(sql, args);
        },
        release() {},
      }),
    },
    verifySession: async (_db, id) => id === actor,
  });
  client = createKingRetrievalClient({
    runtime: {
      getAuthenticatedIdentity: async () => ({ agentId: actor }),
      getAuthorizedRetrievalScope: async () => policy,
    },
    transport,
    cursorKey: Buffer.alloc(32, 7),
  });
}, 30000);
afterAll(async () => {
  if (db) await db.close();
});

describe('scoped PostgreSQL retrieval', () => {
  it('filters audience before counts, preserves exact archive IDs and deduplicates lexical hits', async () => {
    const result = await client.search({ query: 'needle', exact: { source: 'documents', kind: 'id', value: '1' } });
    expect(result.observedCount).toBe(6);
    expect(result.complete).toBe(true);
    expect(result.rows[0]).toMatchObject({ source: 'documents', id: '1', exact: true, status: 'archive' });
    expect(
      result.rows
        .filter((r) => r.source === 'documents')
        .map((r) => r.id)
        .sort()
    ).toEqual(['1', '2']);
    expect(
      result.rows
        .filter((r) => r.source === 'messages')
        .map((r) => r.id)
        .sort()
    ).toEqual(['1', '4']);
    expect(result.rows.find((r) => r.source === 'work_items').metadata).toMatchObject({
      code: 'PEWORK-1',
      state: 'Proposed',
      attempt: 0,
    });
    expect(result.rows.find((r) => r.source === 'messages' && r.id === '1').metadata.code).toBe('PEMSG-1');
    expect(result.rows.some((r) => r.id === '3' && r.source === 'documents')).toBe(false);
    expect(queries).toContain(KING_R1_SEARCH_SQL);
  });
  it('paginates stable ties and rejects changed policy, query and data', async () => {
    const first = await client.search({ query: 'needle', limit: 1 });
    const second = await client.search({ query: 'needle', limit: 1, cursor: first.next });
    expect(second.rows[0]).not.toEqual(first.rows[0]);
    await expect(client.search({ query: 'other', cursor: first.next })).rejects.toThrow();
    policy.revision = 'policy-2';
    await expect(client.search({ query: 'needle', cursor: first.next })).rejects.toThrow();
    policy.revision = 'policy-1';
    await db.exec("UPDATE documents SET body='needle changed' WHERE id=2");
    await expect(client.search({ query: 'needle', cursor: first.next })).rejects.toThrow();
  });
  it('reconstructs authoritative detail, rejects stale pages and rechecks access', async () => {
    const body = '😀"\\\n'.repeat(2200);
    await db.query('UPDATE work_items SET body=$1 WHERE id=1', [body]);
    const pages = [];
    let cursor = null;
    do {
      const page = await client.detail({ source: 'work_items', id: '1', cursor });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(12288);
      pages.push(page.text);
      cursor = page.next;
    } while (cursor);
    const record = JSON.parse(pages.join(''));
    expect(record.body).toBe(body);
    expect(record.dependencies).toEqual(['PEWORK-9']);
    expect(queries).toContain(KING_R1_DETAIL_SQL.work_items);
    const first = await client.detail({ source: 'work_items', id: '1' });
    await db.exec("UPDATE work_items SET evidence='changed' WHERE id=1");
    await expect(client.detail({ source: 'work_items', id: '1', cursor: first.next })).rejects.toThrow();
    await expect(client.detail({ source: 'documents', id: '3' })).rejects.toThrow('unavailable');
    const saved = policy.allowed.work_items;
    policy.allowed.work_items = [];
    await expect(client.detail({ source: 'work_items', id: '1', cursor: first.next })).rejects.toThrow();
    policy.allowed.work_items = saved;
  });
  it('supports exact codes, empty results and safe error envelopes', async () => {
    const result = await client.search({ query: '', exact: { source: 'work_items', kind: 'code', value: 'PEWORK-1' } });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ source: 'work_items', id: '1', exact: true });
    const error = await readKingRetrieval(client, 'search', { query: '😀'.repeat(65) });
    expect(error).toEqual({ version: 1, ok: false, error: 'retrieval_unavailable', complete: false });
    expect(Buffer.byteLength(JSON.stringify(error))).toBeLessThan(8192);
    expect((await client.search({ query: 'no-such-result' })).rows).toEqual([]);
  });
  it('enforces a verified session and rolls back on failure', async () => {
    const calls = [];
    const transport = createKingReadTransport({
      pool: {
        connect: async () => ({
          query: async (sql) => {
            calls.push(sql);
          },
          release: () => calls.push('release'),
        }),
      },
      verifySession: async () => false,
    });
    await expect(
      transport.withReadTransaction({ actorId: other, statementTimeoutMs: 2000 }, () => {})
    ).rejects.toThrow();
    expect(calls[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    expect(calls.slice(-2)).toEqual(['ROLLBACK', 'release']);
  });
  it('measures all frozen intents against the same authorized full-record rows', async () => {
    await db.exec(`
      UPDATE documents SET title = CASE id WHEN 1 THEN 'archive snapshot' WHEN 2 THEN 'crop frame' ELSE 'export tool' END;
      UPDATE work_items SET title='crop history tool', evidence=repeat('e',12000), body='scope gates acceptance';
      UPDATE decisions SET title='history recovery';
      UPDATE messages SET subject=CASE id WHEN 1 THEN 'direct alert' WHEN 4 THEN 'oldalert' ELSE 'excluded' END;
      INSERT INTO documents(id,title,body) VALUES (4,'excluded exact','private');
      UPDATE documents SET body=repeat('padding ',1800);
      UPDATE decisions SET body=repeat('padding ',1800);
      UPDATE messages SET body=repeat('padding ',1800);
    `);
    policy.allowed.documents.push({ id: '3', status: 'current' });
    let rawBytes = 0;
    let compactBytes = 0;
    let misses = [];
    const metrics = [];
    for (const intent of KING_R1_INTENTS) {
      let cursor = null;
      const returned = [];
      const pages = [];
      let complete = true;
      let intentBytes = 0;
      do {
        const page = await client.search({ query: intent.query, exact: intent.exact ?? null, cursor });
        complete &&= page.complete;
        intentBytes += Buffer.byteLength(JSON.stringify(page));
        returned.push(...page.rows.map((r) => r.source + ':' + r.id));
        pages.push(...page.rows);
        cursor = page.next;
      } while (cursor);
      // The baseline contains the complete authorized records for exactly the
      // same IDs, including all scope, evidence, dependency and gate fields.
      const full = [];
      for (const { source, id } of pages) {
        let detailCursor = null;
        let content = '';
        do {
          const page = await client.detail({ source, id, cursor: detailCursor });
          content += page.text;
          detailCursor = page.next;
        } while (detailCursor);
        full.push(JSON.parse(content));
      }
      const baseline = Buffer.byteLength(JSON.stringify(full));
      rawBytes += baseline;
      compactBytes += intentBytes;
      const score = scoreKingRetrieval({
        expected: intent.relevant,
        critical: intent.critical,
        returned,
        complete,
        rawBytes: baseline,
        compactBytes: intentBytes,
      });
      metrics.push({ name: intent.name, ...score });
      misses.push(...score.criticalMisses);
      expect(complete).toBe(true);
      expect(returned).not.toContain('documents:4');
    }
    console.info(
      'King R1 synthetic evaluation',
      JSON.stringify({
        rawBytes,
        compactBytes,
        reduction: 1 - compactBytes / rawBytes,
        metrics,
        paidActiveMinutes: null,
        actualTokens: null,
      })
    );
    expect(misses).toEqual([]);
    expect(metrics.filter((m) => m.recall !== null).every((m) => m.recall === 1)).toBe(true);
    expect(metrics.filter((m) => m.precision !== null).every((m) => m.precision === 1)).toBe(true);
    expect(1 - compactBytes / rawBytes).toBeGreaterThanOrEqual(0.9);
  });
});

describe('retrieval protections', () => {
  const body = 'guard '.repeat(1000);
  const entries = (...ids) => ids.map((id) => ({ id, status: 'current' }));
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const realPool = { connect: async () => ({ query: (sql, args) => db.query(sql, args), release() {} }) };
  let identity;
  let guardPolicy;
  let sessions;
  let guarded;

  const clientWith = (transport) =>
    createKingRetrievalClient({
      runtime: {
        getAuthenticatedIdentity: async () => ({ agentId: identity }),
        getAuthorizedRetrievalScope: async () => guardPolicy,
      },
      transport,
      cursorKey: Buffer.alloc(32, 9),
    });
  // Stands in for a transport or database that answers outside the fixed query bounds.
  const answering = (row) =>
    clientWith({ withReadTransaction: async (_o, read) => read({ query: async () => ({ rows: [row] }) }) });

  beforeAll(async () => {
    await db.query("INSERT INTO documents(id,title,body) VALUES (50,'guard',$1), (51,'guard',$1)", [body]);
    await db.exec(`INSERT INTO messages(id,code,from_agent_id,to_kind,to_agent_id,subject,body) VALUES
      (61,'PEMSG-61','${actor}','agent','${other}','guard','to another agent'),
      (62,'PEMSG-62','${actor}','broadcast',NULL,'guard','own broadcast'),
      (63,'PEMSG-63','${other}','agent','${actor}','guard','to the actor');`);
  });
  beforeEach(() => {
    identity = actor;
    guardPolicy = {
      actorId: actor,
      complete: true,
      revision: 'guard-1',
      allowed: { messages: entries('61', '62', '63'), documents: entries('50', '51') },
    };
    sessions = [];
    guarded = clientWith(
      createKingReadTransport({
        pool: realPool,
        verifySession: async (session, id, scopeBinding) => {
          const { rows } = await session.query("SELECT current_setting('statement_timeout') AS timeout");
          sessions.push({ id, scopeBinding, timeout: rows[0].timeout });
          return id === identity;
        },
      })
    );
  });

  it('applies the message audience to detail even for allowlisted IDs', async () => {
    await expect(guarded.detail({ source: 'messages', id: '63' })).resolves.toMatchObject({ id: '63' });
    for (const id of ['61', '62']) {
      await expect(guarded.detail({ source: 'messages', id })).rejects.toThrow('Record unavailable');
    }
  });

  it('rejects a detail cursor with a forged offset', async () => {
    const first = await guarded.detail({ source: 'documents', id: '50' });
    const [payload, signature] = first.next.split('.');
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    value[3] = 1;
    const forged = Buffer.from(JSON.stringify(value)).toString('base64url') + '.' + signature;
    await expect(guarded.detail({ source: 'documents', id: '50', cursor: forged })).rejects.toThrow(
      'Invalid detail cursor'
    );
  });

  it('binds a detail cursor to its record and policy', async () => {
    const { next: cursor } = await guarded.detail({ source: 'documents', id: '50' });
    await expect(guarded.detail({ source: 'documents', id: '50', cursor })).resolves.toMatchObject({ offset: 1800 });
    await expect(guarded.detail({ source: 'documents', id: '51', cursor })).rejects.toThrow(
      'Stale or mismatched detail cursor'
    );
    guardPolicy.revision = 'guard-2';
    await expect(guarded.detail({ source: 'documents', id: '50', cursor })).rejects.toThrow(
      'Stale or mismatched detail cursor'
    );
  });

  it('refuses a policy issued for another actor before reading', async () => {
    guardPolicy.actorId = other;
    await expect(guarded.search({ query: 'guard' })).rejects.toThrow('Authorized scope unavailable');
    await expect(guarded.detail({ source: 'documents', id: '50' })).rejects.toThrow('Authorized scope unavailable');
    expect(sessions).toEqual([]);
  });

  it('binds a detail cursor to the actor under an otherwise identical policy', async () => {
    const { next: cursor } = await guarded.detail({ source: 'documents', id: '50' });
    identity = other;
    guardPolicy.actorId = other;
    await expect(guarded.detail({ source: 'documents', id: '50' })).resolves.toMatchObject({ id: '50' });
    await expect(guarded.detail({ source: 'documents', id: '50', cursor })).rejects.toThrow(
      'Stale or mismatched detail cursor'
    );
  });

  it('hands the verifier the policy binding inside a two-second transaction', async () => {
    await guarded.search({ query: 'guard' });
    await guarded.detail({ source: 'documents', id: '50' });
    guardPolicy.revision = 'guard-2';
    await guarded.detail({ source: 'documents', id: '50' });
    const [first, second, changed] = sessions;
    expect(first).toEqual({ id: actor, scopeBinding: expect.stringMatching(/^[a-f0-9]{64}$/u), timeout: '2s' });
    expect(second).toEqual(first);
    expect(changed.scopeBinding).toMatch(/^[a-f0-9]{64}$/u);
    expect(changed.scopeBinding).not.toBe(first.scopeBinding);
  });

  it('accepts only a literal true from the session verifier', async () => {
    for (const verdict of [undefined, null, false, 0, 1, 'true', {}]) {
      let reads = 0;
      const transport = createKingReadTransport({
        pool: { connect: async () => ({ query: async () => {}, release() {} }) },
        verifySession: async () => verdict,
      });
      await expect(
        transport.withReadTransaction({ actorId: actor, statementTimeoutMs: 2000 }, () => reads++)
      ).rejects.toThrow('Authenticated session unavailable');
      expect(reads).toBe(0);
    }
  });

  it('reports incomplete coverage for unknown policy coverage or a capped result', async () => {
    guardPolicy.complete = false;
    expect((await guarded.search({ query: 'guard' })).complete).toBe(false);
    guardPolicy.complete = true;
    const row = {
      source: 'documents',
      id: '50',
      total: '2',
      revision: 'r',
      title: 't',
      excerpt: '',
      exact: false,
      rank: 0,
    };
    const capped = await answering(row).search({ query: 'guard' });
    expect(capped).toMatchObject({ observedCount: 2, complete: false });
  });

  it('refuses a detail page larger than the envelope', async () => {
    const row = { text: 'a'.repeat(13000), length: 13000, revision: 'a'.repeat(64) };
    await expect(answering(row).detail({ source: 'documents', id: '50' })).rejects.toThrow(
      'Detail envelope exceeds limit'
    );
  });

  it('returns the digest of the reassembled record on every page', async () => {
    const pages = [];
    let cursor = null;
    do {
      const page = await guarded.detail({ source: 'documents', id: '50', cursor });
      pages.push(page);
      cursor = page.next;
    } while (cursor);
    expect(pages.length).toBeGreaterThan(1);
    const expected = sha256(pages.map((page) => page.text).join(''));
    for (const page of pages) expect(page).toMatchObject({ digest: expected, revision: expected });
  });
});
