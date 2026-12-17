import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  acquire,
  ambiguousRecordExpired,
  ambiguousRecordMaxAgeMs,
  listHolders,
  machineLockRoot,
} from '../lib/ph-lock/index.mjs';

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

  it('defaults the machine directory to a per-user path outside any clone', () => {
    const env = { ...process.env };
    delete env.PH_MACHINE_LOCK_DIR;
    expect(machineLockRoot(env)).toBe(path.join(os.homedir(), '.ph-locks'));
    expect(machineLockRoot({ PH_MACHINE_LOCK_DIR: '/x/y' })).toBe('/x/y');
  });
});

describe('ph-lock: bounded abandonment of unprovable stale holders', () => {
  it('computes expiry from the record start time and the max-hold window', () => {
    const now = Date.parse('2026-12-17T12:00:00Z');
    const env = {};
    expect(ambiguousRecordMaxAgeMs(env)).toBe(70 * 60_000);
    expect(ambiguousRecordExpired({ startedAt: '2026-12-17T10:59:00Z' }, now, env)).toBe(false);
    expect(ambiguousRecordExpired({ startedAt: '2026-12-17T10:50:00Z' }, now, env)).toBe(true);
    // No parseable start time: never expires, so it keeps refusing rather than guessing.
    expect(ambiguousRecordExpired({}, now, env)).toBe(false);
    expect(ambiguousRecordExpired({ startedAt: 'garbage' }, now, env)).toBe(false);
    expect(ambiguousRecordMaxAgeMs({ PH_LOCK_AMBIGUOUS_MAX_AGE: '5m' })).toBe(5 * 60_000);
    expect(ambiguousRecordMaxAgeMs({ PH_LOCK_AMBIGUOUS_MAX_AGE: 'nonsense' })).toBe(70 * 60_000);
  });

  const darwin = process.platform === 'darwin' ? it : it.skip;

  async function scenario(startedAt) {
    const parent = temp('ph-lock-ambig-');
    const lockDir = path.join(parent, 'locks');
    const holders = path.join(lockDir, 'holders', 'e2e');
    mkdirSync(holders, { recursive: true, mode: 0o700 });
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const recordPath = path.join(holders, 'stale.json');
    writeFileSync(
      recordPath,
      JSON.stringify({ id: 'stale-e2e', class: 'e2e', pid: -1, startToken: null, pgid: orphan.pid, startedAt })
    );
    const env = { ...process.env, PH_LOCK_DIR: lockDir };
    const cwd = clone(parent, 'a');
    try {
      let outcome;
      try {
        const handle = await acquire('e2e', { env, cwd, log: quiet });
        outcome = { acquired: true, protected: handle.protected };
        await handle.release();
      } catch (error) {
        outcome = { acquired: false, code: error?.code };
      }
      let alive = true;
      try {
        process.kill(-orphan.pid, 0);
      } catch {
        alive = false;
      }
      return { outcome, alive, recordKept: existsSync(recordPath) };
    } finally {
      try {
        process.kill(-orphan.pid, 'SIGKILL');
      } catch {}
    }
  }

  darwin('drops an expired unprovable record without signalling the live group', async () => {
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const result = await scenario(old);
    expect(result.outcome).toEqual({ acquired: true, protected: true });
    expect(result.recordKept).toBe(false);
    expect(result.alive, 'the unprovable group was never signalled').toBe(true);
  });

  darwin('still refuses while the unprovable record is young', async () => {
    const result = await scenario(new Date().toISOString());
    expect(result.outcome.acquired).toBe(false);
    expect(result.outcome.code).toBe('PH_LOCK_AMBIGUOUS_PROCESS_GROUP');
    expect(result.recordKept).toBe(true);
    expect(result.alive).toBe(true);
  });
});
