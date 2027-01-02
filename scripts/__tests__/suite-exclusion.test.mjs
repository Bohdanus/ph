/**
 * A full unit-test run and an e2e run must never overlap on the local machine (18 GB). `suite` is a capacity-1 lock
 * class taken by every whole-suite entrypoint, and the tools themselves refuse to run outside it. These tests use the
 * real `ph-heavy` entrypoint and the real lock in a temporary PH_LOCK_DIR, plus the real vitest refusal.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PUBLISH_GATE_COMMANDS, PUSH_GATE_COMMANDS } from '../gate-push.mjs';
import { SMOKE_FILES, SMOKE_SELECTED } from '../gate-smoke.mjs';
import { acquire } from '../lib/ph-lock/index.mjs';
import {
  ancestorPids,
  assertSuiteSlotHeld,
  parentPid,
  SUITE_CLASS,
  SUITE_LABELS,
  SuiteExclusionError,
  suiteExclusionRequired,
  suiteHeldByAncestor,
  WIDE_RUN_FILE_LIMIT,
} from '../lib/ph-lock/suite-exclusion.mjs';
import { guardWideRun } from '../vitest-suite-guard.mjs';

vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const VITEST_PACKAGE = createRequire(import.meta.url).resolve('vitest/package.json');
const VITEST_MANIFEST = JSON.parse(readFileSync(VITEST_PACKAGE, 'utf8'));
const VITEST_BIN = typeof VITEST_MANIFEST.bin === 'string' ? VITEST_MANIFEST.bin : VITEST_MANIFEST.bin?.vitest;
if (typeof VITEST_BIN !== 'string') throw new Error('Vitest package does not declare its CLI binary');
const VITEST_CLI = path.resolve(path.dirname(VITEST_PACKAGE), VITEST_BIN);
const HEAVY = path.join(REPO_ROOT, 'scripts/ph-heavy.mjs');
const HAS_LOCKS = process.platform === 'linux' || process.platform === 'darwin';

describe('suiteExclusionRequired', () => {
  it('applies to local linux and darwin only', () => {
    expect(suiteExclusionRequired({}, 'darwin')).toBe(true);
    expect(suiteExclusionRequired({}, 'linux')).toBe(true);
    expect(suiteExclusionRequired({}, 'win32')).toBe(false);
    expect(suiteExclusionRequired({ CI: 'true' }, 'linux')).toBe(false);
    expect(suiteExclusionRequired({ CI: '1' }, 'darwin')).toBe(false);
    expect(suiteExclusionRequired({ CI: '0' }, 'darwin')).toBe(true);
  });

  it('names exactly the whole-suite ph-heavy labels', () => {
    expect([...SUITE_LABELS].sort()).toEqual(['test', 'test:e2e:unit', 'test:e2e:unit:coverage']);
    for (const light of ['tsc', 'build', 'dist', 'gate:commit', 'gate:verify', 'gate:push', 'test:performance']) {
      expect(SUITE_LABELS.has(light)).toBe(false);
    }
  });
});

describe('ancestorPids', () => {
  it('walks the parent chain nearest first and stops at init', () => {
    const parents = new Map([
      [400, 300],
      [300, 200],
      [200, 1],
    ]);
    expect(ancestorPids(400, { parentOf: (pid) => parents.get(pid) ?? null })).toEqual([300, 200]);
  });

  it('stops on a cycle and at the hop limit', () => {
    expect(ancestorPids(5, { parentOf: (pid) => (pid === 5 ? 6 : 5) })).toEqual([6]);
    expect(ancestorPids(10, { parentOf: (pid) => pid + 1, limit: 3 })).toEqual([11, 12, 13]);
  });

  it('finds this process real parent', () => {
    expect(ancestorPids(process.pid, { limit: 1 })).toContain(process.ppid);
  });

  it.runIf(process.platform === 'win32')('finds the real parent of a native Windows child', { timeout: 90_000 }, () => {
    const moduleUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/suite-exclusion.mjs')).href;
    const script = `import { parentPid, ancestorPids } from ${JSON.stringify(moduleUrl)};
      console.log(JSON.stringify({ ppid: process.ppid, lookup: parentPid(process.pid),
        ancestors: ancestorPids(process.pid, { limit: 1 }) }));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 75_000,
      windowsHide: true,
    });
    expect(child.status, child.stderr || child.error?.message).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ ppid: process.pid, lookup: process.pid, ancestors: [process.pid] });
  });
});

describe('parentPid', () => {
  it('uses a bounded native Windows query and validates its output', () => {
    const run = vi.fn(() => ({ status: 0, stdout: '  1234\r\n' }));
    expect(parentPid(4567, { platform: 'win32', run, systemRoot: 'C:\\Windows' })).toBe(1234);
    expect(run).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      expect.arrayContaining([
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        expect.stringContaining('ProcessId = 4567'),
      ]),
      expect.objectContaining({ encoding: 'utf8', timeout: 30_000, windowsHide: true })
    );
    expect(parentPid('4567; bad', { platform: 'win32', run })).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('fails closed for missing, failed, timed-out or malformed lookups', () => {
    for (const result of [
      { status: 1, stdout: '123' },
      { status: null, error: new Error('timeout') },
      { status: 0, stdout: '' },
      { status: 0, stdout: '123 junk' },
      { status: 0, stdout: '0' },
    ]) {
      for (const platform of ['win32', 'linux']) {
        expect(parentPid(42, { platform, run: () => result })).toBeNull();
      }
    }
    expect(parentPid(42, { platform: 'linux', run: () => ({ status: 0, stdout: '  23\n' }) })).toBe(23);
  });
});

describe('suiteHeldByAncestor', () => {
  const holder = (pid, extra = {}) => ({ id: `h-${pid}`, pid, startToken: `t-${pid}`, cmd: `cmd ${pid}`, ...extra });
  const check = (holders, options = {}) =>
    suiteHeldByAncestor({
      pid: 40,
      holdersOf: () => holders,
      ancestorsOf: () => [30, 20],
      tokenOf: (pid) => `t-${pid}`,
      ...options,
    });

  it('is held when a live holder is an ancestor', () => {
    expect(check([holder(20)])).toMatchObject({ held: true, holder: { pid: 20 } });
    expect(check([holder(40)]).held, 'the process itself counts').toBe(true);
  });

  it('is not held with no holder, or a holder that is not an ancestor', () => {
    expect(check([])).toMatchObject({ held: false, reason: expect.stringContaining('no process holds') });
    const other = check([holder(99)]);
    expect(other.held).toBe(false);
    expect(other.reason).toContain('held by someone else (cmd 99)');
  });

  it('does not trust a recycled pid whose start token differs', () => {
    expect(check([holder(20, { startToken: 'other' })]).held).toBe(false);
  });

  it('is not held when the lock directory cannot be read', () => {
    const result = check([], {
      holdersOf: () => {
        throw new Error('no such directory');
      },
    });
    expect(result).toMatchObject({ held: false, reason: expect.stringContaining('no such directory') });
  });

  it('is not satisfied by an environment variable', () => {
    const result = check([], { env: { PH_HEAVY_HELD: '1', PH_E2E_LOCK_HELD: '1', PH_SUITE_HELD: '1' } });
    expect(result.held).toBe(false);
  });
});

describe('assertSuiteSlotHeld', () => {
  const held = () => ({ held: true, holder: { pid: 1 } });
  const notHeld = () => ({ held: false, reason: 'no process holds the suite slot' });

  it('is exempt in CI and on Windows without looking at any lock', () => {
    const check = vi.fn(notHeld);
    expect(assertSuiteSlotHeld({ what: 'x', use: 'y', env: { CI: 'true' }, platform: 'linux', check })).toEqual({
      exempt: true,
    });
    expect(assertSuiteSlotHeld({ what: 'x', use: 'y', env: {}, platform: 'win32', check })).toEqual({ exempt: true });
    expect(check).not.toHaveBeenCalled();
  });

  it('passes when the slot is held and refuses, naming the right command, when it is not', () => {
    expect(assertSuiteSlotHeld({ what: 'x', use: 'y', env: {}, platform: 'darwin', check: held }).exempt).toBe(false);
    let error;
    try {
      assertSuiteSlotHeld({ what: 'a vitest run', use: '`npm test`', env: {}, platform: 'darwin', check: notHeld });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SuiteExclusionError);
    expect(error.message).toContain('REFUSED: a vitest run must not run outside the suite queue');
    expect(error.message).toContain('Use `npm test`.');
    expect(error.message).toContain('no environment-variable or flag bypass');
    expect(error.message).toContain(`up to ${WIDE_RUN_FILE_LIMIT} spec files`);
  });

  it('lets a caller replace the small-run sentence (an e2e run has no small exemption)', () => {
    expect(() =>
      assertSuiteSlotHeld({ what: 'x', use: 'y', small: 'No exceptions.', env: {}, platform: 'linux', check: notHeld })
    ).toThrow(/No exceptions\./);
  });
});

describe('guardWideRun (vitest globalSetup)', () => {
  const notHeld = () => ({ held: false, reason: 'no process holds the suite slot' });
  const local = { env: {}, platform: 'linux', check: notHeld };

  it('lets a focused run through and refuses a wide or unmeasurable one', async () => {
    expect(await guardWideRun({ count: 1, ...local })).toMatchObject({ exempt: true });
    expect(await guardWideRun({ count: WIDE_RUN_FILE_LIMIT, ...local })).toMatchObject({ exempt: true });
    await expect(guardWideRun({ count: WIDE_RUN_FILE_LIMIT + 1, ...local })).rejects.toThrow(/over 25 spec files/);
    await expect(guardWideRun({ count: 704, ...local })).rejects.toThrow(/REFUSED/);
    await expect(guardWideRun({ count: null, ...local })).rejects.toThrow(/could not be determined/);
  });

  it('is exempt in CI and passes a wide run that holds the slot', async () => {
    expect(await guardWideRun({ count: 704, env: { CI: 'true' }, platform: 'linux', check: notHeld })).toEqual({
      exempt: true,
    });
    const held = () => ({ held: true, holder: { pid: 1 } });
    expect((await guardWideRun({ count: 704, env: {}, platform: 'darwin', check: held })).exempt).toBe(false);
  });
});

describe.skipIf(!HAS_LOCKS)('the real queue', () => {
  let dir;
  const children = [];
  const env = (extra = {}) => ({
    ...process.env,
    CI: '',
    PH_HEAVY_HELD: '',
    PH_HEAVY_SLOTS: '3',
    PH_HEAVY_REQUIRE_PROTECTION: '',
    PH_LOCK_MAX_WAIT: '',
    PH_LOCK_DIR: path.join(dir, 'locks'),
    ...extra,
  });
  const read = (name) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '');
  const waitFor = async (name, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (existsSync(path.join(dir, name))) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for ${name}`);
  };
  const lines = (name) => read(name).split('\n').filter(Boolean);
  const probeSource = (marker) =>
    `import { suiteHeldByAncestor } from ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/ph-lock/suite-exclusion.mjs'))};` +
    `import { appendFileSync } from 'node:fs';` +
    `appendFileSync(${JSON.stringify(path.join(dir, marker))}, JSON.stringify({ held: suiteHeldByAncestor({ cwd: ${JSON.stringify(REPO_ROOT)} }).held }) + '\\n');`;
  const runHeavy = (label, source, extra = {}) =>
    spawnSync(process.execPath, [HEAVY, label, '--', process.execPath, '--input-type=module', '-e', source], {
      cwd: REPO_ROOT,
      env: env(extra),
      encoding: 'utf8',
      timeout: 40_000,
    });
  const startHeavy = (label, source, extra = {}) => {
    const child = spawn(process.execPath, [HEAVY, label, '--', process.execPath, '--input-type=module', '-e', source], {
      cwd: REPO_ROOT,
      env: env(extra),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'suite-excl-'));
    mkdirSync(path.join(dir, 'locks'), { recursive: true });
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  it('a whole-suite label holds the suite slot while its command runs, and a light label does not', () => {
    const suite = runHeavy('test', probeSource('suite-probe'));
    expect(suite.status, suite.stderr).toBe(0);
    expect(lines('suite-probe')).toEqual(['{"held":true}']);
    const light = runHeavy('tsc', probeSource('light-probe'));
    expect(light.status, light.stderr).toBe(0);
    expect(lines('light-probe')).toEqual(['{"held":false}']);
  });

  it('an exported PH_HEAVY_HELD=1 is not believed: the suite slot is taken anyway', () => {
    const result = runHeavy('test', probeSource('spoof-probe'), { PH_HEAVY_HELD: '1' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('reusing the caller');
    expect(lines('spoof-probe')).toEqual(['{"held":true}']);
  });

  it('a nested whole-suite label reuses the slot its ancestor really holds', () => {
    const inner = `import { spawnSync } from 'node:child_process'; const r = spawnSync(process.execPath, [${JSON.stringify(HEAVY)}, 'test:e2e:unit', '--', process.execPath, '--input-type=module', '-e', ${JSON.stringify(probeSource('nested-probe'))}], { env: process.env, encoding: 'utf8' }); process.stdout.write(r.stdout); process.exit(r.status ?? 1);`;
    const outer = runHeavy('test', inner);
    expect(outer.status, outer.stderr + outer.stdout).toBe(0);
    expect(outer.stdout).toContain('reusing the caller');
    expect(lines('nested-probe')).toEqual(['{"held":true}']);
  });

  it('two whole-suite runs are serialised even though three heavy slots are free', async () => {
    const blocker = `import { appendFileSync, existsSync } from 'node:fs'; appendFileSync(${JSON.stringify(path.join(dir, 'order'))}, 'first-start\\n'); while (!existsSync(${JSON.stringify(path.join(dir, 'release'))})) await new Promise((r) => setTimeout(r, 50)); appendFileSync(${JSON.stringify(path.join(dir, 'order'))}, 'first-end\\n');`;
    const second = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(path.join(dir, 'order'))}, 'second-start\\n');`;
    const first = startHeavy('test', blocker);
    await waitFor('order');
    const other = startHeavy('test:e2e:unit', second);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(lines('order'), 'the second suite must be waiting, not running beside the first').toEqual(['first-start']);
    writeFileSync(path.join(dir, 'release'), 'go');
    await Promise.all([first, other].map((child) => new Promise((resolve) => child.once('close', resolve))));
    expect(lines('order')).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('a suite label whose slot cannot be had is DEFERRED (75) and starts nothing; a light label is not blocked', async () => {
    const blocker = await acquire(SUITE_CLASS, { env: env(), cwd: REPO_ROOT, log: () => {} });
    expect(blocker.protected).toBe(true);
    try {
      const refused = runHeavy('test', probeSource('refused-probe'), { PH_LOCK_MAX_WAIT: '1s' });
      expect(refused.status).toBe(75);
      expect(refused.stderr).toContain('DEFERRED');
      expect(read('refused-probe'), 'zero starts').toBe('');
      const light = runHeavy('build', probeSource('light-while-suite'), { PH_LOCK_MAX_WAIT: '5s' });
      expect(light.status, light.stderr).toBe(0);
      expect(lines('light-while-suite'), 'the light command ran beside the suite holder').toHaveLength(1);
    } finally {
      await blocker.release();
    }
  });

  const holdSuite = async (extra) => {
    const holding = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(path.join(dir, 'holding'))}, 'x'); setTimeout(() => {}, 60_000);`;
    startHeavy('test', holding, extra);
    await waitFor('holding');
  };
  const pushProbe = (marker) =>
    `import { suiteHeldByAncestor } from ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/ph-lock/suite-exclusion.mjs'))};` +
    `import { appendFileSync } from 'node:fs';` +
    `const held = (className) => suiteHeldByAncestor({ className, cwd: ${JSON.stringify(REPO_ROOT)} }).held;` +
    `appendFileSync(${JSON.stringify(path.join(dir, marker))}, [held('suite'), held('heavy'), process.env.VITEST_MAX_WORKERS].join() + '\\n');`;
  const publication = { PH_HEAVY_REQUIRE_PROTECTION: '1', PH_LOCK_MAX_WAIT: '30s', VITEST_MAX_WORKERS: '' };

  it('no push gate waits behind a full suite: a branch gate takes no slot, a publication a heavy one', async () => {
    await holdSuite();

    const branch = runHeavy('gate:push', pushProbe('branch'), { VITEST_MAX_WORKERS: '' });
    expect(branch.status, branch.stderr).toBe(0);
    expect(branch.stdout).toContain('not waiting for a slot');
    expect(lines('branch')).toEqual(['false,false,2']);

    const published = runHeavy('gate:push', pushProbe('publication'), publication);
    expect(published.status, published.stderr).toBe(0);
    expect(lines('publication')).toEqual(['false,true,']);
  });

  it('with no free heavy slot a branch gate still starts, and a publication is DEFERRED whatever PH_HEAVY_HELD says', async () => {
    const oneSlot = { PH_HEAVY_SLOTS: '1' };
    await holdSuite(oneSlot);

    const branch = runHeavy('gate:push', pushProbe('branch'), { ...oneSlot, VITEST_MAX_WORKERS: '1' });
    expect(branch.status, branch.stderr).toBe(0);
    expect(lines('branch')).toEqual(['false,false,1']);

    for (const spoof of ['', '1']) {
      const refused = runHeavy('gate:push', pushProbe('refused'), {
        ...publication,
        ...oneSlot,
        PH_LOCK_MAX_WAIT: '1s',
        PH_HEAVY_HELD: spoof,
      });
      expect(refused.status, `PH_HEAVY_HELD=${spoof}`).toBe(75);
    }
    expect(read('refused'), 'zero starts').toBe('');
  });

  it.each([
    ['10', '2'],
    ['1', '1'],
    ['half', '2'],
  ])('nothing accounts for a branch gate, so an inherited VITEST_MAX_WORKERS=%s gives it %s', (asked, given) => {
    const result = runHeavy('gate:push', pushProbe('workers'), { VITEST_MAX_WORKERS: asked, PH_HEAVY_HELD: '1' });
    expect(result.status, result.stderr).toBe(0);
    expect(lines('workers')).toEqual([`false,false,${given}`]);
  });

  it('a signal to the wrapper alone stops a branch gate, which holds no slot', async () => {
    const pidFile = path.join(dir, 'pid');
    const source = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60_000);`;
    const wrapper = startHeavy('gate:push', source);
    await waitFor('pid');
    await vi.waitFor(() => expect(read('pid')).not.toBe(''));
    const pid = Number(read('pid'));
    wrapper.kill('SIGTERM');
    // `exit`, not `close`: an orphaned run would hold the output pipe open.
    await new Promise((resolve) => wrapper.once('exit', resolve));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 });
  });

  it('a publication nested in a heavy holder reuses that slot', () => {
    const inner = `import { spawnSync } from 'node:child_process'; const r = spawnSync(process.execPath, [${JSON.stringify(HEAVY)}, 'gate:push', '--', process.execPath, '-e', ''], { env: { ...process.env, PH_HEAVY_REQUIRE_PROTECTION: '1' }, encoding: 'utf8' }); process.stdout.write(r.stdout); process.exit(r.status ?? 1);`;
    const outer = runHeavy('build', inner, { PH_HEAVY_SLOTS: '1', PH_LOCK_MAX_WAIT: '5s' });
    expect(outer.status, outer.stderr + outer.stdout).toBe(0);
    expect(outer.stdout).toContain('reusing the caller');
  });

  // The holder here is a sibling process. (A lock taken by this test process would be a real ancestor's.)
  it('an exported PH_HEAVY_HELD=1 inherits nothing from a foreign suite holder', async () => {
    await holdSuite();
    const refused = runHeavy('test', probeSource('foreign-probe'), { PH_HEAVY_HELD: '1', PH_LOCK_MAX_WAIT: '1s' });
    expect(refused.status, refused.stdout).toBe(75);
    expect(refused.stdout).not.toContain('reusing the caller');
    expect(read('foreign-probe'), 'zero starts').toBe('');
  });

  /** A parent's command that runs each label through `ph-heavy` inside itself and records every exit status. */
  const nestedRuns = (labels) =>
    `import { spawnSync } from 'node:child_process';` +
    `import { appendFileSync } from 'node:fs';` +
    `for (const [label, source] of ${JSON.stringify(labels.map((label) => [label, pushProbe(`child-${label}`)]))}) {` +
    `const r = spawnSync(process.execPath, [${JSON.stringify(HEAVY)}, label, '--', process.execPath, '--input-type=module', '-e', source], { env: process.env, encoding: 'utf8', timeout: 30_000 });` +
    `process.stdout.write(r.stdout + r.stderr);` +
    `appendFileSync(${JSON.stringify(path.join(dir, 'statuses'))}, label + '=' + r.status + '\\n');` +
    `}`;

  // PEWORK-1859. The reported self-wait was an outer `gate:push` holding a heavy slot while its own child test queued.
  it('a suite nested under a branch push gate does not wait for its parent, which holds no slot', () => {
    const outer = runHeavy('gate:push', nestedRuns(['test']), {
      PH_HEAVY_SLOTS: '1',
      PH_LOCK_MAX_WAIT: '5s',
      VITEST_MAX_WORKERS: '',
    });
    expect(outer.status, outer.stderr + outer.stdout).toBe(0);
    expect(lines('statuses'), outer.stdout).toEqual(['test=0']);
    expect(outer.stdout).not.toContain('reusing the caller');
    expect(lines('child-test'), 'the child took the slots itself').toEqual(['true,true,2']);
  });

  // A whole suite proves itself with the `suite` slot, which a publication gate does not hold. With one heavy slot it
  // therefore waits behind its own parent; it must end unstarted, and no step of the gate may be such a run.
  it('under a publication gate the light steps reuse its one heavy slot and a whole suite is DEFERRED unstarted', () => {
    const outer = runHeavy('gate:push', nestedRuns(['tsc', 'build', 'test']), {
      ...publication,
      PH_HEAVY_SLOTS: '1',
      PH_LOCK_MAX_WAIT: '2s',
    });
    expect(outer.status, outer.stderr + outer.stdout).toBe(0);
    expect(lines('statuses'), outer.stdout).toEqual(['tsc=0', 'build=0', 'test=75']);
    expect(lines('child-tsc')).toEqual(['false,true,']);
    expect(lines('child-build')).toEqual(['false,true,']);
    expect(outer.stdout).toContain('test: DEFERRED: the heavy slot could not be held (max-wait)');
    expect(read('child-test'), 'zero starts').toBe('');
  });

  it.each([
    ['vitest.config.ts', 'src/util/__tests__'],
    ['vitest.e2e.config.ts', 'e2e'],
  ])('a bare `vitest run` over a wide scope is refused with %s (exit 75, nothing runs)', (config, filter) => {
    const result = spawnSync(process.execPath, [VITEST_CLI, 'run', '--config', config, filter], {
      cwd: REPO_ROOT,
      env: env(),
      encoding: 'utf8',
      timeout: 50_000,
    });
    expect(result.status).toBe(75);
    const output = result.stdout + result.stderr;
    expect(output).toContain('REFUSED: a vitest run over');
    expect(output).toContain('npm test');
    expect(output).not.toMatch(/Test Files\s+\d+ passed/);
  });
});

describe('wiring', () => {
  const read = (file) => readFileSync(path.join(REPO_ROOT, file), 'utf8');

  it('both vitest configs and the Playwright globalSetup carry the guard', () => {
    for (const config of ['vitest.config.ts', 'vitest.e2e.config.ts']) {
      expect(read(config)).toContain("globalSetup: ['./scripts/vitest-suite-guard.mjs']");
    }
    const setup = read('e2e/global-setup.ts');
    expect(setup).toMatch(/assertSuiteSlotHeld\(\{\s+what: 'a Playwright run'/);
    expect(setup, 'only vitest’s own unit tests of this file are exempt').toMatch(
      /if \(!process\.env\.VITEST\) \{\s+assertSuiteSlotHeld/
    );
    expect(setup.indexOf('assertSuiteSlotHeld({')).toBeLessThan(setup.indexOf('recordRawPlaywrightInvocation();'));
  });

  // A push takes no `suite` slot and a branch push no slot at all (ph-heavy), safe only while these stay small.
  it('the branch push gate is test:meta alone, a focused vitest run that needs no slot', () => {
    expect(PUSH_GATE_COMMANDS).toEqual([['npm', ['run', '--silent', 'test:meta']]]);
    const { scripts } = JSON.parse(read('package.json'));
    expect([scripts['pretest:meta'], scripts['posttest:meta']], 'nothing else runs with it').toEqual([
      undefined,
      undefined,
    ]);
    const [command, flag, ...files] = scripts['test:meta'].split(' ');
    expect([command, flag]).toEqual(['vitest', '--run']);
    for (const file of files) expect(file).toMatch(/\.test\.(mjs|ts)$/);
    expect(files.length).toBeLessThanOrEqual(WIDE_RUN_FILE_LIMIT);
  });

  it('each smoke run of the publication gate is small enough to need no suite slot', () => {
    for (const group of [SMOKE_FILES, SMOKE_SELECTED]) expect(group.length).toBeLessThanOrEqual(WIDE_RUN_FILE_LIMIT);
  });

  /**
   * The only commands a publication step may run; anything else, an alias of another script included, is refused
   * until it is listed here. The sizes of the gate-smoke manifest are checked above.
   */
  const BOUNDED_STEPS = [
    'node scripts/gate-smoke.mjs',
    'node scripts/ph-heavy.mjs tsc -- tsc -b',
    'node scripts/ph-heavy.mjs build -- vite build --logLevel silent',
    // The `pretsc` and `prebuild` hooks.
    'node scripts/assert-worktree.mjs',
    'node scripts/assert-worktree.mjs --build',
  ];

  /** One of `BOUNDED_STEPS`, or a vitest run that names its test files. */
  function isBoundedStep(script) {
    if (BOUNDED_STEPS.includes(script)) return true;
    const [command, flag, ...files] = script.split(' ');
    return (
      command === 'vitest' &&
      flag === '--run' &&
      files.length > 0 &&
      files.length <= WIDE_RUN_FILE_LIMIT &&
      // An existing file, not a substring filter: `s.test.ts` would select every file whose path contains it.
      files.every((file) => /^[\w./-]+\.test\.(mjs|ts|tsx)$/.test(file) && existsSync(path.join(REPO_ROOT, file)))
    );
  }

  /** What is not bounded in the publication gate run against these package scripts. */
  function unboundedSteps(scripts) {
    return PUBLISH_GATE_COMMANDS.flatMap(([command, args]) => {
      const name = args.at(-1);
      if ([command, ...args].join(' ') !== `npm run --silent ${name}`) return [`${command} ${args.join(' ')}`];
      return [`pre${name}`, name, `post${name}`]
        .filter((key) => key === name || scripts[key] !== undefined)
        .filter((key) => !isBoundedStep(scripts[key] ?? ''))
        .map((key) => `${key}: ${scripts[key]}`);
    });
  }

  it('no step of the publication gate is a whole-suite run, which would wait behind the gate itself', () => {
    const { scripts } = JSON.parse(read('package.json'));
    expect(unboundedSteps(scripts)).toEqual([]);
  });

  it.each([
    ['test:smoke', 'vitest run'],
    ['test:smoke', 'vitest run --coverage'],
    ['test:smoke', 'vitest --run'],
    ['test:smoke', 'vitest --run src'],
    ['test:smoke', 'npx vitest run'],
    ['test:smoke', 'npm run test:unit'],
    ['test:smoke', 'npm test'],
    ['test:smoke', 'node scripts/gate-smoke.mjs && vitest run'],
    ['test:meta', 'vitest --run scripts/__tests__/docs-index.test.mjs && npm test'],
    ['tsc', "node scripts/ph-heavy.mjs test -- vitest --run --exclude '**/*.performance.test.ts'"],
    ['build', 'vite build && npm run test'],
    ['posttest:smoke', 'vitest run'],
  ])('refuses a publication gate whose %s script is `%s`', (name, script) => {
    const { scripts } = JSON.parse(read('package.json'));
    expect(unboundedSteps({ ...scripts, [name]: script })).toEqual([`${name}: ${script}`]);
  });

  it('e2e-run takes suite, then e2e, then heavy', () => {
    expect(read('scripts/e2e-run/lock.mjs')).toContain("acquireMany(['suite', 'e2e', 'heavy'], options)");
  });

  it('ph-heavy takes suite before heavy and ignores an unverified PH_HEAVY_HELD on a suite label or a publication', () => {
    const source = read('scripts/ph-heavy.mjs');
    expect(source).toContain("acquireMany(['suite', 'heavy'], options)");
    expect(source).toMatch(/suiteHeldByAncestor\(\{ className: proofClass, cwd: process\.cwd\(\) \}\)\.held/);
  });
});
