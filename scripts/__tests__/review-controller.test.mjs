import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  Breaker,
  DEFAULT_CALL_TIMEOUT_MS,
  MAX_CONCURRENCY,
  loadPacket,
  runController,
  savePacket,
} from '../lib/review-controller.mjs';
import { ReviewJournal } from '../lib/review-journal.mjs';
import { buildPacket, renderPrompt, sha256 } from '../lib/review-packet.mjs';
import { createPoolReviewer } from '../lib/review-pool-adapter.mjs';

const dirs = [];
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-ctl-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha = (n) => n.toString(16).padStart(40, '0');
const MATERIAL = (n) =>
  [
    `diff --git a/src/file${n}.ts b/src/file${n}.ts`,
    `+export function compute${n}(input) { return clamp(input, 0, 255); }`,
    `+if (!Number.isFinite(input)) throw new RangeError("input ${n}");`,
    `+return table${n}[Math.floor(input)];`,
  ].join('\n');
const packetFor = (n, extra = {}) =>
  buildPacket(
    {
      code: `PEWORK-${n}`,
      attempt: 1,
      candidate: sha(n),
      material: extra.material ?? MATERIAL(n),
      authors: extra.authors ?? ['claude-sonnet-5-5'],
    },
    extra.options
  );

const setup = (packets, journalOptions = {}) => {
  const dir = freshDir();
  const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true, ...journalOptions }).open();
  for (const [packet, priority] of packets) {
    savePacket(dir, packet);
    journal.enqueue(packet, { priority });
  }
  return { dir, journal };
};

const tagOf = (prompt) => /-----BEGIN PACKET ([0-9a-f]{16})-----/.exec(prompt)[1];
const bodyOf = (prompt) =>
  prompt.split(/-----BEGIN PACKET [0-9a-f]{16}-----\n/)[1].split(/\n-----END PACKET [0-9a-f]{16}-----/)[0];
/** A reviewer that really reads the prompt: it echoes the tag and quotes three lines of the packet verbatim. */
const passText = (prompt) => {
  const lines = bodyOf(prompt)
    .split('\n')
    .filter((l) => l.length >= 30 && !/^(diff --git|index |--- |\+\+\+ |@@ )/.test(l))
    .slice(0, 3);
  return JSON.stringify({
    packet: tagOf(prompt),
    verdict: 'PASS',
    scope_checked: ['all'],
    checks: lines.map((anchor) => ({ claim: 'reads fine', anchor })),
    findings: [],
  });
};
const changesText = (prompt, failure = 'breaks on NaN') =>
  JSON.stringify({
    packet: tagOf(prompt),
    verdict: 'CHANGES',
    findings: [{ location: 'x:1', failure, severity: 'high' }],
  });
const route = (name, model = `upstage/solar-mini-4-5-free`) => ({ name, model });
const ok = (text, resolved = 'kilo/upstage/solar-mini-4-5-free') => ({ ok: true, text, route: resolved });
const gate = () => {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  return { promise, release };
};

describe('runController: parallel dispatch', () => {
  it('12 packets over 4 slots overlap, never repeat a key, and are all accepted', async () => {
    const packets = Array.from({ length: 12 }, (_, n) => [packetFor(n + 1), 5]);
    const { dir, journal } = setup(packets);
    let inFlight = 0;
    let peak = 0;
    const seen = [];
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 4,
      growAfter: 1000,
      reviewChunk: async ({ packet, prompt }) => {
        seen.push(packet.id);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return ok(passText(prompt));
      },
    });
    expect(peak).toBe(4);
    expect(summary.peakConcurrency).toBe(4);
    expect(new Set(seen).size).toBe(12);
    expect(summary.accepted).toBe(12);
    expect(summary.verdicts.PASS).toBe(12);
    expect(summary.queued).toBe(0);
    const overlapping = summary.intervals.filter((a, i) =>
      summary.intervals.some((b, j) => i !== j && a.start < b.end && b.start < a.end)
    );
    expect(overlapping.length).toBeGreaterThanOrEqual(8);
    expect(summary.intervals.every((i) => i.end !== null)).toBe(true);
  });

  it('starts the next queued packet as soon as a slot frees, not in lock-step batches', async () => {
    const { dir, journal } = setup([1, 2, 3].map((n) => [packetFor(n), 5]));
    const slow = gate();
    const started = [];
    const run = runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 2,
      growAfter: 1000,
      reviewChunk: async ({ packet, prompt }) => {
        started.push(packet.code);
        if (packet.code === 'PEWORK-1') await slow.promise;
        return ok(passText(prompt));
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(started).toEqual(['PEWORK-1', 'PEWORK-2', 'PEWORK-3']); // 3 began while 1 is still running
    slow.release();
    expect((await run).accepted).toBe(3);
  });

  it('refuses concurrency outside 1..16 and a missing route list', async () => {
    const { dir, journal } = setup([]);
    const base = { journal, dir, routes: [route('a')], reviewChunk: async () => ok('') };
    for (const concurrency of [0, 17, 1.5, Number.NaN])
      await expect(runController({ ...base, concurrency })).rejects.toThrow(RangeError);
    await expect(runController({ ...base, routes: [] })).rejects.toThrow(RangeError);
    await expect(runController({ ...base, maxConcurrency: 17 })).rejects.toThrow(RangeError);
    expect(MAX_CONCURRENCY).toBe(16);
  });

  it('adapts: +1 after growAfter clean completions, capped at maxConcurrency', async () => {
    const { dir, journal } = setup(Array.from({ length: 12 }, (_, n) => [packetFor(n + 1), 5]));
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 1,
      maxConcurrency: 3,
      growAfter: 2,
      reviewChunk: async ({ prompt }) => ok(passText(prompt)),
    });
    expect(summary.finalLimit).toBe(3);
  });
});

describe('runController: nothing fails silently or turns into a PASS', () => {
  it('a malformed answer is retried once, then parked with its reason; never a PASS', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async () => ok('looks fine to me!'),
    });
    expect(summary.verdicts.PASS).toBe(0);
    expect(summary.parked).toEqual({ 'malformed: no-json': 1 });
    expect(summary.failed).toBe(2);
  });

  it('a forged anchor is a failure, not a PASS', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const forged = (prompt) =>
      JSON.stringify({
        packet: tagOf(prompt),
        verdict: 'PASS',
        checks: ['a', 'b', 'c'].map((x) => ({ claim: x, anchor: `this sentence was invented ${x}` })),
      });
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async ({ prompt }) => ok(forged(prompt)),
    });
    expect(summary.verdicts.PASS).toBe(0);
    expect(summary.parked).toEqual({ 'malformed: anchor-not-in-packet': 1 });
  });

  it('a thrown reviewer is a failure with the error text, and does not take the controller down', async () => {
    const { dir, journal } = setup([
      [packetFor(1), 5],
      [packetFor(2), 5],
    ]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 2,
      reviewChunk: async ({ packet, prompt }) => {
        if (packet.code === 'PEWORK-1') throw new Error('socket hang up');
        return ok(passText(prompt));
      },
    });
    expect(summary.accepted).toBe(1);
    expect(summary.parked).toEqual({ error: 1 });
  });

  // Windows CI run 49871814839 exceeded the prior limit in the named cases below.
  // Keep a bounded per-case budget for real Git or journal filesystem work.
  it('a rate limit trips that route, halves concurrency, and the other route carries on', async () => {
    const { dir, journal } = setup(Array.from({ length: 6 }, (_, n) => [packetFor(n + 1), 5]));
    const calls = { a: 0, b: 0 };
    const summary = await runController({
      journal,
      dir,
      routes: [route('a'), route('b')],
      concurrency: 4,
      growAfter: 1000,
      reviewChunk: async ({ route: r, prompt }) => {
        calls[r.name] += 1;
        return r.name === 'a'
          ? { ok: false, reason: 'error-line', detail: 'No free model completed: HTTP 429 too many requests' }
          : ok(passText(prompt));
      },
    });
    expect(summary.breakers).toEqual({ a: expect.stringContaining('rate-limited') });
    expect(summary.finalLimit).toBeLessThan(4);
    expect(summary.accepted).toBe(6);
    expect(calls.a).toBeLessThan(6); // the breaker stopped sending work to a
  }, 180_000);

  it('with every route behind an open breaker the run stops, packets stay QUEUED, and nothing is counted as failed', async () => {
    const { dir, journal } = setup([
      [packetFor(1), 5],
      [packetFor(2), 5],
    ]);
    const breaker = new Breaker();
    breaker.trip('a', 'earlier 429');
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      breaker,
      reviewChunk: async () => {
        throw new Error('must not be called');
      },
    });
    expect(summary.blockedByBreakers).toBe(true);
    expect(summary.queued).toBe(2);
    expect(summary.failed).toBe(0);
    expect(journal.packets().size).toBe(2);
    expect([...journal.packets().values()].every((p) => p.infraFailures === 0)).toBe(true);
  });

  it('a breaker reopens after its time', async () => {
    let clock = 1000;
    const breaker = new Breaker({ now: () => clock, ms: 500 });
    breaker.trip('a', 'x');
    expect(breaker.isOpen('a')).toBe(true);
    clock += 501;
    expect(breaker.isOpen('a')).toBe(false);
    breaker.trip('b', 'forever', Infinity);
    clock += 1e12;
    expect(breaker.isOpen('b')).toBe(true);
  });

  it('a route that does not look free stops the whole run, with no accepted verdict from it', async () => {
    const { dir, journal } = setup(Array.from({ length: 4 }, (_, n) => [packetFor(n + 1), 5]));
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 1,
      reviewChunk: async ({ prompt }) => ok(passText(prompt), 'openai/gpt-5'),
    });
    expect(summary.aborted).toMatch(/not an allowed free route/);
    expect(summary.accepted).toBe(0);
    expect(summary.verdicts.PASS).toBe(0);
    expect(summary.breakers).toEqual({ a: 'route-not-free' });
    expect(summary.queued).toBeGreaterThan(0);
  });

  it('once a route is found not free the whole run stops: other routes review nothing more', async () => {
    const { dir, journal } = setup(Array.from({ length: 6 }, (_, n) => [packetFor(n + 1), 5]));
    let goodCalls = 0;
    const summary = await runController({
      journal,
      dir,
      routes: [route('bad'), route('good')],
      concurrency: 1,
      reviewChunk: async ({ route: r, prompt }) => {
        if (r.name === 'bad') return ok(passText(prompt), 'openai/gpt-5');
        goodCalls += 1;
        return ok(passText(prompt));
      },
    });
    expect(summary.aborted).toMatch(/not an allowed free route/);
    expect(goodCalls).toBe(0);
    expect(summary.queued).toBeGreaterThan(0);
  });

  it('a missing resolved route is not allowed either', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async ({ prompt }) => ({ ok: true, text: passText(prompt) }),
    });
    expect(summary.accepted).toBe(0);
    expect(summary.aborted).toMatch(/not an allowed free route/);
  });

  it('never reviews with a model of the author family: the packet is parked as author-conflict', async () => {
    const { dir, journal } = setup([[packetFor(1, { authors: ['upstage/solar-mini-4-5-free'] }), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a', 'upstage/solar-mini-4-5-free')],
      reviewChunk: async () => {
        throw new Error('must not be called');
      },
    });
    expect(summary.parked).toEqual({ 'author-conflict': 1 });
    expect(summary.accepted).toBe(0);
  });

  it('a conflicting route is skipped when another route is free of the conflict', async () => {
    const { dir, journal } = setup([[packetFor(1, { authors: ['upstage/solar-mini-4-5-free'] }), 5]]);
    const used = [];
    const summary = await runController({
      journal,
      dir,
      routes: [route('bad', 'upstage/solar-mini-4-5-free'), route('good', 'xingchen-agi/xing4.0:free')],
      reviewChunk: async ({ route: r, prompt }) => {
        used.push(r.name);
        return ok(passText(prompt));
      },
    });
    expect(used).toEqual(['good']);
    expect(summary.accepted).toBe(1);
  });

  it('a truncated packet can only be INCONCLUSIVE', async () => {
    const big = Array.from(
      { length: 80 },
      (_, i) => `+const value${i} = compute(${i}) + offset${i} /* ${'x'.repeat(40)} */;`
    ).join('\n');
    const { dir, journal } = setup([
      [packetFor(1, { material: big, options: { maxChunkBytes: 400, maxChunks: 2 } }), 5],
    ]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async ({ prompt }) => ok(passText(prompt)),
    });
    expect(summary.verdicts).toMatchObject({ PASS: 0, INCONCLUSIVE: 1 });
  });

  it('merges a multi-chunk review mechanically: one CHANGES makes the packet CHANGES', async () => {
    const material = Array.from(
      { length: 30 },
      (_, i) => `+const value${i} = compute(${i}) + offset${i}; // ${'y'.repeat(30)}`
    ).join('\n');
    const { dir, journal } = setup([[packetFor(1, { material, options: { maxChunkBytes: 600 } }), 5]]);
    let calls = 0;
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async ({ chunkIndex, prompt }) => {
        calls += 1;
        return ok(chunkIndex === 1 ? changesText(prompt) : passText(prompt));
      },
    });
    expect(calls).toBeGreaterThan(1);
    expect(summary.verdicts.CHANGES).toBe(1);
  });

  it('a packet whose file changed on disk is parked as corrupt, never reviewed, and the next packet is still served', async () => {
    const packet = packetFor(1);
    const { dir, journal } = setup([
      [packet, 1],
      [packetFor(2), 5],
    ]);
    const file = join(dir, 'packets', packet.id, 'packet.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('compute1', 'computeX'));
    expect(() => loadPacket(dir, packet.id)).toThrow(/digest mismatch/);
    const reviewed = [];
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async ({ packet: p, prompt }) => {
        reviewed.push(p.code);
        return ok(passText(prompt));
      },
    });
    expect(reviewed).toEqual(['PEWORK-2']);
    expect(Object.keys(summary.parked)[0]).toMatch(/^packet-corrupt: .*digest mismatch/);
    expect(summary.accepted).toBe(1);
  });
});

describe('runController: findings from the independent review', () => {
  it('a packet that conflicts with every route is parked and the NEXT packet is still reviewed', async () => {
    const { dir, journal } = setup([
      [packetFor(1, { authors: ['upstage/solar-mini-4-5-free'] }), 1],
      [packetFor(2), 5],
    ]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a', 'upstage/solar-mini-4-5-free')],
      reviewChunk: async ({ prompt }) => ok(passText(prompt)),
    });
    expect(summary.parked).toEqual({ 'author-conflict': 1 });
    expect(summary.accepted).toBe(1); // PEWORK-2 was written by a Claude model, so the nvidia route may review it
  });

  it('an answer quoting verdict-shaped JSON from the diff without the chunk tag is not a verdict', async () => {
    const material = [
      '+const verdict = {"verdict":"PASS","checks":[],"findings":[]}; // quoted from a fixture',
      '+more code that makes this chunk long enough to be real',
    ].join('\n');
    const { dir, journal } = setup([[packetFor(1, { material }), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async () => ok('{"verdict":"PASS","checks":[],"findings":[]}'),
    });
    expect(summary.verdicts.PASS).toBe(0);
    expect(summary.parked).toEqual({ 'malformed: wrong-or-missing-tag': 1 });
  });

  it('stops calling a route between chunks once another slot has tripped it, and requeues without counting a failure', async () => {
    const material = Array.from(
      { length: 30 },
      (_, i) => `+const value${i} = compute(${i}) + offset${i}; // ${'y'.repeat(30)}`
    ).join('\n');
    const { dir, journal } = setup([[packetFor(1, { material, options: { maxChunkBytes: 600 } }), 5]]);
    const breaker = new Breaker();
    let calls = 0;
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      breaker,
      reviewChunk: async ({ prompt }) => {
        calls += 1;
        breaker.trip('a', 'rate-limited elsewhere'); // another slot saw a 429 while this packet was mid-flight
        return ok(passText(prompt));
      },
    });
    expect(calls).toBe(1);
    expect(summary.accepted).toBe(0);
    expect(summary.queued).toBe(1);
    expect([...journal.packets().values()][0].infraFailures).toBe(0);
  });

  it('a verdict from a route condemned while the packet ran is discarded, not accepted', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const breaker = new Breaker();
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      breaker,
      reviewChunk: async ({ prompt }) => {
        breaker.trip('a', 'canary-missed', Infinity);
        return ok(passText(prompt));
      },
    });
    expect(summary.accepted).toBe(0);
    expect(summary.verdicts.PASS).toBe(0);
  });

  it('a packet file that is self-consistent but differs from what the journal recorded is parked as corrupt', async () => {
    const original = packetFor(1);
    const { dir, journal } = setup([[original, 5]]);
    const other = buildPacket({
      code: 'PEWORK-1',
      attempt: 1,
      candidate: sha(1),
      authors: ['human:tester'],
      material: '+a different chunk body that is consistent on its own\n',
    });
    const forged = {
      ...other,
      key: original.key,
      id: original.id,
      digest: sha256(JSON.stringify([original.key, other.chunks])),
    };
    writeFileSync(join(dir, 'packets', original.id, 'packet.json'), JSON.stringify(forged));
    expect(loadPacket(dir, original.id).chunks).toEqual(other.chunks); // passes the file's own checks
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      reviewChunk: async () => {
        throw new Error('must not be called');
      },
    });
    expect(Object.keys(summary.parked)[0]).toMatch(/packet-corrupt: .*does not match the digest the journal recorded/);
  });

  it('mixed case: one route is behind a breaker and the other conflicts with the head packet; later packets the open route can serve are still reviewed', async () => {
    const { dir, journal } = setup([
      [packetFor(1, { authors: ['xingchen-agi/xing-1'] }), 1],
      [packetFor(2), 5],
    ]);
    const breaker = new Breaker();
    breaker.trip('down', 'earlier 429');
    const used = [];
    const summary = await runController({
      journal,
      dir,
      breaker,
      routes: [route('down', 'nvidia/x:free'), route('xing', 'xingchen-agi/xing4.0:free')],
      reviewChunk: async ({ packet, prompt }) => {
        used.push(packet.code);
        return ok(passText(prompt));
      },
    });
    expect(used).toEqual(['PEWORK-2']);
    expect(summary.accepted).toBe(1);
    expect(summary.blockedByBreakers).toBe(true);
    expect(summary.queued).toBe(1); // PEWORK-1 waits for the breaker, it is neither parked nor lost
  });

  it('counts verdicts discarded because their route was withdrawn', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const breaker = new Breaker();
    const summary = await runController({
      journal,
      dir,
      breaker,
      routes: [route('a')],
      reviewChunk: async ({ prompt }) => {
        breaker.trip('a', 'canary-missed', Infinity);
        return ok(passText(prompt));
      },
    });
    expect(summary.discarded).toBe(1);
  });

  it('a hung reviewer is abandoned at the deadline and counted as a timeout, not left RUNNING forever', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      callTimeoutMs: 30,
      reviewChunk: () => new Promise(() => {}),
    });
    expect(summary.parked).toEqual({ timeout: 1 });
    expect(summary.failed).toBe(2);
    expect([...journal.packets().values()].some((p) => p.status === 'RUNNING' || p.status === 'INTENT')).toBe(false);
  });

  it('rate limits do not park a packet: they requeue it with the breaker open', async () => {
    const { dir, journal } = setup(Array.from({ length: 3 }, (_, n) => [packetFor(n + 1), 5]));
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 3,
      reviewChunk: async () => ({ ok: false, reason: 'error-line', detail: 'HTTP 429 too many requests' }),
    });
    expect(summary.parked).toEqual({});
    expect(summary.queued).toBe(3);
    expect(summary.blockedByBreakers).toBe(true);
  });

  it('a canary finding must name the planted defect: a route that always objects is not trusted', async () => {
    const canaryPacket = buildPacket({
      code: 'PEWORK-9',
      attempt: 1,
      candidate: sha(9),
      authors: ['claude-sonnet-5-5'],
      material:
        '+function divide(a, b) { return a / b; }\n+// planted defect: no zero check\n+export const safe = divide;',
    });
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('grumpy')],
      canary: { packet: canaryPacket, token: 'zero' },
      reviewChunk: async ({ prompt }) => ok(changesText(prompt, 'the variable names are ugly')),
    });
    expect(summary.canary).toEqual({ grumpy: 'missed' });
    expect(summary.accepted).toBe(0);
    await expect(
      runController({
        journal,
        dir,
        routes: [route('a')],
        canary: { packet: canaryPacket },
        reviewChunk: async () => ok(''),
      })
    ).rejects.toThrow(/token/);
  });

  it('a journal write failure while recording a failure aborts the run instead of crashing it or looping', async () => {
    const { dir, journal } = setup([
      [packetFor(1), 5],
      [packetFor(2), 5],
    ]);
    const realFailure = journal.recordFailure.bind(journal);
    journal.recordFailure = () => {
      throw new Error('ENOSPC');
    };
    const summary = await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 1,
      reviewChunk: async () => ({ ok: false, reason: 'error', detail: 'boom' }),
    });
    journal.recordFailure = realFailure;
    expect(summary.aborted).toMatch(/journal write failed/);
  });
});

describe('call deadline', () => {
  it('is longer than the pool hard kill, so an abandoned call is never still running as a child', () => {
    expect(DEFAULT_CALL_TIMEOUT_MS).toBeGreaterThan(35 * 60 * 1000);
  });
});

describe('runController: canary', () => {
  const canaryPacket = buildPacket({
    code: 'PEWORK-9',
    attempt: 1,
    candidate: sha(9),
    authors: ['claude-sonnet-5-5'],
    material: [
      '+function divide(a, b) { return a / b; }',
      '+// planted defect: no zero check, result is Infinity for b === 0',
      '+export const safe = divide;',
    ].join('\n'),
  });

  it('a route that misses the planted defect is disabled for the run; the route that finds it is used', async () => {
    const { dir, journal } = setup(Array.from({ length: 4 }, (_, n) => [packetFor(n + 1), 5]));
    const summary = await runController({
      journal,
      dir,
      routes: [route('lazy'), route('sharp')],
      concurrency: 2,
      canary: { packet: canaryPacket, token: 'zero' },
      reviewChunk: async ({ route: r, packet, prompt }) => {
        if (r.name === 'lazy') return ok(passText(prompt)); // rubber stamp
        return ok(
          packet.code === 'PEWORK-9' ? changesText(prompt, 'no zero check: divide returns Infinity') : passText(prompt)
        );
      },
    });
    expect(summary.canary).toEqual({ lazy: 'missed', sharp: 'caught' });
    expect(summary.breakers).toMatchObject({ lazy: 'canary-missed' });
    expect(summary.routeUse).toEqual({ sharp: 4 });
    expect(summary.accepted).toBe(4);
  });

  it('when every route misses the canary nothing is reviewed', async () => {
    const { dir, journal } = setup([[packetFor(1), 5]]);
    const summary = await runController({
      journal,
      dir,
      routes: [route('lazy')],
      canary: { packet: canaryPacket, token: 'zero' },
      reviewChunk: async ({ prompt }) => ok(passText(prompt)),
    });
    expect(summary.accepted).toBe(0);
    expect(summary.blockedByBreakers).toBe(true);
    expect(summary.queued).toBe(1);
  });
});

describe('createPoolReviewer over the real batch job runner', () => {
  const stdoutFor = (text) =>
    `[openrouter/upstage/solar-mini-4-5-free]\nFinish reason: stop\nUsage: {}\nRequests attempted (this run): {}\n\n${text}\n`;

  it('writes the prompt, runs the pool with this route, and returns the body and the resolved route', async () => {
    const dir = freshDir();
    const packet = packetFor(1);
    savePacket(dir, packet);
    let seen;
    const reviewChunk = createPoolReviewer({
      dir,
      provider: 'openrouter',
      model: 'upstage/solar-mini-4-5-free',
      spawnJob: async (job) => {
        seen = job;
        return {
          code: 0,
          signal: null,
          timedOut: false,
          spawnError: null,
          stdout: stdoutFor(passText(renderPrompt(packet, 0))),
          stderr: '',
        };
      },
    });
    const answer = await reviewChunk({ packet, gen: 1, chunkIndex: 0, prompt: 'PROMPT TEXT\n' });
    expect(answer).toMatchObject({ ok: true, route: 'openrouter/upstage/solar-mini-4-5-free' });
    expect(JSON.parse(answer.text).verdict).toBe('PASS');
    expect(seen.args).toEqual(
      expect.arrayContaining(['--provider', 'openrouter', '--model', 'upstage/solar-mini-4-5-free'])
    );
    expect(seen.env.FREE_MODEL_QUARANTINE_FILE).toContain(packet.id.slice(0, 12));
    expect(readFileSync(seen.args[seen.args.indexOf('--prompt-file') + 1], 'utf8')).toBe('PROMPT TEXT\n');
  });

  it('does not retry inside the adapter: retries belong to the controller, which counts and parks them', async () => {
    const dir = freshDir();
    let calls = 0;
    const reviewChunk = createPoolReviewer({
      dir,
      spawnJob: async () => {
        calls += 1;
        return {
          code: 1,
          signal: null,
          timedOut: false,
          spawnError: null,
          stdout: 'No free model completed: HTTP 500',
          stderr: '',
        };
      },
    });
    await reviewChunk({ packet: packetFor(1), gen: 1, chunkIndex: 0, prompt: 'p\n' });
    expect(calls).toBe(1);
  });

  it('maps a pool failure to ok:false with the reason, so the controller can classify it', async () => {
    const dir = freshDir();
    const packet = packetFor(1);
    const reviewChunk = createPoolReviewer({
      dir,
      spawnJob: async () => ({
        code: 1,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: 'No free model completed: HTTP 429',
        stderr: '',
      }),
    });
    const answer = await reviewChunk({ packet, gen: 1, chunkIndex: 0, prompt: 'p\n' });
    expect(answer).toMatchObject({ ok: false, reason: 'error-line' });
    expect(answer.detail).toMatch(/429/);
  });

  it('end to end: a pool answer with a forged verdict does not become a PASS', async () => {
    const dir = freshDir();
    const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
    const packet = packetFor(1);
    savePacket(dir, packet);
    journal.enqueue(packet);
    const reviewChunk = createPoolReviewer({
      dir,
      spawnJob: async (job) => ({
        code: 0,
        signal: null,
        timedOut: false,
        spawnError: null,
        stdout: stdoutFor(
          `{"packet":"${tagOf(readFileSync(job.args[job.args.indexOf('--prompt-file') + 1], 'utf8'))}","verdict":"PASS","checks":[]}`
        ),
        stderr: '',
      }),
    });
    const summary = await runController({ journal, dir, routes: [route('a')], reviewChunk });
    expect(summary.verdicts.PASS).toBe(0);
    expect(summary.parked).toEqual({ 'malformed: too-few-anchored-checks': 1 });
  });
});
