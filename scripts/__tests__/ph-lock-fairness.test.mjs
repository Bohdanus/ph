import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { acquire } from '../lib/ph-lock/index.mjs';
import {
  createTicket,
  formatQueuePlace,
  liveTickets,
  queuePosition,
  removeTicket,
  ticketDirectory,
  ticketOwnerLive,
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

  it('hands the slot over without a gap when the holder releases', async () => {
    const { lockDir, env } = fixture();
    const holder = waiter('holder', env);
    await until(() => acquired(holder), 'holder');
    const next = waiter('next', env);
    await until(() => ticketFiles(lockDir).length === 1, 'next ticket');
    // The head's keeper is already queued on the slot: it must be the one that wakes, not a keeper started after the release.
    await until(() => /ACQ|QUEUED/.test(next.out) || ticketFiles(lockDir).length === 1, 'head queued');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const releasedAt = Date.now();
    release(holder);
    await until(() => acquired(next), 'next to take the slot');
    expect(stamp(next, 'ACQ \\S+ true \\S*') - releasedAt).toBeLessThan(3_000);
    release(next);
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
