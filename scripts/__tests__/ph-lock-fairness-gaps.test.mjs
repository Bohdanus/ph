import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { acquire } from '../lib/ph-lock/index.mjs';
import { processStartToken } from '../lib/process-identity.mjs';
import {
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

// Gap-closing tests for the PEWORK-949 ticket queue, found by mutation review of queue.mjs and its wiring in index.mjs.
// Same isolation as ph-lock-fairness.test.mjs: every lock root is PH_LOCK_DIR inside a unique OS temporary directory.
vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLASS = 'e2e';
const quiet = () => {};
const dirs = new Set();

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.clear();
});

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ph-lock-gaps-'));
  dirs.add(dir);
  const lockDir = path.join(dir, 'locks');
  return { dir, lockDir, env: { ...process.env, PH_LOCK_DIR: lockDir } };
}

async function until(predicate, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('ticket queue: option parsing and owner identity guards', () => {
  it('falls back to the default for an empty or non-finite stale limit and clamps and rounds the rest', () => {
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '' })).toBe(60_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: 'Infinity' })).toBe(60_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '-1' })).toBe(5_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '0' })).toBe(5_000);
    expect(parseTicketStaleMs({ PH_LOCK_TICKET_STALE_MS: '5000.6' })).toBe(5_001);
  });

  it('cannot judge a record whose pid is not a real process id (0, negative, fractional, unsafe)', () => {
    for (const pid of [0, -1, -4242, 1.5, 2 ** 60, Number.NaN, '4242', null]) {
      expect(ticketOwnerLive({ id: 'x', pid, startToken: null }), `pid ${String(pid)}`).toBeNull();
    }
  });

  it('shares one liveness cache between tickets without mixing up two owners that carry the same pid', () => {
    // A live owner and a reused-pid ghost carry the same pid. Whichever is judged first, the other must be judged on its own token.
    const live = { id: 'live', pid: process.pid, startToken: 'T-now' };
    const ghost = { id: 'ghost', pid: process.pid, startToken: 'T-old' };
    const tokenOf = () => 'T-now';
    for (const order of [
      [live, ghost],
      [ghost, live],
    ]) {
      const cache = new Map();
      const verdicts = order.map((record) => [record.id, ticketOwnerLive(record, { tokenOf, cache })]);
      expect(Object.fromEntries(verdicts)).toEqual({ live: true, ghost: false });
    }
  });
});

describe('ticket queue: file format and what counts as a ticket', () => {
  it('writes a complete record and ignores look-alike files when numbering and listing', () => {
    const { lockDir } = fixture();
    const token = processStartToken(process.pid);
    const first = createTicket(lockDir, CLASS, { cmd: 'npm test', startToken: token });
    const record = JSON.parse(readFileSync(first.path, 'utf8'));
    expect(record).toMatchObject({ seq: 1, id: first.id, pid: process.pid, startToken: token, cmd: 'npm test' });
    expect(new Date(record.createdAt).toISOString()).toBe(record.createdAt); // an ISO timestamp, not null or free text
    const directory = ticketDirectory(lockDir, CLASS);
    for (const stray of ['000000000009.ticket.bak', '9.ticket', '0000000000010.ticket', '.ticket', 'notes.txt']) {
      writeFileSync(path.join(directory, stray), '{}');
    }
    const next = createTicket(lockDir, CLASS, {});
    expect(next.seq).toBe(2);
    expect(liveTickets(lockDir, CLASS).live.map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it('formats the queue place only from a complete, integral position and length', () => {
    expect(formatQueuePlace({ position: 2, queueLength: 4 })).toBe(', queue position 2 of 4');
    expect(formatQueuePlace({ position: 2 })).toBe('');
    expect(formatQueuePlace({ queueLength: 4 })).toBe('');
    expect(formatQueuePlace({ position: 1.5, queueLength: 4 })).toBe('');
    expect(formatQueuePlace({ position: '2', queueLength: 4 })).toBe('');
  });

  it('asks for a process start token once per ticket and keeps the answer, instead of once per poll', () => {
    const tokens = [];
    const tokenOf = (pid) => {
      tokens.push(pid);
      return 'T';
    };
    const cache = new Map();
    const record = { id: 'once', pid: process.pid, startToken: 'T' };
    for (let poll = 0; poll < 5; poll += 1) expect(ticketOwnerLive(record, { tokenOf, cache })).toBe(true);
    expect(tokens).toHaveLength(1);
  });

  it('sweeps every temp file of dead creators even when other names are listed between them', () => {
    const { lockDir } = fixture();
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    const deadPid = 2 ** 22 + 31337;
    const temps = Array.from({ length: 12 }, (_, index) => path.join(directory, `.tmp-${deadPid + index}-x`));
    for (const temp of temps) writeFileSync(temp, '{}');
    for (let index = 0; index < 12; index += 1) writeFileSync(path.join(directory, `.keep-${index}`), 'x');
    liveTickets(lockDir, CLASS);
    expect(temps.filter((temp) => existsSync(temp))).toEqual([]);
    expect(readdirSync(directory).filter((name) => name.startsWith('.keep-'))).toHaveLength(12);
  });
});

describe('ticket queue: staleness is exact and independent of the direction of the clock', () => {
  it('turns stale at exactly the limit of monotonic time, not before', () => {
    const { lockDir } = fixture();
    createTicket(lockDir, CLASS, { cmd: 'silent head' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    let clock = 1_000;
    const watch = { staleMs: 60_000, observed: new Map(), monotonic: () => clock };
    const place = () => queuePosition(lockDir, CLASS, mine, watch);
    expect(place()).toEqual({ position: 2, queueLength: 2 });
    clock = 1_000 + 59_999;
    expect(place()).toEqual({ position: 2, queueLength: 2 });
    clock = 1_000 + 60_000;
    expect(place()).toEqual({ position: 1, queueLength: 1 });
  });

  it('uses a stale limit of 60 s of monotonic time when none is given', () => {
    const { lockDir } = fixture();
    createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    let clock = 5;
    const watch = { observed: new Map(), monotonic: () => clock };
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
    clock = 5 + 59_999;
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
    clock = 5 + 60_000;
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 1, queueLength: 1 });
  });

  it('still counts itself in the queue length when its own heartbeat looks silent to itself', () => {
    const { lockDir } = fixture();
    const mine = createTicket(lockDir, CLASS, {});
    const behind = createTicket(lockDir, CLASS, {});
    let clock = 1_000;
    const watch = { staleMs: 60_000, observed: new Map(), monotonic: () => clock };
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 1, queueLength: 2 });
    clock += 61_000; // nobody has beaten for a full limit ...
    expect(touchTicket(behind, () => Date.now() + 5_000)).toBe(true); // ... except the waiter behind, which beats now
    // The waiter itself looks silent (e.g. its event loop was blocked), but it is in the line and so is the waiter behind it.
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 1, queueLength: 2 });
  });

  it('a staleMs of 0 means staleness is off', () => {
    const { lockDir } = fixture();
    createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    let clock = 0;
    const watch = { staleMs: 0, observed: new Map(), monotonic: () => clock };
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
    clock = 10 ** 12;
    expect(queuePosition(lockDir, CLASS, mine, watch)).toEqual({ position: 2, queueLength: 2 });
  });

  it('a heartbeat whose mtime is OLDER than the last one seen (wall clock stepped back) still counts as a beat', () => {
    const { lockDir } = fixture();
    const head = createTicket(lockDir, CLASS, { cmd: 'head' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    let clock = 1_000;
    const watch = { staleMs: 60_000, observed: new Map(), monotonic: () => clock };
    const place = () => queuePosition(lockDir, CLASS, mine, watch);
    expect(place()).toEqual({ position: 2, queueLength: 2 });
    clock += 61_000;
    expect(place()).toEqual({ position: 1, queueLength: 1 }); // silent for a full limit
    // The owner beats, but the system clock was stepped back an hour meanwhile: the new mtime is smaller than the one observed.
    const before = statSync(head.path).mtimeMs;
    expect(touchTicket(head, () => Date.now() - 3_600_000)).toBe(true);
    expect(statSync(head.path).mtimeMs).toBeLessThan(before);
    expect(place()).toEqual({ position: 2, queueLength: 2 });
    clock += 59_000;
    expect(place()).toEqual({ position: 2, queueLength: 2 });
  });

  it('forgets the observation history of tickets that left the queue', () => {
    const { lockDir } = fixture();
    const head = createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    const watch = { staleMs: 60_000, observed: new Map(), monotonic: () => 1 };
    queuePosition(lockDir, CLASS, mine, watch);
    expect([...watch.observed.keys()].sort()).toEqual([head.id, mine.id].sort());
    removeTicket(head);
    queuePosition(lockDir, CLASS, mine, watch);
    expect([...watch.observed.keys()]).toEqual([mine.id]);
  });

  it('lists live tickets in ascending numeric order across digit boundaries', () => {
    const { lockDir } = fixture();
    const made = Array.from({ length: 12 }, () => createTicket(lockDir, CLASS, {}));
    expect(made.map((ticket) => ticket.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(liveTickets(lockDir, CLASS).live.map((entry) => entry.seq)).toEqual(made.map((ticket) => ticket.seq));
    expect(queuePosition(lockDir, CLASS, made[9])).toEqual({ position: 10, queueLength: 12 });
  });
});

describe('ticket queue: numbering across a change of digit count', () => {
  it('numbers after 9999 as 10000 and keeps the order and the turn numeric, not textual', async () => {
    const { lockDir } = fixture();
    const first = createTicket(lockDir, CLASS, { cmd: 'first' });
    const big = path.join(ticketDirectory(lockDir, CLASS), '000000009999.ticket');
    writeFileSync(big, JSON.stringify({ seq: 9999, id: 'big', pid: process.pid, startToken: null, cmd: 'big' }));
    const next = createTicket(lockDir, CLASS, { cmd: 'next' });
    expect(next.seq).toBe(10_000);
    expect(path.basename(next.path)).toBe('000000010000.ticket');
    expect(liveTickets(lockDir, CLASS).live.map((entry) => entry.seq)).toEqual([1, 9999, 10_000]);
    expect(queuePosition(lockDir, CLASS, next)).toEqual({ position: 3, queueLength: 3 });
    const outcome = await waitForTurn(lockDir, CLASS, { ticket: next }, { deadline: Date.now() + 150, pollMs: 20 });
    expect(outcome).toBe('max-wait');
    removeTicket(first);
    rmSync(big);
    expect(await waitForTurn(lockDir, CLASS, { ticket: next }, { pollMs: 20 })).toBe('head');
  });
});

describe('ticket queue: heartbeat and removal details', () => {
  it('touches nothing for a missing ticket and stamps exactly the injected time', () => {
    const { lockDir } = fixture();
    expect(touchTicket(null)).toBe(false);
    const ticket = createTicket(lockDir, CLASS, {});
    const fixed = Date.UTC(2020, 0, 2, 3, 4, 5);
    expect(touchTicket(ticket, () => fixed)).toBe(true);
    expect(statSync(ticket.path).mtimeMs).toBe(fixed);
  });

  it('lets only the owner remove a ticket it can no longer read', () => {
    const { lockDir } = fixture();
    const ticket = createTicket(lockDir, CLASS, {});
    chmodSync(ticket.path, 0o000);
    removeTicket(ticket);
    expect(existsSync(ticket.path)).toBe(true);
    removeTicket(ticket, { owner: true });
    expect(existsSync(ticket.path)).toBe(false);
  });

  it('keeps the ticket directory and the ticket files private to the user', () => {
    const { lockDir } = fixture();
    const first = createTicket(lockDir, CLASS, {});
    expect(statSync(ticketDirectory(lockDir, CLASS)).mode & 0o077).toBe(0);
    expect(statSync(first.path).mode & 0o077).toBe(0);
  });
});

describe('ticket queue: waiting for a turn', () => {
  it('notices a ticket another owner re-created under its number, re-queues behind it and keeps the command', async () => {
    const { lockDir } = fixture();
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    removeTicket(mine);
    const other = createTicket(lockDir, CLASS, { cmd: 'other owner' });
    expect(other.seq).toBe(mine.seq); // same number, different owner
    expect(queuePosition(lockDir, CLASS, mine)).toBeNull();
    const ref = { ticket: mine };
    const outcome = await waitForTurn(lockDir, CLASS, ref, { deadline: Date.now() + 250, pollMs: 20, cmd: 'me' });
    expect(outcome).toBe('max-wait');
    expect(ref.ticket.id).not.toBe(mine.id);
    expect(ref.ticket.seq).toBe(other.seq + 1);
    expect(JSON.parse(readFileSync(ref.ticket.path, 'utf8')).cmd).toBe('me');
    expect(JSON.parse(readFileSync(other.path, 'utf8')).id).toBe(other.id); // the other owner's ticket is untouched
    removeTicket(ahead);
    removeTicket(other);
    expect(await waitForTurn(lockDir, CLASS, ref, { pollMs: 20 })).toBe('head');
  });

  it('proceeds when nobody is ahead even though its deadline has passed, and gives up only when somebody is', async () => {
    const { lockDir } = fixture();
    const ahead = createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    expect(await waitForTurn(lockDir, CLASS, { ticket: ahead }, { deadline: Date.now() - 1, pollMs: 10 })).toBe('head');
    expect(await waitForTurn(lockDir, CLASS, { ticket: mine }, { deadline: Date.now() - 1, pollMs: 10 })).toBe(
      'max-wait'
    );
  });

  it('never reports a position beyond the queue length when its own ticket cannot be read', async () => {
    const { lockDir } = fixture();
    createTicket(lockDir, CLASS, {});
    createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    chmodSync(mine.path, 0o000);
    const ticks = [];
    const outcome = await waitForTurn(
      lockDir,
      CLASS,
      { ticket: mine },
      { deadline: Date.now() + 150, pollMs: 20, tickMs: 0, onTick: (tick) => ticks.push(tick) }
    );
    chmodSync(mine.path, 0o600);
    expect(outcome).toBe('max-wait');
    expect(ticks.length).toBeGreaterThan(0);
    for (const tick of ticks) expect(tick).toEqual({ position: 3, queueLength: 3 });
  });

  it('reports at most once per tick interval while it waits', async () => {
    const { lockDir } = fixture();
    vi.useFakeTimers();
    const ahead = createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    const behind = createTicket(lockDir, CLASS, {});
    const ticks = [];
    const turn = waitForTurn(
      lockDir,
      CLASS,
      { ticket: mine },
      { pollMs: 100, tickMs: 1_000, onTick: (tick) => ticks.push(tick) }
    );
    await vi.advanceTimersByTimeAsync(5_500);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(ticks.length).toBeLessThanOrEqual(6);
    expect(ticks[0]).toEqual({ position: 2, queueLength: 3 });
    removeTicket(ahead);
    await vi.advanceTimersByTimeAsync(500);
    expect(await turn).toBe('head');
    removeTicket(behind);
  });

  it('wakes for its deadline instead of sleeping a whole (long) poll interval past it', async () => {
    const { lockDir } = fixture();
    vi.useFakeTimers();
    createTicket(lockDir, CLASS, {});
    const mine = createTicket(lockDir, CLASS, {});
    let outcome = null;
    const turn = waitForTurn(lockDir, CLASS, { ticket: mine }, { deadline: Date.now() + 300, pollMs: 10_000 }).then(
      (value) => {
        outcome = value;
      }
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(outcome).toBe('max-wait');
    await turn;
  });
});

describe('ticket queue: the fail-open cap', () => {
  // PROPOSED TRIPWIRE (doc/code mismatch): docs/ORCHESTRATION-V2.md says "ten replacement tickets IN A ROW are never seen", but
  // waitForTurn counts every replacement over the whole wait and never resets. A waiter whose ticket is removed eleven times,
  // each time after it had seen the replacement, gives up its place and logs. Either reset the counter once a replacement is
  // seen (then remove `.fails`), or change the sentence to "ten replacements in total".
  it('only counts replacement tickets that were never seen', async () => {
    const { lockDir } = fixture();
    vi.useFakeTimers();
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead' });
    const mine = createTicket(lockDir, CLASS, { cmd: 'me' });
    const ref = { ticket: mine };
    const lines = [];
    let outcome = null;
    const turn = waitForTurn(lockDir, CLASS, ref, { pollMs: 50, cmd: 'me', log: (line) => lines.push(line) }).then(
      (value) => {
        outcome = value;
      }
    );
    for (let removal = 0; removal < 14; removal += 1) {
      await vi.advanceTimersByTimeAsync(300); // several polls: the current ticket is seen
      rmSync(ref.ticket.path, { force: true });
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(lines).toEqual([]);
    expect(outcome).toBeNull(); // still queued behind `ahead`
    removeTicket(ahead);
    await vi.advanceTimersByTimeAsync(300);
    await turn;
    expect(outcome).toBe('head');
  });
});

describe('ph-lock acquisition: ticket wiring', () => {
  async function heartbeatDelay(extraEnv = {}, options = {}) {
    const { env } = fixture();
    delete env.PH_LOCK_TICKET_STALE_MS;
    const delays = [];
    const realSet = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((fn, delay, ...rest) => {
      if (new Error('probe').stack.includes(path.join('ph-lock', 'index.mjs'))) delays.push(delay);
      return realSet(fn, delay, ...rest);
    });
    try {
      const lock = await acquire(CLASS, {
        env: { ...env, ...extraEnv },
        cwd: REPO_ROOT,
        command: 'beat',
        log: quiet,
        ...options,
      });
      expect(lock.protected).toBe(true);
      await lock.release();
    } finally {
      spy.mockRestore();
    }
    return delays[0];
  }

  it('beats a quarter of the stale limit (from PH_LOCK_TICKET_STALE_MS), between 1 s and 15 s', async () => {
    expect(await heartbeatDelay({ PH_LOCK_TICKET_STALE_MS: '20000' })).toBe(5_000);
    expect(await heartbeatDelay({ PH_LOCK_TICKET_STALE_MS: '5000' })).toBe(1_250);
    expect(await heartbeatDelay({ PH_LOCK_TICKET_STALE_MS: String(6 * 3_600_000) })).toBe(15_000);
    expect(await heartbeatDelay({})).toBe(15_000);
    expect(await heartbeatDelay({}, { ticketStaleMs: 1_500 })).toBe(1_000);
  });

  it('holds exactly one process exit listener while it waits for its turn and none once it is done', async () => {
    const { lockDir, env } = fixture();
    const base = process.listenerCount('exit');
    const ahead = createTicket(lockDir, CLASS, { cmd: 'ahead' });
    const pending = acquire(CLASS, { env, cwd: REPO_ROOT, command: 'listener', log: quiet, queuePollMs: 20 });
    await until(() => process.listenerCount('exit') === base + 1, 'the exit hook while waiting');
    removeTicket(ahead);
    const lock = await pending;
    expect(lock.protected).toBe(true);
    expect(process.listenerCount('exit')).toBe(base);
    await lock.release();
    expect(process.listenerCount('exit')).toBe(base);
  });

  it('still takes the slot when no ticket can be created (the tickets path is not a directory)', async () => {
    const { lockDir, env } = fixture();
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(path.join(lockDir, 'tickets'), 'not a directory');
    const lock = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'no ticket', log: quiet });
    expect(lock.protected).toBe(true);
    await lock.release();
  });

  // PROPOSED TRIPWIRE: production should say so (once) when it runs without queue ordering because no ticket could be made, as it
  // already does when replacement tickets are never seen. Today the fail-open is silent. Remove `.fails` once a line is logged.
  it('says so, once, when it has to run without a ticket', async () => {
    const { lockDir, env } = fixture();
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(path.join(lockDir, 'tickets'), 'not a directory');
    const lines = [];
    const lock = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'no ticket', log: (line) => lines.push(line) });
    await lock.release();
    expect(lines.filter((line) => /ticket queue/.test(line))).toHaveLength(1);
  });

  it('puts the queue position into the periodic 30 s wait report of a waiter whose keeper is queued', async () => {
    const { env } = fixture();
    const holder = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'holder', log: quiet });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const events = [];
    const pending = acquire(CLASS, {
      env,
      cwd: REPO_ROOT,
      command: 'head',
      log: quiet,
      onWait: (event) => events.push(event),
    });
    await until(() => events.length > 0, 'the QUEUED report');
    const seen = events.length;
    vi.advanceTimersByTime(30_000);
    expect(events.length).toBeGreaterThan(seen);
    expect(events.at(-1)).toMatchObject({ position: 1, queueLength: 1 });
    expect(events.at(-1).holders.map((entry) => entry.cmd)).toContain('holder');
    vi.useRealTimers();
    await holder.release();
    const lock = await pending;
    expect(lock.protected).toBe(true);
    await lock.release();
  });

  // PROPOSED TRIPWIRE: a start-token mismatch must prove a reused pid dead even when the pid is one this user may not signal
  // (EPERM). ticketOwnerLive returns true on EPERM before it ever compares the tokens, so a dead waiter whose pid was reused by a
  // root-owned process keeps its ticket (and, until it goes stale, the head of the line) for as long as that process lives.
  it('treats a reused pid as dead even when signalling it is not permitted', () => {
    const record = { id: 'ghost', pid: 4242, startToken: 'T-old' };
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
    try {
      expect(ticketOwnerLive(record, { tokenOf: () => 'T-new' })).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('drops its ticket as soon as it falls back without ordering, while its keeper is still queued on the slot', async () => {
    const { lockDir, env } = fixture();
    const holder = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'holder', log: quiet });
    expect(holder.protected).toBe(true);
    const directory = ticketDirectory(lockDir, CLASS);
    mkdirSync(directory, { recursive: true });
    const ghost = path.join(directory, '000000000001.ticket');
    writeFileSync(ghost, JSON.stringify({ seq: 1, id: 'ghost', pid: process.pid, startToken: null }));
    chmodSync(ghost, 0o000); // exists but cannot be read: the queue cannot tell whether anyone is ahead
    const lines = [];
    const pending = acquire(CLASS, {
      env,
      cwd: REPO_ROOT,
      command: 'waiter',
      log: (line) => lines.push(line),
      queuePollMs: 5,
    });
    await until(() => lines.some((line) => /cannot read queue reliably/.test(line)), 'the fallback diagnostic');
    const tickets = () => readdirSync(directory).filter((name) => name.endsWith('.ticket'));
    await until(() => !tickets().includes('000000000002.ticket'), 'the waiter to drop its ticket');
    chmodSync(ghost, 0o600);
    await holder.release();
    const lock = await pending;
    expect(lock.protected).toBe(true);
    await lock.release();
    rmSync(ghost, { force: true });
  });
});
