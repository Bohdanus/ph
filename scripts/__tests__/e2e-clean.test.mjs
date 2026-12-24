import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { cleanE2EOutput } from '../e2e-clean.mjs';
import { acquire } from '../lib/ph-lock/index.mjs';

vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLEAN_SCRIPT = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts['test:e2e:clean'];
// A real queue needs perl and a POSIX filesystem; the runner itself is unsupported on native Windows.
const posix = process.platform !== 'win32';
const fixtures = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function write(file, content = 'x') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A disposable checkout with stopped-run output, and a foreign directory outside it. */
function fixture() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'e2e-clean-test-')));
  fixtures.push(base);
  const root = path.join(base, 'repo');
  const results = path.join(root, 'test-results');
  const artifact = path.join(results, 'runs', 'stopped', 'a-test', 'drawing.png');
  const foreign = path.join(base, 'foreign', 'sentinel.txt');
  write(artifact);
  write(path.join(results, 'results.json'), '{"suites":[]}');
  write(path.join(results, '.last-run.json'), '{"status":"passed"}');
  write(path.join(root, 'playwright-report', 'index.html'));
  write(foreign);
  const env = { ...process.env, PH_LOCK_DIR: path.join(base, 'locks') };
  return { base, root, results, artifact, foreign, env, report: path.join(root, 'playwright-report') };
}

function heldLock(overrides = {}) {
  return { protected: true, reason: null, release: vi.fn(async () => {}), ...overrides };
}

function clean(f, options = {}) {
  return cleanE2EOutput({ repoRoot: f.root, env: f.env, acquireLocks: async () => heldLock(), ...options });
}

function record(f, value, name = 'e2e-last-run.json') {
  write(path.join(f.root, '.kilo', name), typeof value === 'string' ? value : JSON.stringify(value));
}

function expectUntouched(f) {
  for (const file of [f.artifact, f.foreign, path.join(f.report, 'index.html'), path.join(f.results, '.last-run.json')])
    expect(existsSync(file), file).toBe(true);
}

/** The command exactly as package.json spells it, run in the disposable checkout. */
function runCommand(f, suffix = '') {
  mkdirSync(path.join(f.root, 'scripts'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'scripts', 'lib'), path.join(f.root, 'scripts', 'lib'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'scripts', 'e2e-clean.mjs'), path.join(f.root, 'scripts', 'e2e-clean.mjs'));
  return spawnSync(CLEAN_SCRIPT + suffix, { cwd: f.root, env: f.env, shell: true, encoding: 'utf8', timeout: 50_000 });
}

describe.runIf(posix)('npm run test:e2e:clean', () => {
  it('removes the output of a stopped run and keeps the reporter result', () => {
    const reporterOutput = /outputFile: '([^']+)'/.exec(
      readFileSync(path.join(REPO_ROOT, 'playwright.config.ts'), 'utf8')
    )?.[1];
    expect(reporterOutput).toBe('test-results/results.json');
    const f = fixture();
    record(f, { pid: 1, lock: { status: 'locked' }, finishedAt: '2026-12-24T00:00:00.000Z' });
    const result = runCommand(f);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(f.root, reporterOutput))).toBe(true);
    expect(existsSync(path.join(f.results, 'runs'))).toBe(false);
    expect(existsSync(path.join(f.results, '.last-run.json'))).toBe(false);
    expect(existsSync(f.report)).toBe(false);
    expect(existsSync(path.join(f.root, '.kilo', 'e2e-last-run.json'))).toBe(true);
  });

  it.each(['suite', 'e2e'])('refuses at once while a run holds the %s slot, without disturbing it', async (name) => {
    const f = fixture();
    const active = await acquire(name, { env: f.env, cwd: REPO_ROOT, command: 'active run', log: () => {} });
    try {
      expect(active.protected).toBe(true);
      const result = runCommand(f);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('active run');
      expectUntouched(f);
      expect(active.protected).toBe(true);
    } finally {
      await active.release();
    }
  });

  it('refuses a linked test-results root and leaves its target alone', () => {
    const f = fixture();
    rmSync(f.results, { recursive: true });
    symlinkSync(path.dirname(f.foreign), f.results, 'dir');
    const result = runCommand(f);
    expect(result.status).toBe(1);
    expect(existsSync(f.foreign)).toBe(true);
    expect(existsSync(f.report)).toBe(true);
  });

  it('refuses an argument it does not know rather than deleting', () => {
    const f = fixture();
    expect(runCommand(f, ' --dry-run').status).toBe(1);
    expectUntouched(f);
  });
});

describe('cleanup activity checks', () => {
  const dead = () => false;
  const alive = () => true;

  it.each([
    ['a live unfinished run', { pid: 123, lock: { status: 'locked' } }, alive],
    ['an unfinished run whose liveness is unknown', { pid: 123, lock: { status: 'locked' } }, () => null],
    ['a dead wrapper whose unprotected run may survive it', { pid: 123, lock: { status: 'unprotected' } }, dead],
    ['a dead wrapper that had lost its lock', { pid: 123, lock: { status: 'lost' } }, dead],
    ['a run record without a pid', { lock: { status: 'locked' } }, undefined],
    ['a run record that is not an object', 'null', dead],
    ['a malformed run record', '{', dead],
  ])('refuses %s', async (_name, value, exists) => {
    const f = fixture();
    record(f, value);
    expect((await clean(f, { exists })).status).toBe('refused');
    expectUntouched(f);
  });

  it('cleans after a crashed run that held its lock', async () => {
    const f = fixture();
    record(f, { pid: 123, lock: { status: 'locked' } });
    expect((await clean(f, { exists: dead })).status).toBe('cleaned');
    expect(existsSync(f.artifact)).toBe(false);
  });

  it('refuses while a raw Playwright process is alive and cleans once it has gone', async () => {
    const f = fixture();
    record(f, { pid: 77, lock: { status: 'unprotected' } }, 'e2e-raw-lock-warning-77.json');
    expect((await clean(f, { exists: alive })).status).toBe('refused');
    expectUntouched(f);
    expect((await clean(f, { exists: dead })).status).toBe('cleaned');
  });

  it('refuses for a heavy job of this checkout, which can be a benchmark writing here, but not for another one', async () => {
    const f = fixture();
    const holdersOf =
      (cwd) =>
      ({ className }) =>
        className === 'heavy' ? [{ pid: 5, cmd: 'bench', cwd }] : [];
    expect((await clean(f, { holdersOf: holdersOf(f.root) })).status).toBe('refused');
    expect((await clean(f, { holdersOf: holdersOf(undefined) })).status).toBe('refused');
    expectUntouched(f);
    expect((await clean(f, { holdersOf: holdersOf(f.base) })).status).toBe('cleaned');
  });

  it('refuses when the queue is unavailable, ambiguous or unreadable', async () => {
    const f = fixture();
    const fail = (message) => () => {
      throw new Error(message);
    };
    const release = vi.fn(async () => {});
    for (const options of [
      { acquireLocks: async () => heldLock({ protected: false, reason: 'max-wait', release }) },
      { acquireLocks: fail('ambiguous group') },
      { holdersOf: fail('unreadable') },
    ])
      expect((await clean(f, options)).status).toBe('refused');
    expect(release).toHaveBeenCalledOnce();
    expectUntouched(f);
  });

  it('stops when the lock is lost or a run appears after planning', async () => {
    for (const interfere of [
      (f, lock) => (lock.protected = false),
      (f) => record(f, { pid: process.pid, lock: { status: 'unprotected' } }),
    ]) {
      const f = fixture();
      const lock = heldLock();
      const result = await clean(f, { acquireLocks: async () => lock, onPlanned: () => interfere(f, lock) });
      expect(result).toMatchObject({ status: 'refused', removed: 0 });
      expect(lock.release).toHaveBeenCalledOnce();
      expectUntouched(f);
    }
  });
});

describe('cleanup path checks', () => {
  it('succeeds with nothing to remove when both roots are missing', async () => {
    const f = fixture();
    rmSync(f.results, { recursive: true });
    rmSync(f.report, { recursive: true });
    expect(await clean(f)).toMatchObject({ status: 'cleaned', removed: 0 });
  });

  it('refuses a linked report root before removing anything from the other root', async () => {
    const f = fixture();
    rmSync(f.report, { recursive: true });
    symlinkSync(path.dirname(f.foreign), f.report, 'junction');
    expect(await clean(f)).toMatchObject({ status: 'refused', removed: 0 });
    expect(existsSync(f.artifact)).toBe(true);
    expect(existsSync(f.foreign)).toBe(true);
  });

  it('refuses a root that is a file', async () => {
    const f = fixture();
    rmSync(f.report, { recursive: true });
    write(f.report);
    expect(await clean(f)).toMatchObject({ status: 'refused', removed: 0 });
    expect(existsSync(f.artifact)).toBe(true);
  });

  it('refuses a nested link and keeps the link, its target and the rest', async () => {
    const f = fixture();
    const link = path.join(f.results, 'runs', 'stopped', 'link');
    symlinkSync(path.dirname(f.foreign), link, 'junction');
    expect(await clean(f)).toMatchObject({ status: 'refused', removed: 0 });
    expect(existsSync(path.join(link, 'sentinel.txt'))).toBe(true);
    expectUntouched(f);
  });

  it('stops when a root is replaced after planning', async () => {
    const f = fixture();
    const moved = path.join(f.base, 'moved');
    const onPlanned = () => {
      renameSync(f.results, moved);
      symlinkSync(moved, f.results, 'junction');
    };
    expect(await clean(f, { onPlanned })).toMatchObject({ status: 'refused', removed: 0 });
    expect(existsSync(path.join(moved, 'runs', 'stopped', 'a-test', 'drawing.png'))).toBe(true);
  });

  it('stops when a nested directory is replaced by a link after planning', async () => {
    const f = fixture();
    const run = path.join(f.results, 'runs', 'stopped', 'a-test');
    write(path.join(f.base, 'other', 'drawing.png'));
    const onPlanned = () => {
      renameSync(run, path.join(f.base, 'moved'));
      symlinkSync(path.join(f.base, 'other'), run, 'junction');
    };
    expect((await clean(f, { onPlanned })).status).toBe('refused');
    expect(existsSync(path.join(f.base, 'other', 'drawing.png'))).toBe(true);
  });

  it('deletes nothing outside when a parent is moved out and linked back after planning', async () => {
    const f = fixture();
    const stopped = path.join(f.results, 'runs', 'stopped');
    const moved = path.join(f.base, 'moved-stopped');
    const onPlanned = () => {
      renameSync(stopped, moved);
      symlinkSync(moved, stopped, 'junction');
    };
    expect(await clean(f, { onPlanned })).toMatchObject({ status: 'refused' });
    expect(existsSync(path.join(moved, 'a-test', 'drawing.png'))).toBe(true);
  });

  it('keeps a file written to, or created, after planning', async () => {
    const f = fixture();
    expect((await clean(f, { onPlanned: () => write(f.artifact, 'still being written') })).status).toBe('refused');
    expect(readFileSync(f.artifact, 'utf8')).toBe('still being written');
    const late = path.join(path.dirname(f.artifact), 'late.png');
    expect((await clean(f, { onPlanned: () => write(late) })).status).toBe('refused');
    expect(existsSync(late)).toBe(true);
  });

  it('reports a failed removal and stops there', async () => {
    const f = fixture();
    const unlink = () => {
      throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
    };
    const result = await clean(f, { unlink });
    expect(result).toMatchObject({ status: 'refused', removed: 0 });
    expect(result.reason).toContain('EACCES');
    expectUntouched(f);
  });
});
