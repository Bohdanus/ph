/**
 * PEWORK-288 activation acceptance (PEMSG-1291/1298): a timeout is not a process-tree exit.
 *
 * These tests use the REAL `scripts/ph-heavy.mjs` wrapper and the real heavy-slot lock, isolated in a throwaway lock
 * directory with one slot. They need process groups and the slot keeper, so they run on macOS and Linux only; the
 * injected-fake coverage of the same logic (including win32 failing closed) is in nightly-hardening.test.mjs.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createProcessGroupIdentity, processGroupIdentityTitle } from '../lib/ph-lock/group-identity.mjs';
import { acquire, listHolders } from '../lib/ph-lock/index.mjs';
import { DEFERRED_EXIT_CODE, runThroughHeavySlot } from '../lib/nightly-hardening/run.mjs';
import { processStartToken } from '../lib/process-identity.mjs';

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

  it('drains same-group descendants without a caller-lifetime pipe before releasing the slot', async () => {
    const marker = path.join(lockDir, 'unwatched-descendant');
    const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);`;
    // Exit once the descendant has written its marker: on a loaded host it can take longer than any fixed delay to start.
    const command = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });
      const fs = require('node:fs'); setInterval(() => { if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0); }, 20);`;
    const directEnv = { ...env };
    delete directEnv.PH_CALLER_LIFETIME_FD;
    const wrapper = spawn(
      process.execPath,
      [
        path.join(repoRoot, 'scripts/ph-heavy.mjs'),
        'nightly:unwatched-descendant',
        '--',
        process.execPath,
        '-e',
        command,
      ],
      {
        cwd: repoRoot,
        env: directEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let pid;
    let output = '';
    wrapper.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    wrapper.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    const result = await new Promise((resolve, reject) => {
      wrapper.once('error', reject);
      wrapper.once('close', (code, signal) => resolve({ code, signal, output }));
    });
    try {
      pid = Number(await readFile(marker, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(result.code, result.output).not.toBe(0);
      expect(alive(pid)).toBe(false);
      expect(holders()).toEqual([]);
    } finally {
      if (pid && alive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
    }
  });

  it('drains the guarded command when the caller is killed without cleanup', async () => {
    const marker = path.join(lockDir, 'started');
    // Both descendants ignore TERM so the wrapper must escalate against its verified group.
    const grandchild = `process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.ppid, process.pid]));
      setTimeout(() => {}, 25000);`;
    const command = `process.on('SIGTERM', () => {});
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });
      setTimeout(() => {}, 25000);`;
    const callerScript = `import { runThroughHeavySlot } from './scripts/lib/nightly-hardening/run.mjs';
      await runThroughHeavySlot('nightly:caller-exit-test', [process.execPath, '-e', ${JSON.stringify(command)}],
        { cwd: process.cwd(), env: process.env, timeoutMs: 20000 });`;
    const caller = spawn(process.execPath, ['--input-type=module', '-e', callerScript], {
      cwd: repoRoot,
      env,
      stdio: 'ignore',
    });
    let holder;
    let commandPids;
    const until = async (predicate, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };
    try {
      expect(
        await until(async () => {
          try {
            const records = await readdir(path.join(lockDir, 'holders', 'heavy'));
            for (const record of records) {
              const value = JSON.parse(await readFile(path.join(lockDir, 'holders', 'heavy', record), 'utf8'));
              if (value.cmd === 'nightly:caller-exit-test' && value.pgid) holder = value;
            }
            commandPids = JSON.parse(await readFile(marker, 'utf8'));
            return Boolean(commandPids?.length === 2 && holder);
          } catch {
            return false;
          }
        }, 8000)
      ).toBe(true);
      caller.kill('SIGKILL');
      expect(
        await until(
          () => !alive(holder.pid) && commandPids.every((pid) => !alive(pid)) && holders().length === 0,
          14000
        )
      ).toBe(true);
      const contender = await acquire('heavy', { env, cwd: repoRoot, command: 'contender', log: () => {} });
      expect(contender.protected).toBe(true);
      await contender.release();
    } finally {
      if (caller.exitCode === null && caller.signalCode === null) caller.kill('SIGKILL');
      // Only stop the wrapper we observed in this isolated directory and whose start token still matches.
      if (holder?.startToken && processStartToken(holder.pid) === holder.startToken) {
        try {
          process.kill(holder.pid, 'SIGTERM');
        } catch {
          /* already exited */
        }
      }
    }
  });

  it('abandons a queued keeper when its caller pipe closes without releasing the other holder', async () => {
    const holder = await acquire('heavy', { env, cwd: repoRoot, command: 'other holder', log: () => {} });
    expect(holder.protected).toBe(true);
    let keeper;
    try {
      const slot = holders()[0].slot;
      keeper = spawn(
        'perl',
        [
          path.join(repoRoot, 'scripts/lib/ph-lock/keeper.pl'),
          JSON.stringify([slot]),
          path.join(lockDir, 'unused-record.json'),
          JSON.stringify({}),
          '3600000',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const closed = new Promise((resolve) => keeper.once('close', resolve));
      const queued = await new Promise((resolve) => {
        let output = '';
        keeper.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('QUEUED')) resolve(true);
        });
        keeper.once('close', () => resolve(false));
      });
      expect(queued).toBe(true);
      keeper.stdin.end();
      const exited = await Promise.race([
        closed.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
      ]);
      expect(exited).toBe(true);
      expect(holders().map((entry) => entry.cmd)).toContain('other holder');
    } finally {
      if (keeper && keeper.exitCode === null && keeper.signalCode === null) keeper.kill('SIGTERM');
      await holder.release();
    }
  });

  it('does not report success when the direct command exits with an in-group descendant alive', async () => {
    const marker = path.join(lockDir, 'descendant');
    const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 25000);`;
    const command = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });
      const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(marker)})) { clearInterval(timer); child.unref(); } }, 20);`;
    const result = await runThroughHeavySlot('nightly:descendant-exit', [process.execPath, '-e', command], {
      cwd: repoRoot,
      env,
      timeoutMs: 20000,
    });
    const pid = Number(await readFile(marker, 'utf8'));
    expect(result.exitCode).not.toBe(0);
    expect(alive(pid)).toBe(false);
    expect(holders()).toEqual([]);
  });

  it('keeps the record when the leader exits on TERM and a member that ignores it stays alive', async () => {
    const marker = path.join(lockDir, 'term-survivor');
    const identity = createProcessGroupIdentity();
    const member = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 60000);`;
    // A leader with the registered identity that, unlike gated-command, goes at once when the keeper sends TERM.
    const leader = spawn(
      process.execPath,
      [
        '-e',
        `process.title = ${JSON.stringify(processGroupIdentityTitle(identity))}; process.on('SIGTERM', () => process.exit(0));
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(member)}], { stdio: 'ignore' }); setTimeout(() => {}, 60000);`,
      ],
      { detached: true, stdio: 'ignore' }
    );
    const lock = await acquire('heavy', { env, cwd: repoRoot, command: 'term-survivor', log: () => {} });
    let pid = 0;
    try {
      await vi.waitFor(
        async () => {
          pid = Number(await readFile(marker, 'utf8'));
          expect(pid).toBeGreaterThan(1);
        },
        { timeout: 15_000, interval: 50 }
      );
      expect(await lock.registerGroup(leader.pid, identity)).toBe(true);
      expect(await lock.release({ drainGroup: true })).toBe(false);
      // The keeper's TERM took the leader, so nothing further may be signalled and the survivor keeps the record.
      expect(leader.exitCode).toBe(0);
      expect(alive(pid)).toBe(true);
      expect(holders()).toMatchObject([{ pgid: leader.pid, groupIdentityToken: identity }]);
    } finally {
      if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
      if (leader.exitCode === null && leader.signalCode === null) leader.kill('SIGKILL');
      await lock.release();
    }
  });

  // A member that is dead but not yet reaped still counts as a member of its process group. In production its parent
  // has just been killed with it, so init reaps it a moment later, and on a loaded Linux host that moment is long enough
  // for the keeper to see the group without its leader. Here a parent that has left the group delays the reap, which
  // makes the window certain instead of rare.
  const lateReaper = [
    'use strict; use warnings; use POSIX ();',
    'my ($marker, $mode) = @ARGV;',
    "$SIG{TERM} = 'IGNORE';",
    'my $member = fork(); die "fork: $!" unless defined $member;',
    "if (!$member) { sleep 60 if $mode eq 'ignores-term'; POSIX::_exit(0); }",
    'my $leader = getpgrp();',
    'POSIX::setpgid(0, 0) or die "setpgid: $!";',
    'my $dead = sub { for (1 .. 600) { return 1 if `ps -o stat= -p $member` =~ /^\\s*Z/; select(undef, undef, undef, 0.1); } return 0 };',
    "$dead->() if $mode eq 'exits';",
    "open my $fh, '>', $marker or die; print {$fh} $member; close $fh;",
    "kill 'KILL', $member unless $dead->();",
    // The delay starts when the leader is gone: only then does the wrapper ask for release, however slow the host.
    'for (1 .. 600) { last unless kill 0, $leader; select(undef, undef, undef, 0.1) }',
    'select(undef, undef, undef, 1.5);',
    'waitpid $member, 0;',
  ].join('\n');

  it.each([
    ['a command that succeeds', 'exits', 0],
    ['a command whose TERM-ignoring descendant had to be killed', 'ignores-term', 1],
  ])('releases the slot after %s once a dead group member is reaped late', async (_name, mode, status) => {
    const marker = path.join(lockDir, 'late-reaped');
    const command = `const fs = require('node:fs');
      require('node:child_process').spawn('perl', ['-e', ${JSON.stringify(lateReaper)}, ${JSON.stringify(marker)}, '${mode}'], { stdio: 'ignore' }).unref();
      const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(marker)})) clearInterval(timer); }, 20);`;
    const result = await runThroughHeavySlot('nightly:late-reap', [process.execPath, '-e', command], {
      cwd: repoRoot,
      env,
      timeoutMs: 30_000,
    });
    expect(result.tail).toContain('heavy slot held');
    expect(result).toMatchObject({ exitCode: status === 0 ? 0 : expect.any(Number), drained: true });
    if (status !== 0) expect(result.exitCode).not.toBe(0);
    expect(alive(Number(await readFile(marker, 'utf8')))).toBe(false);
    expect(holders()).toEqual([]);
  });

  it('does not release protection after group-directed TERM leaves a descendant alive', async () => {
    const marker = path.join(lockDir, 'group-term-descendant');
    const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 25000);`;
    const command = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });
      process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);`;
    const pending = runThroughHeavySlot('nightly:group-term-drain', [process.execPath, '-e', command], {
      cwd: repoRoot,
      env,
      timeoutMs: 20000,
      drainGraceMs: 10000,
    });
    let pgid;
    const until = async (predicate, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };
    try {
      expect(
        await until(async () => {
          try {
            await readFile(marker);
            const holder = holders().find((entry) => entry.cmd === 'nightly:group-term-drain' && entry.pgid > 1);
            if (holder) pgid = holder.pgid;
            return Boolean(pgid);
          } catch {
            return false;
          }
        }, 8000)
      ).toBe(true);
      process.kill(-pgid, 'SIGTERM');

      const result = await pending;
      expect(result.exitCode).not.toBe(0);
      expect(result.drained).toBe(true);
      expect(holders()).toEqual([]);
      expect(alive(pgid)).toBe(false);
      expect(alive(Number(await readFile(marker, 'utf8')))).toBe(false);
    } finally {
      if (pgid) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {}
      }
      await pending;
    }
  });

  it('keeps an ambiguous record when the gated leader is killed before its command exits', async () => {
    const marker = path.join(lockDir, 'leader-kill-started');
    // The command outlives the keeper's watch. It gives up the inherited output pipes, or the run could not end before it.
    const command = `const fs = require('node:fs'); fs.closeSync(1); fs.closeSync(2);
      fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 60000);`;
    const pending = runThroughHeavySlot('nightly:leader-kill-test', [process.execPath, '-e', command], {
      cwd: repoRoot,
      env,
      timeoutMs: 30000,
      drainGraceMs: 1000,
    });
    let record;
    for (let i = 0; i < 160 && !record; i++) {
      try {
        await readFile(marker);
        record = holders().find((entry) => entry.cmd === 'nightly:leader-kill-test' && entry.pgid);
      } catch {}
      if (!record) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(record?.groupIdentityToken).toBeTruthy();
    // This is the identity-bearing leader of the isolated fixture, not a numeric group signal.
    const orphan = Number(await readFile(marker, 'utf8'));
    expect(orphan).toBeGreaterThan(1); // 0 would address the test runner's own group below
    try {
      process.kill(record.pgid, 'SIGKILL');
      const result = await pending;
      expect(result).toMatchObject({ drained: false, drainReason: expect.stringContaining('abnormal wrapper exit') });
      expect(alive(orphan)).toBe(true);
      expect(holders().some((entry) => entry.id === record.id)).toBe(true);
    } finally {
      if (alive(orphan)) process.kill(orphan, 'SIGKILL');
    }
    // Only a group that is observably gone lets the next acquisition drop the record.
    await vi.waitFor(
      () => expect(() => process.kill(-record.pgid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })),
      {
        timeout: 15_000,
        interval: 50,
      }
    );
    const contender = await acquire('heavy', { env, cwd: repoRoot, command: 'contender', log: () => {} });
    expect(contender.protected).toBe(true);
    expect(holders().some((entry) => entry.id === record.id)).toBe(false);
    await contender.release();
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
