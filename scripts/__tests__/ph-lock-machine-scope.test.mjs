import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { acquire, acquireMany, heavySlotCount, listHolders, machineLockRoot } from '../lib/ph-lock/index.mjs';

vi.setConfig({ testTimeout: 30_000 });

const dirs = new Set();
const quiet = () => {};

afterEach(() => {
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

/** An environment with NO PH_LOCK_DIR, so the default root resolution is what is under test. */
function envFor(machineDir, extra = {}) {
  const env = { ...process.env, PH_MACHINE_LOCK_DIR: machineDir, ...extra };
  delete env.PH_LOCK_DIR;
  delete env.PH_LOCK_SCOPE;
  return { ...env, ...extra };
}

const recordNames = (root, className) => {
  try {
    return readdirSync(path.join(root, 'holders', className));
  } catch {
    return [];
  }
};

describe('ph-lock: machine-wide scope for machine resources', () => {
  it('excludes the same e2e slot across two separate clones', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');

    const held = await acquire('e2e', { env: envFor(machine), cwd: cloneA, log: quiet });
    try {
      expect(held.protected).toBe(true);
      expect(recordNames(machine, 'e2e')).toHaveLength(1);

      // The OTHER clone sees the holder and cannot take the single slot.
      expect(listHolders({ className: 'e2e', cwd: cloneB, env: envFor(machine) })).toHaveLength(1);
      const blocked = await acquire('e2e', {
        env: envFor(machine, { PH_LOCK_MAX_WAIT: '700ms' }),
        cwd: cloneB,
        log: quiet,
      });
      expect(blocked.protected).toBe(false);
      expect(blocked.reason).toBe('max-wait');
    } finally {
      await held.release();
    }
  });

  it('shares the heavy pool across clones too', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');
    const env = envFor(machine, { PH_HEAVY_SLOTS: '1' });

    const held = await acquire('heavy', { env, cwd: cloneA, log: quiet });
    try {
      const blocked = await acquire('heavy', {
        env: { ...env, PH_LOCK_MAX_WAIT: '700ms' },
        cwd: cloneB,
        log: quiet,
      });
      expect(blocked.protected).toBe(false);
    } finally {
      await held.release();
    }
  });

  it('keeps the landing lock per clone', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');

    const held = await acquire('land', { env: envFor(machine), cwd: cloneA, log: quiet });
    try {
      expect(held.protected).toBe(true);
      expect(recordNames(machine, 'land')).toHaveLength(0);
      expect(recordNames(path.join(cloneA, '.git', 'ph-locks'), 'land')).toHaveLength(1);
      expect(listHolders({ className: 'land', cwd: cloneB, env: envFor(machine) })).toHaveLength(0);
      const other = await acquire('land', { env: envFor(machine), cwd: cloneB, log: quiet });
      expect(other.protected).toBe(true);
      await other.release();
    } finally {
      await held.release();
    }
  });

  it('PH_LOCK_SCOPE=clone keeps every class inside the clone', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');

    const held = await acquire('e2e', { env: envFor(machine, { PH_LOCK_SCOPE: 'clone' }), cwd: cloneA, log: quiet });
    try {
      expect(recordNames(machine, 'e2e')).toHaveLength(0);
      expect(recordNames(path.join(cloneA, '.git', 'ph-locks'), 'e2e')).toHaveLength(1);
    } finally {
      await held.release();
    }
  });

  it('falls back to the clone, still protected, when the machine directory is unusable', async () => {
    const parent = temp('ph-lock-scope-');
    const blocker = path.join(parent, 'not-a-directory');
    writeFileSync(blocker, 'x');
    const cloneA = clone(parent, 'a');

    const held = await acquire('e2e', { env: envFor(path.join(blocker, 'machine')), cwd: cloneA, log: quiet });
    try {
      expect(held.protected).toBe(true);
      expect(recordNames(path.join(cloneA, '.git', 'ph-locks'), 'e2e')).toHaveLength(1);
    } finally {
      await held.release();
    }
  });

  it('PH_LOCK_DIR still overrides every class', async () => {
    const parent = temp('ph-lock-scope-');
    const explicit = path.join(parent, 'explicit');
    const cloneA = clone(parent, 'a');

    const held = await acquire('e2e', {
      env: envFor(path.join(parent, 'machine'), { PH_LOCK_DIR: explicit }),
      cwd: cloneA,
      log: quiet,
    });
    try {
      expect(recordNames(explicit, 'e2e')).toHaveLength(1);
      expect(existsSync(path.join(parent, 'machine'))).toBe(false);
    } finally {
      await held.release();
    }
  });

  it('an actor limited to the clone slot and a machine-scoped actor of the SAME clone still exclude each other', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');

    // A worktree on older code, or a sandbox that cannot write the machine directory, only takes the clone slot.
    const legacy = await acquire('e2e', { env: envFor(machine, { PH_LOCK_SCOPE: 'clone' }), cwd: cloneA, log: quiet });
    try {
      const modern = await acquire('e2e', {
        env: envFor(machine, { PH_LOCK_MAX_WAIT: '700ms' }),
        cwd: cloneA,
        log: quiet,
      });
      expect(modern.protected).toBe(false);
      expect(modern.reason).toBe('max-wait');
    } finally {
      await legacy.release();
    }

    const modern = await acquire('suite', { env: envFor(machine), cwd: cloneA, log: quiet });
    try {
      const blocked = await acquire('suite', {
        env: envFor(machine, { PH_LOCK_SCOPE: 'clone', PH_LOCK_MAX_WAIT: '700ms' }),
        cwd: cloneA,
        log: quiet,
      });
      expect(blocked.protected).toBe(false);
    } finally {
      await modern.release();
    }
  });

  it('waits on the clone slot BEFORE taking the machine slot', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');

    const otherClone = await acquire('e2e', { env: envFor(machine), cwd: cloneB, log: quiet });
    const legacy = await acquire('e2e', { env: envFor(machine, { PH_LOCK_SCOPE: 'clone' }), cwd: cloneA, log: quiet });
    let waiter;
    try {
      const waiting = acquire('e2e', { env: envFor(machine), cwd: cloneA, log: quiet });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await otherClone.release();
      await new Promise((resolve) => setTimeout(resolve, 500));
      // The machine slot is free now, but this clone's older actor still holds the clone slot the waiter queues on FIRST:
      // taking the machine slot early would hide it from every other clone while this one is still waiting.
      expect(recordNames(machine, 'e2e')).toHaveLength(0);
      await legacy.release();
      waiter = await waiting;
      expect(waiter.protected).toBe(true);
      expect(recordNames(machine, 'e2e')).toHaveLength(1);
    } finally {
      await waiter?.release();
    }
  });

  it('spends one wait budget on both slots', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');

    const otherClone = await acquire('e2e', { env: envFor(machine), cwd: cloneB, log: quiet });
    const legacy = await acquire('e2e', { env: envFor(machine, { PH_LOCK_SCOPE: 'clone' }), cwd: cloneA, log: quiet });
    try {
      const startedAt = Date.now();
      const waiting = acquire('e2e', { env: envFor(machine, { PH_LOCK_MAX_WAIT: '6s' }), cwd: cloneA, log: quiet });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await legacy.release();
      const result = await waiting;
      expect(result.protected).toBe(false);
      expect(Date.now() - startedAt, 'one budget for both slots').toBeLessThan(7500);
    } finally {
      await otherClone.release();
    }
  });

  it('takes a clone-fallback actor and a machine-root actor of one clone through the same slot', async () => {
    const parent = temp('ph-lock-scope-');
    const blocker = path.join(parent, 'not-a-directory');
    writeFileSync(blocker, 'x');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');

    const sandboxed = await acquire('e2e', { env: envFor(path.join(blocker, 'machine')), cwd: cloneA, log: quiet });
    try {
      const open = await acquire('e2e', {
        env: envFor(machine, { PH_LOCK_MAX_WAIT: '700ms' }),
        cwd: cloneA,
        log: quiet,
      });
      expect(open.protected).toBe(false);
    } finally {
      await sandboxed.release();
    }
  });

  it('logs the fallback and recovers when the machine directory becomes usable (no cached failure)', async () => {
    const parent = temp('ph-lock-scope-');
    const blocker = path.join(parent, 'gate');
    writeFileSync(blocker, 'x');
    const machine = path.join(blocker, 'machine');
    const cloneA = clone(parent, 'a');
    const lines = [];

    const first = await acquire('e2e', { env: envFor(machine), cwd: cloneA, log: (line) => lines.push(line) });
    await first.release();
    expect(lines.join('\n')).toContain('machine lock directory');
    expect(lines.join('\n')).toContain('own clone only');

    rmSync(blocker);
    const second = await acquire('e2e', { env: envFor(machine), cwd: cloneA, log: quiet });
    try {
      expect(recordNames(machine, 'e2e')).toHaveLength(1);
    } finally {
      await second.release();
    }
  });

  it('refuses a machine directory that is a symlink or writable by others', async () => {
    const parent = temp('ph-lock-scope-');
    const real = path.join(parent, 'real');
    mkdirSync(real, { mode: 0o700 });
    const link = path.join(parent, 'link');
    symlinkSync(real, link);
    const open = path.join(parent, 'open');
    mkdirSync(open);
    chmodSync(open, 0o777);
    const cloneA = clone(parent, 'a');

    for (const machine of [link, open]) {
      const held = await acquire('e2e', { env: envFor(machine), cwd: cloneA, log: quiet });
      try {
        expect(held.protected).toBe(true);
        expect(recordNames(machine, 'e2e'), machine).toHaveLength(0);
        expect(recordNames(path.join(cloneA, '.git', 'ph-locks'), 'e2e')).toHaveLength(1);
      } finally {
        await held.release();
      }
    }
  });

  it('does not let one actor widen the shared heavy pool with PH_HEAVY_SLOTS', async () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const derived = heavySlotCount({});
    const env = envFor(machine, { PH_HEAVY_SLOTS: '32' });
    const held = [];
    try {
      for (let index = 0; index < derived; index += 1) {
        const handle = await acquire('heavy', { env, cwd: cloneA, log: quiet });
        expect(handle.protected).toBe(true);
        held.push(handle);
      }
      // A 32-slot pool answers slowly, so the wait is long enough that only the cap can be what blocks it.
      const extra = await acquire('heavy', { env: { ...env, PH_LOCK_MAX_WAIT: '3s' }, cwd: cloneA, log: quiet });
      expect(extra.protected).toBe(false);
    } finally {
      for (const handle of held) await handle.release();
    }
  });

  it('listHolders is read-only: it creates nothing in the machine directory', () => {
    const parent = temp('ph-lock-scope-');
    const machine = path.join(parent, 'never-created');
    const cloneA = clone(parent, 'a');
    expect(listHolders({ className: 'e2e', cwd: cloneA, env: envFor(machine) })).toEqual([]);
    expect(existsSync(machine)).toBe(false);
  });

  it('defaults the machine directory to a per-user path outside any clone', () => {
    const env = { ...process.env };
    delete env.PH_MACHINE_LOCK_DIR;
    expect(machineLockRoot(env)).toBe(path.join(os.homedir(), '.ph-locks'));
    expect(machineLockRoot({ PH_MACHINE_LOCK_DIR: '/x/y' })).toBe('/x/y');
  });
});

describe('ph-lock: stale holders of an unprovable group', () => {
  const darwin = process.platform === 'darwin' ? it : it.skip;

  async function scenario({ leaderless = false }) {
    const parent = temp('ph-lock-ambig-');
    const lockDir = path.join(parent, 'locks');
    const holders = path.join(lockDir, 'holders', 'e2e');
    mkdirSync(holders, { recursive: true, mode: 0o700 });
    const orphan = leaderless
      ? spawn('sh', ['-c', 'sleep 300 & exit 0'], { detached: true, stdio: 'ignore' })
      : spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const pgid = orphan.pid;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const recordPath = path.join(holders, 'stale.json');
    writeFileSync(
      recordPath,
      JSON.stringify({ id: 'stale-e2e', class: 'e2e', pid: -1, startToken: null, pgid, acquiredAt: 1 })
    );
    const env = { ...process.env, PH_LOCK_DIR: lockDir };
    const cwd = clone(parent, 'a');
    try {
      try {
        await acquire('e2e', { env, cwd, log: quiet });
        return { acquired: true };
      } catch (error) {
        let alive = true;
        try {
          process.kill(-pgid, 0);
        } catch {
          alive = false;
        }
        return {
          acquired: false,
          code: error?.code,
          message: error?.message,
          alive,
          recordKept: existsSync(recordPath),
        };
      }
    } finally {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {}
    }
  }

  darwin('keeps refusing however old the record is, and names the blocking record and live members', async () => {
    const result = await scenario({});
    expect(result.acquired).toBe(false);
    expect(result.code).toBe('PH_LOCK_AMBIGUOUS_PROCESS_GROUP');
    expect(result.message).toContain('stale.json');
    expect(result.message).toContain('Live members');
    expect(result.recordKept).toBe(true);
    expect(result.alive, 'never signalled').toBe(true);
  });

  darwin('lists the surviving members of an orphan whose leader is gone', async () => {
    const result = await scenario({ leaderless: true });
    expect(result.code).toBe('PH_LOCK_AMBIGUOUS_PROCESS_GROUP');
    expect(result.message).toContain('Live members');
    expect(result.recordKept).toBe(true);
  });
});

describe('ph-lock: max-hold and shared directories', () => {
  it('does not run the max-hold watchdog while a caller still queues for its machine slot', async () => {
    const parent = temp('ph-lock-hold-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const cloneB = clone(parent, 'b');
    const other = await acquire('e2e', { env: envFor(machine), cwd: cloneA, log: quiet });
    const modulePath = pathToFileURL(path.resolve(process.cwd(), 'scripts/lib/ph-lock/index.mjs')).href;
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { acquire } from ${JSON.stringify(modulePath)};
         const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), log: () => {} });
         console.log('ACQUIRED ' + lock.protected);
         await lock.release();`,
      ],
      { cwd: cloneB, env: envFor(machine, { PH_LOCK_MAX_HOLD: '1s' }), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
    try {
      // Longer than the 1s hold limit: the clone-slot keeper must not count this time as holding.
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(child.exitCode, output).toBeNull();
      expect(child.signalCode).toBeNull();
      await other.release();
      const end = await closed;
      expect(end).toEqual({ code: 0, signal: null });
      expect(output).toContain('ACQUIRED true');
    } finally {
      child.kill('SIGKILL');
    }
  });

  async function holdForever(envExtra, functionBody) {
    const parent = temp('ph-lock-hold-');
    const machine = path.join(parent, 'machine');
    const cwd = clone(parent, 'a');
    const modulePath = pathToFileURL(path.resolve(process.cwd(), 'scripts/lib/ph-lock/index.mjs')).href;
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { acquire, acquireMany } from ${JSON.stringify(modulePath)};\n${functionBody}\nconsole.log('ACQUIRED');\nsetInterval(() => {}, 1000);`,
      ],
      { cwd, env: envFor(machine, envExtra), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
    try {
      return await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve('still running'), 8000))]);
    } finally {
      child.kill('SIGKILL');
    }
  }

  it('still enforces max-hold on a dual-slot hold once acquired', async () => {
    const end = await holdForever(
      { PH_LOCK_MAX_HOLD: '1s' },
      "await acquire('e2e', { env: process.env, cwd: process.cwd(), log: () => {} });"
    );
    expect(end).not.toBe('still running');
    expect(end.signal).toBe('SIGTERM');
  });

  it('still enforces max-hold on every slot of acquireMany once all are acquired', async () => {
    const end = await holdForever(
      { PH_LOCK_MAX_HOLD: '1s' },
      "await acquireMany(['suite', 'e2e'], { env: process.env, cwd: process.cwd(), log: () => {} });"
    );
    expect(end).not.toBe('still running');
    expect(end.signal).toBe('SIGTERM');
  });

  it('reads ARM and the next command from ONE write (no buffered-read stall)', async () => {
    const parent = temp('ph-lock-keeper-');
    const keeperPath = path.resolve(process.cwd(), 'scripts/lib/ph-lock/keeper.pl');
    const keeper = spawn(
      'perl',
      [
        keeperPath,
        JSON.stringify([path.join(parent, 'slot.lock')]),
        path.join(parent, 'record.json'),
        JSON.stringify({ id: 'x', pid: process.pid }),
        '0',
        '',
        'defer',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    let output = '';
    keeper.stdout.on('data', (chunk) => (output += chunk));
    const waitFor = async (text, ms) => {
      const until = Date.now() + ms;
      while (Date.now() < until && !output.includes(text)) await new Promise((resolve) => setTimeout(resolve, 25));
      return output.includes(text);
    };
    try {
      expect(await waitFor('ACQUIRED', 5000)).toBe(true);
      keeper.stdin.write(`ARM\nPGID ${process.pid + 100000}\nRELEASE\n`);
      expect(await waitFor('GROUPED', 2000), output).toBe(true);
      expect(await waitFor('RELEASED', 2000), output).toBe(true);
    } finally {
      keeper.kill('SIGKILL');
    }
  });

  it('acquireMany arms EVERY part, not just the last', async () => {
    const armed = [];
    const stub = async (className) => ({
      protected: true,
      status: 'locked',
      reason: null,
      release: async () => {},
      registerGroup: async () => true,
      onLost: () => () => {},
      arm: () => armed.push(className),
    });
    await acquireMany(['suite', 'e2e', 'heavy'], { acquireLock: stub, env: {}, log: quiet });
    expect(armed.sort()).toEqual(['e2e', 'heavy', 'suite']);
  });

  it('ignores holder records in a machine directory that this user does not own exclusively', async () => {
    const parent = temp('ph-lock-trust-');
    const machine = path.join(parent, 'machine');
    const cloneA = clone(parent, 'a');
    const held = await acquire('e2e', { env: envFor(machine), cwd: cloneA, log: quiet });
    try {
      // One job is recorded in both roots.
      expect(listHolders({ className: 'e2e', cwd: cloneA, env: envFor(machine) })).toHaveLength(2);
      chmodSync(machine, 0o777);
      expect(listHolders({ className: 'e2e', cwd: cloneA, env: envFor(machine) })).toHaveLength(1);
      // The clone copy is still listed; the machine copy of the same job is what was skipped.
      expect(recordNames(path.join(cloneA, '.git', 'ph-locks'), 'e2e')).toHaveLength(1);
    } finally {
      chmodSync(machine, 0o700);
      await held.release();
    }
  });
});
