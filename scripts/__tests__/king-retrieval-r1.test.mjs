import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createKingRetrievalR1 } from '../lib/king-retrieval-r1.mjs';

const key = Buffer.alloc(32, 7);
const client = () =>
  createKingRetrievalR1({
    cursorKey: key,
    authorize: (scope, row) => row?.audience === scope,
  });
const row = (id, overrides = {}) => ({
  source: 'documents',
  id: String(id),
  revision: 'r1',
  title: 'Title',
  excerpt: 'Text',
  rank: 1,
  exact: false,
  status: 'current',
  audience: 'actor-a',
  ...overrides,
});
const search = (c, candidates, overrides = {}) =>
  c.search({
    scope: 'actor-a',
    query: 'example',
    candidates,
    complete: true,
    ...overrides,
  });
const size = (v) => Buffer.byteLength(JSON.stringify(v));

describe('offline King R1 retrieval', () => {
  it('filters before ranking or exposing metadata and deduplicates exact and lexical hits', () => {
    const c = client();
    const result = search(c, [row(1), row(1, { exact: true }), row(2, { audience: 'actor-b', exact: true }), row(3)]);
    expect(result.rows.map((r) => r.id)).toEqual(['1', '3']);
    expect(result.observedCount).toBe(2);
    expect(result.rows[0].exact).toBe(true);
    expect(search(c, [row(1), row(1, { source: 'work_items' })]).observedCount).toBe(2);
  });

  it('rejects conflicting versions and explicitly reports incomplete coverage', () => {
    const c = client();
    expect(() => search(c, [row(1), row(1, { revision: 'r2' })])).toThrow('Conflicting');
    expect(search(c, [], { complete: false }).complete).toBe(false);
  });

  it('paginates stably and rejects changed snapshots, scopes, queries and forged cursors', () => {
    const c = client();
    const candidates = [row(3), row(1), row(2)];
    const first = search(c, candidates, { limit: 1 });
    expect(first.rows[0].id).toBe('1');
    expect(search(c, [...candidates].reverse(), { limit: 1, cursor: first.next }).rows[0].id).toBe('2');
    for (const change of [{ scope: 'actor-b' }, { query: 'other' }, { cursor: first.next + 'x' }]) {
      expect(() => search(c, candidates, { cursor: first.next, ...change })).toThrow();
    }
    expect(() => search(c, [...candidates, row(4)], { cursor: first.next })).toThrow();
  });

  it('bounds actual escaped UTF-8 envelopes and reconstructs complete detail without splitting Unicode', () => {
    const c = client();
    const content = '😀"\\\n'.repeat(3000);
    const record = { ...row(1), content };
    const pieces = [];
    let cursor = null;
    do {
      const page = c.detail({ scope: 'actor-a', record, cursor });
      expect(size(page)).toBeLessThanOrEqual(12288);
      pieces.push(page.text);
      cursor = page.next;
    } while (cursor);
    expect(pieces.join('')).toBe(content);
    const headers = search(
      c,
      Array.from({ length: 20 }, (_, i) => row(i + 1, { title: '"'.repeat(1000), excerpt: '😀'.repeat(500) }))
    );
    expect(size(headers)).toBeLessThanOrEqual(8192);
    expect(headers.next).toBeTruthy();
    expect(headers.rows[0].excerptTruncated).toBe(true);
  });

  it('cuts excerpts at 512 bytes and digests the whole detail content', () => {
    const c = client();
    const [header] = search(c, [row(1, { excerpt: '😀'.repeat(500) })]).rows;
    expect(header.excerpt).toBe('😀'.repeat(128));
    expect(header.excerptTruncated).toBe(true);
    const content = 'a'.repeat(20000);
    const page = c.detail({ scope: 'actor-a', record: { ...row(1), content } });
    expect(page.digest).toBe(createHash('sha256').update(content).digest('hex'));
  });

  it('rejects stale detail revisions and unauthorized records', () => {
    const c = client();
    const record = { ...row(1), content: 'a'.repeat(20000) };
    const first = c.detail({ scope: 'actor-a', record });
    expect(() => c.detail({ scope: 'actor-b', record })).toThrow('unavailable');
    expect(() => c.detail({ scope: 'actor-a', record: { ...record, revision: 'r2' }, cursor: first.next })).toThrow();
    expect(() =>
      c.detail({ scope: 'actor-a', record: { ...record, content: 'changed' }, cursor: first.next })
    ).toThrow();
  });

  it('enforces input bounds and requires a trusted authorization boundary', () => {
    expect(() => createKingRetrievalR1({ cursorKey: key })).toThrow();
    expect(() => search(client(), [], { query: '😀'.repeat(65) })).toThrow();
    expect(() => search(client(), [], { limit: 21 })).toThrow();
  });
});
