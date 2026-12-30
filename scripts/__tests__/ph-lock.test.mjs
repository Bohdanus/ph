import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  acquire,
  acquireMany,
  AMBIGUOUS_PROCESS_GROUP,
  AMBIGUOUS_DARWIN_PROCESS_GROUP,
  DARWIN_GROUP_IDENTITY_REQUIRED,
  heavySlotCount,
  listHolders,
  parseLockDuration,
} from '../lib/ph-lock/index.mjs';
import {
  createProcessGroupIdentity,
  processGroupIdentityArgument,
  processGroupIdentityTitle,
  processTitleMatchesGroupIdentity,
} from '../lib/ph-lock/group-identity.mjs';
import { processStartToken } from '../lib/process-identity.mjs';
import { recordRawPlaywrightInvocation } from '../../e2e/global-setup/lock-warning.ts';
import { run as runE2E, runPlaywright } from '../e2e-run/index.mjs';

vi.setConfig({ testTimeout: 30_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LOCK_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/index.mjs')).href;
const E2E_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/e2e-run/index.mjs')).href;
const GATED_HELPER = path.join(REPO_ROOT, 'scripts/lib/ph-lock/gated-command.mjs');
const LAND_RUNNER = path.join(REPO_ROOT, 'scripts/ph-land-command.mjs');
const HEAVY_RUNNER = path.join(REPO_ROOT, 'scripts/ph-heavy.mjs');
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
      if (onlyZombieGroupMembersRemain(pgid)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      if (error?.code === 'ESRCH') return;
      if (error?.code === 'EPERM' && onlyZombieGroupMembersRemain(pgid)) return;
      if (error?.code !== 'EPERM') throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`process group ${pgid} survived ${timeoutMs}ms`);
}

async function waitForGroupIdentity(pgid, identity, timeoutMs = 5_000) {
  if (process.platform === 'win32') return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = spawnSync('ps', ['-ww', '-p', String(pgid), '-o', 'pid=,pgid=,command='], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });
    if (result.status === 0 && processTitleMatchesGroupIdentity(result.stdout, pgid, pgid, identity)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`process group ${pgid} did not expose its registered identity`);
}

async function waitForPath(target, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(target)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${target}`);
}

function detachedChildGroup(parentPid) {
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid='], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
    if (match && Number(match[2]) === parentPid && Number(match[1]) === Number(match[3])) return Number(match[1]);
  }
  return null;
}

function onlyZombieGroupMembersRemain(pgid) {
  const result = spawnSync('ps', ['-axo', 'pid=,pgid=,uid=,stat='], { encoding: 'utf8' });
  if (result.error || result.status !== 0 || typeof process.getuid !== 'function') return false;
  const ownUid = String(process.getuid());
  const members = String(result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/, 4))
    .filter((fields) => fields.length === 4 && fields[1] === String(pgid));
  // `ps` successfully found no process in this group, or every remaining local
  // member is inert. macOS can briefly report EPERM for a group containing only
  // a just-killed zombie, even though no runnable process remains.
  return members.length === 0 || members.every(([, , uid, state]) => uid === ownUid && /^(Z|X)/.test(state));
}

describe('ph-lock: kernel-owned queue', () => {
  it.skipIf(process.platform === 'win32')('probes kernel slot occupancy independently of holder JSON', async () => {
    const fixture = lockFixture();
    const probe = (mode, file) =>
      spawnSync('perl', [LOCK_KEEPER, mode, file], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      });
    const slot = path.join(fixture.env.PH_LOCK_DIR, 'land-0.lock');
    const lock = await acquire('land', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    try {
      expect(lock.protected).toBe(true);
      expect(readFileSync(slot)).toHaveLength(0);
      expect(probe('--probe-slot', slot)).toMatchObject({ status: 0, stdout: 'LIVE\n' });
    } finally {
      await lock.release();
    }
    expect(probe('--probe-slot', slot)).toMatchObject({ status: 0, stdout: 'FREE\n' });
    expect(readFileSync(slot)).toHaveLength(0);
    const missing = path.join(fixture.env.PH_LOCK_DIR, 'missing.lock');
    expect(probe('--probe-slot', missing).status).not.toBe(0);
    expect(existsSync(missing)).toBe(false);
    expect(probe('--probe-slot', fixture.env.PH_LOCK_DIR).status).not.toBe(0);
    const alias = path.join(fixture.env.PH_LOCK_DIR, 'alias.lock');
    symlinkSync(slot, alias);
    expect(probe('--probe-slot', alias).status).not.toBe(0);
    const fifo = path.join(fixture.env.PH_LOCK_DIR, 'fifo.lock');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    expect(probe('--probe-slot', fifo)).toMatchObject({ status: 2, stdout: '' });
    // Holder records retain their separate protocol; slot occupancy must not depend on JSON metadata.
    expect(probe('--probe', slot).status).not.toBe(0);
    const holder = path.join(fixture.directory, 'holder.json');
    for (const [contents, valid] of [
      ['{"fixture":true}\n', true],
      ['invalid JSON', false],
    ]) {
      writeFileSync(holder, contents);
      const result = probe('--probe', holder);
      if (valid) expect(result).toMatchObject({ status: 0, stdout: 'STALE {"fixture":true}\n' });
      else expect(result.status).not.toBe(0);
      expect(readFileSync(holder, 'utf8')).toBe(contents);
    }
  });

  it('abandons all acquired slots in reverse order exactly once', async () => {
    const calls = [];
    const lock = await acquireMany(['suite', 'heavy'], {
      acquireLock: async (name) => ({
        protected: true,
        arm: () => {},
        abandon: async () => calls.push(name),
        release: async () => calls.push('release:' + name),
      }),
    });
    await lock.abandon();
    await lock.abandon();
    await lock.release();
    expect(calls).toEqual(['heavy', 'suite']);
  });

  it('encodes and matches a validated process-group title identity', () => {
    const identity = createProcessGroupIdentity();
    const title = processGroupIdentityTitle(identity);
    expect(processGroupIdentityArgument(identity)).toBe('--ph-lock-group-id=' + identity);
    expect(processTitleMatchesGroupIdentity(`42 42 ${title}\n`, 42, 42, identity)).toBe(true);
    expect(processTitleMatchesGroupIdentity(`43 42 ${title}\n`, 42, 42, identity)).toBe(false);
    expect(processTitleMatchesGroupIdentity(`42 42 ${title}\n42 42 ${title}\n`, 42, 42, identity)).toBe(false);
    expect(() => processGroupIdentityArgument('not-a-uuid')).toThrow(/must be a UUID/);
  });

  it.skipIf(process.platform === 'win32')('stores the registered group identity with the keeper record', async () => {
    const fixture = lockFixture();
    const lock = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    const groupIdentityToken = createProcessGroupIdentity();
    const childSource = `process.title = 'ph-lock-group-${groupIdentityToken}'; setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
    try {
      await expect(lock.registerGroup(child.pid)).rejects.toMatchObject({ code: DARWIN_GROUP_IDENTITY_REQUIRED });
      expect(await lock.registerGroup(child.pid, groupIdentityToken)).toBe(true);
      expect(lock.holders()[0]).toMatchObject({
        pgid: child.pid,
        groupStartToken: processStartToken(child.pid),
        groupIdentityToken,
      });
      await waitForGroupIdentity(child.pid, groupIdentityToken);
      if (process.platform === 'darwin') {
        await expect(lock.registerGroup(child.pid, createProcessGroupIdentity())).rejects.toMatchObject({
          code: DARWIN_GROUP_IDENTITY_REQUIRED,
        });
        const result = spawnSync('ps', ['-ww', '-p', String(child.pid), '-o', 'pid=,pgid=,command='], {
          encoding: 'utf8',
          timeout: 5_000,
          windowsHide: true,
        });
        expect(result.status).toBe(0);
        expect(processTitleMatchesGroupIdentity(result.stdout, child.pid, child.pid, groupIdentityToken)).toBe(true);
      }
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
      await lock.release();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not release a slot until its registered process group is gone',
    async () => {
      const fixture = lockFixture();
      const lock = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
      const groupIdentityToken = createProcessGroupIdentity();
      const childSource = `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 350)); process.title = 'ph-lock-group-${groupIdentityToken}'; setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
      const childClosed = new Promise((resolve) => child.once('close', resolve));
      let releasing;
      try {
        expect(await lock.registerGroup(child.pid, groupIdentityToken)).toBe(true);
        await waitForGroupIdentity(child.pid, groupIdentityToken);
        const holderId = lock.holders()[0].id;
        releasing = lock.release({ drainGroup: true });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(lock.holders().some((holder) => holder.id === holderId)).toBe(true);
        expect(await releasing).toBe(true);
        await childClosed;
        expect(lock.holders()).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(child.pid, 'SIGKILL');
          } catch {}
        }
        if (releasing) await releasing;
        else await lock.release();
        await childClosed;
      }
    }
  );

  it.skipIf(process.platform === 'win32')('plain release preserves an explicitly registered live group', async () => {
    const fixture = lockFixture();
    const lock = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
    const groupIdentityToken = createProcessGroupIdentity();
    const childSource = "process.title = 'ph-lock-group-" + groupIdentityToken + "'; setInterval(() => {}, 1000);";
    const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
    const childClosed = new Promise((resolve) => child.once('close', resolve));
    try {
      expect(await lock.registerGroup(child.pid, groupIdentityToken)).toBe(true);
      expect(await lock.release()).toBe(true);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      expect(lock.holders()).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {}
      }
      await childClosed;
      await lock.release();
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'does not start a gated command after TERM arrives before START',
    async () => {
      const fixture = lockFixture();
      const identity = createProcessGroupIdentity();
      const startedPath = path.join(fixture.directory, 'started-after-term');
      const command = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(startedPath)}, 'started'); setInterval(() => {}, 1000);`;
      const child = spawn(
        process.execPath,
        [
          GATED_HELPER,
          processGroupIdentityArgument(identity),
          '--',
          process.execPath,
          '--input-type=module',
          '-e',
          command,
        ],
        { cwd: REPO_ROOT, env: fixture.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const done = collect(child);
      try {
        await waitForGroupIdentity(child.pid, identity);
        process.kill(-child.pid, 'SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 50));
        child.stdin.end('START\n');
        expect(await done).toMatchObject({ code: 128 + 15, signal: null });
        expect(existsSync(startedPath)).toBe(false);
      } finally {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
    }
  );

  for (const [label, runner, prefixArgs] of [
    ['heavy', HEAVY_RUNNER, ['registration-signal-test', '--']],
    ['land', LAND_RUNNER, ['--']],
  ]) {
    it.skipIf(process.platform !== 'darwin')(
      `preserves TERM status when ${label} registration is interrupted before group identity`,
      async () => {
        const fixture = lockFixture();
        const startedPath = path.join(fixture.directory, `${label}-started-after-term`);
        const command = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(startedPath)}, 'started'); setInterval(() => {}, 1000);`;
        const wrapperEnv = { ...fixture.env, PH_FAULT: 'before-group-identity' };
        delete wrapperEnv.PH_HEAVY_HELD;
        delete wrapperEnv.PH_LAND_HELD;
        const wrapper = spawn(
          process.execPath,
          [runner, ...prefixArgs, process.execPath, '--input-type=module', '-e', command],
          {
            cwd: REPO_ROOT,
            env: wrapperEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );
        const done = collect(wrapper);
        let pgid;
        try {
          expect(await waitForLine(wrapper, 'PH_FAULT_READY before-group-identity')).toBe(
            'PH_FAULT_READY before-group-identity'
          );
          await new Promise((resolve) => setTimeout(resolve, 50));
          pgid = detachedChildGroup(wrapper.pid);
          expect(pgid).toBeGreaterThan(1);
          const className = label === 'heavy' ? 'heavy' : 'land';
          const [holder] = listHolders({ className, cwd: REPO_ROOT, env: fixture.env });
          expect(holder).toBeTruthy();
          expect(holder.pgid).toBeFalsy();
          wrapper.kill('SIGTERM');
          expect(await done).toMatchObject({ code: 128 + 15, signal: null });
          expect(existsSync(startedPath)).toBe(false);
        } finally {
          if (pgid) {
            try {
              process.kill(-pgid, 'SIGKILL');
            } catch {}
          }
          if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
          await done;
        }
      }
    );
  }

  it('releases earlier acquireMany slots and propagates ambiguous Darwin group identity', async () => {
    const release = vi.fn(async () => {});
    const error = Object.assign(new Error('ambiguous Darwin process group'), {
      code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
    });
    const acquireLock = vi.fn(async (className) => {
      if (className === 'e2e') return { protected: true, release };
      throw error;
    });

    await expect(acquireMany(['e2e', 'heavy'], { acquireLock, log: () => {} })).rejects.toBe(error);
    expect(release).toHaveBeenCalledOnce();
  });

  it('preserves the ambiguous-group failure if releasing an earlier slot also fails', async () => {
    const primary = Object.assign(new Error('ambiguous Darwin process group'), {
      code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
    });
    const cleanup = new Error('simulated release failure');
    const acquireLock = async (className) => {
      if (className === 'e2e') {
        return {
          protected: true,
          release: async () => {
            throw cleanup;
          },
        };
      }
      throw primary;
    };

    await expect(acquireMany(['e2e', 'heavy'], { acquireLock, log: () => {} })).rejects.toMatchObject({
      code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
      errors: [primary, cleanup],
    });
  });

  it.skipIf(process.platform === 'win32')('preserves process start tokens containing spaces', async () => {
    const fixture = lockFixture();
    const locks = path.join(fixture.directory, 'locks');
    const lockPath = path.join(locks, 'e2e.lock');
    const recordPath = path.join(locks, 'holders', 'e2e', 'whitespace-token.json');
    mkdirSync(path.dirname(recordPath), { recursive: true, mode: 0o700 });
    const startToken = 'darwin:Sun Nov 29 08:17:19 2026';
    const groupIdentityToken = createProcessGroupIdentity();
    const keeper = spawn(
      'perl',
      [
        LOCK_KEEPER,
        JSON.stringify([lockPath]),
        recordPath,
        JSON.stringify({ id: 'whitespace-token', class: 'e2e' }),
        '0',
        '',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const keeperResult = collect(keeper);

    try {
      expect(await waitForLine(keeper, 'ACQUIRED')).toBe('ACQUIRED');
      keeper.stdin.write(`PGID 12345 ${startToken} PHGROUP=${groupIdentityToken}\n`);
      expect(await waitForLine(keeper, 'GROUPED')).toBe('GROUPED');
      expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toMatchObject({
        pgid: 12345,
        groupStartToken: startToken,
        groupIdentityToken,
      });
      keeper.stdin.end('RELEASE\n');
      expect((await keeperResult).code).toBe(0);
    } finally {
      if (keeper.exitCode === null) {
        keeper.kill('SIGKILL');
        await keeperResult;
      }
    }
  });

  for (const [label, tokenFor] of [
    ['same coarse start token', (token) => token],
    ['different start token', (token) => token + '-different'],
  ]) {
    it.skipIf(process.platform !== 'darwin')(`refuses to reap a live Darwin group with a ${label}`, async () => {
      const fixture = lockFixture();
      const holders = path.join(fixture.directory, 'locks', 'holders', 'e2e');
      mkdirSync(holders, { recursive: true, mode: 0o700 });
      const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
      });
      const orphanClosed = new Promise((resolve) => orphan.once('close', resolve));
      const pgid = orphan.pid;
      const token = processStartToken(pgid);
      expect(token).toBeTruthy();
      const staleRecordPath = path.join(holders, 'stale.json');
      const record = {
        id: 'stale-darwin-e2e',
        class: 'e2e',
        pid: -1,
        startToken: null,
        pgid,
        groupStartToken: tokenFor(token),
      };
      writeFileSync(staleRecordPath, JSON.stringify(record));

      try {
        await expect(acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} })).rejects.toMatchObject({
          code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
        });
        expect(readFileSync(staleRecordPath, 'utf8')).toBe(JSON.stringify(record));
        expect(
          () => process.kill(-pgid, 0),
          'the reaper leaves the unrelated or orphaned group untouched'
        ).not.toThrow();
      } finally {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {}
        await orphanClosed;
      }
    });
  }

  it.skipIf(process.platform !== 'darwin')(
    'cleans a stale Darwin holder only after its process group is gone',
    async () => {
      const fixture = lockFixture();
      const holders = path.join(fixture.directory, 'locks', 'holders', 'e2e');
      mkdirSync(holders, { recursive: true, mode: 0o700 });
      const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
      });
      const orphanClosed = new Promise((resolve) => orphan.once('close', resolve));
      const pgid = orphan.pid;
      const staleRecordPath = path.join(holders, 'stale.json');
      writeFileSync(
        staleRecordPath,
        JSON.stringify({ id: 'stale-darwin-e2e', class: 'e2e', pid: -1, startToken: null, pgid, groupStartToken: null })
      );

      try {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {}
        await orphanClosed;
        expect(() => process.kill(-pgid, 0)).toThrow();

        const lock = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
        expect(lock.protected).toBe(true);
        expect(existsSync(staleRecordPath)).toBe(false);
        await lock.release();
      } finally {
        await orphanClosed;
      }
    }
  );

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
    'uses the flocked holder after a process group is registered during a delayed probe',
    async () => {
      const fixture = lockFixture();
      const probeReady = path.join(fixture.directory, 'probe-ready');
      const probeRelease = path.join(fixture.directory, 'probe-release');
      const env = fixture.env;
      const holderDirectory = path.join(fixture.directory, 'locks', 'holders', 'e2e');
      mkdirSync(holderDirectory, { recursive: true });
      const recordPath = path.join(holderDirectory, 'probe-race.json');
      const initialRecord = { id: 'probe-race', keeperPid: 99999999, class: 'e2e', pid: 99999999, pgid: null };
      writeFileSync(recordPath, JSON.stringify(initialRecord));
      const perlShim = path.join(fixture.directory, 'perl-delayed-probe.sh');
      writeFileSync(
        perlShim,
        `#!/bin/sh\nif [ "$2" = "--probe" ]; then /usr/bin/touch '${probeReady}'; while [ ! -e '${probeRelease}' ]; do /bin/sleep 0.02; done; fi\nexec /usr/bin/perl "$@"\n`
      );
      chmodSync(perlShim, 0o755);

      const groupIdentityToken = createProcessGroupIdentity();
      const leaderSource = `
        process.title = 'ph-lock-group-${groupIdentityToken}';
        console.log('READY');
        setInterval(() => {}, 1000);
      `;
      const leader = spawn(process.execPath, ['-e', leaderSource], {
        cwd: REPO_ROOT,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const leaderDone = collect(leader);
      const leaderReady = waitForLine(leader, 'READY');
      let pending;
      try {
        pending = acquire('e2e', { env, cwd: REPO_ROOT, perlPath: perlShim, log: () => {} });
        await waitForPath(probeReady);
        await leaderReady;
        const updatedRecord = {
          ...initialRecord,
          pid: leader.pid,
          pgid: leader.pid,
          groupIdentityToken,
          groupStartToken: processStartToken(leader.pid),
        };
        writeFileSync(recordPath, JSON.stringify(updatedRecord, null, 2));
        writeFileSync(probeRelease, 'continue');

        const next = await pending;
        expect(next.protected, next.reason ?? 'e2e lock acquisition was unprotected').toBe(true);
        await leaderDone;
        expect(() => process.kill(-leader.pid, 0), 'the refreshed registered group was drained').toThrow();
        expect(existsSync(recordPath)).toBe(false);
        await next.release();
      } finally {
        writeFileSync(probeRelease, 'continue');
        if (leader.exitCode === null && leader.signalCode === null) leader.kill('SIGKILL');
        await leaderDone;
        if (pending) await pending.catch(() => {});
      }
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
      // Only the head of the ticket line starts its keeper, so the second waiter never reports QUEUED while the first is queued:
      // its arrival is the second ticket (PEWORK-949).
      const ticketDirectory = path.join(fixture.env.PH_LOCK_DIR, 'tickets', 'heavy');
      const deadline = Date.now() + 10_000;
      const ticketCount = () =>
        (existsSync(ticketDirectory) ? readdirSync(ticketDirectory) : []).filter((name) => name.endsWith('.ticket'))
          .length;
      while (Date.now() < deadline && ticketCount() < 2) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(ticketCount()).toBeGreaterThanOrEqual(2);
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

  it.skipIf(process.platform === 'win32')(
    'serializes stale-record reapers before admitting an orphaned group',
    async () => {
      const fixture = lockFixture();
      const holders = path.join(fixture.directory, 'locks', 'holders', 'e2e');
      mkdirSync(holders, { recursive: true, mode: 0o700 });
      const groupIdentityToken = createProcessGroupIdentity();
      const orphan = spawn(
        process.execPath,
        ['-e', `process.title = 'ph-lock-group-${groupIdentityToken}'; setInterval(() => {}, 1000)`],
        { detached: true, stdio: 'ignore' }
      );
      const pgid = orphan.pid;
      await waitForGroupIdentity(pgid, groupIdentityToken);
      const staleRecordPath = path.join(holders, 'stale.json');
      writeFileSync(
        staleRecordPath,
        JSON.stringify({
          id: 'stale-e2e',
          class: 'e2e',
          pid: -1,
          startToken: null,
          pgid,
          groupStartToken: processStartToken(pgid),
          groupIdentityToken,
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
    }
  );

  it.skipIf(process.platform === 'win32')(
    'does not signal or release a live legacy group without a UUID identity',
    async () => {
      const fixture = lockFixture();
      const holders = path.join(fixture.directory, 'locks', 'holders', 'e2e');
      mkdirSync(holders, { recursive: true, mode: 0o700 });
      const orphan = spawn(process.execPath, ['-e', "console.log('READY'); setInterval(() => {}, 1000)"], {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const orphanDone = collect(orphan);
      let pgid = orphan.pid;
      const staleRecordPath = path.join(holders, 'legacy.json');
      try {
        await waitForLine(orphan, 'READY');
        writeFileSync(
          staleRecordPath,
          JSON.stringify({
            id: 'legacy-no-identity',
            class: 'e2e',
            pid: -1,
            keeperPid: 99999999,
            startToken: null,
            pgid,
            groupStartToken: processStartToken(pgid),
          })
        );

        const expectedCode = process.platform === 'darwin' ? AMBIGUOUS_DARWIN_PROCESS_GROUP : AMBIGUOUS_PROCESS_GROUP;
        await expect(acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} })).rejects.toMatchObject({
          code: expectedCode,
        });
        expect(existsSync(staleRecordPath)).toBe(true);
        expect(() => process.kill(-pgid, 0), 'the reaper leaves an identity-unproven live group alone').not.toThrow();

        process.kill(-pgid, 'SIGKILL');
        await orphanDone;
        const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
        expect(next.protected, next.reason ?? 'e2e lock acquisition was unprotected').toBe(true);
        expect(existsSync(staleRecordPath)).toBe(false);
        await next.release();
      } finally {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {}
        await orphanDone;
      }
    }
  );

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

  it('refuses unprotected Playwright fallback when incomplete lock release is unverified', async () => {
    const fixture = lockFixture();
    const cli = path.join(fixture.directory, 'must-not-start.mjs');
    const started = path.join(fixture.directory, 'started');
    writeFileSync(
      cli,
      ["import { writeFileSync } from 'node:fs';", 'writeFileSync(' + JSON.stringify(started) + ", 'yes');"].join('\n')
    );
    let fallbackCalled = false;
    const lock = { protected: true, registerGroup: async () => false, release: async () => false };
    await expect(
      runPlaywright([], {
        env: fixture.env,
        cwd: REPO_ROOT,
        cli,
        lock,
        onUnprotected: () => {
          fallbackCalled = true;
        },
      })
    ).rejects.toThrow(/refusing the unprotected fallback/);
    expect(fallbackCalled).toBe(false);
    expect(existsSync(started)).toBe(false);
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
      const start = process.hrtime.bigint(); console.log('START ' + start);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const end = process.hrtime.bigint(); console.log('END ' + end);
      await lock.release();
    `;
    const children = [startNode(worker, fixture.env), startNode(worker, fixture.env)];
    const results = await Promise.all(children.map(collect));
    expect(results.map(({ code }) => code)).toEqual([0, 0]);
    const intervals = results.map(({ stdout }) => ({
      start: BigInt(stdout.match(/START (\d+)/)?.[1]),
      end: BigInt(stdout.match(/END (\d+)/)?.[1]),
    }));
    expect(intervals.every(({ start, end }) => typeof start === 'bigint' && typeof end === 'bigint')).toBe(true);
    const intervalsDoNotOverlap = intervals[0].end <= intervals[1].start || intervals[1].end <= intervals[0].start;
    const intervalsDescription = intervals.map(({ start, end }) => '[' + start + ', ' + end + ']').join(', ');
    if (!intervalsDoNotOverlap) {
      throw new Error('expected E2E runs to serialize; intervals=' + intervalsDescription);
    }
    expect(listHolders({ cwd: REPO_ROOT, env: fixture.env })).toEqual([]);
  });

  it('allows concurrent wrapper runs through --no-lock where the suite slot is not required (CI, Windows)', async () => {
    const fixture = lockFixture();
    const releasePath = path.join(fixture.directory, 'bypass-release');
    const startedPaths = [0, 1].map((index) => path.join(fixture.directory, 'bypass-started-' + index));
    const outputPaths = [0, 1].map((index) => path.join(fixture.directory, 'output-' + index));
    const runRecordPaths = [0, 1].map((index) => path.join(fixture.directory, 'run-record-' + index + '.json'));
    const intervals = [];
    let suiteCall = 0;
    const runSuite = async (args, { env, lock }) => {
      const index = suiteCall++;
      expect(args).not.toContain('--no-lock');
      const outputIndex = args.indexOf('--output');
      expect(args.slice(outputIndex, outputIndex + 2)).toEqual(['--output', outputPaths[index]]);
      expect(lock).toBeNull();
      expect(env.PH_E2E_LOCK_HELD).toBe('0');
      expect(env.PH_HEAVY_HELD).toBe('0');
      expect(env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE).toBe(path.join(REPO_ROOT, 'test-results', '.last-run.json'));

      const start = process.hrtime.bigint();
      intervals[index] = { start };
      writeFileSync(startedPaths[index], start.toString());
      while (!existsSync(releasePath)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      intervals[index].end = process.hrtime.bigint();
      return 0;
    };
    const env = {
      ...fixture.env,
      CI: '0',
      E2E_SKIP_LOCK: '',
      PLAYWRIGHT_PORT: '4173',
      PLAYWRIGHT_BASE_URL: '',
      PLAYWRIGHT_REUSE_EXISTING_SERVER: '',
    };
    const runs = outputPaths.map((outputPath, index) =>
      runE2E(['--no-lock', '--output', outputPath], {
        env,
        platform: 'win32',
        log: () => {},
        runPlaywright: runSuite,
        runRecordPath: runRecordPaths[index],
      })
    );
    // Retain every outcome so one rejected run cannot leave its sibling running
    // after the fixture is cleaned up. The first outcome also races marker
    // readiness, reporting a callback failure instead of a misleading timeout.
    const runOutcomes = runs.map((run) =>
      run.then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error })
      )
    );
    const allSettled = Promise.all(runOutcomes);
    const firstRun = Promise.race(runOutcomes);
    const started = Promise.all(startedPaths.map((startedPath) => waitForPath(startedPath, 10_000))).then(() => ({
      kind: 'started',
    }));

    try {
      const first = await Promise.race([started, firstRun.then((outcome) => ({ kind: 'completed', outcome }))]);
      if (first.kind === 'completed') {
        if (!first.outcome.ok) throw first.outcome.error;
        throw new Error('wrapper run completed before both bypass callbacks reached the release barrier');
      }

      // Do not release either callback until both explicit bypass runs have entered it.
      writeFileSync(releasePath, 'release');
      const settled = await allSettled;
      const failure = settled.find((outcome) => !outcome.ok);
      if (failure) throw failure.error;
      expect(settled.map((outcome) => outcome.value)).toEqual([0, 0]);

      const intervalsOverlap = intervals[0].start < intervals[1].end && intervals[1].start < intervals[0].end;
      const intervalsDescription = intervals.map(({ start, end }) => '[' + start + ', ' + end + ']').join(', ');
      if (!intervalsOverlap) {
        throw new Error('expected bypassed E2E runs to overlap; intervals=' + intervalsDescription);
      }

      expect(new Set(outputPaths).size).toBe(2);
      for (const runRecordPath of runRecordPaths) {
        const runRecord = JSON.parse(readFileSync(runRecordPath, 'utf8'));
        expect(runRecord.lock).toMatchObject({
          status: 'skipped',
          reason: '--no-lock',
          classes: {
            e2e: { status: 'skipped', reason: '--no-lock' },
            suite: { status: 'skipped', reason: '--no-lock' },
            heavy: { status: 'skipped', reason: '--no-lock' },
          },
        });
        expect(runRecord.exitCode).toBe(0);
        expect(runRecord.finishedAt).toEqual(expect.any(String));
      }
    } finally {
      // Also unblock a sibling callback when readiness fails before the normal release.
      writeFileSync(releasePath, 'release');
      let settleTimer;
      try {
        await Promise.race([
          allSettled,
          new Promise((resolve) => {
            settleTimer = setTimeout(resolve, 5_000);
          }),
        ]);
      } finally {
        clearTimeout(settleTimer);
      }
    }
  });

  it('kills the guarded process group and releases the slot when the wrapper receives SIGKILL', async () => {
    const fixture = lockFixture();
    const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      import { randomUUID } from 'node:crypto';
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'sigkill-wrapper-test' });
      const groupIdentityToken = randomUUID();
      const childSource = "process.title = 'ph-lock-group-' + " + JSON.stringify(groupIdentityToken) + "; setInterval(() => {}, 1000);";
      const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid, groupIdentityToken);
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
      import { randomUUID } from 'node:crypto';
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'sigkill-keeper-test' });
      const groupIdentityToken = randomUUID();
      const childSource = "process.title = 'ph-lock-group-' + " + JSON.stringify(groupIdentityToken) + "; setInterval(() => {}, 1000);";
      const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid, groupIdentityToken);
      const record = lock.holders()[0];
      console.log('READY ' + child.pid + ' ' + record.keeperPid);
      setInterval(() => {}, 1000);
    `;
    const wrapper = startNode(worker, fixture.env);
    let pgid;
    try {
      const ready = await waitForLine(wrapper, 'READY ');
      const [, pgidText, keeperText] = ready.split(' ');
      pgid = Number(pgidText);
      const identity = listHolders({ className: 'e2e', cwd: REPO_ROOT, env: fixture.env })[0].groupIdentityToken;
      await waitForGroupIdentity(pgid, identity);
      process.kill(Number(keeperText), 'SIGKILL');

      const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
      expect(next.protected).toBe(true);
      await expectGroupGone(pgid);
      await next.release();
    } finally {
      let wrapperClosed;
      if (wrapper.exitCode === null && wrapper.signalCode === null) {
        wrapperClosed = new Promise((resolve) => wrapper.once('close', resolve));
        wrapper.kill('SIGKILL');
      }
      if (pgid) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {}
      }
      await wrapperClosed;
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'preserves a stale record when its group identity does not match the live leader',
    async () => {
      const fixture = lockFixture();
      const lock = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
      const groupIdentityToken = createProcessGroupIdentity();
      const childSource = `process.title = 'ph-lock-group-${groupIdentityToken}'; setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
      let keeperPid;
      try {
        expect(await lock.registerGroup(child.pid, groupIdentityToken)).toBe(true);
        const record = lock.holders()[0];
        keeperPid = record.keeperPid;
        await waitForGroupIdentity(child.pid, groupIdentityToken);
        const recordPath = path.join(fixture.env.PH_LOCK_DIR, 'holders', 'e2e', record.id + '.json');
        writeFileSync(recordPath, JSON.stringify({ ...record, groupIdentityToken: createProcessGroupIdentity() }));
        process.kill(keeperPid, 'SIGKILL');

        await expect(acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} })).rejects.toMatchObject({
          code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
        });
        expect(
          () => process.kill(-child.pid, 0),
          'the reaper must leave the mismatched live group alone'
        ).not.toThrow();
        expect(listHolders({ className: 'e2e', cwd: REPO_ROOT, env: fixture.env })).toHaveLength(1);
      } finally {
        if (keeperPid) {
          try {
            process.kill(keeperPid, 'SIGKILL');
          } catch {}
        }
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
        await lock.release();
      }
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    'preserves a surviving group after its identity-bearing leader dies',
    async () => {
      const fixture = lockFixture();
      const lock = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
      const groupIdentityToken = createProcessGroupIdentity();
      const childSource = `
      import { spawn } from 'node:child_process';
      process.title = 'ph-lock-group-${groupIdentityToken}';
      const child = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log('READY ' + child.pid);
      setInterval(() => {}, 1000);
    `;
      const leader = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
        cwd: REPO_ROOT,
        env: fixture.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const leaderDone = collect(leader);
      let pgid;
      let keeperPid;
      try {
        await waitForLine(leader, 'READY ');
        pgid = leader.pid;
        expect(await lock.registerGroup(pgid, groupIdentityToken)).toBe(true);
        keeperPid = lock.holders()[0].keeperPid;
        await waitForGroupIdentity(pgid, groupIdentityToken);
        process.kill(pgid, 'SIGKILL');
        await leaderDone;
        process.kill(keeperPid, 'SIGKILL');

        await expect(acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} })).rejects.toMatchObject({
          code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
        });
        expect(() => process.kill(-pgid, 0), 'the reaper leaves the surviving descendant group alone').not.toThrow();
        expect(listHolders({ className: 'e2e', cwd: REPO_ROOT, env: fixture.env })).toHaveLength(1);
      } finally {
        if (keeperPid) {
          try {
            process.kill(keeperPid, 'SIGKILL');
          } catch {}
        }
        if (pgid) {
          try {
            process.kill(-pgid, 'SIGKILL');
          } catch {}
        }
        await lock.release();
        if (leader.exitCode === null && leader.signalCode === null) leader.kill('SIGKILL');
        await leaderDone;
      }
      await expectGroupGone(pgid);
      const next = await acquire('e2e', { env: fixture.env, cwd: REPO_ROOT, log: () => {} });
      expect(next.protected).toBe(true);
      await next.release();
    }
  );

  it.skipIf(process.platform === 'win32')(
    'keeps the holder record when final group termination cannot be delivered',
    async () => {
      const fixture = lockFixture();
      const env = { ...fixture.env, PH_FAULT: 'keeper-before-sigkill' };
      const groupIdentityToken = createProcessGroupIdentity();
      const source = `
        import { spawn } from 'node:child_process';
        import { acquire } from ${JSON.stringify(LOCK_MODULE)};
        const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'keeper-kill-delivery-test' });
        const childSource = "process.title = 'ph-lock-group-${groupIdentityToken}'; process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
        const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
        child.unref();
        const registered = await lock.registerGroup(child.pid, ${JSON.stringify(groupIdentityToken)});
        if (!registered) throw new Error('test process group registration failed');
        console.log('READY ' + child.pid);
        await lock.abandon();
        console.log('ABANDONED');
      `;
      const worker = startNode(source, env);
      const workerDone = collect(worker);
      let pgid;
      try {
        pgid = Number((await waitForLine(worker, 'READY ')).slice('READY '.length));
        await waitForLine(worker, 'ABANDONED', 10_000);
        const outcome = await workerDone;
        expect(outcome).toMatchObject({ code: 0, signal: null });
        expect(
          () => process.kill(-pgid, 0),
          'the fault deliberately leaves the ignored-TERM group alive'
        ).not.toThrow();
        const retained = listHolders({ className: 'e2e', cwd: REPO_ROOT, env });
        expect(retained).toHaveLength(1);
        expect(retained[0]).toMatchObject({ pgid, groupIdentityToken });

        // Only after the group is actually gone may a later acquisition reap the record.
        process.kill(-pgid, 'SIGKILL');
        await expectGroupGone(pgid);
        const next = await acquire('e2e', { env, cwd: REPO_ROOT, log: () => {} });
        expect(next.protected, next.reason ?? 'e2e lock acquisition was unprotected').toBe(true);
        expect(listHolders({ className: 'e2e', cwd: REPO_ROOT, env })).toHaveLength(1);
        await next.release();
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
        if (pgid) {
          try {
            process.kill(-pgid, 'SIGKILL');
          } catch {}
          await expectGroupGone(pgid).catch(() => {});
        }
        await workerDone;
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'reaps a keeper that dies after a waiter has queued for its slot',
    async () => {
      const fixture = lockFixture();
      const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      import { randomUUID } from 'node:crypto';
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'queued-sigkill-keeper-test' });
      const groupIdentityToken = randomUUID();
      const childSource = "process.title = 'ph-lock-group-' + " + JSON.stringify(groupIdentityToken) + "; setInterval(() => {}, 1000);";
      const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid, groupIdentityToken);
      const record = lock.holders()[0];
      console.log('READY ' + child.pid + ' ' + record.keeperPid);
      setInterval(() => {}, 1000);
    `;
      const holder = startNode(worker, fixture.env);
      const holderDone = collect(holder);
      let waiter;
      let waiterDone;
      let pgid;
      try {
        const ready = await waitForLine(holder, 'READY ');
        const [, pgidText, keeperText] = ready.split(' ');
        pgid = Number(pgidText);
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
        if (pgid) {
          try {
            process.kill(-pgid, 'SIGKILL');
          } catch {}
        }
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
  it('starts the max-hold timer only after a waiter acquires its slot', async () => {
    const fixture = lockFixture();
    // Keep short watchdogs in a child: before group registration, the keeper
    // signals its owner PID, which must never be the shared Vitest process.
    const worker = startNode(
      [
        'import { acquire } from ' + JSON.stringify(LOCK_MODULE) + ';',
        'const repoRoot = ' + JSON.stringify(REPO_ROOT) + ';',
        'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
        'const held = await acquire("e2e", {',
        '  env: { ...process.env, PH_LOCK_MAX_HOLD: "20s" },',
        '  cwd: repoRoot,',
        '  log: () => {},',
        '});',
        'if (!held.protected) throw new Error("first lock was not protected");',
        'let queued = false;',
        'let markQueued;',
        'const queueEntered = new Promise((resolve) => { markQueued = resolve; });',
        'let pendingSettled = false;',
        'const pending = acquire("e2e", {',
        '  env: { ...process.env, PH_LOCK_MAX_HOLD: "2s" },',
        '  cwd: repoRoot,',
        '  log: () => {},',
        '  onWait: () => { if (!queued) { queued = true; markQueued(); } },',
        '}).then((waiter) => {',
        '  pendingSettled = true;',
        '  return waiter;',
        '});',
        'await queueEntered;',
        'await sleep(2500);',
        'if (!held.protected) throw new Error("waiter did not remain queued behind the first lock");',
        'if (pendingSettled) throw new Error("waiter settled before the first lock was released");',
        'await held.release();',
        'const waiter = await pending;',
        'let lost = false;',
        'waiter.onLost(() => { lost = true; });',
        'const protectedAfterAcquire = waiter.protected;',
        'await sleep(100);',
        'const protectedBeforeRelease = waiter.protected;',
        'const lostBeforeRelease = lost;',
        'await waiter.release();',
        'console.log("RESULT " + JSON.stringify({ queued, protectedAfterAcquire, protectedBeforeRelease, lostBeforeRelease }));',
      ].join('\n'),
      fixture.env
    );
    const workerResult = collect(worker);

    try {
      const resultLine = await waitForLine(worker, 'RESULT ', 20_000);
      const actual = JSON.parse(resultLine.slice('RESULT '.length));
      expect(actual).toEqual({
        queued: true,
        protectedAfterAcquire: true,
        protectedBeforeRelease: true,
        lostBeforeRelease: false,
      });
      expect(await workerResult).toMatchObject({ code: 0, signal: null });
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
      await workerResult;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'kills the guarded process group when the max-hold watchdog expires',
    async () => {
      const fixture = lockFixture();
      const groupIdentityToken = randomUUID();
      const targetSource =
        'process.title = ' + JSON.stringify('ph-lock-group-' + groupIdentityToken) + '; setInterval(() => {}, 1000);';
      const target = spawn(process.execPath, ['-e', targetSource], {
        detached: true,
        stdio: 'ignore',
      });
      const targetExit = new Promise((resolve) => {
        let timer;
        const finish = (result) => {
          clearTimeout(timer);
          resolve(result);
        };
        timer = setTimeout(() => resolve({ timedOut: true }), 20_000);
        target.once('error', (error) => finish({ error }));
        target.once('exit', (code, signal) => finish({ code, signal }));
      });
      try {
        await waitForGroupIdentity(target.pid, groupIdentityToken);
      } catch (error) {
        if (target.exitCode === null && target.signalCode === null) target.kill('SIGKILL');
        await targetExit;
        throw error;
      }
      const worker = startNode(
        [
          'import { acquire } from ' + JSON.stringify(LOCK_MODULE) + ';',
          'const repoRoot = ' + JSON.stringify(REPO_ROOT) + ';',
          'const groupPid = ' + target.pid + ';',
          'const groupIdentityToken = ' + JSON.stringify(groupIdentityToken) + ';',
          'const lock = await acquire("e2e", {',
          '  env: { ...process.env, PH_LOCK_MAX_HOLD: "10s" },',
          '  cwd: repoRoot,',
          '  command: "max-hold-test",',
          '  log: () => {},',
          '});',
          'const lost = new Promise((resolve) => lock.onLost(resolve));',
          'const registered = await lock.registerGroup(groupPid, groupIdentityToken);',
          'if (!registered) throw new Error("lock group registration failed");',
          'const lostReason = await lost;',
          'const protectedAfterExpiry = lock.protected;',
          'const next = await acquire("e2e", { env: { ...process.env, PH_LOCK_MAX_HOLD: "5s" }, cwd: repoRoot, log: () => {} });',
          'const nextProtected = next.protected;',
          'await next.release();',
          'console.log("RESULT " + JSON.stringify({ registered, lostReason, protectedAfterExpiry, nextProtected }));',
        ].join('\n'),
        fixture.env
      );
      const workerResult = collect(worker);

      try {
        const resultLine = await waitForLine(worker, 'RESULT ', 20_000);
        const actual = JSON.parse(resultLine.slice('RESULT '.length));
        expect(actual.registered).toBe(true);
        expect(actual.lostReason).toBe('max-hold');
        expect(actual.protectedAfterExpiry).toBe(false);
        expect(actual.nextProtected).toBe(true);
        const exited = await targetExit;
        expect(exited.timedOut).toBeUndefined();
        expect(exited.error).toBeUndefined();
        await expectGroupGone(target.pid);
        expect(await workerResult).toMatchObject({ code: 0, signal: null });
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
        if (target.exitCode === null && target.signalCode === null) {
          try {
            if (process.platform === 'win32') target.kill('SIGKILL');
            else process.kill(-target.pid, 'SIGKILL');
          } catch {}
        }
        await Promise.all([workerResult, targetExit]);
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'stops the Playwright group when its lock keeper exits unexpectedly',
    async () => {
      const fixture = lockFixture();
      const cli = path.join(fixture.directory, 'fake-playwright.mjs');
      const started = path.join(fixture.directory, 'started');
      const stopped = path.join(fixture.directory, 'stopped');
      writeFileSync(
        cli,
        [
          "import { writeFileSync } from 'node:fs';",
          'writeFileSync(' + JSON.stringify(started) + ", 'started');",
          "process.on('SIGTERM', () => { writeFileSync(" +
            JSON.stringify(stopped) +
            ", 'stopped'); process.exit(0); });",
          'setInterval(() => {}, 1000);',
        ].join('\n')
      );
      const lock = await acquireMany(['e2e', 'heavy'], {
        env: fixture.env,
        cwd: REPO_ROOT,
        command: 'playwright-keeper-loss-test',
        log: () => {},
      });
      const env = {
        ...fixture.env,
        PH_E2E_LOCK_HELD: '1',
        PH_HEAVY_HELD: '1',
      };
      let pgid = null;
      const completion = runPlaywright([], { env, cwd: REPO_ROOT, cli, lock, quiet: true });
      try {
        await waitForPath(started);
        const [holder] = listHolders({ className: 'e2e', cwd: REPO_ROOT, env: fixture.env });
        expect(holder?.pgid).toBeGreaterThan(1);
        expect(holder?.keeperPid).toBeGreaterThan(1);
        pgid = Number(holder.pgid);
        const keeper = spawnSync('ps', ['-ww', '-p', String(holder.keeperPid), '-o', 'command='], {
          encoding: 'utf8',
          timeout: 5_000,
          windowsHide: true,
        });
        expect(keeper.status).toBe(0);
        expect(keeper.stdout).toContain('keeper.pl');

        process.kill(holder.keeperPid, 'SIGKILL');
        await waitForPath(stopped);
        expect(await completion).toBe(1);
        await expectGroupGone(pgid);
        pgid = null;
      } finally {
        if (pgid) {
          try {
            process.kill(-pgid, 'SIGKILL');
          } catch {}
        }
        await lock.release();
        await completion;
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'stops the guarded heavy command if its keeper exits unexpectedly',
    async () => {
      const fixture = lockFixture();
      const command = [
        "console.log('COMMAND_STARTED');",
        "process.on('SIGTERM', () => { console.log('COMMAND_TERM'); process.exit(0); });",
        'setInterval(() => {}, 1000);',
      ].join('\n');
      const wrapperEnv = { ...fixture.env };
      delete wrapperEnv.PH_HEAVY_HELD;
      delete wrapperEnv.PH_LAND_HELD;
      const wrapper = spawn(
        process.execPath,
        [HEAVY_RUNNER, 'keeper-loss-test', '--', process.execPath, '--input-type=module', '-e', command],
        { cwd: REPO_ROOT, env: wrapperEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const resultPromise = collect(wrapper);
      let pgid = null;
      try {
        await waitForLine(wrapper, 'COMMAND_STARTED');
        const holderDirectory = path.join(fixture.directory, 'locks', 'holders', 'heavy');
        const [holderName] = readdirSync(holderDirectory);
        const holder = JSON.parse(readFileSync(path.join(holderDirectory, holderName), 'utf8'));
        pgid = Number(holder.pgid);
        expect(pgid).toBeGreaterThan(1);
        expect(holder.keeperPid).toBeGreaterThan(1);
        const keeper = spawnSync('ps', ['-ww', '-p', String(holder.keeperPid), '-o', 'command='], {
          encoding: 'utf8',
          timeout: 5_000,
          windowsHide: true,
        });
        expect(keeper.status).toBe(0);
        expect(keeper.stdout).toContain('keeper.pl');

        process.kill(holder.keeperPid, 'SIGKILL');
        await waitForLine(wrapper, 'COMMAND_TERM');
        const result = await resultPromise;
        expect(result).toMatchObject({ code: 1, signal: null });
        expect(result.stderr).toContain('heavy slot lost (keeper-exit-SIGKILL); stopping guarded command');
        await expectGroupGone(pgid);
        pgid = null;
      } finally {
        if (pgid) {
          try {
            process.kill(-pgid, 'SIGKILL');
          } catch {}
        }
        if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
        await resultPromise;
      }
    }
  );

  it('kills the guarded process group and releases the slot when the wrapper receives SIGTERM', async () => {
    const fixture = lockFixture();
    const worker = `
      import { spawn } from 'node:child_process';
      import { acquire } from ${JSON.stringify(LOCK_MODULE)};
      import { randomUUID } from 'node:crypto';
      const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'sigterm-wrapper-test' });
      const groupIdentityToken = randomUUID();
      const childSource = "process.title = 'ph-lock-group-' + " + JSON.stringify(groupIdentityToken) + "; setInterval(() => {}, 1000);";
      const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
      await lock.registerGroup(child.pid, groupIdentityToken);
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
        import { randomUUID } from 'node:crypto';
        const lock = await acquire('e2e', { env: process.env, cwd: process.cwd(), command: 'keeper-signal-test' });
        const groupIdentityToken = randomUUID();
        const childSource = "process.title = 'ph-lock-group-' + " + JSON.stringify(groupIdentityToken) + "; setInterval(() => {}, 1000);";
        const child = spawn(process.execPath, ['-e', childSource], { detached: true, stdio: 'ignore' });
        await lock.registerGroup(child.pid, groupIdentityToken);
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
