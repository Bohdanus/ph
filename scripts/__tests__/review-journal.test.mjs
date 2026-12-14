import { appendFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ControllerLockError,
  MAX_INFRA_FAILURES,
  MAX_RATE_LIMIT_REQUEUES,
  MAX_RESTARTS,
  ReviewJournal,
  parseJournal,
  reduceEvents,
} from '../lib/review-journal.mjs';
import { buildPacket } from '../lib/review-packet.mjs';

const dirs = [];
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-journal-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let tick = 1000;
const clock = () => (tick += 1);
const sha = (n) => n.toString(16).padStart(40, '0');
const packetFor = (n, extra = {}) =>
  buildPacket({
    code: `PEWORK-${n}`,
    attempt: 1,
    candidate: sha(n),
    authors: ['human:tester'],
    material: `material for ${n}\n${extra.suffix ?? ''}`,
  });
const open = (dir, options = {}) =>
  new ReviewJournal({ dir, agent: 'ctl', host: 'h1', clock, pid: 4242, pidAlive: () => true, ...options }).open();

describe('controller lock', () => {
  it('refuses a second controller while the holder is alive, and releases on close', () => {
    const dir = freshDir();
    const first = open(dir);
    expect(() => open(dir, { pid: 5555 })).toThrow(ControllerLockError);
    first.close();
    const second = open(dir, { pid: 5555 });
    second.close();
  });

  it('takes over a lock whose holder is dead on the same host, and bumps the epoch', () => {
    const dir = freshDir();
    const first = open(dir);
    first.enqueue(packetFor(1));
    // simulate a crash: the lock file stays, the process is gone
    const crashed = JSON.parse(readFileSync(join(dir, 'controller.lock'), 'utf8'));
    expect(crashed.pid).toBe(4242);
    const second = open(dir, { pid: 6000, pidAlive: () => false });
    expect(second.epoch).toBeGreaterThan(first.epoch);
    second.close();
  });

  it('never takes over a lock from another host, even if the pid looks dead', () => {
    const dir = freshDir();
    open(dir, { host: 'mac' });
    expect(() => open(dir, { host: 'windows', pidAlive: () => false })).toThrow(/another review controller/);
  });

  it('refuses an unreadable lock instead of guessing', () => {
    const dir = freshDir();
    open(dir).close();
    writeFileSync(join(dir, 'controller.lock'), 'not json');
    expect(() => open(dir)).toThrow(/unreadable/);
  });
});

describe('enqueue', () => {
  it('is idempotent per key and digest', () => {
    const journal = open(freshDir());
    expect(journal.enqueue(packetFor(1)).status).toBe('queued');
    expect(journal.enqueue(packetFor(1)).status).toBe('duplicate');
    expect(journal.events().filter((e) => e.event === 'packet')).toHaveLength(1);
  });

  it('a changed digest under the same key voids the old verdict and requeues', () => {
    const journal = open(freshDir());
    const original = packetFor(1);
    journal.enqueue(original);
    const claim = journal.claimNext();
    journal.recordVerdict(claim.id, claim.gen, { verdict: 'PASS' });
    expect(journal.packet(original.id).status).toBe('ACCEPTED');
    expect(journal.enqueue(packetFor(1, { suffix: 'moved' })).status).toBe('digest-changed');
    expect(journal.packet(original.id)).toMatchObject({ status: 'QUEUED', verdict: null });
  });

  it('a new candidate for the same ticket and purpose supersedes the old packet and voids its PASS', () => {
    const journal = open(freshDir());
    const old = packetFor(1);
    journal.enqueue(old);
    const claim = journal.claimNext();
    journal.recordVerdict(claim.id, claim.gen, { verdict: 'PASS' });
    const next = buildPacket({
      code: 'PEWORK-1',
      attempt: 1,
      candidate: sha(999),
      authors: ['human:tester'],
      material: 'new candidate',
    });
    journal.enqueue(next);
    expect(journal.packet(old.id)).toMatchObject({ status: 'SUPERSEDED', verdict: null });
    expect(journal.packet(next.id).status).toBe('QUEUED');
    expect(journal.claimNext().id).toBe(next.id);
  });

  it('does not supersede a different ticket or a different purpose', () => {
    const journal = open(freshDir());
    const a = packetFor(1);
    journal.enqueue(a);
    journal.enqueue(packetFor(2));
    journal.enqueue(
      buildPacket({
        code: 'PEWORK-1',
        attempt: 1,
        candidate: sha(1),
        authors: ['human:tester'],
        purpose: 'evidence-check',
        material: 'e',
      })
    );
    expect(journal.packet(a.id).status).toBe('QUEUED');
  });
});

describe('claimNext ordering and fairness', () => {
  it('serves the best priority first, then the oldest, then the lower ticket number', () => {
    const journal = open(freshDir(), { agingEvery: 0 });
    journal.enqueue(packetFor(30), { priority: 5 });
    journal.enqueue(packetFor(10), { priority: 5 });
    journal.enqueue(packetFor(20), { priority: 1 });
    expect([journal.claimNext(), journal.claimNext(), journal.claimNext()].map((c) => c.code)).toEqual([
      'PEWORK-20',
      'PEWORK-30',
      'PEWORK-10',
    ]);
    expect(journal.claimNext()).toBeNull();
  });

  it('a stream of P0 packets cannot starve the oldest ordinary packet: every 4th claim takes the oldest', () => {
    const journal = open(freshDir(), { agingEvery: 4 });
    journal.enqueue(packetFor(1), { priority: 5 }); // the aged ordinary packet, enqueued first
    for (let n = 100; n < 110; n += 1) journal.enqueue(packetFor(n), { priority: 0 });
    const order = Array.from({ length: 4 }, () => journal.claimNext().code);
    expect(order).toEqual(['PEWORK-100', 'PEWORK-101', 'PEWORK-102', 'PEWORK-1']);
  });

  it('never hands the same packet to two claims', () => {
    const journal = open(freshDir());
    for (let n = 1; n <= 12; n += 1) journal.enqueue(packetFor(n));
    const codes = Array.from({ length: 12 }, () => journal.claimNext().code);
    expect(new Set(codes).size).toBe(12);
    expect(journal.claimNext()).toBeNull();
  });
});

describe('generations, restarts and stale results', () => {
  it('a restart between intent and launch abandons that generation and requeues; the old result is evidence only', () => {
    const dir = freshDir();
    const first = open(dir);
    const packet = packetFor(1);
    first.enqueue(packet);
    const claim = first.claimNext(); // intent written, then the "crash" before launched
    first.close();

    const second = open(dir);
    expect(second.events().some((e) => e.event === 'abandoned' && e.gen === 1)).toBe(true);
    expect(second.packet(packet.id)).toMatchObject({ status: 'QUEUED', gen: 1, restarts: 1 });
    // the worker of generation 1 finishes late:
    expect(second.recordVerdict(packet.id, claim.gen, { verdict: 'PASS' })).toEqual({
      accepted: false,
      reason: 'stale-generation',
    });
    expect(second.events().at(-1)).toMatchObject({ event: 'stale-result', gen: 1 });
    expect(second.packet(packet.id).status).toBe('QUEUED');
    // generation 2 is dispatched and accepted
    const again = second.claimNext();
    expect(again.gen).toBe(2);
    second.launched(packet.id, 2, { route: 'r' });
    expect(second.recordVerdict(packet.id, 2, { verdict: 'CHANGES' })).toEqual({ accepted: true });
    expect(second.packet(packet.id)).toMatchObject({ status: 'ACCEPTED', verdict: { verdict: 'CHANGES' } });
  });

  it('a stale result can never overwrite an accepted newer generation', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    journal.claimNext();
    journal.recordFailure(packet.id, 1, 'timeout');
    const second = journal.claimNext();
    expect(second.gen).toBe(2);
    expect(journal.recordVerdict(packet.id, 2, { verdict: 'PASS' }).accepted).toBe(true);
    expect(journal.recordVerdict(packet.id, 1, { verdict: 'CHANGES' }).accepted).toBe(false);
    expect(journal.packet(packet.id).verdict).toEqual({ verdict: 'PASS' });
  });

  it('a packet that keeps crashing the controller is parked, not retried forever', () => {
    const dir = freshDir();
    const packet = packetFor(1);
    let journal = open(dir);
    journal.enqueue(packet);
    for (let i = 0; i < MAX_RESTARTS; i += 1) {
      journal.claimNext();
      journal.close();
      journal = open(dir);
    }
    expect(journal.packet(packet.id)).toMatchObject({ status: 'PARKED', reason: 'abandoned-by-restart' });
    expect(journal.claimNext()).toBeNull();
  });

  it('infrastructure failures requeue until the limit, then park with the reason', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    for (let i = 1; i <= MAX_INFRA_FAILURES; i += 1) {
      const claim = journal.claimNext();
      expect(claim.gen).toBe(i);
      expect(journal.recordFailure(packet.id, claim.gen, 'timeout').accepted).toBe(true);
    }
    expect(journal.packet(packet.id)).toMatchObject({
      status: 'PARKED',
      reason: 'timeout',
      infraFailures: MAX_INFRA_FAILURES,
    });
    expect(journal.claimNext()).toBeNull();
  });

  it('a failure report from an old generation does not requeue or park the live one', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    journal.claimNext();
    journal.recordFailure(packet.id, 1, 'timeout');
    journal.claimNext();
    expect(journal.recordFailure(packet.id, 1, 'late timeout')).toEqual({
      accepted: false,
      reason: 'stale-generation',
    });
    expect(journal.packet(packet.id)).toMatchObject({ status: 'INTENT', gen: 2, infraFailures: 1 });
  });

  it('launched is ignored for a stale generation', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    journal.claimNext();
    journal.recordFailure(packet.id, 1, 'x');
    journal.claimNext();
    journal.launched(packet.id, 1);
    expect(journal.packet(packet.id).status).toBe('INTENT');
    journal.launched(packet.id, 2);
    expect(journal.packet(packet.id).status).toBe('RUNNING');
  });

  it('publishing is idempotent and only for an accepted live generation', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    const claim = journal.claimNext();
    expect(journal.recordPublished(packet.id, claim.gen, 'PEMSG-1')).toEqual({
      accepted: false,
      reason: 'not-accepted',
    });
    journal.recordVerdict(packet.id, claim.gen, { verdict: 'PASS' });
    expect(journal.recordPublished(packet.id, claim.gen, 'PEMSG-1')).toEqual({ accepted: true, replay: false });
    expect(journal.recordPublished(packet.id, claim.gen, 'PEMSG-1')).toEqual({ accepted: true, replay: true });
    expect(journal.recordPublished(packet.id, claim.gen, 'PEMSG-2').accepted).toBe(false);
    expect(journal.packet(packet.id)).toMatchObject({ status: 'PUBLISHED', published: 'PEMSG-1' });
  });
});

describe('durability', () => {
  it('state survives close and reopen exactly (the journal is the source of truth)', () => {
    const dir = freshDir();
    const first = open(dir);
    const packet = packetFor(1);
    first.enqueue(packet);
    const claim = first.claimNext();
    first.recordVerdict(packet.id, claim.gen, { verdict: 'PASS' });
    first.close();
    const second = open(dir);
    expect(second.packet(packet.id)).toMatchObject({ status: 'ACCEPTED', gen: 1, verdict: { verdict: 'PASS' } });
    expect(second.events().map((e) => e.seq)).toEqual(second.events().map((_, i) => i + 1));
  });

  it('an epoch is never reused: a clean restart after a clean close still gets a higher epoch', () => {
    const dir = freshDir();
    const first = open(dir);
    first.enqueue(packetFor(1));
    const firstEpoch = first.epoch;
    first.close();
    const second = open(dir);
    expect(second.epoch).toBeGreaterThan(firstEpoch);
    second.enqueue(packetFor(2));
    expect(second.events().at(-1).epoch).toBe(second.epoch);
  });

  it('every event is one line with a monotonic seq and the controller epoch', () => {
    const dir = freshDir();
    const journal = open(dir);
    journal.enqueue(packetFor(1));
    journal.claimNext();
    const lines = readFileSync(join(dir, 'journal.ndjson'), 'utf8')
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.event)).toEqual(['packet', 'intent']);
    expect(lines.every((l) => l.epoch === journal.epoch && Number.isInteger(l.seq))).toBe(true);
  });

  it('tolerates one torn final line from a crash mid-write, but not corruption in the middle', () => {
    const dir = freshDir();
    const journal = open(dir);
    journal.enqueue(packetFor(1));
    journal.close();
    appendFileSync(join(dir, 'journal.ndjson'), '{"seq":2,"event":"inte');
    const reopened = open(dir);
    expect(reopened.packets().size).toBe(1);
    reopened.close();
    expect(() => parseJournal('{"a":1}\nnot json\n{"b":2}\n')).toThrow(/corrupt at line 2/);
    expect(parseJournal('{"a":1}\n{"b":')).toEqual([{ a: 1 }]);
  });

  it('reduceEvents ignores events for unknown packets and evidence events', () => {
    const packets = reduceEvents([
      { event: 'verdict', packetId: 'zzz', gen: 1 },
      { event: 'chunk', packetId: 'zzz' },
    ]);
    expect(packets.size).toBe(0);
  });

  it('after a torn tail, appending and reopening again still works: the fragment is cut, not glued to the next event', () => {
    const dir = freshDir();
    const first = open(dir);
    first.enqueue(packetFor(1));
    first.close();
    appendFileSync(join(dir, 'journal.ndjson'), '{"seq":9,"event":"inte');
    const second = open(dir);
    second.enqueue(packetFor(2)); // the append that used to be glued onto the fragment
    expect(second.events().some((e) => e.event === 'torn-tail-dropped')).toBe(true);
    second.close();
    const third = open(dir);
    expect(third.packets().size).toBe(2);
    third.close();
    expect(readFileSync(join(dir, 'journal.ndjson'), 'utf8').endsWith('\n')).toBe(true);
  });

  it('a final line that is complete JSON but lacks its newline is kept and terminated', () => {
    const dir = freshDir();
    const first = open(dir);
    first.enqueue(packetFor(1));
    first.close();
    const file = join(dir, 'journal.ndjson');
    writeFileSync(file, readFileSync(file, 'utf8').trimEnd());
    const second = open(dir);
    expect(second.packets().size).toBe(1);
    second.enqueue(packetFor(2));
    second.close();
    expect(open(dir).packets().size).toBe(2);
  });
});

describe('lock safety', () => {
  const lockFile = (dir) => join(dir, 'controller.lock');

  it('a starter that cannot get the takeover guard refuses and leaves the lock alone; a stale guard is cleared', () => {
    const dir = freshDir();
    const dead = JSON.stringify({ pid: 111, host: 'h1', epoch: 1, token: 'dead' });
    writeFileSync(lockFile(dir), dead);
    writeFileSync(`${lockFile(dir)}.takeover`, 'other starter');
    expect(() => open(dir, { pid: 333, pidAlive: () => false })).toThrow(/taking over/);
    expect(readFileSync(lockFile(dir), 'utf8')).toBe(dead);
    utimesSync(`${lockFile(dir)}.takeover`, new Date(0), new Date(0)); // the other starter died long ago
    expect(() => open(dir, { pid: 333, pidAlive: () => false })).toThrow(/taking over/); // clears it, still refuses this once
    const journal = open(dir, { pid: 333, pidAlive: () => false });
    expect(journal.epoch).toBe(2);
    journal.close();
  });

  it('close() never removes a lock that now belongs to someone else', () => {
    const dir = freshDir();
    const journal = open(dir);
    writeFileSync(lockFile(dir), JSON.stringify({ pid: 9, host: 'h1', epoch: 1, token: 'someone-else' }));
    journal.close();
    expect(JSON.parse(readFileSync(lockFile(dir), 'utf8')).token).toBe('someone-else');
  });

  it('a journal that cannot be read does not leave the lock behind', () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'journal.ndjson'), '{"a":1}\nnot json\n{"b":2}\n');
    expect(() => open(dir)).toThrow(/corrupt/);
    expect(() => readFileSync(lockFile(dir), 'utf8')).toThrow(/ENOENT/);
  });

  it('losing the take-over race to a starter that already replaced the stale lock refuses, and restores that lock', () => {
    const dir = freshDir();
    const stale = JSON.stringify({ pid: 111, host: 'h1', epoch: 1, token: 'dead' });
    writeFileSync(lockFile(dir), stale);
    const fresh = JSON.stringify({ pid: 222, host: 'h1', epoch: 2, token: 'winner' });
    let swapped = false;
    const pidAlive = (pid) => {
      if (pid === 111 && !swapped) {
        swapped = true;
        writeFileSync(lockFile(dir), fresh); // the winner replaces the stale lock after we judged it dead
      }
      return false;
    };
    expect(() => open(dir, { pid: 333, pidAlive })).toThrow(ControllerLockError);
    expect(JSON.parse(readFileSync(lockFile(dir), 'utf8')).token).toBe('winner');
  });
});

describe('parking, unparking and supersede order', () => {
  it('a rate-limited failure requeues without counting, so a 429 burst cannot park a packet', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    for (let i = 1; i <= MAX_INFRA_FAILURES + 2; i += 1) {
      const claim = journal.claimNext();
      journal.recordFailure(packet.id, claim.gen, 'rate-limited: 429', { rateLimited: true });
    }
    expect(journal.packet(packet.id)).toMatchObject({ status: 'QUEUED', infraFailures: 0 });
  });

  it('text that always looks like a rate limit still parks after a bounded number of requeues', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    for (let i = 0; i < MAX_RATE_LIMIT_REQUEUES; i += 1) {
      journal.recordFailure(packet.id, journal.claimNext().gen, 'rate-limited: quota', { rateLimited: true });
    }
    expect(journal.packet(packet.id)).toMatchObject({ status: 'PARKED', infraFailures: 0 });
  });

  it('unpark returns a parked packet to the queue with fresh counters; it refuses anything not parked', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    for (let i = 0; i < MAX_INFRA_FAILURES; i += 1)
      journal.recordFailure(packet.id, journal.claimNext().gen, 'timeout');
    expect(journal.packet(packet.id).status).toBe('PARKED');
    expect(journal.unpark(packet.id)).toEqual({ accepted: true });
    expect(journal.packet(packet.id)).toMatchObject({ status: 'QUEUED', infraFailures: 0, restarts: 0 });
    expect(journal.unpark(packet.id)).toEqual({ accepted: false, reason: 'not-parked' });
    expect(journal.unpark('nope')).toEqual({ accepted: false, reason: 'not-parked' });
  });

  it('a changed digest resets the failure counters, so one failure does not re-park it', () => {
    const journal = open(freshDir());
    const packet = packetFor(1);
    journal.enqueue(packet);
    for (let i = 0; i < MAX_INFRA_FAILURES; i += 1)
      journal.recordFailure(packet.id, journal.claimNext().gen, 'timeout');
    expect(journal.packet(packet.id).status).toBe('PARKED');
    expect(journal.enqueue({ ...packet, digest: 'changed' }).status).toBe('digest-changed');
    expect(journal.packet(packet.id)).toMatchObject({ status: 'QUEUED', infraFailures: 0 });
  });

  it('an older attempt arriving late is the one that is superseded; the newer packet and its verdict stay', () => {
    const journal = open(freshDir());
    const newer = buildPacket({
      code: 'PEWORK-1',
      attempt: 2,
      candidate: sha(2),
      authors: ['human:tester'],
      material: 'new',
    });
    const older = buildPacket({
      code: 'PEWORK-1',
      attempt: 1,
      candidate: sha(1),
      authors: ['human:tester'],
      material: 'old',
    });
    journal.enqueue(newer);
    const claim = journal.claimNext();
    journal.recordVerdict(newer.id, claim.gen, { verdict: 'PASS' });
    expect(journal.enqueue(older).status).toBe('superseded-on-arrival');
    expect(journal.packet(older.id).status).toBe('SUPERSEDED');
    expect(journal.packet(newer.id)).toMatchObject({ status: 'ACCEPTED' });
  });
});
