/**
 * PEWORK-268: the publication guard exercised through the REAL `publishMain` entrypoint, against REAL
 * disposable git repositories. Every bare remote counts the pushes it receives (a pre-receive hook), so
 * "zero pushes" and "one publication batch" are observed at the remote, not inferred from mocks. The CI
 * status reader is the only injected part (no network in tests).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyDelivery, createPublicationGuard, exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { publishMain } from '../publish-main.mjs';

vi.setConfig({ testTimeout: 30_000 });

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();

let root;
let work;
let counters;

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
  writeFileSync(hook, `#!/bin/sh\n[ -e "${counters}/reject-${name}" ] && exit 1\necho push >> "${counters}/${name}"\n`);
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

/** @returns the guard plus how many times CI was read, with scripted snapshots. */
function guardWith(snapshots, { slow = 0, timeoutMs = 20_000 } = {}) {
  const state = { reads: 0 };
  const guard = createPublicationGuard({
    gitCommonDir: path.join(work, '.git'),
    env: { PH_CI_GUARD_TIMEOUT_MS: String(timeoutMs), PH_CI_GUARD_POLL_MS: '5', PH_CI_GUARD_QUIET_MS: '5' },
    read: () => async () => {
      const item = snapshots[Math.min(state.reads, snapshots.length - 1)];
      state.reads += 1;
      if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
      if (item instanceof Error) throw item;
      return item;
    },
  });
  return { guard, state };
}

const IDLE = { registered: true, active: [] };
// The gate and its proof are the subject of publication-batch.test.mjs; this suite is about the lease and CI.
const gate = async () => ({ status: 0 });
const BUSY = { registered: true, active: [{ id: 9, status: 'in_progress' }] };
const UNREGISTERED = { registered: false, active: [] };

let base;
let candidate;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pub-guard-'));
  counters = path.join(root, 'counters');
  mkdirSync(counters);
  work = path.join(root, 'work');
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  // The pinned publisher requires a source pre-push hook. This disposable
  // fixture supplies one so publication tests exercise the forwarding path.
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

describe('classifyDelivery / exitCodeFor', () => {
  it('names the delivery state from facts only', () => {
    expect(classifyDelivery({ originContains: true, mirrorContains: true })).toBe(OUTCOME.ALREADY_DELIVERED);
    expect(classifyDelivery({ originContains: true, mirrorContains: false })).toBe(OUTCOME.MIRROR_PENDING);
    expect(classifyDelivery({ originContains: false, mirrorContains: true })).toBe(OUTCOME.RECONCILE);
    expect(classifyDelivery({ originContains: false, mirrorContains: false })).toBeNull();
  });

  it('exit codes: delivered 0, BUSY/DEFERRED 75 (never a retry loop), the rest 1', () => {
    expect(exitCodeFor(OUTCOME.PUBLISHED)).toBe(0);
    expect(exitCodeFor(OUTCOME.ALREADY_DELIVERED)).toBe(0);
    expect(exitCodeFor(OUTCOME.BUSY)).toBe(75);
    expect(exitCodeFor(OUTCOME.DEFERRED)).toBe(75);
    expect(exitCodeFor(OUTCOME.RECONCILE)).toBe(1);
  });
});

describe('publishMain through real git remotes', () => {
  it('publishes one batch: exactly one push to origin and one to the mirror', async () => {
    const { guard, state } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, pushes: { origin: 1, mirror: 1 } });
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([1, 1]);
    expect([remoteMain('origin'), remoteMain('mirror')]).toEqual([candidate, candidate]);
    expect(state.reads).toBeGreaterThanOrEqual(2); // two quiet snapshots, never one
  });

  it('already delivered to both: zero pushes AND zero CI reads', async () => {
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'push', '-q', 'mirror', 'main');
    rmSync(path.join(counters, 'origin'), { force: true });
    rmSync(path.join(counters, 'mirror'), { force: true });
    const { guard, state } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.ALREADY_DELIVERED);
    expect([pushCount('origin'), pushCount('mirror'), state.reads]).toEqual([0, 0, 0]);
  });

  it('already delivered even when both remotes are ahead of the candidate', async () => {
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'push', '-q', 'mirror', 'main');
    const later = commit('later');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'push', '-q', 'mirror', 'main');
    rmSync(path.join(counters, 'origin'), { force: true });
    rmSync(path.join(counters, 'mirror'), { force: true });
    const { guard, state } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.ALREADY_DELIVERED);
    expect([pushCount('origin'), pushCount('mirror'), state.reads]).toEqual([0, 0, 0]);
    expect(remoteMain('origin')).toBe(later);
  });

  it('origin-only: no origin replay, only the mirror leg is pushed', async () => {
    git(work, 'push', '-q', 'origin', 'main');
    rmSync(path.join(counters, 'origin'), { force: true });
    const { guard } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, delivery: OUTCOME.MIRROR_PENDING });
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([0, 1]);
    expect(remoteMain('mirror')).toBe(candidate);
  });

  it.each([
    ['CI is running', [BUSY]],
    ['the prior mirror main has no registered CI run', [UNREGISTERED]],
    ['the CI status cannot be read (fail closed)', [new Error('HTTP 403 rate limit')]],
    ['the CI status is malformed', [{}]],
  ])('%s: DEFERRED with zero pushes, and the wait never turns into permission', async (_name, snapshots) => {
    const { guard } = guardWith(snapshots, { timeoutMs: 300 });
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.DEFERRED);
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([0, 0]);
    expect([remoteMain('origin'), remoteMain('mirror')]).toEqual([base, base]);
  });

  it('CI that becomes idle during the wait releases the publication (a bounded wait, not a refusal)', async () => {
    const { guard } = guardWith([BUSY, BUSY, IDLE, IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([1, 1]);
  });

  it('two concurrent requests for the same candidate: one publication batch, the other is BUSY with zero work', async () => {
    const { guard, state } = guardWith([IDLE], { slow: 40 });
    const [a, b] = await Promise.all([
      publishMain(candidate, { cwd: work, dependencies: { guard, gate } }),
      publishMain(candidate, { cwd: work, dependencies: { guard, gate } }),
    ]);
    const outcomes = [a.outcome, b.outcome].sort();
    expect(outcomes).toEqual([OUTCOME.BUSY, OUTCOME.PUBLISHED]);
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([1, 1]);
    // Only the lease holder read CI: a duplicate never starts a validation.
    expect(state.reads).toBe(2);
    // The lease is released: the next request sees the delivery and does nothing.
    const again = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(again.outcome).toBe(OUTCOME.ALREADY_DELIVERED);
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([1, 1]);
  });

  it('a duplicate for a DIFFERENT candidate is also BUSY: one writer at a time', async () => {
    const other = commit('other');
    const { guard } = guardWith([IDLE], { slow: 40 });
    const [a, b] = await Promise.all([
      publishMain(candidate, { cwd: work, dependencies: { guard, gate } }),
      publishMain(other, { cwd: work, dependencies: { guard, gate } }),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual([OUTCOME.BUSY, OUTCOME.PUBLISHED]);
    expect(pushCount('origin')).toBe(1);
  });

  it('origin advances during the CI wait: fresh preflight, never a stale push', async () => {
    const moved = { done: false };
    const guard = createPublicationGuard({
      gitCommonDir: path.join(work, '.git'),
      env: { PH_CI_GUARD_TIMEOUT_MS: '20000', PH_CI_GUARD_POLL_MS: '5', PH_CI_GUARD_QUIET_MS: '5' },
      read: () => async () => {
        if (!moved.done) {
          moved.done = true;
          // A different writer lands a commit on origin while we wait.
          git(work, 'checkout', '-q', '-b', 'side', base);
          commit('someone else');
          git(work, 'push', '-q', 'origin', 'side:main');
          git(work, 'checkout', '-q', 'main');
        }
        return IDLE;
      },
    });
    // The re-preflight sees an origin that is no longer an ancestor of the candidate: refused, no push of ours.
    await expect(publishMain(candidate, { cwd: work, dependencies: { guard, gate } })).rejects.toThrow(
      /not an ancestor/
    );
    expect(pushCount('mirror')).toBe(0);
    expect(pushCount('origin')).toBe(1); // only the other writer's push
  });

  it('a rebased or unrelated candidate is never reported as delivered', async () => {
    git(work, 'checkout', '-q', '--orphan', 'unrelated');
    const stray = commit('unrelated root');
    git(work, 'checkout', '-q', 'main');
    const { guard, state } = guardWith([IDLE]);
    await expect(publishMain(stray, { cwd: work, dependencies: { guard, gate } })).rejects.toThrow(/not an ancestor/);
    expect([pushCount('origin'), pushCount('mirror'), state.reads]).toEqual([0, 0, 0]);
  });
  it('a mirror leg that fails after origin published is MIRROR-PENDING (75), and the rerun pushes only the mirror', async () => {
    writeFileSync(path.join(counters, 'reject-mirror'), '');
    const { guard } = guardWith([IDLE]);
    const first = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(first).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, pushes: { origin: 1, mirror: 1 } });
    expect(exitCodeFor(first.outcome)).toBe(75);
    expect([remoteMain('origin'), remoteMain('mirror')]).toEqual([candidate, base]);
    rmSync(path.join(counters, 'reject-mirror'));
    const second = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(second).toMatchObject({ outcome: OUTCOME.PUBLISHED, delivery: OUTCOME.MIRROR_PENDING });
    expect([pushCount('origin'), pushCount('mirror')]).toEqual([1, 1]);
    expect(remoteMain('mirror')).toBe(candidate);
  });

  it('a mirror that already has the candidate while origin does not is RECONCILE, with zero pushes and zero CI reads', async () => {
    git(work, 'push', '-q', 'mirror', 'main');
    git(work, 'push', '-q', '--force', 'origin', `${base}:main`);
    rmSync(path.join(counters, 'mirror'), { force: true });
    rmSync(path.join(counters, 'origin'), { force: true });
    const { guard, state } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.RECONCILE);
    expect([pushCount('origin'), pushCount('mirror'), state.reads]).toEqual([0, 0, 0]);
  });

  it('a publisher killed while holding the lease does not block the next request (dead pid is stale at once)', async () => {
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    });
    writeFileSync(
      path.join(work, '.git', 'ph-publication.lock'),
      JSON.stringify({ pid: Number(dead), at: Date.now(), token: 'killed', candidate })
    );
    const { guard } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
  });

  it('control: a lease held by a live process is never displaced, however old', async () => {
    writeFileSync(
      path.join(work, '.git', 'ph-publication.lock'),
      JSON.stringify({ pid: process.pid, at: 0, token: 'live', candidate })
    );
    const { guard, state } = guardWith([IDLE]);
    const result = await publishMain(candidate, { cwd: work, dependencies: { guard, gate } });
    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect([pushCount('origin'), pushCount('mirror'), state.reads]).toEqual([0, 0, 0]);
  });
});
