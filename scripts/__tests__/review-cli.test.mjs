import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UsageError, parseFlags, parseRoutes, planDryRun, readJournalState, runCli } from '../lib/review-cli.mjs';
import { ReviewJournal } from '../lib/review-journal.mjs';
import { main as planMain } from '../review-queue.mjs';

const dirs = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-cli-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const sha = (n) => n.toString(16).padStart(40, '0');
const capture = () => {
  const lines = [];
  return { out: (text) => lines.push(text), json: () => JSON.parse(lines.join('')) };
};
const writeSpec = (dir, n, extra = {}) => {
  const file = join(dir, `spec${n}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      code: `PEWORK-${n}`,
      attempt: 1,
      candidate: sha(n),
      authors: ['claude-sonnet-5-5'],
      material: `+line of material number ${n}\n`,
      ...extra,
    })
  );
  return file;
};

describe('flags and routes', () => {
  it('parses value flags and the two mode switches, and refuses stray arguments', () => {
    expect(parseFlags(['--dir', '/x', '--dry-run'])).toEqual({ dir: '/x', 'dry-run': true });
    expect(() => parseFlags(['dir'])).toThrow(UsageError);
    expect(() => parseFlags(['--dir'])).toThrow(/needs a value/);
    expect(() => parseFlags(['--dir', '--live'])).toThrow(/needs a value/);
  });

  it('parses provider:model routes and refuses unknown providers, bad models, none and duplicates', () => {
    expect(parseRoutes('kilo:upstage/solar-mini-4-5-free,openrouter:x/y:free')).toEqual([
      {
        name: 'kilo/upstage/solar-mini-4-5-free',
        provider: 'kilo',
        model: 'upstage/solar-mini-4-5-free',
      },
      { name: 'openrouter/x/y:free', provider: 'openrouter', model: 'x/y:free' },
    ]);
    for (const bad of ['', 'nope:model', 'kilo', 'kilo:bad model', ':x', 'kilo:a,kilo:a'])
      expect(() => parseRoutes(bad)).toThrow(UsageError);
  });
});

// Open defect: outside a ticket-review slot the packet digest covers the key, material and acceptance only, so
// corrected facts leave the earlier verdict standing (PEWORK-1238 owns the repair). A case marked `.fails` states the
// wanted behaviour; remove the mark when it holds.
describe('re-enqueue of a reviewed packet with corrected facts', () => {
  const facts = { authors: ['claude-sonnet-5-5'], contributors: ['chat:implementer-1'] };
  const reviewThenReenqueue = async (corrected) => {
    const dir = tmp();
    await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, 1, facts)], capture());
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
    const claim = journal.claimNext();
    journal.recordVerdict(claim.id, claim.gen, { verdict: 'PASS' });
    journal.close();
    const again = capture();
    await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, 1, { ...facts, ...corrected })], again);
    return { status: again.json().status, packet: readJournalState(dir).packets.get(claim.id) };
  };

  it('an unchanged retry is a duplicate and keeps its PASS', async () => {
    const { status, packet } = await reviewThenReenqueue({});
    expect(status).toBe('duplicate');
    expect(packet).toMatchObject({ status: 'ACCEPTED', verdict: { verdict: 'PASS' } });
  });

  it.fails.each([
    ['author', { authors: ['upstage/solar'] }],
    ['contributor list', { contributors: ['chat:implementer-1', 'chat:found-later'] }],
    ['truncation flag', { bounded: true }],
  ])('a corrected %s voids the PASS', async (_name, corrected) => {
    const { status, packet } = await reviewThenReenqueue(corrected);
    expect(status).toBe('digest-changed');
    expect(packet).toMatchObject({ status: 'QUEUED', verdict: null });
  });
});

describe('enqueue, status, dry run, publish, record-published', () => {
  it('enqueue writes the packet and the journal; the same spec twice is a duplicate', async () => {
    const dir = tmp();
    const spec = writeSpec(dir, 1);
    const first = capture();
    expect(await runCli(['enqueue', '--dir', dir, '--spec', spec, '--priority', '1'], first)).toBe(0);
    expect(first.json()).toMatchObject({ status: 'queued', chunks: 1, truncated: false });
    const second = capture();
    await runCli(['enqueue', '--dir', dir, '--spec', spec], second);
    expect(second.json().status).toBe('duplicate');
    const { packets } = readJournalState(dir);
    expect([...packets.values()]).toHaveLength(1);
    expect([...packets.values()][0].priority).toBe(1);
  });

  it('enqueue refuses a spec without a pinned candidate', async () => {
    const dir = tmp();
    const file = join(dir, 's.json');
    writeFileSync(
      file,
      JSON.stringify({ code: 'PEWORK-1', attempt: 1, candidate: 'main', authors: ['human:tester'], material: 'x' })
    );
    await expect(runCli(['enqueue', '--dir', dir, '--spec', file], capture())).rejects.toThrow(/full commit\/tree SHA/);
  });

  it('enqueue reads materialFile relative to the spec', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'diff.txt'), 'from a file\n');
    const spec = writeSpec(dir, 2, { material: undefined, materialFile: 'diff.txt' });
    const cap = capture();
    await runCli(['enqueue', '--dir', dir, '--spec', spec], cap);
    expect(cap.json().chunks).toBe(1);
  });

  it('status is read-only: it takes no lock, so it works while a controller holds the directory', async () => {
    const dir = tmp();
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
    const cap = capture();
    expect(await runCli(['status', '--dir', dir], cap)).toBe(0);
    expect(cap.json()).toMatchObject({ packets: 0, queued: 0 });
    journal.close();
  });

  it('a dry run lists the order and waves and calls nothing', async () => {
    const dir = tmp();
    for (const [n, p] of [
      [1, 5],
      [2, 1],
      [3, 5],
    ])
      await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, n), '--priority', String(p)], capture());
    const cap = capture();
    expect(
      await runCli(['run', '--dir', dir, '--routes', 'kilo:a:free,kilo:b:free', '--concurrency', '2', '--dry-run'], cap)
    ).toBe(0);
    const { assignments, mode } = cap.json();
    expect(mode).toBe('dry-run');
    expect(assignments.map((a) => a.code)).toEqual(['PEWORK-2', 'PEWORK-1', 'PEWORK-3']);
    expect(assignments.map((a) => a.wave)).toEqual([1, 1, 2]);
    expect(planDryRun(new Map(), parseRoutes('kilo:a'), 2)).toEqual([]);
  });

  it('run needs exactly one of --dry-run and --live, and bounded numbers', async () => {
    const dir = tmp();
    const base = ['run', '--dir', dir, '--routes', 'kilo:a:free'];
    await expect(runCli(base, capture())).rejects.toThrow(/exactly one/);
    await expect(runCli([...base, '--dry-run', '--live'], capture())).rejects.toThrow(/exactly one/);
    await expect(runCli([...base, '--dry-run', '--concurrency', '17'], capture())).rejects.toThrow(/1 to 16/);
    await expect(runCli([...base, '--dry-run', '--concurrency', '0'], capture())).rejects.toThrow(UsageError);
    await expect(
      runCli([...base, '--dry-run', '--concurrency', '5', '--max-concurrency', '4'], capture())
    ).rejects.toThrow(/1 to 4/);
  });

  it('publish prints statements only for accepted verdicts and never executes anything', async () => {
    const dir = tmp();
    await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, 1)], capture());
    await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, 2)], capture());
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
    const claim = journal.claimNext();
    journal.recordVerdict(claim.id, claim.gen, {
      verdict: 'PASS',
      route: 'r:free',
      digest: 'd',
      chunks: 1,
      acceptedChunks: 1,
      truncated: false,
      findings: [],
      notChecked: [],
      remainingGates: [],
      checks: [],
    });
    journal.close();
    const cap = capture();
    const A = '855357b6-630b-49c7-9fc2-117e38895eab';
    const B = '8d36bb8a-0cc8-4bc8-9d67-cec7ddceb87b';
    expect(await runCli(['publish', '--dir', dir, '--agent', A, '--to', B], cap)).toBe(0);
    const { mode, statements } = cap.json();
    expect(mode).toBe('print-only');
    expect(statements).toHaveLength(1);
    expect(statements[0].find).toContain('rvq-key:');
    expect(statements[0].post).toContain('post_message_once(');
    expect(statements[0].rule).toMatch(/record-published ONLY when/);
    await expect(runCli(['publish', '--dir', dir], capture())).rejects.toThrow(/--agent and --to/);
    expect(readFileSync(join(dir, 'journal.ndjson'), 'utf8')).not.toContain('"published"');
  });

  it('record-published stores the PEMSG code once and refuses a malformed code or an unaccepted packet', async () => {
    const dir = tmp();
    await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, 1)], capture());
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
    const claim = journal.claimNext();
    journal.recordVerdict(claim.id, claim.gen, { verdict: 'PASS' });
    journal.close();
    await expect(
      runCli(['record-published', '--dir', dir, '--id', claim.id, '--gen', '1', '--pemsg', 'nope'], capture())
    ).rejects.toThrow(/PEMSG-n/);
    const ok = capture();
    expect(
      await runCli(['record-published', '--dir', dir, '--id', claim.id, '--gen', '1', '--pemsg', 'PEMSG-7'], ok)
    ).toBe(0);
    const replay = capture();
    expect(
      await runCli(['record-published', '--dir', dir, '--id', claim.id, '--gen', '1', '--pemsg', 'PEMSG-7'], replay)
    ).toBe(0);
    expect(replay.json().replay).toBe(true);
    expect(
      await runCli(['record-published', '--dir', dir, '--id', claim.id, '--gen', '1', '--pemsg', 'PEMSG-8'], capture())
    ).toBe(1);
  });

  it('unpark returns a parked packet to the queue and refuses one that is not parked', async () => {
    const dir = tmp();
    await runCli(['enqueue', '--dir', dir, '--spec', writeSpec(dir, 1)], capture());
    const journal = new ReviewJournal({ dir, host: 'h', pidAlive: () => true }).open();
    const id = journal.claimNext().id;
    journal.park(id, 'author-conflict');
    journal.close();
    const cap = capture();
    expect(await runCli(['unpark', '--dir', dir, '--id', id], cap)).toBe(0);
    expect(readJournalState(dir).packets.get(id).status).toBe('QUEUED');
    expect(await runCli(['unpark', '--dir', dir, '--id', id], capture())).toBe(1);
    await expect(runCli(['unpark', '--dir', dir], capture())).rejects.toThrow(/--id/);
  });

  it('a spec without authors is refused: the author exclusion cannot run on an unknown author', async () => {
    const dir = tmp();
    const spec = writeSpec(dir, 1, { authors: undefined });
    await expect(runCli(['enqueue', '--dir', dir, '--spec', spec], capture())).rejects.toThrow(/authors must list/);
  });

  it('enqueueing an identical packet again does not rewrite its file', async () => {
    const dir = tmp();
    const spec = writeSpec(dir, 1);
    await runCli(['enqueue', '--dir', dir, '--spec', spec], capture());
    const { packets } = readJournalState(dir);
    const file = join(dir, 'packets', [...packets.keys()][0], 'packet.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('"truncated":false', '"truncated":false '));
    const before = readFileSync(file, 'utf8');
    await runCli(['enqueue', '--dir', dir, '--spec', spec], capture());
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('an unknown command is a usage error, and the original plan command is untouched', () => {
    return expect(runCli(['frobnicate'], capture()))
      .rejects.toThrow(UsageError)
      .then(() => {
        let printed = '';
        const plan = planMain(['plan', '--input', 'x', '--reviewers', 'r1'], {
          read: () => JSON.stringify([{ code: 'PEWORK-1', state: 'Review', owner: 'a', reviewEnteredAt: 1 }]),
          out: (t) => (printed += t),
        });
        expect(plan.assignments).toEqual({ r1: ['PEWORK-1'] });
        expect(JSON.parse(printed)).toEqual(plan);
      });
  });
});

describe('ticket commands: enqueue-ticket, ticket-status, paid-brief, submit, ingest', () => {
  const ticketSpec = (dir, extra = {}) =>
    writeSpec(dir, 5, {
      acceptance: 'Must clamp and reject NaN.',
      contributors: ['chat:implementer-1'],
      material: [
        '+export function compute5(input) { return clamp(input, 0, 255); }',
        '+if (!Number.isFinite(input)) throw new RangeError("input 5");',
        '+return table5[Math.floor(input)];',
      ].join('\n'),
      ...extra,
    });

  it('enqueue-ticket queues five slot packets (F1-F4 free, P1 paid) of one ticket and is idempotent', async () => {
    const dir = tmp();
    const spec = ticketSpec(dir);
    const first = capture();
    expect(await runCli(['enqueue-ticket', '--dir', dir, '--spec', spec], first)).toBe(0);
    const result = first.json();
    expect(result.slots.map((s) => s.slot)).toEqual(['F1', 'F2', 'F3', 'F4', 'P1']);
    expect(result.slots.every((s) => s.status === 'queued')).toBe(true);
    expect(new Set(result.slots.map((s) => s.id)).size).toBe(5);
    const again = capture();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', spec], again);
    expect(again.json().slots.every((s) => s.status === 'duplicate')).toBe(true);
    const { packets } = readJournalState(dir);
    expect([...packets.values()].filter((p) => p.status === 'QUEUED')).toHaveLength(5);
  });

  it('a dry run plans only the four free slots, never the paid one', async () => {
    const dir = tmp();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', ticketSpec(dir)], capture());
    const plan = capture();
    await runCli(['run', '--dir', dir, '--routes', 'kilo:vendor/model:free', '--dry-run'], plan);
    expect(plan.json().assignments).toHaveLength(4);
  });

  it('ticket-status reports the missing slots and names the blockers; --expect marks a stale candidate', async () => {
    const dir = tmp();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', ticketSpec(dir)], capture());
    const status = capture();
    expect(await runCli(['ticket-status', '--dir', dir, '--expect', `PEWORK-5=${sha(9)}`], status)).toBe(0);
    const [ticket] = status.json().tickets;
    expect(ticket.eligible).toBe(false);
    expect(ticket.blockers.map((b) => b.code)).toEqual(['stale-candidate', 'free-slots', 'paid-slot']);
    expect(ticket.slots.map((s) => s.status)).toEqual(['QUEUED', 'QUEUED', 'QUEUED', 'QUEUED', 'QUEUED']);
  });

  it('ticket-status without --expect says the candidate is unchecked, --expect with @attempt marks a stale attempt, and --purpose selects the gate', async () => {
    const dir = tmp();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', ticketSpec(dir)], capture());
    const none = capture();
    await runCli(['ticket-status', '--dir', dir], none);
    expect(none.json().tickets[0].blockers.map((b) => b.code)).toContain('candidate-unchecked');
    const stale = capture();
    await runCli(['ticket-status', '--dir', dir, '--expect', `PEWORK-5=${sha(5)}@2`], stale);
    const codes = stale.json().tickets[0].blockers.map((b) => b.code);
    expect(codes).toContain('stale-attempt');
    expect(codes).not.toContain('candidate-unchecked');
    expect(codes).not.toContain('stale-candidate');
    const other = capture();
    await runCli(['ticket-status', '--dir', dir, '--purpose', 'evidence-check'], other);
    expect(other.json()).toMatchObject({ purpose: 'evidence-check', tickets: [] });
    const everything = capture();
    await runCli(['ticket-status', '--dir', dir, '--purpose', 'all'], everything);
    expect(everything.json().tickets).toHaveLength(1);
  });

  it('a spec that says its material is bounded makes every slot packet truncated, and changed contributors are a new packet', async () => {
    const dir = tmp();
    const bounded = ticketSpec(dir, { bounded: true });
    const first = capture();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', bounded], first);
    expect(first.json().slots.every((s) => s.truncated)).toBe(true);
    const again = capture();
    await runCli(
      [
        'enqueue-ticket',
        '--dir',
        dir,
        '--spec',
        ticketSpec(dir, { bounded: true, contributors: ['chat:implementer-1', 'chat:late-found'] }),
      ],
      again
    );
    expect(again.json().slots.every((s) => s.status === 'digest-changed')).toBe(true);
    expect(again.json().note).toMatch(/void/);
    const { packets } = readJournalState(dir);
    expect([...packets.values()].every((p) => p.contributors.includes('chat:late-found'))).toBe(true);
  });

  it('adjudication-brief lists the free findings under the adjudication tag; retry voids an inconclusive slot', async () => {
    const dir = tmp();
    const queued = capture();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', ticketSpec(dir)], queued);
    const [f1, , , , p1] = queued.json().slots;
    const printed = [];
    expect(await runCli(['adjudication-brief', '--dir', dir, '--id', p1.id], { out: (t) => printed.push(t) })).toBe(0);
    expect(printed.join('')).toContain('Adjudication for ticket PEWORK-5');
    await expect(runCli(['adjudication-brief', '--dir', dir, '--id', f1.id], capture())).rejects.toThrow(/P1 slot/);
    // nothing to void on a queued slot
    expect(await runCli(['retry', '--dir', dir, '--id', f1.id], capture())).toBe(1);
  });

  it('paid-brief prints the whole packet for a P1 id and refuses a free slot id', async () => {
    const dir = tmp();
    const queued = capture();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', ticketSpec(dir)], queued);
    const [f1, , , , p1] = queued.json().slots;
    const printed = [];
    expect(await runCli(['paid-brief', '--dir', dir, '--id', p1.id], { out: (t) => printed.push(t) })).toBe(0);
    const text = printed.join('');
    expect(text).toContain('independent paid reviewer (slot P1)');
    expect(text).toContain('+if (!Number.isFinite(input)) throw new RangeError("input 5");');
    expect(text).toContain('Must clamp and reject NaN.');
    await expect(runCli(['paid-brief', '--dir', dir, '--id', f1.id], capture())).rejects.toThrow(/P1 slot/);
  });

  it('submit drops a file in the inbox; ingest refuses an unusable one with a nonzero exit and leaves a trace', async () => {
    const dir = tmp();
    await runCli(['enqueue-ticket', '--dir', dir, '--spec', ticketSpec(dir)], capture());
    const file = join(dir, 'answer.json');
    writeFileSync(file, JSON.stringify({ packetId: 'a'.repeat(64), session: 's', text: '{}' }));
    const submitted = capture();
    expect(await runCli(['submit', '--dir', dir, '--kind', 'paid-verdict', '--file', file], submitted)).toBe(0);
    expect(submitted.json().inbox.replaceAll('\\', '/')).toContain('/inbox/');
    const ingested = capture();
    expect(await runCli(['ingest', '--dir', dir], ingested)).toBe(1);
    expect(ingested.json().outcomes[0]).toMatchObject({ accepted: false });
    await expect(runCli(['submit', '--dir', dir, '--kind', 'nope', '--file', file], capture())).rejects.toThrow(
      UsageError
    );
  });
});
