/**
 * PROPOSED (independent review of PEWORK-953). Goes to scripts/__tests__/publication-guard.until-delivered-rows.review.test.mjs.
 * Passes at HEAD 77b23dff8. Real disposable bare repositories and the real lease of a temporary clone, for the three rows of the
 * `--until-delivered` table that the shipped real-remote tests do not drive: the landing commit on the mirror only (RECONCILE, 1),
 * an origin whose tip cannot be read (DEFERRED, 75, the lease never taken), and the known gap of the card (a candidate that went
 * stale while waiting is refused with origin-not-ancestor before any gate: exit 1, the lease released, nothing pushed).
 * Needs the sandbox runner (private HOME, TMPDIR and lock roots) like publication-guard.test.mjs; it takes only the lease inside its own temporary clone.
 * Registration: test-write-boundaries REVIEWED entry (same boundaries as publication-guard.test.mjs, one more rename):
 *   'publication-guard.until-delivered-rows.review.test.mjs': { scope: 'Disposable bare origin and mirror repositories, a work clone and push counters live under one unique OS temporary directory removed after each test; git runs with the global and system config disabled, the CI reader is injected, the lease file is written inside that clone, and no real remote or network is reachable.', patterns: 'filesystem-write:chmodSync=1 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:renameSync=1 filesystem-write:rmSync=4 filesystem-write:writeFileSync=3 subprocess:execFileSync=1' } (verified: test-write-boundaries and suite-budgets pass with it)
 * suite-budgets: it sets testTimeout/hookTimeout like its sibling, so add the file name to BUDGETED in suite-budgets.test.mjs.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPublicationGuard, DELIVERY_WAIT, exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { publishMain as publishMainOnHostDisk } from '../publish-main.mjs';

const publishMain = (sha, options = {}) =>
  publishMainOnHostDisk(sha, { ...options, dependencies: { tmpSpace: () => ({ ok: true }), ...options.dependencies } });

vi.setConfig({ testTimeout: 30_000 });
vi.setConfig({ hookTimeout: 120_000 });

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();

let root;
let work;
let counters;
let base;
let candidate;

function commit(message) {
  writeFileSync(path.join(work, 'f.txt'), `${message}\n`, { flag: 'a' });
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD');
}

function bare(name) {
  const dir = path.join(root, `${name}.git`);
  mkdirSync(dir);
  git(dir, 'init', '-q', '--bare', '-b', 'main');
  const hook = path.join(dir, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\necho push >> "${counters}/${name}"\n`);
  chmodSync(hook, 0o755);
  return dir;
}

const pushCount = (name) => {
  try {
    return readFileSync(path.join(counters, name), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
};
const remoteMain = (name) => git(path.join(root, `${name}.git`), 'rev-parse', 'refs/heads/main');

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pub-rows-'));
  counters = path.join(root, 'counters');
  mkdirSync(counters);
  work = path.join(root, 'work');
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  bare('origin');
  bare('mirror');
  git(work, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  git(work, 'remote', 'add', 'mirror', path.join(root, 'mirror.git'));
  base = commit('base');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'push', '-q', 'mirror', 'main');
  candidate = commit('candidate');
  rmSync(path.join(counters, 'origin'), { force: true });
  rmSync(path.join(counters, 'mirror'), { force: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const POLL = DELIVERY_WAIT.pollMs;
const IDLE = { registered: true, active: [] };

/** A guard with scripted CI snapshots whose lease calls are counted; the lease itself is the real one of this clone. */
function countingGuard() {
  const real = createPublicationGuard({
    gitCommonDir: path.join(work, '.git'),
    env: { PH_CI_GUARD_TIMEOUT_MS: '20000', PH_CI_GUARD_POLL_MS: '5', PH_CI_GUARD_QUIET_MS: '5' },
    read: () => async () => IDLE,
  });
  const seen = { leaseCalls: 0, releases: 0 };
  return {
    seen,
    guard: {
      ...real,
      lease: async (sha) => {
        seen.leaseCalls += 1;
        const held = await real.lease(sha);
        return held.ok ? { ...held, release: async () => (seen.releases++, held.release()) } : held;
      },
    },
  };
}

function clock(onSleep = async () => {}) {
  const time = { t: 0 };
  const sleeps = [];
  return {
    sleeps,
    now: () => time.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.length > 300) throw new Error('unbounded wait');
      time.t += ms;
      await onSleep(sleeps.length);
    },
  };
}

const countedGate = () => {
  const calls = [];
  return { calls, gate: async (sha) => (calls.push(sha), { status: 0 }) };
};

describe('rows of the --until-delivered table through real remotes', () => {
  it('the landing commit on the mirror only is RECONCILE (exit 1) at once, even while another request holds the lease: nothing waited for, nothing pushed', async () => {
    git(work, 'push', '-q', 'mirror', `${candidate}:main`);
    rmSync(path.join(counters, 'mirror'), { force: true });
    const other = createPublicationGuard({ gitCommonDir: path.join(work, '.git') });
    const held = await other.lease(candidate);
    expect(held.ok).toBe(true);
    const { guard, seen } = countingGuard();
    const counted = countedGate();
    const time = clock();

    const result = await publishMain(candidate, {
      cwd: work,
      untilDelivered: { sha: candidate, waitSec: 600 },
      dependencies: { guard, gate: counted.gate, ...time },
    });
    await held.release();

    expect(result).toMatchObject({ outcome: OUTCOME.RECONCILE, pushes: { origin: 0, mirror: 0 } });
    expect(exitCodeFor(result.outcome)).toBe(1);
    expect(time.sleeps).toEqual([]);
    expect(seen.leaseCalls).toBe(0);
    expect(counted.calls).toEqual([]);
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([0, 0]);
    expect([remoteMain('origin'), remoteMain('mirror')]).toEqual([base, candidate]);
  });

  it('an origin whose tip cannot be read for the whole budget is DEFERRED (75): every round is blocked, the lease is never taken, nothing is pushed', async () => {
    renameSync(path.join(root, 'origin.git'), path.join(root, 'origin.gone'));
    const { guard, seen } = countingGuard();
    const counted = countedGate();
    const time = clock();

    const result = await publishMain(candidate, {
      cwd: work,
      untilDelivered: { sha: candidate, waitSec: 120 },
      dependencies: { guard, gate: counted.gate, ...time },
    });

    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
    expect(exitCodeFor(result.outcome)).toBe(75);
    expect(result.reason).toContain('could not be established');
    expect(time.sleeps).toEqual([POLL, POLL]);
    expect(seen.leaseCalls).toBe(0);
    expect(counted.calls).toEqual([]);
    expect(pushCount('mirror')).toBe(0);
    expect(remoteMain('mirror')).toBe(base);
  });

  it('KNOWN GAP (the card says so): a candidate that went stale while waiting is refused with origin-not-ancestor before any gate, exit 1, lease released, nothing pushed', async () => {
    const other = createPublicationGuard({ gitCommonDir: path.join(work, '.git') });
    const held = await other.lease(candidate);
    const { guard, seen } = countingGuard();
    const counted = countedGate();
    const time = clock(async (n) => {
      if (n === 1) {
        // The holder publishes an unrelated commit (not our candidate, not our landing commit) and goes away.
        git(work, 'checkout', '-q', '-b', 'unrelated', base);
        const unrelated = commit('unrelated');
        git(work, 'push', '-q', 'origin', `${unrelated}:main`);
        git(work, 'push', '-q', 'mirror', `${unrelated}:main`);
        git(work, 'checkout', '-q', 'main');
        await held.release();
      }
    });

    await expect(
      publishMain(candidate, {
        cwd: work,
        untilDelivered: { sha: candidate, waitSec: 600 },
        dependencies: { guard, gate: counted.gate, ...time },
      })
    ).rejects.toThrow(/origin\/main is not an ancestor of the reviewed commit/);

    expect(time.sleeps).toEqual([POLL]);
    expect(counted.calls).toEqual([]);
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([1, 1]); // only the holder's own two pushes
    expect(seen.leaseCalls).toBe(2);
    expect(seen.releases).toBe(1);
    const again = await createPublicationGuard({ gitCommonDir: path.join(work, '.git') }).lease(candidate);
    expect(again.ok).toBe(true);
    await again.release();
  });
});
