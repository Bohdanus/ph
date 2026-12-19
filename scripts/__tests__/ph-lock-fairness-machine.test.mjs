import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { acquire } from '../lib/ph-lock/index.mjs';
import { ticketDirectory } from '../lib/ph-lock/queue.mjs';

// The ticket queue on the TWO-root path (clone slot first, machine slot second), which ph-lock-fairness.test.mjs never exercises
// because it always sets PH_LOCK_DIR. Every directory is a unique OS temporary directory: the machine root is PH_MACHINE_LOCK_DIR
// there and the clones are throwaway `git init` repositories there; no real lock root is named anywhere in this file.
vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LOCK_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/index.mjs')).href;
const CLASS = 'e2e';
const quiet = () => {};
const dirs = new Set();
const children = new Set();

afterEach(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  children.clear();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.clear();
});

function temp(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.add(dir);
  return dir;
}

function clone(parent, name) {
  const dir = path.join(parent, name);
  mkdirSync(dir);
  const result = spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  return dir;
}

/** No PH_LOCK_DIR: the default two-root resolution (clone slot, then machine slot) is what is under test. */
function envFor(machineDir, extra = {}) {
  const env = { ...process.env, PH_MACHINE_LOCK_DIR: machineDir, ...extra };
  delete env.PH_LOCK_DIR;
  delete env.PH_LOCK_SCOPE;
  return { ...env, ...extra };
}

async function until(predicate, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A process in `cwd` that takes the slot, reports ACQ, holds it until it reads "release", and exits. */
function waiter(name, cwd, env) {
  const source = `
    import { acquire } from ${JSON.stringify(LOCK_MODULE)};
    const lock = await acquire(${JSON.stringify(CLASS)}, { cwd: process.cwd(), command: ${JSON.stringify(name)}, log: () => {} });
    console.log('ACQ ' + ${JSON.stringify(name)} + ' ' + lock.protected + ' ' + Date.now());
    process.stdin.setEncoding('utf8');
    await new Promise((resolve) => process.stdin.on('data', (d) => d.includes('release') && resolve()));
    await lock.release();
    console.log('REL ' + Date.now());
    process.exit(0);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd,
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
  return child;
}

const acquired = (child) => /ACQ \S+ true/.test(child.out);
const release = (child) => child.stdin.write('release\n');
const ticketCmds = (root) => {
  const directory = ticketDirectory(root, CLASS);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.ticket'))
    .sort()
    .map((name) => JSON.parse(readFileSync(path.join(directory, name), 'utf8')).cmd);
};

describe('ph-lock fairness across clones (clone slot first, machine slot second)', () => {
  it('queues two clones on the machine slot in arrival order and leaves no ticket in either root', async () => {
    const parent = temp('ph-lock-fair-machine-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');
    const cloneC = clone(parent, 'c');
    const env = envFor(machine);

    const holder = await acquire(CLASS, { env, cwd: cloneA, command: 'holder', log: quiet });
    expect(holder.protected).toBe(true);
    // Holding the slot, the holder has no ticket left in either root.
    expect(ticketCmds(machine)).toEqual([]);
    expect(ticketCmds(path.join(cloneA, '.git', 'ph-locks'))).toEqual([]);

    const first = waiter('first', cloneB, env);
    await until(() => ticketCmds(machine).length === 1, 'the first ticket on the machine line');
    const second = waiter('second', cloneC, env);
    await until(() => ticketCmds(machine).length === 2, 'the second ticket on the machine line');
    // Each waiter already holds its OWN clone slot, so the clone lines are empty and only the machine line orders them.
    expect(ticketCmds(machine)).toEqual(['first', 'second']);
    expect(ticketCmds(path.join(cloneB, '.git', 'ph-locks'))).toEqual([]);
    expect(ticketCmds(path.join(cloneC, '.git', 'ph-locks'))).toEqual([]);

    await holder.release();
    await until(() => acquired(first), 'the first waiter to take the machine slot');
    expect(acquired(second)).toBe(false);
    release(first);
    await until(() => acquired(second), 'the second waiter to follow');
    release(second);
    await until(() => second.out.includes('REL'), 'the second waiter to finish');
    expect(ticketCmds(machine)).toEqual([]);
    for (const dir of [cloneA, cloneB, cloneC]) expect(ticketCmds(path.join(dir, '.git', 'ph-locks'))).toEqual([]);
  });

  it('a waiter that gives up on the machine slot leaves no ticket and no clone slot behind', async () => {
    const parent = temp('ph-lock-fair-machine-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');
    const env = envFor(machine);

    const holder = await acquire(CLASS, { env, cwd: cloneA, command: 'holder', log: quiet });
    try {
      const gaveUp = await acquire(CLASS, {
        env: { ...env, PH_LOCK_MAX_WAIT: '1500ms' },
        cwd: cloneB,
        command: 'impatient',
        log: quiet,
        queuePollMs: 20,
      });
      expect(gaveUp.protected).toBe(false);
      expect(gaveUp.reason).toBe('max-wait');
      expect(ticketCmds(machine)).toEqual([]);
      expect(ticketCmds(path.join(cloneB, '.git', 'ph-locks'))).toEqual([]);
      // The clone slot it had taken is free again: a clone-scoped acquisition in the same clone succeeds at once.
      const again = await acquire(CLASS, {
        env: { ...env, PH_LOCK_SCOPE: 'clone', PH_LOCK_MAX_WAIT: '5s' },
        cwd: cloneB,
        command: 'same clone',
        log: quiet,
      });
      expect(again.protected).toBe(true);
      await again.release();
    } finally {
      await holder.release();
    }
  });
});

describe('ph-lock fairness under a simultaneous arrival', () => {
  it('serves six waiters that start at the same moment strictly in ticket-number order', async () => {
    const parent = temp('ph-lock-fair-stampede-');
    const lockDir = path.join(parent, 'locks');
    const env = { ...process.env, PH_LOCK_DIR: lockDir };
    const holder = await acquire(CLASS, { env, cwd: REPO_ROOT, command: 'holder', log: quiet });
    expect(holder.protected).toBe(true);
    const names = ['s1', 's2', 's3', 's4', 's5', 's6'];
    const waiters = new Map(names.map((name) => [name, waiter(name, REPO_ROOT, env)]));
    await until(() => ticketCmds(lockDir).length === names.length, 'six tickets');
    const order = ticketCmds(lockDir); // ticket number order, whatever the start order was
    expect([...order].sort()).toEqual(names);
    await holder.release();
    for (const [index, name] of order.entries()) {
      const child = waiters.get(name);
      await until(() => acquired(child), `${name} to take the slot`);
      for (const later of order.slice(index + 1)) expect(acquired(waiters.get(later))).toBe(false);
      release(child);
      await until(() => child.out.includes('REL'), `${name} to release`);
    }
    expect(ticketCmds(lockDir)).toEqual([]);
  });
});

describe('ph-heavy wait line', () => {
  it('prints the holder and the queue position of a waiter whose keeper is queued', async () => {
    const dir = temp('ph-heavy-fair-');
    const env = {
      ...process.env,
      PH_LOCK_DIR: path.join(dir, 'locks'),
      PH_HEAVY_SLOTS: '1',
      PH_HEAVY_HELD: '',
      PH_HEAVY_REQUIRE_PROTECTION: '',
      PH_LOCK_MAX_WAIT: '',
    };
    const run = (label, body) => {
      const child = spawn(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts/ph-heavy.mjs'), label, '--', process.execPath, '-e', body],
        {
          cwd: REPO_ROOT,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      children.add(child);
      child.out = '';
      child.stdout.on('data', (chunk) => {
        child.out += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        child.out += chunk.toString();
      });
      return child;
    };
    const holder = run('holder', 'setTimeout(() => {}, 20000)');
    await until(() => holder.out.includes('heavy slot held'), 'the holder to take the heavy slot');
    const waiting = run('tsc', '');
    await until(
      () => /waiting \d+s for heavy slot \(held by holder, queue position 1 of 1\)/.test(waiting.out),
      'the wait line with the queue position'
    );
  });
});
