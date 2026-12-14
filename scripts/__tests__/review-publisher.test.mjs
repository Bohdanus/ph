import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ReviewJournal } from '../lib/review-journal.mjs';
import { buildPacket } from '../lib/review-packet.mjs';
import { buildReceipt, metrics, publishReceipts, renderKingSql, rvqKeyOf } from '../lib/review-publisher.mjs';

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

const fakeKing = () => {
  const store = new Map();
  let next = 2000;
  return {
    store,
    posts: [],
    async find(key) {
      return [...store].find(([, body]) => body.split('\n', 1)[0] === `rvq-key: ${key}`)?.[0] ?? null;
    },
    async post(receipt) {
      const code = `PEMSG-${(next += 1)}`;
      store.set(code, receipt.body);
      this.posts.push(receipt);
      return code;
    },
    async read(code) {
      return store.get(code) ?? null;
    },
  };
};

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
    expect(JSON.parse(json).ratification).toMatch(/Sonnet gate/);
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
  it('posts once, reads back, and records the PEMSG code; a second run posts nothing', async () => {
    const { journal, packet } = accepted(5);
    const king = fakeKing();
    const first = await publishReceipts({ journal, king });
    expect(first.published).toEqual([{ id: packet.id, code: 'PEWORK-5', pemsg: 'PEMSG-2001', verdict: 'PASS' }]);
    expect(journal.packet(packet.id)).toMatchObject({ status: 'PUBLISHED', published: 'PEMSG-2001' });
    const second = await publishReceipts({ journal, king });
    expect(second).toEqual({ published: [], alreadyPublished: [], failed: [] });
    expect(king.posts).toHaveLength(1);
  });

  it('a receipt already on King (crash between the post and the journal write) is adopted, not posted again', async () => {
    const { journal, packet } = accepted(5);
    const king = fakeKing();
    const receipt = buildReceipt(journal.packet(packet.id));
    king.store.set('PEMSG-1999', receipt.body);
    const result = await publishReceipts({ journal, king });
    expect(result.alreadyPublished).toEqual([{ id: packet.id, code: 'PEWORK-5', pemsg: 'PEMSG-1999' }]);
    expect(king.posts).toHaveLength(0);
    expect(journal.packet(packet.id).published).toBe('PEMSG-1999');
  });

  it('a read-back that does not carry the key is a failure and is NOT recorded as published', async () => {
    const { journal, packet } = accepted(5);
    const king = fakeKing();
    king.read = async () => 'something else';
    const result = await publishReceipts({ journal, king });
    expect(result.failed[0].error).toMatch(/read-back/);
    expect(journal.packet(packet.id).status).toBe('ACCEPTED');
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
    const realPost = king.post.bind(king);
    king.post = async (receipt) => {
      if (receipt.workItemCode === 'PEWORK-1') throw new Error('King unreachable');
      return realPost(receipt);
    };
    const result = await publishReceipts({ journal, king });
    expect(result.failed.map((f) => f.code)).toEqual(['PEWORK-1']);
    expect(result.published.map((p) => p.code)).toEqual(['PEWORK-2']);
  });
});

describe('renderKingSql', () => {
  const receipt = {
    rvqKey: `${'a'.repeat(64)}:g1:PASS`,
    workItemCode: 'PEWORK-5',
    subject: '[RVQ] PEWORK-5 PASS g1',
    body: 'rvq-key: x\n{"note":"it\'s $rvq$ tricky"}',
  };

  it('looks first, then posts as an UPDATE attributed to the controller agent, with an injection-safe body', () => {
    const sql = renderKingSql(receipt, { agent: UUID_A, to: UUID_B });
    expect(sql.find).toBe(
      `select code from messages where body like 'rvq-key: ${'a'.repeat(64)}:g1:PASS%' order by id limit 1;`
    );
    expect(sql.post).toContain(
      "post_message('855357b6-630b-49c7-9fc2-117e38895eab'::uuid,'agent','8d36bb8a-0cc8-4bc8-9d67-cec7ddceb87b'::uuid,null,'UPDATE',"
    );
    expect(sql.post).toContain("'PEWORK-5'");
    expect(sql.post).toContain('$rvq0$'); // the body contains $rvq$, so a different dollar tag is chosen
  });

  it('refuses a non-UUID actor and a malformed key', () => {
    expect(() => renderKingSql(receipt, { agent: "x'; drop table messages;--", to: UUID_B })).toThrow(/UUID/);
    expect(() => renderKingSql({ ...receipt, rvqKey: "a'--" }, { agent: UUID_A, to: UUID_B })).toThrow(/malformed/);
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
