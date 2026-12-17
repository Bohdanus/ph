/**
 * PEWORK-288 activation acceptance (PEMSG-1291/1298): a timeout is not a process-tree exit.
 *
 * These tests use the REAL `scripts/ph-heavy.mjs` wrapper and the real heavy-slot lock, isolated in a throwaway lock
 * directory with one slot. They need process groups and the slot keeper, so they run on macOS and Linux only; the
 * injected-fake coverage of the same logic (including win32 failing closed) is in nightly-hardening.test.mjs.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquire, listHolders } from '../lib/ph-lock/index.mjs';
import { DEFERRED_EXIT_CODE, runThroughHeavySlot } from '../lib/nightly-hardening/run.mjs';

vi.setConfig({ testTimeout: 60_000 });

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const live = process.platform === 'win32' ? describe.skip : describe;

live('nightly runner through the real heavy-slot wrapper', () => {
  let lockDir;
  let env;
  beforeEach(async () => {
    lockDir = await mkdtemp(path.join(os.tmpdir(), 'nightly-drain-'));
    // The test starts real child processes. Give lock/registration startup enough
    // time on a loaded shared worker before declaring that the guarded command failed.
    env = { ...process.env, PH_LOCK_DIR: lockDir, PH_HEAVY_SLOTS: '1', PH_LOCK_MAX_WAIT: '10s' };
    delete env.PH_HEAVY_HELD;
  });
  afterEach(async () => {
    await rm(lockDir, { recursive: true, force: true });
  });

  const holders = () => listHolders({ className: 'heavy', cwd: repoRoot, env });
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  };

  it('a timed-out wrapper whose command started a grandchild is not done until the grandchild is gone and the slot is free', async () => {
    const script = [
      "const { spawn } = require('node:child_process');",
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "console.log('GC ' + g.pid);",
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const result = await runThroughHeavySlot('nightly:drain-acceptance', [process.execPath, '-e', script], {
      cwd: repoRoot,
      env,
      timeoutMs: 20_000,
    });
    const grandchild = Number(/GC (\d+)/.exec(result.tail)?.[1]);
    expect(grandchild, `the guarded command never started: ${result.tail}`).toBeGreaterThan(0);

    expect(result).toMatchObject({ timedOut: true, drained: true });
    // At the moment the runner says "drained", the grandchild really is gone and the protection is released.
    expect(alive(grandchild)).toBe(false);
    expect(holders()).toEqual([]);
    // An independent protected contender can take the slot straight away.
    const contender = await acquire('heavy', { env, cwd: repoRoot, command: 'contender', log: () => {} });
    expect(contender.protected).toBe(true);
    await contender.release();
  });

  it('a command that finishes by itself is an ordinary exit with the slot released', async () => {
    const result = await runThroughHeavySlot('nightly:healthy', [process.execPath, '-e', "console.log('fine')"], {
      cwd: repoRoot,
      env,
      timeoutMs: 30_000,
    });
    expect(result).toMatchObject({ exitCode: 0, drained: true });
    expect(result.timedOut).toBeUndefined();
    expect(result.tail).toContain('fine');
    expect(holders()).toEqual([]);
  });

  it('with the slot busy the wrapper defers and the command never starts, even if the caller asked for unprotected', async () => {
    const holder = await acquire('heavy', { env, cwd: repoRoot, command: 'someone else', log: () => {} });
    expect(holder.protected).toBe(true);
    try {
      const result = await runThroughHeavySlot(
        'nightly:busy',
        [process.execPath, '-e', "console.log('COMMAND-STARTED')"],
        { cwd: repoRoot, env: { ...env, PH_HEAVY_REQUIRE_PROTECTION: '0', PH_LOCK_MAX_WAIT: '1s' }, timeoutMs: 30_000 }
      );
      expect(result.exitCode).toBe(DEFERRED_EXIT_CODE);
      expect(result.tail).toMatch(/DEFERRED: /);
      expect(result.tail).not.toContain('COMMAND-STARTED');
    } finally {
      await holder.release();
    }
  });
});
