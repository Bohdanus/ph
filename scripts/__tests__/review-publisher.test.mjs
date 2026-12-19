import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ReviewJournal } from '../lib/review-journal.mjs';
import { buildPacket } from '../lib/review-packet.mjs';
import {
  buildReceipt,
  dedupeKeyOf,
  expectedRow,
  metrics,
  PUBLISH_RULE,
  publishReceipts,
  receiptIdentity,
  renderKingSql,
  rvqIdentityOf,
  rvqKeyOf,
  verifyReceiptRow,
} from '../lib/review-publisher.mjs';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const sha = (n) => n.toString(16).padStart(40, '0');
const UUID_A = '855357b6-630b-49c7-9fc2-117e38895eab';
const UUID_B = '8d36bb8a-0cc8-4bc8-9d67-cec7ddceb87b';

let t = 1_700_000_000_000;
const accepted = (n, verdict = 'PASS', extra = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-pub-'));
  dirs.push(dir);
  return { dir, ...setupAccepted(dir, n, verdict, extra) };
};
const setupAccepted = (dir, n, verdict, extra) => {
  const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true, clock: () => (t += 1000) }).open();
  const packet = buildPacket({
    code: `PEWORK-${n}`,
    attempt: 1,
    candidate: sha(n),
    authors: ['human:tester'],
    material: `m${n}`,
  });
  journal.enqueue(packet);
  const claim = journal.claimNext();
  journal.recordVerdict(claim.id, claim.gen, {
    verdict,
    route: 'openrouter/x:free',
    digest: packet.digest,
    chunks: 1,
    acceptedChunks: 1,
    truncated: false,
    findings: extra.findings ?? [],
    notChecked: [],
    remainingGates: ['CI receipt'],
    checks: [{}, {}, {}],
  });
  return { journal, packet, claim };
};

const ACTOR = { agent: UUID_A, to: UUID_B };
const copy = (row) => (row ? { ...row } : row);
const gate = (n) => {
  let waiting = 0;
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  return async () => {
    waiting += 1;
    if (waiting >= n) open();
    await opened;
  };
};

/**
 * An in-memory King that behaves like the live one for the three calls the publisher makes: `find` is the first-line identity
 * OR dedupe-key lookup (prefix `rvq-key: <id>:g<gen>:`, colon included), `postOnce` is INSERT ... ON CONFLICT DO NOTHING and
 * returns the row that holds the key, `read` is a select by code.
 */
const fakeKing = ({ rows = [], actor = ACTOR } = {}) => {
  let next = 2000;
  const king = {
    rows,
    posts: [],
    async find(receipt) {
      const [, id, gen] = /^([0-9a-f]{64}):g([0-9]+):/.exec(receipt.rvqKey);
      return rows
        .filter((row) => row.dedupe_key === `rvq1:${id}:g${gen}` || row.body.startsWith(`rvq-key: ${id}:g${gen}:`))
        .map(copy);
    },
    async postOnce(receipt) {
      const [, id, gen] = /^([0-9a-f]{64}):g([0-9]+):/.exec(receipt.rvqKey);
      const key = `rvq1:${id}:g${gen}`;
      const held = rows.find((row) => row.dedupe_key === key);
      if (held) return copy(held);
      const row = {
        code: `PEMSG-${(next += 1)}`,
        from_agent_id: actor.agent,
        to_kind: 'agent',
        to_agent_id: actor.to,
        kind: 'UPDATE',
        subject: receipt.subject,
        body: receipt.body,
        work_item_code: receipt.workItemCode,
        dedupe_key: key,
      };
      rows.push(row);
      king.posts.push(receipt);
      return copy(row);
    },
    async read(code) {
      return copy(rows.find((row) => row.code === code)) ?? null;
    },
  };
  return king;
};

/** A message exactly as the receipt says, with no dedupe key: how every receipt posted before PEWORK-400 looks. */
const legacyRow = (receipt, code, overrides = {}) => ({
  code,
  ...expectedRow(receipt, ACTOR),
  dedupe_key: null,
  ...overrides,
});

describe('buildReceipt', () => {
  it('keys the receipt by packet, generation and verdict, and says what it is not', () => {
    const { journal, packet } = accepted(5);
    const receipt = buildReceipt(journal.packet(packet.id), { startedAt: 1, endedAt: 2 });
    expect(receipt.rvqKey).toBe(rvqKeyOf(packet.id, 1, 'PASS'));
    expect(receipt.subject).toBe('[RVQ] PEWORK-5 PASS g1');
    expect(receipt.workItemCode).toBe('PEWORK-5');
    const [first, json] = receipt.body.split('\n');
    expect(first).toBe(`rvq-key: ${receipt.rvqKey}`);
    expect(JSON.parse(json)).toMatchObject({
      verdict: 'PASS',
      candidate: sha(5),
      generation: 1,
      startedAt: 1,
      endedAt: 2,
      route: 'openrouter/x:free',
    });
    expect(JSON.parse(json).ratification).toMatch(/one packet generation only/);
    expect(JSON.parse(json).ratification).not.toMatch(/Sonnet|mandatory|same head/);
  });

  it('refuses a packet that has no accepted verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rvq-pub-'));
    dirs.push(dir);
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
    const packet = buildPacket({
      code: 'PEWORK-1',
      attempt: 1,
      candidate: sha(1),
      authors: ['human:tester'],
      material: 'x',
    });
    journal.enqueue(packet);
    expect(() => buildReceipt(journal.packet(packet.id))).toThrow(/no accepted verdict/);
  });

  it('shortens long lists to stay under the body limit and says so', () => {
    const findings = Array.from({ length: 80 }, (_, i) => ({
      location: `f${i}`,
      failure: 'x'.repeat(100),
      severity: 'low',
    }));
    const { journal, packet } = accepted(5, 'CHANGES', { findings });
    const receipt = buildReceipt(journal.packet(packet.id));
    const json = JSON.parse(receipt.body.split('\n')[1]);
    expect(json.findings).toHaveLength(5);
    expect(json.note).toMatch(/shortened/);
  });
});

describe('publishReceipts', () => {
  const pendingReceipt = (journal, packet) => buildReceipt(journal.packet(packet.id));

  it('posts once through the atomic key, verifies the whole row and the read-back, and records the PEMSG code', async () => {
    const { journal, packet } = accepted(5);
    const king = fakeKing();
    const first = await publishReceipts({ journal, king, actor: ACTOR });
    expect(first.published).toEqual([{ id: packet.id, code: 'PEWORK-5', pemsg: 'PEMSG-2001', verdict: 'PASS' }]);
    expect(first.failed).toEqual([]);
    expect(king.rows).toHaveLength(1);
    expect(king.rows[0].dedupe_key).toBe(dedupeKeyOf(packet.id, 1));
    expect(journal.packet(packet.id)).toMatchObject({ status: 'PUBLISHED', published: 'PEMSG-2001' });
    const second = await publishReceipts({ journal, king, actor: ACTOR });
    expect(second).toEqual({ published: [], alreadyPublished: [], failed: [] });
    expect(king.posts).toHaveLength(1);
  });

  it('refuses an actor that is not two UUIDs before it touches anything', async () => {
    const { journal } = accepted(5);
    const king = fakeKing();
    await expect(publishReceipts({ journal, king })).rejects.toThrow(/actor\.agent must be a UUID/);
    await expect(publishReceipts({ journal, king, actor: { agent: UUID_A, to: "x'--" } })).rejects.toThrow(/actor\.to/);
    expect(king.rows).toEqual([]);
  });

  describe('a receipt that is already on King', () => {
    it('a legacy row that matches in full (no dedupe key, first line only in the old scheme) is reused, not posted again', async () => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      king.rows.push(legacyRow(pendingReceipt(journal, packet), 'PEMSG-1999'));
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.alreadyPublished).toEqual([{ id: packet.id, code: 'PEWORK-5', pemsg: 'PEMSG-1999' }]);
      expect(king.posts).toHaveLength(0);
      expect(journal.packet(packet.id).published).toBe('PEMSG-1999');
    });

    it("a current row that matches in full (it carries this receipt's dedupe key) is reused", async () => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      king.rows.push(
        legacyRow(pendingReceipt(journal, packet), 'PEMSG-1998', { dedupe_key: dedupeKeyOf(packet.id, 1) })
      );
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.alreadyPublished.map((r) => r.pemsg)).toEqual(['PEMSG-1998']);
      expect(king.posts).toHaveLength(0);
    });

    it.each([
      ['sender', { from_agent_id: '11111111-1111-4111-8111-111111111111' }, 'from_agent_id'],
      ['recipient', { to_agent_id: '11111111-1111-4111-8111-111111111111' }, 'to_agent_id'],
      ['recipient kind', { to_kind: 'pool' }, 'to_kind'],
      ['kind', { kind: 'REQUEST' }, 'kind'],
      ['work item', { work_item_code: 'PEWORK-6' }, 'work_item_code'],
      ['subject', { subject: '[RVQ] PEWORK-5 PASS g2' }, 'subject'],
      ['dedupe key of another receipt', { dedupe_key: 'rvq1:something-else-entirely' }, 'dedupe_key'],
    ])(
      'legacy row with the right first line but the wrong %s is not adopted and nothing is recorded',
      async (_label, change, field) => {
        const { journal, packet } = accepted(5);
        const king = fakeKing();
        king.rows.push(legacyRow(pendingReceipt(journal, packet), 'PEMSG-1999', change));
        const result = await publishReceipts({ journal, king, actor: ACTOR });
        expect(result.published).toEqual([]);
        expect(result.alreadyPublished).toEqual([]);
        expect(result.failed).toHaveLength(1);
        expect(result.failed[0]).toMatchObject({ reason: 'mismatch', code: 'PEWORK-5' });
        expect(result.failed[0].error).toContain(field);
        expect(result.failed[0].error).toContain('PEMSG-1999');
        expect(king.posts).toHaveLength(0);
        expect(journal.packet(packet.id).status).toBe('ACCEPTED');
      }
    );

    it('a tampered payload under the right first line is refused (negative control: the old first-line check accepted it)', async () => {
      const { journal, packet } = accepted(5);
      const receipt = pendingReceipt(journal, packet);
      const [first, json] = receipt.body.split('\n');
      const tampered = `${first}\n${json.replace('"verdict":"PASS"', '"verdict":"PASS","tampered":true')}`;
      expect(tampered).not.toBe(receipt.body);
      const row = legacyRow(receipt, 'PEMSG-1999', { body: tampered });

      // what the removed behaviour did: look the key up by its prefix and trust the first line
      const oldFirstLineOnly = (candidate) => candidate.body.split('\n', 1)[0] === `rvq-key: ${receipt.rvqKey}`;
      expect(oldFirstLineOnly(row)).toBe(true);

      const king = fakeKing();
      king.rows.push(row);
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.failed[0]).toMatchObject({ reason: 'mismatch' });
      expect(result.failed[0].error).toContain('body');
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
    });

    it('the same packet and generation under a contradictory verdict is a conflict, not a receipt', async () => {
      const { journal, packet } = accepted(5);
      const receipt = pendingReceipt(journal, packet);
      const other = buildReceipt({
        ...journal.packet(packet.id),
        verdict: { ...journal.packet(packet.id).verdict, verdict: 'CHANGES' },
      });
      expect(other.rvqKey).not.toBe(receipt.rvqKey);
      expect(receiptIdentity(other).dedupeKey).toBe(receiptIdentity(receipt).dedupeKey);
      const king = fakeKing();
      king.rows.push(legacyRow(other, 'PEMSG-1997', { dedupe_key: dedupeKeyOf(packet.id, 1) }));
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.failed[0]).toMatchObject({ reason: 'mismatch' });
      expect(result.failed[0].error).toMatch(/subject, body/);
      expect(king.posts).toHaveLength(0);
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
    });

    it('g1 and g10 of the same packet are different receipts: the longer generation is neither found nor mistaken for the shorter', async () => {
      const { journal, packet } = accepted(5);
      const receipt = pendingReceipt(journal, packet);
      const g10 = { ...receipt, rvqKey: rvqKeyOf(packet.id, 10, 'PASS') };
      g10.body = g10.body.replace(receipt.rvqKey, g10.rvqKey);
      const king = fakeKing();
      king.rows.push(legacyRow(g10, 'PEMSG-1996', { dedupe_key: dedupeKeyOf(packet.id, 10) }));
      expect(await king.find(receipt)).toEqual([]); // the lookup's prefix ends in a colon

      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.published.map((r) => r.pemsg)).toEqual(['PEMSG-2001']);
      expect(king.rows).toHaveLength(2);

      // and a lookup that wrongly hands back the g10 row is refused on content
      const { journal: other, packet: otherPacket } = accepted(5);
      const sloppy = fakeKing({ rows: [legacyRow(g10, 'PEMSG-1996')] });
      sloppy.find = async () => sloppy.rows.map(copy);
      const refused = await publishReceipts({ journal: other, king: sloppy, actor: ACTOR });
      expect(refused.failed[0]).toMatchObject({ reason: 'mismatch' });
      expect(other.packet(otherPacket.id).status).toBe('ACCEPTED');
    });

    it('several messages under one identity are an explicit diagnostic with no guessed winner, identical or not', async () => {
      for (const second of [
        (r) => legacyRow(r, 'PEMSG-1002'),
        (r) => legacyRow(r, 'PEMSG-1002', { subject: 'other' }),
      ]) {
        const { journal, packet } = accepted(5);
        const receipt = pendingReceipt(journal, packet);
        const king = fakeKing();
        king.rows.push(legacyRow(receipt, 'PEMSG-1001'), second(receipt));
        const result = await publishReceipts({ journal, king, actor: ACTOR });
        expect(result.failed[0]).toMatchObject({ reason: 'ambiguous' });
        expect(result.failed[0].error).toContain('2 messages');
        expect(result.failed[0].error).toContain('PEMSG-1001, PEMSG-1002');
        expect(result.published).toEqual([]);
        expect(result.alreadyPublished).toEqual([]);
        expect(king.posts).toHaveLength(0);
        expect(journal.packet(packet.id).status).toBe('ACCEPTED');
      }
    });
  });

  describe('the atomic post', () => {
    it('an identical retry after a timeout between the insert and the journal append makes one row and one logical receipt', async () => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      const realPostOnce = king.postOnce.bind(king);
      king.postOnce = async (receipt) => {
        await realPostOnce(receipt); // the row is in King...
        throw new Error('timeout'); // ...but the caller never hears of it
      };
      const first = await publishReceipts({ journal, king, actor: ACTOR });
      expect(first.failed[0]).toMatchObject({ reason: 'transport', error: 'timeout' });
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
      expect(king.rows).toHaveLength(1);

      king.postOnce = realPostOnce;
      const retry = await publishReceipts({ journal, king, actor: ACTOR });
      expect(retry.alreadyPublished).toEqual([{ id: packet.id, code: 'PEWORK-5', pemsg: 'PEMSG-2001' }]);
      expect(king.rows).toHaveLength(1);
      expect(journal.packet(packet.id)).toMatchObject({ status: 'PUBLISHED', published: 'PEMSG-2001' });
    });

    it('two callers for the same packet and generation that both looked before either posted converge on one row', async () => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      const bothLooked = gate(2);
      const realFind = king.find.bind(king);
      king.find = async (receipt) => {
        const rows = await realFind(receipt);
        await bothLooked(); // neither has posted yet when either looks
        return rows;
      };
      const [x, y] = await Promise.all([
        publishReceipts({ journal, king, actor: ACTOR }),
        publishReceipts({ journal, king, actor: ACTOR }),
      ]);
      expect(x.failed).toEqual([]);
      expect(y.failed).toEqual([]);
      expect(king.rows).toHaveLength(1);
      expect(king.posts).toHaveLength(1);
      expect([...x.published, ...y.published].map((r) => r.pemsg)).toEqual(['PEMSG-2001', 'PEMSG-2001']);
      expect(journal.packet(packet.id)).toMatchObject({ status: 'PUBLISHED', published: 'PEMSG-2001' });
    });

    it('a second controller with its own journal for the same packet and generation loses the key: refused with the field named, nothing recorded', async () => {
      const first = accepted(5);
      const second = accepted(5); // same packet identity, but its own clock: the receipts differ in their time span
      expect(second.packet.id).toBe(first.packet.id);
      const king = fakeKing();
      const winner = await publishReceipts({ journal: first.journal, king, actor: ACTOR });
      const loser = await publishReceipts({ journal: second.journal, king, actor: ACTOR });
      expect(winner.published).toHaveLength(1);
      expect(loser.published).toEqual([]);
      expect(loser.failed[0]).toMatchObject({ reason: 'mismatch' });
      expect(loser.failed[0].error).toMatch(/differs in body/);
      expect(king.rows).toHaveLength(1);
      expect(second.journal.packet(second.packet.id).status).toBe('ACCEPTED');
    });

    it('a writer that wins the key between the look and the post with a different message is refused, not adopted', async () => {
      const { journal, packet } = accepted(5);
      const receipt = pendingReceipt(journal, packet);
      const king = fakeKing();
      king.rows.push(
        legacyRow(receipt, 'PEMSG-1995', { dedupe_key: dedupeKeyOf(packet.id, 1), body: `${receipt.body}!` })
      );
      king.find = async () => []; // the look was stale
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.failed[0]).toMatchObject({ reason: 'mismatch' });
      expect(result.failed[0].error).toContain('held by PEMSG-1995');
      expect(result.failed[0].error).toContain('body');
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
    });

    it('completions that arrive in the opposite order never swap receipts between packets', async () => {
      const slow = accepted(5);
      const fast = accepted(6);
      const king = fakeKing();
      const realPostOnce = king.postOnce.bind(king);
      king.postOnce = async (receipt) => {
        if (receipt.workItemCode === 'PEWORK-5') await new Promise((resolve) => setTimeout(resolve, 30));
        return realPostOnce(receipt);
      };
      await Promise.all([
        publishReceipts({ journal: slow.journal, king, actor: ACTOR }),
        publishReceipts({ journal: fast.journal, king, actor: ACTOR }),
      ]);
      const codeOf = (journal, packet) => journal.packet(packet.id).published;
      expect(codeOf(fast.journal, fast.packet)).toBe('PEMSG-2001'); // finished first
      expect(codeOf(slow.journal, slow.packet)).toBe('PEMSG-2002');
      expect(king.rows.find((r) => r.code === 'PEMSG-2002').work_item_code).toBe('PEWORK-5');
      expect(king.rows.find((r) => r.code === 'PEMSG-2001').work_item_code).toBe('PEWORK-6');
    });
  });

  describe('the read-back', () => {
    const publishWith = async (readBack) => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      king.read = readBack(king);
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      return { result, journal, packet, king };
    };

    it.each([
      ['empty (null)', () => async () => null, /read-back of PEMSG-2001 is empty/],
      ['empty (undefined)', () => async () => undefined, /is empty/],
      ['the message of another code', (king) => async () => ({ ...king.rows[0], code: 'PEMSG-9' }), /returned PEMSG-9/],
      [
        'a body that is only the first line',
        (king) => async () => ({ ...king.rows[0], body: king.rows[0].body.split('\n')[0] }),
        /differs in body/,
      ],
      ['a changed subject', (king) => async () => ({ ...king.rows[0], subject: 'x' }), /differs in subject/],
      ['a string instead of a row', () => async () => 'something else', /returned another message/],
    ])('%s is a failure and is NOT recorded as published', async (_label, readBack, message) => {
      const { result, journal, packet } = await publishWith(readBack);
      expect(result.failed[0].error).toMatch(message);
      expect(result.failed[0].reason).toBe('readback');
      expect(result.published).toEqual([]);
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
    });
  });

  describe('transport and journal failures', () => {
    it.each(['find', 'postOnce', 'read'])('a rejection of %s fails that packet and records nothing', async (method) => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      king[method] = async () => {
        throw new Error('King unreachable');
      };
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.failed).toEqual([
        { id: packet.id, code: 'PEWORK-5', reason: 'transport', error: 'King unreachable' },
      ]);
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
    });

    it('a lookup that does not return a list is a transport failure, not "no receipt yet"', async () => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      for (const bad of [null, undefined, 'PEMSG-1', { code: 'PEMSG-1' }]) {
        king.find = async () => bad;
        const result = await publishReceipts({ journal, king, actor: ACTOR });
        expect(result.failed[0]).toMatchObject({ reason: 'transport' });
      }
      expect(king.rows).toEqual([]);
      expect(journal.packet(packet.id).status).toBe('ACCEPTED');
    });

    it('a journal that refuses the record is reported, not counted as published', async () => {
      const { journal, packet } = accepted(5);
      const king = fakeKing();
      journal.recordPublished = () => ({ accepted: false, reason: 'not-accepted' });
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.published).toEqual([]);
      expect(result.failed[0]).toMatchObject({ reason: 'journal' });
      expect(result.failed[0].error).toContain('not-accepted');
      expect(packet.id).toBeTruthy();
    });

    it('one failing packet does not stop the others (separate journals share nothing, so use two packets)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rvq-pub-'));
      dirs.push(dir);
      const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
      for (const n of [1, 2]) {
        const packet = buildPacket({
          code: `PEWORK-${n}`,
          attempt: 1,
          candidate: sha(n),
          authors: ['human:tester'],
          material: `m${n}`,
        });
        journal.enqueue(packet);
        const claim = journal.claimNext();
        journal.recordVerdict(claim.id, claim.gen, {
          verdict: 'PASS',
          route: 'r:free',
          digest: packet.digest,
          chunks: 1,
          acceptedChunks: 1,
          truncated: false,
          findings: [],
          notChecked: [],
          remainingGates: [],
          checks: [],
        });
      }
      const king = fakeKing();
      const realPostOnce = king.postOnce.bind(king);
      king.postOnce = async (receipt) => {
        if (receipt.workItemCode === 'PEWORK-1') throw new Error('King unreachable');
        return realPostOnce(receipt);
      };
      const result = await publishReceipts({ journal, king, actor: ACTOR });
      expect(result.failed.map((f) => f.code)).toEqual(['PEWORK-1']);
      expect(result.published.map((p) => p.code)).toEqual(['PEWORK-2']);
    });
  });
});

describe('verifyReceiptRow', () => {
  const receipt = () => {
    const { journal, packet } = accepted(5);
    return buildReceipt(journal.packet(packet.id));
  };

  it('accepts exactly the expected message, however the UUIDs are cased, and names every field that differs otherwise', () => {
    const r = receipt();
    const good = { code: 'PEMSG-7', ...expectedRow(r, ACTOR), dedupe_key: null };
    expect(verifyReceiptRow(good, r, ACTOR)).toEqual({ ok: true, mismatches: [] });
    expect(verifyReceiptRow({ ...good, from_agent_id: UUID_A.toUpperCase() }, r, ACTOR).ok).toBe(true);
    const wrecked = {
      code: 'nope',
      from_agent_id: UUID_B,
      to_kind: 'pool',
      to_agent_id: UUID_A,
      kind: 'REQUEST',
      subject: 's',
      body: 'b',
      work_item_code: 'PEWORK-1',
      dedupe_key: 'rvq1:elsewhere',
    };
    expect(verifyReceiptRow(wrecked, r, ACTOR).mismatches.sort()).toEqual(
      [
        'body',
        'code',
        'dedupe_key',
        'from_agent_id',
        'kind',
        'subject',
        'to_agent_id',
        'to_kind',
        'work_item_code',
      ].sort()
    );
  });

  it.each([null, undefined, 'a row', 5, [], [{}]])('%j is not a row', (value) => {
    expect(verifyReceiptRow(value, receipt(), ACTOR)).toEqual({ ok: false, mismatches: ['row'] });
  });

  it('a body is compared whole: one extra newline or a missing last character is a mismatch', () => {
    const r = receipt();
    const row = { code: 'PEMSG-7', ...expectedRow(r, ACTOR) };
    expect(verifyReceiptRow({ ...row, body: `${r.body}\n` }, r, ACTOR).mismatches).toEqual(['body']);
    expect(verifyReceiptRow({ ...row, body: r.body.slice(0, -1) }, r, ACTOR).mismatches).toEqual(['body']);
  });

  it('the identity and dedupe key do not depend on the verdict', () => {
    const id = 'a'.repeat(64);
    expect(rvqIdentityOf(id, 3)).toBe(`${id}:g3`);
    expect(dedupeKeyOf(id, 3)).toBe(`rvq1:${id}:g3`);
    expect(dedupeKeyOf(id, 3).length).toBeGreaterThanOrEqual(8);
    expect(dedupeKeyOf(id, 3).length).toBeLessThanOrEqual(200);
    for (const verdict of ['PASS', 'CHANGES', 'BLOCKED', 'INCONCLUSIVE']) {
      expect(receiptIdentity({ rvqKey: rvqKeyOf(id, 3, verdict) })).toEqual({
        identity: `${id}:g3`,
        dedupeKey: `rvq1:${id}:g3`,
        verdict,
      });
    }
    expect(() => receiptIdentity({ rvqKey: `${id}:g0:PASS` })).toThrow(/malformed/);
    expect(() => receiptIdentity(undefined)).toThrow(/malformed/);
  });
});

describe('renderKingSql', () => {
  const ID = 'a'.repeat(64);
  const receipt = {
    rvqKey: `${ID}:g1:PASS`,
    workItemCode: 'PEWORK-5',
    subject: '[RVQ] PEWORK-5 PASS g1',
    body: 'rvq-key: x\n{"note":"it\'s $rvq$ tricky"}',
  };
  const sql = renderKingSql(receipt, { agent: UUID_A, to: UUID_B });

  it('posts atomically on the verdict-independent dedupe key, as an UPDATE attributed to the controller agent', () => {
    expect(sql.post).toContain(
      `from post_message_once('rvq1:${ID}:g1','855357b6-630b-49c7-9fc2-117e38895eab'::uuid,'agent','8d36bb8a-0cc8-4bc8-9d67-cec7ddceb87b'::uuid,null,'UPDATE',`
    );
    expect(sql.post).not.toMatch(/post_message\(/);
    expect(sql.post).toContain("'PEWORK-5',null,null) as m;");
    expect(sql.post).toContain('$rvq0$'); // the body contains $rvq$, so a different dollar tag is chosen
  });

  it('looks up EVERY message under the identity (dedupe key or first-line identity, any verdict), not one row by prefix', () => {
    expect(sql.find).toContain(`m.dedupe_key = 'rvq1:${ID}:g1'`);
    expect(sql.find).toContain(`m.body like 'rvq-key: ${ID}:g1:%'`);
    expect(sql.find).not.toMatch(/limit 1/);
    expect(sql.find).toMatch(/order by m\.id;$/);
    expect(sql.find.startsWith('select m.code, m.dedupe_key, (')).toBe(true);
  });

  it('the first-line pattern ends in a colon after the generation, so g1 matches g1 receipts and never g10', () => {
    const pattern = /m\.body like '([^']+)'/.exec(sql.find)[1];
    const toRegExp = (like) => new RegExp(`^${like.replaceAll('%', '[\\s\\S]*')}$`);
    const matches = toRegExp(pattern);
    expect(matches.test(`rvq-key: ${ID}:g1:PASS\n{}`)).toBe(true);
    expect(matches.test(`rvq-key: ${ID}:g1:CHANGES\n{}`)).toBe(true); // a contradictory verdict is found, to be refused
    expect(matches.test(`rvq-key: ${ID}:g10:PASS\n{}`)).toBe(false);
    expect(matches.test(`rvq-key: ${'b'.repeat(64)}:g1:PASS\n{}`)).toBe(false);
    const g10 = renderKingSql({ ...receipt, rvqKey: `${ID}:g10:PASS` }, { agent: UUID_A, to: UUID_B });
    expect(toRegExp(/m\.body like '([^']+)'/.exec(g10.find)[1]).test(`rvq-key: ${ID}:g1:PASS\n{}`)).toBe(false);
  });

  it('both statements compute, on the server, whether the row is exactly the expected message', () => {
    for (const statement of [sql.find, sql.post]) {
      expect(statement).toContain("m.from_agent_id = '855357b6-630b-49c7-9fc2-117e38895eab'::uuid");
      expect(statement).toContain("m.to_kind = 'agent'");
      expect(statement).toContain("m.to_agent_id = '8d36bb8a-0cc8-4bc8-9d67-cec7ddceb87b'::uuid");
      expect(statement).toContain("m.kind = 'UPDATE'");
      expect(statement).toContain('m.subject = $rvq$[RVQ] PEWORK-5 PASS g1$rvq$');
      expect(statement).toContain('m.body = $rvq0$rvq-key: x\n{"note":"it\'s $rvq$ tricky"}$rvq0$');
      expect(statement).toContain("m.work_item_code = 'PEWORK-5'");
      expect(statement).toMatch(/\) as exact /);
    }
  });

  it('says when the journal may be marked, and that no winner is guessed', () => {
    expect(sql.rule).toBe(PUBLISH_RULE);
    expect(PUBLISH_RULE).toMatch(/record-published ONLY when/);
    expect(PUBLISH_RULE).toMatch(/exact = true/);
    expect(PUBLISH_RULE).toMatch(/several rows/);
    expect(PUBLISH_RULE).toMatch(/do not guess a winner/);
  });

  it('refuses a non-UUID actor and a malformed key', () => {
    expect(() => renderKingSql(receipt, { agent: "x'; drop table messages;--", to: UUID_B })).toThrow(/UUID/);
    expect(() => renderKingSql(receipt, { agent: UUID_A, to: 'nope' })).toThrow(/to must be a UUID/);
    expect(() => renderKingSql({ ...receipt, rvqKey: "a'--" }, { agent: UUID_A, to: UUID_B })).toThrow(/malformed/);
    expect(() => renderKingSql({ ...receipt, rvqKey: `${ID}:g1:MAYBE` }, { agent: UUID_A, to: UUID_B })).toThrow(
      /malformed/
    );
  });

  it('quotes a work item code and a subject that try to break out', () => {
    const hostile = renderKingSql(
      { ...receipt, workItemCode: "PEWORK-5'); drop table messages;--", subject: "x'; select 1;--" },
      { agent: UUID_A, to: UUID_B }
    );
    expect(hostile.post).toContain("'PEWORK-5''); drop table messages;--'");
    expect(hostile.find).toContain("m.work_item_code = 'PEWORK-5''); drop table messages;--'");
    expect(hostile.post).toContain("$rvq$x'; select 1;--$rvq$");
  });
});

describe('receipt bounds and quoting', () => {
  it('keeps a body of huge finding strings under the limit', () => {
    const findings = Array.from({ length: 5 }, () => ({
      location: 'l'.repeat(4000),
      failure: 'f'.repeat(4000),
      severity: 'low',
    }));
    const { journal, packet } = accepted(5, 'CHANGES', { findings });
    const receipt = buildReceipt(journal.packet(packet.id));
    expect(receipt.body.length).toBeLessThan(6200);
    expect(JSON.parse(receipt.body.split('\n')[1]).verdict).toBe('CHANGES');
  });

  it('chooses a dollar tag that the text cannot close early, even when the text ends with a tag prefix', () => {
    const receipt = {
      rvqKey: `${'a'.repeat(64)}:g1:PASS`,
      workItemCode: 'PEWORK-5',
      subject: 'ends with $rvq',
      body: 'body ends with $rvq',
    };
    const sql = renderKingSql(receipt, { agent: UUID_A, to: UUID_B }).post;
    const tag = /,(\$rvq\d*\$)ends with \$rvq\1,/.exec(sql)?.[1];
    expect(tag).toBeTruthy();
    expect(tag).not.toBe('$rvq$');
    // the same tag wraps the text in the exactness check as well
    expect(sql).toContain(`m.body = ${tag}body ends with $rvq${tag}`);
  });
});

describe('metrics', () => {
  it('counts verdicts separately from closure and raises a blocker flag for aged PASS waiting', () => {
    const { journal, packet, claim } = accepted(1);
    expect(metrics(journal, { now: t })).toMatchObject({
      accepted: 1,
      passAwaitingClose: 1,
      verdicts: { PASS: 1 },
      needsBlockerToDot: false,
    });
    expect(metrics(journal, { now: t + 9 * 3_600_000 })).toMatchObject({ needsBlockerToDot: true });
    journal.recordPublished(packet.id, claim.gen, 'PEMSG-1');
    expect(metrics(journal, { now: t })).toMatchObject({ published: 1, passAwaitingClose: 1 });
  });

  it('flags more than 10 PASS waiting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rvq-pub-'));
    dirs.push(dir);
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true, clock: () => t }).open();
    for (let n = 1; n <= 11; n += 1) {
      const packet = buildPacket({
        code: `PEWORK-${n}`,
        attempt: 1,
        candidate: sha(n),
        authors: ['human:tester'],
        material: `m${n}`,
      });
      journal.enqueue(packet);
      const claim = journal.claimNext();
      journal.recordVerdict(claim.id, claim.gen, { verdict: 'PASS' });
    }
    expect(metrics(journal, { now: t }).needsBlockerToDot).toBe(true);
  });
});
