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
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { acquire, acquireMany, heavySlotCount, listHolders, parseLockDuration } from '../lib/ph-lock/index.mjs';
import { recordRawPlaywrightInvocation } from '../../e2e/global-setup/lock-warning.ts';
import { runPlaywright } from '../e2e-run/index.mjs';

vi.setConfig({ testTimeout: 30_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LOCK_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/index.mjs')).href;
const E2E_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/e2e-run/index.mjs')).href;
const GATED_HELPER = path.join(REPO_ROOT, 'scripts/lib/ph-lock/gated-command.mjs');
const LAND_RUNNER = path.join(REPO_ROOT, 'scripts/ph-land-command.mjs');
const LOCK_KEEPER = path.join(REPO_ROOT, 'scripts/lib/ph-lock/keeper.pl');
const activeDirs = new Set();

function lockFixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ph-lock-test-'));
  activeDirs.add(directory);
  return { directory, env: { ...process.env, PH_LOCK_DIR: path.join(directory, 'locks') } };
}

afterEach(() => {
  for (const directory of activeDirs) rmSync(directory, { recursive: true, force: true });
  activeDirs.clear();
});

function startNode(source, env) {
  return spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function collect(child) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function waitForLine(child, prefix, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${prefix}; got ${output}`)), timeoutMs);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const line = output.split('\n').find((entry) => entry.startsWith(prefix));
      if (!line) return;
      clearTimeout(timer);
      resolve(line);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited ${code}; got ${output}`));
    });
  });
}

async function expectGroupGone(pgid, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-pgid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      if (error?.code === 'ESRCH') return;
      throw error;
    }
  }
  throw new Error(`process group ${pgid} survived ${timeoutMs}ms`);
}

describe('ph-lock: kernel-owned queue', () => {
  it.skipIf(process.platform === 'win32')(
    'ignores a holder record removed between the snapshot and Perl probe',
    async () => {
      const fixture = lockFixture();
      const holderDirectory = path.join(fixture.directory, 'locks', 'holders', 'land');
      mkdirSync(holderDirectory, { recursive: true });
      const vanished = path.join(holderDirectory, 'vanished.json');
      writeFileSync(vanished, JSON.stringify({ id: 'vanished', keeperPid: 999999, pgid: null }));
      const perlShim = path.join(fixture.directory, 'perl-probe-race.sh');
      writeFileSync(
        perlShim,
        '#!/bin/sh\nif [ "$2" = "--probe" ]; then /bin/rm -f "$3"; fi\nexec /usr/bin/perl "$@"\n'
      );
      chmodSync(perlShim, 0o755);

      const lock = await acquire('land', {
        env: fixture.env,
        cwd: REPO_ROOT,
        perlPath: perlShim,
        log: () => {},
      });
      expect(lock.protected).toBe(true);
      expect(existsSync(vanished)).toBe(false);
      await lock.release();
    }
  );

  it.skipIf(process.platform === 'win32')(
    'kills the registered main-operation group if its lock owner dies',
    async () => {
      const fixture = lockFixture();
      const wrapper = spawn(
        process.execPath,
        [
          LAND_RUNNER,
          '--',
          process.execPath,
          '-e',
          "console.log('READY ' + process.env.PH_LAND_HELD); setInterval(() => {}, 1000)",
        ],
        {
          cwd: REPO_ROOT,
          env: fixture.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const resultPromise = collect(wrapper);
      try {
        expect(await waitForLine(wrapper, 'READY ')).toBe('READY 1');
        const holder = listHolders({ cwd: REPO_ROOT, env: fixture.env, className: 'land' })[0];
        expect(holder?.pgid).toBeGreaterThan(1);
        wrapper.kill('SIGKILL');
        await resultPromise;
        await expectGroupGone(Number(holder.pgid));

        const next = await acquire('land', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
        expect(next.protected, next.reason ?? 'land lock acquisition was unprotected').toBe(true);
        await next.release();
      } finally {
        wrapper.kill('SIGKILL');
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'keeps the lock keeper alive when the owner process group is SIGKILLed',
    async () => {
      const fixture = lockFixture();
      const wrapper = spawn(
        process.execPath,
        [LAND_RUNNER, '--', process.execPath, '-e', "console.log('READY'); setInterval(() => {}, 1000)"],
        {
          cwd: REPO_ROOT,
          env: fixture.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        }
      );
      const resultPromise = collect(wrapper);
      let operationGroup = null;
      try {
        expect(await waitForLine(wrapper, 'READY')).toBe('READY');
        const holder = listHolders({ cwd: REPO_ROOT, env: fixture.env, className: 'land' })[0];
        operationGroup = Number(holder?.pgid);
        expect(operationGroup).toBeGreaterThan(1);

        // This targets the owner and every descendant in its session, which
        // used to include the keeper itself. The detached operation has its own
        // group and must be stopped by the surviving keeper on stdin EOF.
        process.kill(-wrapper.pid, 'SIGKILL');
        await expectGroupGone(operationGroup);
        await resultPromise;

        const next = await acquire('land', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
        expect(next.protected).toBe(true);
        await next.release();
      } finally {
        try {
          process.kill(-wrapper.pid, 'SIGKILL');
        } catch {}
        if (operationGroup) {
          try {
            process.kill(-operationGroup, 'SIGKILL');
          } catch {}
        }
      }
    }
  );

  it('clears inherited queue markers before starting a command unprotected', async () => {
    const child = spawn(
      process.execPath,
      [
        GATED_HELPER,
        '--',
        process.execPath,
        '-e',
        'console.log(JSON.stringify({ e2e: process.env.PH_E2E_LOCK_HELD, heavy: process.env.PH_HEAVY_HELD }))',
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, PH_E2E_LOCK_HELD: '1', PH_HEAVY_HELD: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const resultPromise = collect(child);
    child.stdin.end('START UNPROTECTED\n');
    const result = await resultPromise;
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ e2e: '0', heavy: '0' });
  });

  it.skipIf(process.platform === 'win32')('keeps heavy waiters in admission order while slots are full', async () => {
    const fixture = lockFixture();
    fixture.env.PH_HEAVY_SLOTS = '2';
    const held = await Promise.all([
      acquire('heavy', { env: fixture.env, cwd: REPO_ROOT, log: () => {} }),
      acquire('heavy', { env: fixture.env, cwd: REPO_ROOT, log: () => {} }),
    ]);
    expect(held.every((lock) => lock.protected)).toBe(true);

    const makeWaiter = (label, holdMs) =>
      startNode(
        `
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquire('heavy', {
        env: process.env,
        cwd: process.cwd(),
        log: () => {},
        onWait: () => console.log('QUEUED ${label}'),
      });
      console.log('ACQUIRED ${label}');
      await new Promise((resolve) => setTimeout(resolve, ${holdMs}));
      await lock.release();
    `,
        fixture.env
      );

    const first = makeWaiter('first', 300);
    const firstResult = collect(first);
    let second;
    try {
      expect(await waitForLine(first, 'QUEUED first')).toBe('QUEUED first');
      second = makeWaiter('second', 0);
      const secondResult = collect(second);
      expect(await waitForLine(second, 'QUEUED second')).toBe('QUEUED second');
      const firstGrant = waitForLine(first, 'ACQUIRED first', 5_000).then(() => 'first');
      const secondGrant = waitForLine(second, 'ACQUIRED second', 5_000).then(() => 'second');

      await held[0].release();
      expect(await Promise.race([firstGrant, secondGrant])).toBe('first');
      expect((await firstResult).code).toBe(0);
      expect((await secondResult).code).toBe(0);
    } finally {
      first.kill('SIGKILL');
      second?.kill('SIGKILL');
      await Promise.all(held.map((lock) => lock.release()));
    }
  });

  it('serializes stale-record reapers before admitting an orphaned group', async () => {
    const fixture = lockFixture();
    const holders = path.join(fixture.directory, 'locks', 'holders', 'e2e');
    mkdirSync(holders, { recursive: true, mode: 0o700 });
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const pgid = orphan.pid;
    writeFileSync(
      path.join(holders, 'stale.json'),
      JSON.stringify({
        id: 'stale-e2e',
        class: 'e2e',
        pid: -1,
        startToken: null,
        pgid,
        groupStartToken: null,
      })
    );

    const first = startNode(
      `
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      await acquire('e2e', { env: process.env, cwd: process.cwd(), log: () => {} });
      console.log('ACQUIRED');
      setInterval(() => {}, 1000);
    `,
      { ...fixture.env, PH_FAULT: 'after-reaper-lock' }
    );
    let second;
    try {
      expect(await waitForLine(first, 'PH_FAULT_READY ')).toBe('PH_FAULT_READY after-reaper-lock');
      const secondEnv = { ...fixture.env };
      delete secondEnv.PH_FAULT;
      second = startNode(
        `
        import { acquire } from ${JSON.stringify(LOCK_MODULE)};
        const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), log: () => {} });
        console.log('ACQUIRED');
        await lock.release();
      `,
        secondEnv
      );
      const earlyAcquire = waitForLine(second, 'ACQUIRED', 500).then(
        () => true,
        () => false
      );
      const secondResult = collect(second);
      expect(await earlyAcquire).toBe(false);

      first.kill('SIGKILL');
      await collect(first);
      const result = await secondResult;
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('ACQUIRED');
      await expectGroupGone(pgid);
    } finally {
      first.kill('SIGKILL');
      second?.kill('SIGKILL');
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {}
    }
  });

  it('resets inherited markers when Playwright group registration fails', async () => {
    const fixture = lockFixture();
    const cli = path.join(fixture.directory, 'fake-playwright.mjs');
    const resultPath = path.join(fixture.directory, 'observed-env.json');
    writeFileSync(
      cli,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ e2e: process.env.PH_E2E_LOCK_HELD, heavy: process.env.PH_HEAVY_HELD }));`,
      ].join('\n')
    );
    const env = { ...fixture.env, PH_E2E_LOCK_HELD: '1', PH_HEAVY_HELD: '1' };
    let fallbackReason = null;
    const code = await runPlaywright([], {
      env,
      cwd: REPO_ROOT,
      cli,
      lock: { protected: true, registerGroup: async () => false, release: async () => {} },
      onUnprotected: (reason) => {
        fallbackReason = reason;
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, 'utf8'))).toEqual({ e2e: '0', heavy: '0' });
    expect(fallbackReason).toMatch(/registration failed/);
  });
  it('releases the kernel ticket when SIGKILL interrupts the after-acquire fault point', async () => {
    const fixture = lockFixture();
    const worker = [
      'import { acquire } from ' + JSON.stringify(LOCK_MODULE) + ';',
      "await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'after-acquire-fault-test' });",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const wrapper = startNode(worker, { ...fixture.env, PH_FAULT: 'after-acquire' });
    expect(await waitForLine(wrapper, 'PH_FAULT_READY ')).toBe('PH_FAULT_READY after-acquire');
    wrapper.kill('SIGKILL');
    await collect(wrapper);

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await next.release();
  });

  it('does not start Playwright until the lock keeper confirms group registration', async () => {
    const fixture = lockFixture();
    const cli = path.join(fixture.directory, 'fake-playwright.mjs');
    const started = path.join(fixture.directory, 'started');
    writeFileSync(
      cli,
      [
        "import { writeFileSync } from 'node:fs';",
        'writeFileSync(' + JSON.stringify(started) + ", 'started');",
        'setInterval(() => {}, 1000);',
      ].join('\n')
    );
    const worker = [
      'import { acquireMany } from ' + JSON.stringify(LOCK_MODULE) + ';',
      'import { runPlaywright } from ' + JSON.stringify(E2E_MODULE) + ';',
      "const lock = await acquireMany(['e2e', 'heavy'], { env: process.env, cwd: process.cwd(), command: 'pre-registration-fault-test' });",
      'await runPlaywright([], { env: process.env, cwd: process.cwd(), cli: ' + JSON.stringify(cli) + ', lock });',
    ].join('\n');
    const wrapper = startNode(worker, { ...fixture.env, PH_FAULT: 'before-group-register' });
    expect(await waitForLine(wrapper, 'PH_FAULT_READY ')).toBe('PH_FAULT_READY before-group-register');
    wrapper.kill('SIGKILL');
    await collect(wrapper);

    expect(existsSync(started)).toBe(false);
    const next = await acquireMany(['e2e', 'heavy'], { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await next.release();
  });

  it('kills the registered Playwright group when SIGKILL interrupts the mid-suite fault point', async () => {
    const fixture = lockFixture();
    const cli = path.join(fixture.directory, 'fake-playwright.mjs');
    writeFileSync(cli, 'setInterval(() => {}, 1000);\n');
    const worker = [
      'import { acquireMany } from ' + JSON.stringify(LOCK_MODULE) + ';',
      'import { runPlaywright } from ' + JSON.stringify(E2E_MODULE) + ';',
      "const lock = await acquireMany(['e2e', 'heavy'], { env: process.env, cwd: process.cwd(), command: 'mid-suite-fault-test' });",
      'await runPlaywright([], { env: process.env, cwd: process.cwd(), cli: ' + JSON.stringify(cli) + ', lock });',
    ].join('\n');
    const wrapper = startNode(worker, { ...fixture.env, PH_FAULT: 'mid-suite' });
    expect(await waitForLine(wrapper, 'PH_FAULT_READY ')).toBe('PH_FAULT_READY mid-suite');
    const holderPath = path.join(
      fixture.directory,
      'locks',
      'holders',
      'e2e',
      readdirSync(path.join(fixture.directory, 'locks', 'holders', 'e2e'))[0]
    );
    const holder = JSON.parse(readFileSync(holderPath, 'utf8'));
    expect(holder.pgid).toBeGreaterThan(1);

    wrapper.kill('SIGKILL');
    await collect(wrapper);
    await expectGroupGone(Number(holder.pgid));

    const next = await acquireMany(['e2e', 'heavy'], { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected, next.reason ?? 'lock acquisition was unprotected').toBe(true);
    await next.release();
  });

  it('keeps earlier protected slots available when a later slot setup fails', async () => {
    const released = [];
    const reason = 'simulated heavy-slot setup failure';
    const lock = await acquireMany(['e2e', 'heavy'], {
      acquireLock: async (className) => {
        if (className === 'heavy') throw new Error(reason);
        return {
          protected: true,
          status: 'locked',
          release: async () => released.push(className),
          registerGroup: async () => true,
          onLost: () => {},
        };
      },
      log: () => {},
    });

    expect(lock.status).toBe('unprotected');
    expect(lock.reason).toBe(`lock acquisition failed (${reason})`);
    expect(lock.forClass('e2e')).toMatchObject({ protected: true, status: 'locked' });
    expect(lock.forClass('heavy')).toMatchObject({
      protected: false,
      status: 'unprotected',
      reason: `lock acquisition failed (${reason})`,
    });

    await lock.release();
    expect(released).toEqual(['e2e']);
  });

  it('serializes two fake E2E runs that use the fixed e2e → heavy order', async () => {
    const fixture = lockFixture();
    const worker = `
      import { acquireMany } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquireMany(['e2e', 'heavy'], { env: process.env, cwd: process.cwd(), command: 'fake-e2e' });
      const start = Date.now(); console.log('START ' + start);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const end = Date.now(); console.log('END ' + end);
      await lock.release();
    `;
    const children = [startNode(worker, fixture.env), startNode(worker, fixture.env)];
    const results = await Promise.all(children.map(collect));
    expect(results.map(({ code }) => code)).toEqual([0, 0]);
    const intervals = results.map(({ stdout }) => ({
      start: Number(stdout.match(/START (\d+)/)?.[1]),
      end: Number(stdout.match(/END (\d+)/)?.[1]),
    }));
    expect(intervals.every(({ start, end }) => Number.isFinite(start) && Number.isFinite(end))).toBe(true);
    expect(Math.max(intervals[0].start, intervals[1].start)).toBeGreaterThanOrEqual(
      Math.min(intervals[0].end, intervals[1].end)
    );
    expect(listHolders({ cwd: REPO_ROOT, env: fixture.env })).toEqual([]);
  });

  it('shows that the concurrency regression is observable when the explicit bypass is used', async () => {
    const fixture = lockFixture();
    const worker = `
      const start = Date.now(); console.log('START ' + start);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const end = Date.now(); console.log('END ' + end);
    `;
    const results = await Promise.all([startNode(worker, fixture.env), startNode(worker, fixture.env)].map(collect));
    const intervals = results.map(({ stdout }) => ({
      start: Number(stdout.match(/START (\d+)/)?.[1]),
      end: Number(stdout.match(/END (\d+)/)?.[1]),
    }));
    expect(intervals[0].start).toBeLessThan(intervals[1].end);
    expect(intervals[1].start).toBeLessThan(intervals[0].end);
  });

  it('kills the guarded process group and releases the slot when the wrapper receives SIGKILL', async () => {
    const fixture = lockFixture();
    const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'sigkill-wrapper-test' });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid);
      console.log('READY ' + child.pid);
      setInterval(() => {}, 1000);
    `;
    const wrapper = startNode(worker, fixture.env);
    const ready = await waitForLine(wrapper, 'READY ');
    const pgid = Number(ready.slice('READY '.length));
    wrapper.kill('SIGKILL');
    await new Promise((resolve) => wrapper.once('close', resolve));
    await expectGroupGone(pgid);

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected, next.reason ?? 'e2e lock acquisition was unprotected').toBe(true);
    await next.release();
  });

  it('reaps a SIGKILLed keeper and kills its registered process group before reacquiring', async () => {
    const fixture = lockFixture();
    const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'sigkill-keeper-test' });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid);
      const record = lock.holders()[0];
      console.log('READY ' + child.pid + ' ' + record.keeperPid);
      setInterval(() => {}, 1000);
    `;
    const wrapper = startNode(worker, fixture.env);
    const ready = await waitForLine(wrapper, 'READY ');
    const [, pgidText, keeperText] = ready.split(' ');
    const pgid = Number(pgidText);
    process.kill(Number(keeperText), 'SIGKILL');

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await expectGroupGone(pgid);
    await next.release();
    wrapper.kill('SIGKILL');
    await new Promise((resolve) => wrapper.once('close', resolve));
  });

  it.skipIf(process.platform === 'win32')(
    'reaps a keeper that dies after a waiter has queued for its slot',
    async () => {
      const fixture = lockFixture();
      const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'queued-sigkill-keeper-test' });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid);
      const record = lock.holders()[0];
      console.log('READY ' + child.pid + ' ' + record.keeperPid);
      setInterval(() => {}, 1000);
    `;
      const holder = startNode(worker, fixture.env);
      const holderDone = collect(holder);
      let waiter;
      let waiterDone;
      try {
        const ready = await waitForLine(holder, 'READY ');
        const [, pgidText, keeperText] = ready.split(' ');
        const pgid = Number(pgidText);
        const waitingWorker = `
        import { acquire } from ${JSON.stringify(LOCK_MODULE)};
        const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'queued-waiter-test', onWait: () => console.log('QUEUED') });
        console.log('ACQUIRED');
        await lock.release();
      `;
        waiter = startNode(waitingWorker, fixture.env);
        waiterDone = collect(waiter);
        expect(await waitForLine(waiter, 'QUEUED')).toBe('QUEUED');
        process.kill(Number(keeperText), 'SIGKILL');
        expect(await waitForLine(waiter, 'ACQUIRED')).toBe('ACQUIRED');
        await expectGroupGone(pgid);
      } finally {
        holder.kill('SIGKILL');
        waiter?.kill('SIGKILL');
        await Promise.all([holderDone, ...(waiterDone ? [waiterDone] : [])]);
      }
    }
  );

  it('terminates an unregistered lock owner when the max-hold watchdog expires', async () => {
    const fixture = lockFixture();
    const worker = [
      'import { acquire } from ' + JSON.stringify(LOCK_MODULE) + ';',
      "await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'max-hold-owner-test' });",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const wrapper = startNode(worker, {
      ...fixture.env,
      PH_LOCK_MAX_HOLD: '100ms',
      PH_FAULT: 'after-acquire',
    });
    expect(await waitForLine(wrapper, 'PH_FAULT_READY ')).toBe('PH_FAULT_READY after-acquire');
    const result = await collect(wrapper);
    expect(result.signal).toBe('SIGTERM');

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await next.release();
  });
  it.skipIf(process.platform === 'win32')('kills a registered process group when max-hold expires', async () => {
    const fixture = lockFixture();
    const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'max-hold-group-test' });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid);
      lock.onLost((reason) => console.log('LOST ' + reason));
      console.log('READY ' + child.pid);
      setInterval(() => {}, 1000);
    `;
    const wrapper = startNode(worker, { ...fixture.env, PH_LOCK_MAX_HOLD: '1s' });
    try {
      const ready = await waitForLine(wrapper, 'READY ');
      const pgid = Number(ready.slice('READY '.length));
      expect(await waitForLine(wrapper, 'LOST ')).toBe('LOST max-hold');
      await expectGroupGone(pgid);
    } finally {
      wrapper.kill('SIGKILL');
      await collect(wrapper);
    }
  });

  it('starts the max-hold timer only after a waiter acquires its slot', async () => {
    const fixture = lockFixture();
    const held = await acquire('e2e', {
      env: { ...fixture.env, PH_LOCK_MAX_HOLD: '5s' },
      cwd: REPO_ROOT,
      log: () => {},
    });
    const pending = acquire('e2e', {
      env: { ...fixture.env, PH_LOCK_MAX_HOLD: '250ms' },
      cwd: REPO_ROOT,
      log: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await held.release();

    const waiter = await pending;
    const lost = vi.fn();
    waiter.onLost(lost);
    expect(waiter.protected).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lost).not.toHaveBeenCalled();
    await waiter.release();
  });

  it('kills the guarded process group when the max-hold watchdog expires', async () => {
    const fixture = lockFixture();
    const lock = await acquire('e2e', {
      env: { ...fixture.env, PH_LOCK_MAX_HOLD: '250ms' },
      cwd: REPO_ROOT,
      command: 'max-hold-test',
      log: () => {},
    });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    expect(await lock.registerGroup(child.pid)).toBe(true);
    const lost = new Promise((resolve) => lock.onLost(resolve));
    await expectGroupGone(child.pid);
    expect(await lost).toBe('max-hold');
    expect(lock.protected).toBe(false);

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await next.release();
  });

  it('kills the guarded process group and releases the slot when the wrapper receives SIGTERM', async () => {
    const fixture = lockFixture();
    const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'sigterm-wrapper-test' });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid);
      console.log('READY ' + child.pid);
      setInterval(() => {}, 1000);
    `;
    const wrapper = startNode(worker, fixture.env);
    const ready = await waitForLine(wrapper, 'READY ');
    const pgid = Number(ready.slice('READY '.length));
    wrapper.kill('SIGTERM');
    await new Promise((resolve) => wrapper.once('close', resolve));
    await expectGroupGone(pgid);

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await next.release();
  });

  for (const signal of ['SIGTERM', 'SIGHUP']) {
    it.skipIf(process.platform === 'win32')(
      `kills the registered group when its keeper receives ${signal}`,
      async () => {
        const fixture = lockFixture();
        const worker = `
        import { spawn } from 'node:child_process';
        import { acquire } from ${JSON.stringify(LOCK_MODULE)};
        const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'keeper-signal-test' });
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
        await lock.registerGroup(child.pid);
        const holder = lock.holders()[0];
        console.log('READY ' + child.pid + ' ' + holder.keeperPid);
        setInterval(() => {}, 1000);
      `;
        const wrapper = startNode(worker, fixture.env);
        const wrapperDone = collect(wrapper);
        try {
          const ready = await waitForLine(wrapper, 'READY ');
          const [, pgidText, keeperText] = ready.split(' ');
          const pgid = Number(pgidText);
          process.kill(Number(keeperText), signal);
          await expectGroupGone(pgid);

          const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
          expect(next.protected).toBe(true);
          await next.release();
        } finally {
          wrapper.kill('SIGKILL');
          await wrapperDone;
        }
      }
    );
  }

  it('applies max-wait while queued for stale-holder recovery', async () => {
    const fixture = lockFixture();
    mkdirSync(fixture.env.PH_LOCK_DIR, { recursive: true });
    const reaper = spawn(
      'perl',
      ['-I', LOCK_KEEPER, LOCK_KEEPER, '--reap-mutex', path.join(fixture.env.PH_LOCK_DIR, 'reap.lock')],
      {
        cwd: REPO_ROOT,
        env: fixture.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const reaperDone = collect(reaper);
    let lock;
    try {
      expect(await waitForLine(reaper, 'REAPER_LOCKED')).toBe('REAPER_LOCKED');
      lock = await acquire('e2e', {
        env: { ...fixture.env, PH_LOCK_MAX_WAIT: '150ms' },
        cwd: REPO_ROOT,
        log: () => {},
      });
      expect(lock).toMatchObject({ protected: false, status: 'unprotected', reason: 'max-wait' });
    } finally {
      await lock?.release?.();
      reaper.stdin.end();
      await reaperDone;
    }
  });

  it('honors max-wait without leaving a blocked exclusive keeper queued', async () => {
    const fixture = lockFixture();
    const holder = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    const worker = [
      'import { acquire } from ' + JSON.stringify(LOCK_MODULE) + ';',
      "const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), log: () => {} });",
      "console.log(lock.status + ':' + lock.reason);",
    ].join('\n');
    const child = startNode(worker, { ...fixture.env, PH_LOCK_MAX_WAIT: '250ms' });
    const result = await collect(child);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('unprotected:max-wait');
    expect(holder.protected).toBe(true);
    await holder.release();

    const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    expect(next.protected).toBe(true);
    await next.release();
    expect(listHolders({ cwd: REPO_ROOT, env: fixture.env })).toEqual([]);
  });

  it('runs unprotected instead of failing when the Perl lock machinery is missing', async () => {
    const fixture = lockFixture();
    const lines = [];
    const lock = await acquire('heavy', {
      env: fixture.env,
      cwd: REPO_ROOT,
      perlPath: '/missing/perl',
      log: (line) => lines.push(line),
    });
    expect(lock).toMatchObject({ protected: false, status: 'unprotected' });
    expect(lines.join('\n')).toMatch(/UNPROTECTED/);
    await lock.release();
  });

  it('warns and records raw Playwright runs outside CI and the e2e wrapper', () => {
    const fixture = lockFixture();
    const lines = [];
    const result = recordRawPlaywrightInvocation({
      env: { CI: 'false' },
      cwd: fixture.directory,
      log: (line) => lines.push(line),
    });
    const record = JSON.parse(readFileSync(result.path, 'utf8'));
    expect(result.recorded).toBe(true);
    expect(record.lock).toEqual({ status: 'unprotected', reason: 'raw-playwright' });
    expect(lines.join('\n')).toMatch(/WARNING/);
  });

  it.each([
    [{ CI: 'true' }, 'CI'],
    [{ CI: '1' }, 'CI'],
    [{ CI: 'false', PH_E2E_LOCK_HELD: '1' }, 'wrapper'],
  ])('does not warn when raw Playwright is protected by %s', (env) => {
    const fixture = lockFixture();
    const lines = [];
    const result = recordRawPlaywrightInvocation({ env, cwd: fixture.directory, log: (line) => lines.push(line) });
    expect(result.recorded).toBe(false);
    expect(lines).toEqual([]);
  });

  it('derives bounded heavy capacity and parses lock waits from one grammar', () => {
    expect(heavySlotCount({ PH_HEAVY_SLOTS: '2' }, 128 * 1024 ** 3)).toBe(2);
    expect(heavySlotCount({ PH_HEAVY_SLOTS: '0' }, 6 * 1024 ** 3)).toBe(1);
    expect(heavySlotCount({}, 96 * 1024 ** 3)).toBe(4);
    expect(parseLockDuration('45m')).toBe(45 * 60_000);
    expect(parseLockDuration('1.5h')).toBe(90 * 60_000);
    expect(parseLockDuration('soon')).toBeNull();
  });
});
