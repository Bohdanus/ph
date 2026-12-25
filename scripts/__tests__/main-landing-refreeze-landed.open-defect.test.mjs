// OPEN-DEFECT TRIPWIRES for PEWORK-1409 (ordinary land path, refreeze fails after the pinned commit).
//
// Each case is an `it.fails`: it PASSES while the defect exists and starts FAILING the day it is fixed; then
// delete `.fails` and keep the assertions. Both defects fail toward leaving a landed commit without custody.
//
// R1  The ordinary land path asks Git whether the pinned commit landed only after a MainRefreezeError. When that
//     read answers "no" or throws (Git failed, a signal, ENOBUFS), `landedSha` stays null and the handler falls through
//     to `operationIsClean`, which is TRUE for a checkout that has just been committed, so the lease is RELEASED
//     although the checkout was never put back to read-only and nobody was told that main moved.
//     The comment above the fall-through says it "keeps the lease unless the checkout is provably clean"; a
//     freshly landed checkout is provably clean, so it keeps nothing.
// R2  watch() reads the owner, passes the `!owner.blockedRecoveryLandedSha` guard, then reads Git. A landed marker that
//     is recorded during that Git read is not seen: `wasObserving` (taken from the stale record) still lets the
//     "AUTO_MERGE cleared" branch call releaseLock, and releaseLock checks only the lease id and a clean checkout.
//
// Mixed content: three `it.fails` tripwires plus one passing control that pins the fall-through itself.
// Windows: the Git stand-in is a shell script, so R1 is skipped there. Fixtures live under unique OS temporary
// directories and are removed after each test.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { summarizeFullStatus } from '../lib/landing/blocked-recovery.mjs';
import { freezeStatus, thawCheckout } from '../lib/landing/converge.mjs';
import { processRuntimeScopeToken } from '../lib/process-identity.mjs';
import { land, watch } from '../main-landing.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';

vi.setConfig({ testTimeout: 90_000 });

const LEASE = '0a1b2c3d-1111-4222-8333-444455556666';
const CHAT = 'ses_0123456789ABCDEF0123456789';
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const fixtures = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr);
  return result.stdout.trim();
}

/** A real repository whose designated main checkout is clean, with the reviewed feature commit one merge away. */
function makeFixture() {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-landing-refreeze-')));
  fixtures.push(fixture);
  mkdirSync(join(fixture, '.kilo', 'worktrees'), { recursive: true });
  writeFileSync(join(fixture, 'AGENTS.md'), '# test project\n');
  writeFileSync(join(fixture, '.kilo', 'marker'), 'test project\n');
  writeFileSync(join(fixture, '.gitignore'), '.kilo/worktrees/\n');
  writeFileSync(join(fixture, 'base.txt'), 'base\n');
  git(fixture, ['init', '-q', '-b', 'main']);
  git(fixture, ['config', 'user.name', 'Refreeze Residual Test']);
  git(fixture, ['config', 'user.email', 'refreeze-residual@example.invalid']);
  git(fixture, ['add', '-A']);
  git(fixture, ['commit', '-qm', 'base']);
  git(fixture, ['switch', '-qc', 'feature-lane']);
  writeFileSync(join(fixture, 'feature.txt'), 'reviewed feature\n');
  git(fixture, ['add', '-A']);
  git(fixture, ['commit', '-qm', 'feature']);
  const incomingSha = git(fixture, ['rev-parse', 'HEAD']);
  git(fixture, ['switch', '-q', 'main']);
  git(fixture, ['switch', '-qc', 'task/root']);
  const mainSha = git(fixture, ['rev-parse', 'main']);
  const treeSha = git(fixture, ['merge-tree', '--write-tree', '--merge-base=' + mainSha, mainSha, incomingSha]).split(
    /\s+/
  )[0];
  const mainPath = join(fixture, '.kilo', 'worktrees', 'landing-main-original');
  git(fixture, ['worktree', 'add', mainPath, 'main']);
  expect(registerMainWorktree(mainPath, { required: true })).toBe(true);
  const commonDir = resolve(fixture, git(fixture, ['rev-parse', '--git-common-dir']));
  const mainGitDir = realpathSync(git(mainPath, ['rev-parse', '--absolute-git-dir']));
  const paths = {
    cwd: mainPath,
    commonDir,
    mainGitDir,
    mainPath,
    lockDir: join(commonDir, 'main-landing-occupancy'),
    archiveDir: join(commonDir, 'main-landing-archive'),
  };
  return { fixture, paths, mainSha, incomingSha, treeSha, mainPath };
}

const commitMerge = (f) => (paths) =>
  git(paths.mainPath, [
    '-c',
    'core.hooksPath=' + join(f.fixture, 'no-hooks'),
    'merge',
    '--no-ff',
    '--no-edit',
    f.incomingSha,
  ]);
// freezeCheckout refuses a manifest it did not write, so this fails the refreeze for real.
const breakFreeze = (paths) => writeFileSync(join(paths.mainGitDir, 'ph-freeze.json'), '{"schema":9}\n');
const mainTip = (f) => git(f.fixture, ['rev-parse', 'refs/heads/main']);
const pins = (f) => ({
  'main-sha': f.mainSha,
  'incoming-sha': f.incomingSha,
  'tree-sha': f.treeSha,
  branch: 'feature-lane',
  chat: CHAT,
});

/** A `git` ahead of the real one on PATH that fails one read, `rev-parse --verify refs/heads/main^{commit}`, while a flag file exists. */
function installGitStandIn(f, mode) {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const dir = join(f.fixture, 'git-stand-in');
  mkdirSync(dir);
  const flag = join(dir, 'fail-the-read');
  const answer =
    mode === 'throws'
      ? // More output than the default spawn buffer holds, so the caller's spawn call reports an error and throws.
        'head -c 2000000 /dev/zero | tr "\\0" x\n  exit 0'
      : 'echo "fatal: injected failure" >&2\n  exit 128';
  writeFileSync(
    join(dir, 'git'),
    [
      '#!/bin/sh',
      `if [ -f "${flag}" ] && [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ] && [ "$3" = "refs/heads/main^{commit}" ]; then`,
      '  ' + answer,
      'fi',
      `exec "${realGit}" "$@"`,
      '',
    ].join('\n')
  );
  chmodSync(join(dir, 'git'), 0o755);
  vi.stubEnv('PATH', dir + ':' + process.env.PATH);
  return flag;
}

async function ordinaryLanding(f, inside) {
  // The fixture's lease directory does not exist yet: the ordinary path creates its own.
  vi.stubEnv('PH_LANDING_MODE', 'legacy');
  vi.stubEnv('PH_LANDING_REQUIRE_FENCE', '');
  const stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const code = await land(f.paths, pins(f), f.mainPath, {
    watcherStarter: async () => {},
    acquireLock: async () => ({ protected: true, release: async () => {} }),
    runLanding: async (paths) => inside(paths),
  });
  return { code, stderr: stderr.join('') };
}

describe.skipIf(process.platform === 'win32')(
  'R1: the ordinary land path when the landed commit cannot be read back',
  () => {
    for (const mode of ['fails', 'throws']) {
      it.fails(
        `keeps the lease when the pinned commit is on main, the refreeze failed and the read-back ${mode}`,
        async () => {
          const f = makeFixture();
          const flag = installGitStandIn(f, mode);
          const { code, stderr } = await ordinaryLanding(f, (paths) => {
            commitMerge(f)(paths);
            breakFreeze(paths);
            writeFileSync(flag, 'x'); // from here the read of refs/heads/main fails
          });
          rmSync(flag, { force: true });
          expect(code).toBe(1);
          // The commit really is on main, and the checkout really was not put back to read-only.
          expect(mainTip(f)).not.toBe(f.mainSha);
          expect(freezeStatus({ cwd: f.mainPath, gitDir: f.paths.mainGitDir })).toBe('partial');
          expect(stderr).toContain('refreezing the main checkout failed');
          // Wanted: custody is kept because the commit may have landed. Today: "operation ended without Git state;
          // owner lease released." and the lease directory is gone.
          expect(stderr).not.toContain('owner lease released');
          expect(existsSync(f.paths.lockDir)).toBe(true);
          rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
          thawCheckout({ cwd: f.mainPath, gitDir: f.paths.mainGitDir });
        }
      );
    }
  }
);

describe.skipIf(process.platform === 'win32')(
  'the ordinary land path when the landed commit cannot be read back (passing controls)',
  () => {
    it('still resolves with the refreeze failure and exit 1 when the read-back throws instead of answering', async () => {
      const f = makeFixture();
      const flag = installGitStandIn(f, 'throws');
      const { code, stderr } = await ordinaryLanding(f, (paths) => {
        commitMerge(f)(paths);
        breakFreeze(paths);
        writeFileSync(flag, 'x');
      });
      rmSync(flag, { force: true });
      expect(code).toBe(1);
      expect(stderr).toContain('refreezing the main checkout failed');
      expect(freezeStatus({ cwd: f.mainPath, gitDir: f.paths.mainGitDir })).toBe('partial');
      rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
      thawCheckout({ cwd: f.mainPath, gitDir: f.paths.mainGitDir });
    });
  }
);

describe('R2: the watcher and a landed marker recorded during its Git read', () => {
  it.fails(
    'does not release a lease that records a landed commit when the marker arrives after the guard',
    async () => {
      const f = makeFixture();
      const base = Date.now();
      mkdirSync(f.paths.lockDir);
      const ownerFile = join(f.paths.lockDir, 'owner.json');
      // The lease has been observed with an orphan AUTO_MERGE before (so the watcher is "observing"), and records no landing yet.
      writeFileSync(
        ownerFile,
        JSON.stringify({
          version: 1,
          leaseId: LEASE,
          mode: 'landing',
          occupiedSince: iso(base - 60 * MIN),
          ownerSince: iso(base - 60 * MIN),
          startedAt: iso(base - 60 * MIN),
          heartbeatAt: iso(base - 10_000),
          ownerHeartbeatAt: iso(base - 5 * MIN),
          step: 'committing reviewed landing',
          mainSha: f.mainSha,
          incomingSha: f.incomingSha,
          treeSha: f.treeSha,
          originalMainPath: f.mainPath,
          autoMergeSignature: f.mainSha + ':' + f.treeSha,
          autoMergeObservedSince: iso(base - 20 * MIN),
          autoMergeLastObservedAt: iso(base - 10_000),
          owner: {
            branch: 'feature-lane',
            chatId: CHAT,
            pid: process.pid,
            pidStartToken: 'recorded-token',
            runtimeScopeToken: processRuntimeScopeToken(),
            childPid: null,
            childStartToken: null,
            host: hostname(),
            platform: process.platform,
            script: 'scripts/main-landing.mjs',
            scriptPath: null,
          },
        }) + '\n'
      );
      const landedSha = 'd'.repeat(40);
      // What the landing records when only the refreeze failed (recordLandedLease, ordinary), written while the watcher reads Git.
      const recordLanding = () => {
        const lease = JSON.parse(readFileSync(ownerFile, 'utf8'));
        writeFileSync(
          ownerFile,
          JSON.stringify({
            ...lease,
            blockedRecoveryLandedSha: landedSha,
            landedByOrdinaryLanding: true,
            step: 'LANDED as ' + landedSha + '; landing could not finish, do not repeat it',
          }) + '\n'
        );
      };
      // The checkout is clean after a landed commit, and no orphan AUTO_MERGE marker is left.
      const cleanState = () => {
        recordLanding();
        return {
          branch: 'main',
          operations: [],
          dirty: false,
          statusEntries: [],
          statusEntryCount: 0,
          statusSummary: summarizeFullStatus([]),
          unmerged: [],
        };
      };
      let polls = 0;
      await watch(f.paths, LEASE, {
        sleep: async () => {
          if (++polls > 1) throw new Error('stop watcher fixture');
        },
        now: () => base,
        notifyIfDueImpl: () => {},
        mainGitStateImpl: cleanState,
      }).then(
        () => {},
        (error) => {
          if (error.message !== 'stop watcher fixture') throw error;
        }
      );
      // Wanted: the lease that now says LANDED is still there. Today: the "AUTO_MERGE cleared" branch released it.
      expect(existsSync(f.paths.lockDir)).toBe(true);
      expect(JSON.parse(readFileSync(ownerFile, 'utf8')).blockedRecoveryLandedSha).toBe(landedSha);
    }
  );
});
