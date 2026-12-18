import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { acquire } from '../lib/ph-lock/index.mjs';
import { processStartToken } from '../lib/process-identity.mjs';
import {
  MAX_RECREATIONS,
  createTicket,
  formatQueuePlace,
  liveTickets,
  parseTicketStaleMs,
  queuePosition,
  removeTicket,
  ticketDirectory,
  ticketOwnerLive,
  touchTicket,
  waitForTurn,
} from '../lib/ph-lock/queue.mjs';

vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LOCK_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/index.mjs')).href;
const QUEUE_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/queue.mjs')).href;
const CLASS = 'e2e';
const quiet = () => {};
const dirs = new Set();
const children = new Set();

afterEach(() => {
  // Only the children this file started, by handle: never by name.
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  children.clear();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.clear();
});

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ph-lock-fair-'));
  dirs.add(dir);
  const lockDir = path.join(dir, 'locks');
  return { dir, lockDir, env: { ...process.env, PH_LOCK_DIR: lockDir } };
}

const ticketFiles = (lockDir) => {
  try {
    return readdirSync(ticketDirectory(lockDir, CLASS)).filter((name) => name.endsWith('.ticket'));
  } catch {
    return [];
  }
};

async function until(predicate, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function startNode(source, env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.out = '';
  child.stdout.on('data', (chunk) => {
    child.out += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    child.out += chunk.toString();
  });
  child.closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  return child;
}

/** A process that takes the slot, reports ACQ, holds it until it reads "release", and exits. */
function waiter(name, env, { options = '{}', extra = '' } = {}) {
  return startNode(
    `
    import { acquire } from ${JSON.stringify(LOCK_MODULE)};
    const lock = await acquire(${JSON.stringify(CLASS)}, { cwd: process.cwd(), command: ${JSON.stringify(name)}, log: () => {}, ...${options} });
    console.log('ACQ ' + ${JSON.stringify(name)} + ' ' + lock.protected + ' ' + (lock.reason ?? '') + ' ' + Date.now());
    ${extra}
    process.stdin.setEncoding('utf8');
    await new Promise((resolve) => process.stdin.on('data', (d) => d.includes('release') && resolve()));
    await lock.release();
    console.log('REL ' + Date.now());
    process.exit(0);
    `,
    env
  );
}

const acquired = (child) => /ACQ \S+ true/.test(child.out);
const stamp = (child, tag) => Number(new RegExp(`${tag} .*?(\\d{13})`).exec(child.out)?.[1]);
const release = (child) => child.stdin.write('release\n');

describe('ph-lock: FIFO ticket order (PEWORK-949)', () => {
  it('lets waiters take the slot in arrival order under contention', async () => {
    const { lockDir, env } = fixture();
    const holder = waiter('holder', env);
    await until(() => acquired(holder), 'holder');
    const names = ['w1', 'w2', 'w3', 'w4'];
    const waiters = [];
    for (const name of names) {
      waiters.push(waiter(name, env));
      // Arrival is the moment the ticket exists; the next waiter starts only after it.
      await until(() => ticketFiles(lockDir).length === waiters.length, `ticket of ${name}`);
    }
    release(holder);
    for (const [index, child] of waiters.entries()) {
      await until(() => acquired(child), `${names[index]} to take the slot`);
      // Nobody behind it may have taken the slot meanwhile.
      for (const later of waiters.slice(index + 1)) expect(acquired(later)).toBe(false);
      release(child);
    }
    const order = waiters.map((child) => stamp(child, 'ACQ \\S+ true \\S*'));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('is not blocked by a waiter that was killed while queued (liveness proof, not age)', async () => {
    const { lockDir, env } = fixture();
    const holder = waiter('holder', env);
    await until(() => acquired(holder), 'holder');
    const doomed = waiter('doomed', env);
    await until(() => ticketFiles(lockDir).length === 1, 'doomed ticket');
    const survivor = waiter('survivor', env);
    await until(() => ticketFiles(lockDir).length === 2, 'survivor ticket');
    doomed.kill('SIGKILL');
    await doomed.closed;
    // The dead waiter's ticket is still on disk (nobody cleaned it): only the survivor's proof pass removes it.
    release(holder);
    await until(() => acquired(survivor), 'survivor to take the slot');
    expect(ticketFiles(lockDir)).toEqual([]);
    release(survivor);
  });

  it('keeps the place of a live waiter however old its ticket is', async () => {
    const { lockDir } = fixture();
    const old = createTicket(lockDir, CLASS, { cmd: 'old but alive' });
    const longAgo = new Date('2000-01-01T00:00:00Z');
    utimesSync(old.path, longAgo, longAgo);
    // The record itself says it is ancient too: only the owner's liveness may retire it.
    writeFileSync(
      old.path,
      JSON.stringify({ seq: old.seq, id: old.id, pid: process.pid, cmd: 'old', createdAt: longAgo.toISOString() })
    );
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    const ref = { ticket: mine };
    const outcome = await waitForTurn(lockDir, CLASS, ref, { deadline: Date.now() + 600, pollMs: 20 });
    expect(outcome).toBe('max-wait');
    expect(existsSync(old.path)).toBe(true);
    removeTicket(old);
    expect(await waitForTurn(lockDir, CLASS, ref, { pollMs: 20 })).toBe('head');
    removeTicket(ref.ticket);
  });

  it('treats a reused pid (different start token) and a gone pid as dead, and a matching one as live', () => {
    const live = { id: 'a', pid: process.pid, startToken: 'token-1' };
    expect(ticketOwnerLive(live, { tokenOf: () => 'token-1' })).toBe(true);
    expect(ticketOwnerLive(live, { tokenOf: () => 'token-2' })).toBe(false);
    expect(ticketOwnerLive(live, { tokenOf: () => null })).toBe(true);
    expect(ticketOwnerLive({ id: 'b', pid: 2 ** 22 + 12345, startToken: 'x' }, { tokenOf: () => 'x' })).toBe(false);
    expect(ticketOwnerLive({ id: 'c', pid: 'nope' })).toBeNull();
    expect(ticketOwnerLive(null)).toBeNull();
  });

  it('hands the slot over without a gap: the next keeper is already queued before the holder releases', async () => {
    const { lockDir, env } = fixture();
    const holder = waiter('holder', env);
    await until(() => acquired(holder), 'holder');
    const queuedOptions = `{ onWait: () => console.log('QUEUED') }`;
    const next = waiter('next', env, { options: queuedOptions });
    await until(() => ticketFiles(lockDir).length === 1, 'next ticket');
    const behind = waiter('behind', env, { options: queuedOptions });
    await until(() => ticketFiles(lockDir).length === 2, 'behind ticket');
    // Ordering marker: the head reports QUEUED when its keeper is waiting on the slot. That happens BEFORE the release, and the
    // waiter behind it has no keeper yet.
    await until(() => next.out.includes('QUEUED'), 'the head keeper to be queued on the slot');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(behind.out).not.toContain('QUEUED');
    expect(acquired(next)).toBe(false);
    const releasedAt = Date.now();
    release(holder);
    await until(() => acquired(next), 'next to take the slot');
    expect(stamp(next, 'ACQ \\S+ true \\S*')).toBeGreaterThanOrEqual(releasedAt);
    expect(stamp(next, 'ACQ \\S+ true \\S*') - releasedAt).toBeLessThan(3_000);
    expect(acquired(behind)).toBe(false);
    release(next);
    await until(() => acquired(behind), 'behind to follow');
    release(behind);
  });

  it('creates unique, increasing ticket numbers under a creation race', async () => {
    const { lockDir, env } = fixture();
    const racers = Array.from({ length: 8 }, (_, index) =>
      startNode(
        `
        import { createTicket } from ${JSON.stringify(QUEUE_MODULE)};
        const go = Date.now() + 1500 - (Date.now() % 1500);
        while (Date.now() < go) {}
        const seqs = [];
        for (let i = 0; i < 6; i++) seqs.push(createTicket(${JSON.stringify(lockDir)}, ${JSON.stringify(CLASS)}, { cmd: 'racer-${index}' }).seq);
        console.log('SEQS ' + JSON.stringify(seqs));
        `,
        env
      )
    );
    await Promise.all(racers.map((child) => child.closed));
    const all = [];
    for (const child of racers) {
      const seqs = JSON.parse(/SEQS (.*)/.exec(child.out)[1]);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
      all.push(...seqs);
    }
    expect(new Set(all).size).toBe(48);
    expect(ticketFiles(lockDir)).toHaveLength(48);
    expect(readdirSync(ticketDirectory(lockDir, CLASS)).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('numbers tickets after the highest existing one, even when that file is damaged', () => {
    const { lockDir } = fixture();
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, '000000000007.ticket'), '{{{ not json');
    const next = createTicket(lockDir, CLASS, {});
    expect(next.seq).toBe(8);
  });

  it('does not deadlock behind unreadable or corrupt tickets', async () => {
    const { lockDir, env } = fixture();
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, '000000000001.ticket'), '');
    writeFileSync(path.join(directory, '000000000002.ticket'), 'garbage');
    writeFileSync(path.join(directory, '000000000003.ticket'), JSON.stringify({ id: 'x', pid: 'not-a-pid' }));
    writeFileSync(path.join(directory, '000000000004.ticket'), JSON.stringify({ id: 'y', pid: process.pid }));
    chmodSync(path.join(directory, '000000000004.ticket'), 0o000);
    const mine = createTicket(lockDir, CLASS, {});
    expect(mine.seq).toBe(5);
    const view = liveTickets(lockDir, CLASS);
    expect(view.ignored).toBe(4);
    expect(view.live.map((entry) => entry.seq)).toEqual([5]);
    removeTicket(mine);
    // End to end: a real acquisition proceeds and leaves only the damaged files (never its own ticket).
    const lock = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'behind damage', log: quiet });
    expect(lock.protected).toBe(true);
    await lock.release();
    expect(ticketFiles(lockDir).sort()).toEqual([
      '000000000001.ticket',
      '000000000002.ticket',
      '000000000003.ticket',
      '000000000004.ticket',
    ]);
  });

  it('removes its ticket when the slot is taken, when it finishes, and when it gives up', async () => {
    const { lockDir, env } = fixture();
    const first = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'first', log: quiet });
    expect(first.protected).toBe(true);
    expect(ticketFiles(lockDir)).toEqual([]);

    // Gives up while waiting for its turn behind a live ticket.
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead of you' });
    const gaveUp = await acquire(CLASS, {
      env: { ...env, PH_LOCK_MAX_WAIT: '700ms' },
      cwd: REPO_ROOT,
      command: 'impatient',
      log: quiet,
      queuePollMs: 20,
    });
    expect(gaveUp.protected).toBe(false);
    expect(gaveUp.reason).toBe('max-wait');
    expect(ticketFiles(lockDir)).toEqual([path.basename(ahead.path)]);
    removeTicket(ahead);

    // Gives up while its keeper is queued behind the holder.
    const queued = await acquire(CLASS, {
      env: { ...env, PH_LOCK_MAX_WAIT: '700ms' },
      cwd: REPO_ROOT,
      command: 'impatient 2',
      log: quiet,
    });
    expect(queued.protected).toBe(false);
    expect(ticketFiles(lockDir)).toEqual([]);
    await first.release();
    expect(ticketFiles(lockDir)).toEqual([]);
  });

  it('removes the ticket of a waiter that exits while queued', async () => {
    const { lockDir, env } = fixture();
    const holder = waiter('holder', env);
    await until(() => acquired(holder), 'holder');
    const leaving = startNode(
      `
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      process.on('SIGTERM', () => process.exit(0));
      await acquire(${JSON.stringify(CLASS)}, { cwd: process.cwd(), command: 'leaving', log: () => {} });
      `,
      env
    );
    await until(() => ticketFiles(lockDir).length === 1, 'the ticket of the leaving waiter');
    leaving.kill('SIGTERM');
    await leaving.closed;
    expect(ticketFiles(lockDir)).toEqual([]);
    release(holder);
  });

  it('reports the queue position and the holder in the periodic wait callback and in the line', async () => {
    const { lockDir, env } = fixture();
    const holder = waiter('the-holder-command', env);
    await until(() => acquired(holder), 'holder');
    const ahead = waiter('ahead', env);
    await until(() => ticketFiles(lockDir).length === 1, 'ahead ticket');
    const events = [];
    const pending = acquire(CLASS, {
      env,
      cwd: REPO_ROOT,
      command: 'me',
      log: quiet,
      queuePollMs: 20,
      queueTickMs: 50,
      onWait: (event) => events.push(event),
    });
    await until(() => events.some((event) => event.position === 2), 'a position-2 report');
    const event = events.find((entry) => entry.position === 2);
    expect(event.queueLength).toBe(2);
    expect(event.holders.map((entry) => entry.cmd)).toContain('the-holder-command');
    expect(formatQueuePlace(event)).toBe(', queue position 2 of 2');
    expect(formatQueuePlace({})).toBe('');
    // The head reports position 1 once its keeper is queued on the slot.
    release(holder);
    await until(() => acquired(ahead), 'ahead takes the slot');
    await until(() => events.some((entry) => entry.position === 1), 'a position-1 report');
    release(ahead);
    const lock = await pending;
    expect(lock.protected).toBe(true);
    await lock.release();
  });

  it('reports the head position from the keeper queue line', async () => {
    const { env } = fixture();
    const holder = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'holder', log: quiet });
    const events = [];
    const pending = acquire(CLASS, { env, cwd: REPO_ROOT, command: 'head', log: quiet, onWait: (e) => events.push(e) });
    await until(() => events.length > 0, 'the queued report');
    expect(events[0]).toMatchObject({ position: 1, queueLength: 1 });
    await holder.release();
    const lock = await pending;
    expect(lock.protected).toBe(true);
    await lock.release();
  });

  it('exposes position lookups only for queued tickets', () => {
    const { lockDir } = fixture();
    const one = createTicket(lockDir, CLASS, {});
    const two = createTicket(lockDir, CLASS, {});
    expect(queuePosition(lockDir, CLASS, two)).toEqual({ position: 2, queueLength: 2 });
    removeTicket(one);
    expect(queuePosition(lockDir, CLASS, two)).toEqual({ position: 1, queueLength: 1 });
    expect(queuePosition(lockDir, CLASS, one)).toBeNull();
    expect(queuePosition(lockDir, CLASS, null)).toBeNull();
  });
});

describe('ph-lock: ticket queue robustness (PEWORK-949 review)', () => {
  it('keeps its place when its own ticket is unreadable, instead of re-queuing behind the unreadable original', async () => {
    const { lockDir } = fixture();
    const holder = createTicket(lockDir, CLASS, { cmd: 'holder' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    const last = createTicket(lockDir, CLASS, { cmd: 'last' });
    const ref = { ticket: mine };
    const turn = waitForTurn(lockDir, CLASS, ref, { pollMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    chmodSync(mine.path, 0o000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    // No replacement may have been created: the unreadable file still stands for this waiter.
    expect(ticketFiles(lockDir)).toEqual([holder, mine, last].map((ticket) => path.basename(ticket.path)));
    expect(ref.ticket.seq).toBe(mine.seq);
    chmodSync(mine.path, 0o600);
    removeTicket(holder);
    expect(await turn).toBe('head');
    expect(ref.ticket.seq).toBe(mine.seq);
    // The waiter behind is not wedged once it is done.
    removeTicket(ref.ticket);
    expect(await waitForTurn(lockDir, CLASS, { ticket: last }, { pollMs: 20 })).toBe('head');
  });

  it('gives up re-creating after exactly MAX_RECREATIONS tries, says so once, and proceeds', async () => {
    const { lockDir } = fixture();
    createTicket(lockDir, CLASS, { cmd: 'ahead' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    rmSync(mine.path);
    const recreated = [];
    const lines = [];
    // A start token that does not match this live pid makes every replacement look like a reused pid, hence dead.
    const turn = await waitForTurn(
      lockDir,
      CLASS,
      { ticket: mine },
      {
        pollMs: 20,
        cmd: 'me',
        startToken: 'not-my-token',
        onRecreate: (ticket) => recreated.push(ticket),
        log: (line) => lines.push(line),
      }
    );
    expect(turn).toBe('unordered');
    expect(MAX_RECREATIONS).toBe(10);
    expect(recreated).toHaveLength(MAX_RECREATIONS);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/10 replacement tickets were never seen; continuing without queue ordering/);
  });

  it('falls back without ordering when only its own ticket is unreadable', async () => {
    const { lockDir } = fixture();
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    chmodSync(mine.path, 0o000);
    expect(await waitForTurn(lockDir, CLASS, { ticket: mine }, { pollMs: 20 })).toBe('unordered');
    chmodSync(mine.path, 0o600);
  });

  it('re-creates a vanished ticket at the back and keeps the recorded start token', async () => {
    const { lockDir } = fixture();
    const ownToken = processStartToken(process.pid);
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me', startToken: ownToken });
    rmSync(mine.path);
    const ref = { ticket: mine };
    expect(
      await waitForTurn(lockDir, CLASS, ref, {
        deadline: Date.now() + 300,
        pollMs: 20,
        cmd: 'me',
        startToken: ownToken,
      })
    ).toBe('max-wait');
    expect(ref.ticket.id).not.toBe(mine.id);
    expect(ref.ticket.seq).toBeGreaterThan(ahead.seq);
    expect(JSON.parse(readFileSync(ref.ticket.path, 'utf8')).startToken).toBe(ownToken);
    removeTicket(ahead);
    removeTicket(ref.ticket);
  });

  it('skips a live head only after its mtime stayed unchanged for staleMs of monotonic time, and honours it after it beats', () => {
    const { lockDir } = fixture();
    const stopped = createTicket(lockDir, CLASS, { cmd: 'stopped but alive' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    let clock = 1_000;
    const watch = { staleMs: 60_000, observed: new Map(), monotonic: () => clock };
    const place = () => queuePosition(lockDir, CLASS, mine, watch);
    expect(place()).toEqual({ position: 2, queueLength: 2 }); // first sight starts the observation
    clock += 59_000;
    expect(place()).toEqual({ position: 2, queueLength: 2 }); // not yet
    clock += 2_000;
    expect(place()).toEqual({ position: 1, queueLength: 1 }); // unchanged for 61 s: skipped
    expect(existsSync(stopped.path)).toBe(true); // never deleted: its owner is alive
    // The owner resumes and beats: a new mtime restarts the observation and the ticket holds its original place.
    expect(touchTicket(stopped, () => Date.now() + 5_000)).toBe(true);
    expect(place()).toEqual({ position: 2, queueLength: 2 });
    clock += 59_000;
    expect(place()).toEqual({ position: 2, queueLength: 2 });
    clock += 2_000;
    expect(place()).toEqual({ position: 1, queueLength: 1 });
  });

  it('without an observation history nothing is stale', () => {
    const { lockDir } = fixture();
    createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    expect(queuePosition(lockDir, CLASS, mine, { staleMs: 1, monotonic: () => 10 ** 9 })).toEqual({
      position: 2,
      queueLength: 2,
    });
  });

  it('a wall-clock step (sleep/wake, NTP) does not make live heads look stale; a really silent head still does', async () => {
    const { lockDir } = fixture();
    const head = createTicket(lockDir, CLASS, { cmd: 'head' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    const watch = { staleMs: 400, observed: new Map() };
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
    const wall = vi.spyOn(Date, 'now');
    try {
      const real = Date.now();
      wall.mockReturnValue(real + 3_600_000); // forward jump of an hour
      expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
      wall.mockReturnValue(real - 3_600_000); // backward step
      expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
    } finally {
      wall.mockRestore();
    }
    // Real (monotonic) time passes with no beat from the head: now it is skipped.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 1, queueLength: 1 });
    expect(existsSync(head.path)).toBe(true);
  });

  it('touches only its own ticket: a same-numbered ticket re-created by another owner keeps its mtime', () => {
    const { lockDir } = fixture();
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    expect(touchTicket(mine)).toBe(true);
    removeTicket(mine);
    const other = createTicket(lockDir, CLASS, { cmd: 'other' });
    expect(other.seq).toBe(mine.seq);
    const longAgo = new Date('2001-01-01T00:00:00Z');
    utimesSync(other.path, longAgo, longAgo);
    expect(touchTicket(mine)).toBe(false);
    expect(statSync(other.path).mtime.getTime()).toBe(longAgo.getTime());
    expect(touchTicket(other)).toBe(true);
    removeTicket(other);
    expect(touchTicket(other)).toBe(false); // and it never resurrects a removed ticket
    expect(ticketFiles(lockDir)).toEqual([]);
  });

  it('does not let a stopped waiter starve the line, and never runs it concurrently with the one that passed it', async () => {
    const { lockDir, env } = fixture();
    const fast = '{ ticketStaleMs: 1500, ticketHeartbeatMs: 150, queuePollMs: 50 }';
    const gate = createTicket(lockDir, CLASS, { cmd: 'gate' });
    const keepFresh = setInterval(() => touchTicket(gate), 150);
    const w2 = waiter('w2', env, { options: fast });
    await until(() => ticketFiles(lockDir).length === 2, 'w2 ticket');
    const w3 = waiter('w3', env, { options: fast });
    await until(() => ticketFiles(lockDir).length === 3, 'w3 ticket');
    process.kill(w2.pid, 'SIGSTOP');
    try {
      clearInterval(keepFresh);
      removeTicket(gate);
      // w2 is now the head but frozen; the slot is free. w3 must get it once w2's heartbeat is stale.
      await until(() => acquired(w3), 'w3 to pass the frozen head', 30_000);
      expect(acquired(w2)).toBe(false);
    } finally {
      clearInterval(keepFresh);
    }
    release(w3);
    await until(() => w3.out.includes('REL'), 'w3 to release');
    process.kill(w2.pid, 'SIGCONT');
    await until(() => acquired(w2), 'w2 to take its original place after resuming', 30_000);
    expect(stamp(w2, 'ACQ \\S+ true \\S*')).toBeGreaterThanOrEqual(stamp(w3, 'REL'));
    release(w2);
  });

  it('removes a dead owner’s ticket only while the file still holds that owner’s id', () => {
    const { lockDir } = fixture();
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    const target = path.join(directory, '000000000001.ticket');
    const dead = { seq: 1, id: 'dead-id', pid: 2 ** 22 + 4242, startToken: null, cmd: 'dead' };
    writeFileSync(target, JSON.stringify(dead));
    const reborn = { seq: 1, id: 'reborn-id', pid: process.pid, startToken: null, cmd: 'reborn' };
    // The reaper has judged the file dead; before it deletes, a live waiter re-creates a ticket under the same number.
    const view = liveTickets(lockDir, CLASS, { beforeReap: () => writeFileSync(target, JSON.stringify(reborn)) });
    expect(view.live).toEqual([]);
    expect(JSON.parse(readFileSync(target, 'utf8')).id).toBe('reborn-id');
    // Without the race a dead ticket is removed.
    writeFileSync(target, JSON.stringify(dead));
    liveTickets(lockDir, CLASS);
    expect(existsSync(target)).toBe(false);
  });

  it('sweeps temp files of dead creators and leaves those of live ones', () => {
    const { lockDir } = fixture();
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    const deadTemp = path.join(directory, `.tmp-${2 ** 22 + 777}-abc`);
    const liveTemp = path.join(directory, `.tmp-${process.pid}-abc`);
    writeFileSync(deadTemp, '{}');
    writeFileSync(liveTemp, '{}');
    liveTickets(lockDir, CLASS);
    expect(existsSync(deadTemp)).toBe(false);
    expect(existsSync(liveTemp)).toBe(true);
  });

  it('treats a pid it may not signal (EPERM) as alive, and any other signalling failure as alive too', () => {
    const record = { id: 'p', pid: 4242, startToken: null };
    const kill = vi.spyOn(process, 'kill');
    try {
      kill.mockImplementation(() => {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      });
      expect(ticketOwnerLive(record)).toBe(true);
      kill.mockImplementation(() => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      });
      expect(ticketOwnerLive(record)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('parses and clamps PH_LOCK_TICKET_STALE_MS', () => {
    expect(parseTicketStaleMs({})).toBe(60_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '90000' })).toBe(90_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '1' })).toBe(5_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '99999999999' })).toBe(6 * 3_600_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: 'soon' })).toBe(60_000);
  });

  it('writes the owner’s start token into its ticket and keeps the heartbeat running while it waits', async () => {
    const { lockDir, env } = fixture();
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead' });
    const pending = acquire(CLASS, {
      env,
      cwd: REPO_ROOT,
      command: 'token check',
      log: quiet,
      queuePollMs: 20,
      ticketStaleMs: 60_000,
      ticketHeartbeatMs: 40,
    });
    await until(() => ticketFiles(lockDir).length === 2, 'the waiter ticket');
    const mine = path.join(ticketDirectory(lockDir, CLASS), '000000000002.ticket');
    const record = JSON.parse(readFileSync(mine, 'utf8'));
    expect(record.cmd).toBe('token check');
    expect(record.pid).toBe(process.pid);
    expect(record.startToken).toBeTruthy();
    expect(record.startToken).toBe(processStartToken(process.pid));
    // Back-date it: only a running heartbeat brings the mtime forward again.
    const longAgo = new Date(Date.now() - 3_600_000);
    utimesSync(mine, longAgo, longAgo);
    await until(() => Date.now() - statSync(mine).mtimeMs < 5_000, 'a heartbeat to refresh the ticket');
    removeTicket(ahead);
    const lock = await pending;
    expect(lock.protected).toBe(true);
    await lock.release();
  });
  it('passes a frozen head that resumes after the passer already queued its keeper, with one holder at a time', async () => {
    const { lockDir, env } = fixture();
    const queuedMarker = `onWait: () => console.log('QUEUED')`;
    const fast = `{ ticketStaleMs: 1500, ticketHeartbeatMs: 150, queuePollMs: 50, ${queuedMarker} }`;
    const holder = waiter('holder', env);
    await until(() => acquired(holder), 'holder');
    const gate = createTicket(lockDir, CLASS, { cmd: 'gate' });
    const keepFresh = setInterval(() => touchTicket(gate), 150);
    const frozen = waiter('frozen', env, { options: fast });
    await until(() => ticketFiles(lockDir).length === 2, 'frozen ticket');
    const passer = waiter('passer', env, { options: fast });
    await until(() => ticketFiles(lockDir).length === 3, 'passer ticket');
    process.kill(frozen.pid, 'SIGSTOP');
    try {
      clearInterval(keepFresh);
      removeTicket(gate);
      // The passer gets its turn once the frozen head is stale, and queues its keeper behind the holder.
      await until(() => passer.out.includes('QUEUED'), 'the passer keeper to queue behind the holder', 30_000);
      expect(acquired(frozen)).toBe(false);
    } finally {
      clearInterval(keepFresh);
    }
    // The frozen head resumes while the passer's keeper is already queued: both keepers now wait on the slot.
    process.kill(frozen.pid, 'SIGCONT');
    await until(() => frozen.out.includes('QUEUED'), 'the resumed head to queue its keeper', 30_000);
    release(holder);
    await until(() => acquired(frozen) || acquired(passer), 'one of them to take the slot');
    await new Promise((resolve) => setTimeout(resolve, 800));
    // Exactly one holder while the other still waits.
    expect([acquired(frozen), acquired(passer)].filter(Boolean)).toHaveLength(1);
    const [first, second] = acquired(frozen) ? [frozen, passer] : [passer, frozen];
    release(first);
    await until(() => acquired(second), 'the other one to follow');
    expect(stamp(second, 'ACQ \\S+ true \\S*')).toBeGreaterThanOrEqual(stamp(first, 'REL'));
    release(second);
  });

  it('clears the heartbeat timer when the ticket is dropped', async () => {
    const { lockDir, env } = fixture();
    const created = [];
    const cleared = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((fn, delay, ...rest) => {
      const handle = realSet(fn, delay, ...rest);
      if (delay === 777) created.push(handle);
      return handle;
    });
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle) => {
      cleared.push(handle);
      return realClear(handle);
    });
    try {
      const lock = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'timer', log: quiet, ticketHeartbeatMs: 777 });
      expect(lock.protected).toBe(true);
      expect(created).toHaveLength(1);
      expect(cleared).toContain(created[0]);
      await lock.release();
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('leaves the temp file of a creator it may not signal (EPERM) and removes only provably dead ones', () => {
    const { lockDir } = fixture();
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    const protectedTemp = path.join(directory, '.tmp-4242-abc');
    const goneTemp = path.join(directory, '.tmp-4243-abc');
    writeFileSync(protectedTemp, '{}');
    writeFileSync(goneTemp, '{}');
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      throw Object.assign(new Error('x'), { code: pid === 4242 ? 'EPERM' : 'ESRCH' });
    });
    try {
      liveTickets(lockDir, CLASS);
    } finally {
      kill.mockRestore();
    }
    expect(existsSync(protectedTemp)).toBe(true);
    expect(existsSync(goneTemp)).toBe(false);
  });

  it('logs once through the acquisition log when the ticket queue fails open, and still takes the slot', async () => {
    const { lockDir, env } = fixture();
    const lines = [];
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead' });
    let replacements = 0;
    const pending = acquire(CLASS, {
      env,
      cwd: REPO_ROOT,
      command: 'vanishing tickets',
      log: (line) => lines.push(line),
      queuePollMs: 20,
      // Every replacement is removed again at once, so the waiter never sees its own ticket.
      onTicketRecreate: (ticket) => {
        replacements += 1;
        rmSync(ticket.path, { force: true });
      },
    });
    const own = path.join(ticketDirectory(lockDir, CLASS), '000000000002.ticket');
    await until(() => existsSync(own), 'the first ticket');
    rmSync(own);
    const lock = await pending;
    expect(lock.protected).toBe(true);
    expect(replacements).toBe(MAX_RECREATIONS);
    expect(lines.filter((line) => /ticket queue/.test(line))).toEqual([
      '[ph-lock] ticket queue: 10 replacement tickets were never seen; continuing without queue ordering',
    ]);
    await lock.release();
    removeTicket(ahead);
  });
});
