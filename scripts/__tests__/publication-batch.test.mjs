/**
 * PEWORK-410 acceptance: one full gate for the pair of pushes that publish `main`.
 *
 * Disposable repositories only: a work repository publishing from a linked worktree, two local bare remotes, the
 * tracked `.husky/pre-push` with the scripts it calls, and a `gate:push` that only counts its own starts. The CI
 * guard's reader is the one stand-in; its lease is real, and the hook checks it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { thawCheckout } from '../lib/landing/converge.mjs';
import { BATCH_FILE, BATCH_MAX_AGE_MS } from '../lib/publication-batch.mjs';
import { pinnedGit } from '../lib/pinned-git-transport.mjs';
import { createPublicationGuard, OUTCOME } from '../lib/publication-guard.mjs';
import { publishMain as publishMainOnHostDisk } from '../publish-main.mjs';
import { runCli as checkPushCli } from '../publication-push-check.mjs';
import { main as mirrorSync } from '../mirror-ff.mjs';

describe('publication hook transport', () => {
  it('pins the origin readback and fails closed on a transport error', () => {
    const readback = ['ls-remote', '--exit-code', '--', 'ssh://fixture/origin', 'refs/heads/main'];
    const networkGit = vi.fn(() => 'abc\trefs/heads/main');
    const check = ({ gitResult }) => {
      expect(gitResult(readback)).toMatchObject({ status: 0, stdout: 'abc\trefs/heads/main' });
      networkGit.mockImplementationOnce(() => {
        throw Object.assign(new Error('unavailable'), { gitStatus: 128 });
      });
      expect(gitResult(readback).status).toBe(128);
      return { kind: 'refuse', reason: 'unavailable' };
    };
    expect(checkPushCli([], { input: '', check, networkGit, write: () => {} })).toBe(1);
    expect(networkGit).toHaveBeenCalledTimes(2);
    expect(networkGit.mock.calls[0][0]).toEqual(readback);
  });
});

// Real git, npm and hook children: the cost is spawn count, not computation.
vi.setConfig({ testTimeout: 60_000 });

// The temp-space preflight reads the free space of the host's disk, which this suite is not about: every publication
// here gets a healthy answer by default, so the suite passes on a nearly full disk. A test that is about the
// preflight passes its own `tmpSpace` in `dependencies`, which wins.
const publishMain = (sha, options = {}) =>
  publishMainOnHostDisk(sha, { ...options, dependencies: { tmpSpace: () => ({ ok: true }), ...options.dependencies } });

const REPOSITORY = path.resolve(import.meta.dirname, '../..');
const roots = [];
const recoveryMains = [];
afterEach(() => {
  for (const cwd of recoveryMains.splice(0)) thawCheckout({ cwd, gitDir: path.join(cwd, '.git') });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Counts its starts; `gate-fails` makes it fail, `during-gate` is a shell line run while it is "running". */
const SENTINEL = `const fs = require('node:fs');
const path = require('node:path');
const state = process.env.PH_TEST_STATE;
fs.appendFileSync(path.join(state, 'gate-starts'), 'x');
const during = path.join(state, 'during-gate');
if (fs.existsSync(during)) require('node:child_process').execSync(fs.readFileSync(during, 'utf8'));
if (fs.existsSync(path.join(state, 'slow-gate'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
process.exit(fs.existsSync(path.join(state, 'gate-fails')) ? 1 : 0);
`;

// Copy the actual entrypoints and their relative module imports into each disposable repository.
// The hook invokes these scripts directly. Unrelated application scripts need not become Git objects.
function copyPublicationScripts(work, recovery) {
  const seen = new Set();
  function copyModule(relative) {
    const source = path.resolve(REPOSITORY, relative);
    if (seen.has(source)) return;
    seen.add(source);
    const target = path.join(work, path.relative(REPOSITORY, source));
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(source, target);
    const contents = readFileSync(source, 'utf8');
    const imports = /\b(?:from\s*|import\s*(?:\(\s*)?)['"]([.][^'"]+)['"]/g;
    for (const match of contents.matchAll(imports)) {
      copyModule(path.relative(REPOSITORY, path.resolve(path.dirname(source), match[1])));
    }
  }
  for (const entry of [
    'scripts/publish-main.mjs',
    'scripts/stale-branch-files.mjs',
    'scripts/publication-push-check.mjs',
    'scripts/assert-worktree.mjs',
    'scripts/push-gate-stamp.mjs',
  ])
    copyModule(entry);
  if (recovery) {
    for (const entry of ['scripts/install-git-hooks.js', 'scripts/task-start.mjs', 'scripts/lib/ph-lock/keeper.pl'])
      copyModule(entry);
  }
}

function createFixture({ recovery = false } = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ph-publish-pair-')));
  roots.push(root);
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  const hooks = path.join(root, 'hooks');
  for (const dir of [state, home, hooks]) mkdirSync(dir);
  writeFileSync(path.join(home, 'gitconfig'), '[user]\n\tname = F\n\temail = f@example.invalid\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|PH_|CI$|GITHUB_)/.test(key)));
  Object.assign(env, {
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    PH_TEST_STATE: state,
    // The sentinel stands in for the whole gate, so an ordinary branch push in these fixtures runs it too.
    PH_PUSH_GATE_FORCE: '1',
  });
  if (recovery) env.PH_LOCK_DIR = path.join(root, 'locks');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

  const origin = path.join(root, 'origin.git');
  const mirror = path.join(root, 'mirror.git');
  const work = path.join(root, 'work');
  for (const bare of [origin, mirror]) git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'init', '-q', '-b', 'main', work);
  copyPublicationScripts(work, recovery);
  if (recovery) writeFileSync(path.join(work, '.gitignore'), '.kilo\n');
  mkdirSync(path.join(work, '.husky'));
  cpSync(path.join(REPOSITORY, '.husky/pre-push'), path.join(work, '.husky/pre-push'));
  writeFileSync(path.join(work, 'gate-sentinel.cjs'), SENTINEL);
  writeFileSync(
    path.join(work, 'package.json'),
    JSON.stringify({ private: true, scripts: { 'gate:push': 'node gate-sentinel.cjs' } })
  );
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'remote', 'add', 'mirror', mirror);
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'push', '-q', 'mirror', 'main');

  // From here every push of the work repository goes through the tracked hook, as the dispatcher runs it.
  writeFileSync(
    path.join(hooks, 'pre-push'),
    '#!/bin/sh\nexec sh -e "$(git rev-parse --show-toplevel)/.husky/pre-push" "$@"\n'
  );
  chmodSync(path.join(hooks, 'pre-push'), 0o755);
  git(work, 'config', 'core.hooksPath', hooks);
  // Each remote counts the updates of its main.
  for (const [name, bare] of [
    ['origin', origin],
    ['mirror', mirror],
  ]) {
    const hook = path.join(bare, 'hooks', 'post-receive');
    writeFileSync(hook, `#!/bin/sh\nprintf x >> "${path.join(state, `${name}-updates`)}"\n`);
    chmodSync(hook, 0o755);
  }

  writeFileSync(path.join(work, 'change.txt'), 'reviewed\n');
  git(work, 'add', 'change.txt');
  git(work, 'commit', '-q', '-m', 'reviewed candidate');
  const candidate = git(work, 'rev-parse', 'HEAD');
  const worktree = path.join(root, 'publish');
  git(work, 'worktree', 'add', '-q', '--detach', worktree, candidate);

  const commonDir = path.join(work, '.git');
  const count = (name) => {
    const file = path.join(state, name);
    return existsSync(file) ? readFileSync(file, 'utf8').length : 0;
  };
  const guard = createPublicationGuard({
    gitCommonDir: commonDir,
    env: { PH_CI_GUARD_TIMEOUT_MS: '5000', PH_CI_GUARD_POLL_MS: '5', PH_CI_GUARD_QUIET_MS: '5' },
    read: () => async () => ({ registered: true, active: [] }),
  });
  const fixture = {
    root,
    state,
    env,
    work,
    worktree,
    origin,
    mirror,
    base,
    candidate,
    commonDir,
    guard,
    git,
    tips: () => [origin, mirror].map((bare) => git(root, '--git-dir', bare, 'rev-parse', 'main')),
    gateStarts: () => count('gate-starts'),
    updates: () => [count('origin-updates'), count('mirror-updates')],
    flag: (name, content = '') => writeFileSync(path.join(state, name), content),
    unflag: (name) => rmSync(path.join(state, name), { force: true }),
    publish: (sha = candidate) => publishMain(sha, { cwd: worktree, env, dependencies: { guard } }),
    push: (...args) => spawnSync('git', ['push', ...args], { cwd: worktree, env, encoding: 'utf8' }),
    serverHook: (bare, name, body) => {
      const file = path.join(bare, 'hooks', name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
      return () => rmSync(file, { force: true });
    },
    /** A commit on top of `parent` that never touches the publishing worktree. */
    sibling: (parent, message) => git(work, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m', message),
  };
  return fixture;
}

function prepareRecoverySnapshot(f, expectedTree = f.git(f.work, 'rev-parse', `${f.candidate}^{tree}`)) {
  const branch = 'reviewed-snapshot';
  // Model an available reviewed feature ref without updating either main.
  f.git(f.root, '--git-dir', f.origin, 'fetch', '-q', f.work, `refs/heads/main:refs/heads/${branch}`);

  const recovery = path.join(f.root, 'recovery');
  f.git(f.root, 'clone', '-q', '--no-local', '--single-branch', '--branch', 'main', f.origin, recovery);
  f.git(recovery, 'remote', 'add', 'mirror', f.mirror);
  f.git(recovery, 'fetch', '-q', 'origin', `refs/heads/${branch}:refs/heads/${branch}`);
  const commonDir = path.join(recovery, '.git');
  expect(f.git(recovery, 'rev-parse', 'HEAD')).toBe(f.base);
  expect(f.git(recovery, 'rev-parse', `${branch}^{commit}`)).toBe(f.candidate);
  if (f.git(recovery, 'rev-parse', `${branch}^{tree}`) !== expectedTree) {
    throw new Error('Imported review tree does not match the expected recovery tree');
  }
  expect(existsSync(path.join(commonDir, 'objects', 'info', 'alternates'))).toBe(false);

  const runNode = (...args) =>
    execFileSync(process.execPath, args, {
      cwd: recovery,
      env: f.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  runNode('scripts/install-git-hooks.js');
  recoveryMains.push(recovery);
  const receipt = JSON.parse(
    runNode(
      'scripts/task-start.mjs',
      'recovered-snapshot',
      '--base',
      f.candidate,
      '--host',
      'codex',
      '--chat',
      '01a21228-64ff-7793-bf7b-8c317cc72601',
      '--deps',
      'none',
      '--json'
    )
  );
  expect(receipt).toMatchObject({ ok: true, baseSha: f.candidate, host: 'codex', created: true });
  const snapshot = receipt.worktreePath;
  expect(f.git(snapshot, 'rev-parse', 'HEAD')).toBe(f.candidate);
  expect(f.git(snapshot, 'rev-parse', 'HEAD^{tree}')).toBe(expectedTree);
  expect(f.git(snapshot, 'status', '--porcelain')).toBe('');
  expect(f.git(snapshot, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(commonDir);
  expect(f.git(recovery, 'rev-parse', 'HEAD')).toBe(f.base);

  const guard = createPublicationGuard({
    gitCommonDir: commonDir,
    env: { PH_CI_GUARD_TIMEOUT_MS: '5000', PH_CI_GUARD_POLL_MS: '5', PH_CI_GUARD_QUIET_MS: '5' },
    read: () => async () => ({ registered: true, active: [] }),
  });
  return () => publishMain(f.candidate, { cwd: snapshot, env: f.env, dependencies: { guard } });
}

function dirtyCheckoutSnapshot(f) {
  return {
    refs: f.git(f.work, 'show-ref'),
    head: f.git(f.work, 'rev-parse', 'HEAD'),
    status: f.git(f.work, '--no-optional-locks', 'status', '--porcelain=v1'),
    index: readFileSync(path.join(f.commonDir, 'index')),
    files: ['change.txt', 'untracked.txt'].map((name) => readFileSync(path.join(f.work, name))),
  };
}

describe.skipIf(process.platform === 'win32')('publication from an independent recovery checkout (PEWORK-1585)', () => {
  it('publishes the pinned snapshot through one gate and leaves the old checkout untouched', async () => {
    const f = createFixture({ recovery: true });
    const publish = prepareRecoverySnapshot(f);
    writeFileSync(path.join(f.work, 'change.txt'), 'staged change');
    f.git(f.work, 'add', 'change.txt');
    writeFileSync(path.join(f.work, 'change.txt'), 'worktree change');
    writeFileSync(path.join(f.work, 'untracked.txt'), 'untracked change');
    const before = dirtyCheckoutSnapshot(f);
    expect(before.status).toBe('MM change.txt\n?? untracked.txt');
    expect(f.tips()).toEqual([f.base, f.base]);

    await expect(publish()).resolves.toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      gateRuns: 1,
      pushes: { origin: 1, mirror: 1 },
    });

    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
    expect(dirtyCheckoutSnapshot(f)).toEqual(before);
  });

  it('refuses a mismatched review tree before installing hooks or provisioning a task', () => {
    const f = createFixture({ recovery: true });
    const wrongTree = f.git(f.work, 'rev-parse', `${f.base}^{tree}`);

    expect(() => prepareRecoverySnapshot(f, wrongTree)).toThrow('does not match the expected recovery tree');

    expect(existsSync(path.join(f.root, 'recovery', '.git', 'hooks-gate'))).toBe(false);
    expect(existsSync(path.join(f.root, 'recovery', '.kilo'))).toBe(false);
    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 0, 0]);
    expect(f.tips()).toEqual([f.base, f.base]);
  });

  it('refuses a divergent origin with no gate and no update to either main', async () => {
    const f = createFixture({ recovery: true });
    const publish = prepareRecoverySnapshot(f);
    const divergent = f.sibling(f.base, 'unrelated canonical advance');
    f.git(f.root, '--git-dir', f.origin, 'fetch', '-q', f.work, divergent);
    f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', divergent, f.base);

    await expect(publish()).rejects.toThrow(/fast.forward|ancestor|contain/i);

    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 0, 0]);
    expect(f.tips()).toEqual([divergent, f.base]);
  });
});

describe.skipIf(process.platform === 'win32')('one gate for the origin and mirror pair (PEWORK-410)', () => {
  it('happy path: one gate start, one update per remote, both confirmed', async () => {
    const f = createFixture();

    const result = await f.publish();

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1, pushes: { origin: 1, mirror: 1 } });
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
  });

  it('a failing gate changes nothing', async () => {
    const f = createFixture();
    f.flag('gate-fails');

    await expect(f.publish()).rejects.toThrow(/push gate failed/);

    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 0, 0]);
    expect(f.tips()).toEqual([f.base, f.base]);
  });

  it('a concurrent request of the same clone is BUSY and starts no second gate', async () => {
    const f = createFixture();
    f.flag('slow-gate');

    const results = await Promise.all([f.publish(), f.publish()]);

    expect(results.map((result) => result.outcome).sort()).toEqual([OUTCOME.BUSY, OUTCOME.PUBLISHED].sort());
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
  });

  it('a direct push to main of one remote is refused before any gate, by name, by URL or with a made-up batch', () => {
    const f = createFixture();

    for (const [args, extra] of [
      [['origin', 'HEAD:refs/heads/main'], {}],
      [['mirror', 'HEAD:refs/heads/main'], {}],
      [[f.mirror, 'HEAD:refs/heads/main'], {}],
      [['origin', 'HEAD:refs/heads/main'], { PH_PUBLICATION_BATCH: 'made-up' }],
    ]) {
      const result = spawnSync('git', ['push', ...args], {
        cwd: f.worktree,
        env: { ...f.env, ...extra },
        encoding: 'utf8',
      });
      expect(result.status, args.join(' ')).not.toBe(0);
      expect(result.stderr, args.join(' ')).toContain('REFUSED');
    }

    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 0, 0]);
    expect(f.tips()).toEqual([f.base, f.base]);
  });

  it('control: a branch push and the main of some other remote go on to the ordinary gate', () => {
    const f = createFixture();
    const other = path.join(f.root, 'other.git');
    f.git(f.root, 'init', '-q', '--bare', '-b', 'main', other);

    expect(f.push('origin', 'HEAD:refs/heads/topic').status).toBe(0);
    expect(f.push(other, 'HEAD:refs/heads/main').status).toBe(0);
    expect(f.gateStarts()).toBe(2);
  });

  it('a refused mirror leg is PARTIAL, and a restart sends only that leg with the gate count still one', async () => {
    const f = createFixture();
    const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');

    const first = await f.publish();
    expect(first).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, disposition: 'PARTIAL', gateRuns: 1 });
    expect(f.tips()).toEqual([f.candidate, f.base]);

    allow();
    const second = await f.publish();

    expect(second).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 0, pushes: { origin: 0, mirror: 1 } });
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
  });

  it.each(['origin', 'mirror'])(
    'an accepted then reset %s push with a lost reply cannot be replayed',
    async (remote) => {
      const f = createFixture();
      const networkGit = (args, options = {}) => {
        const result = pinnedGit(args, { env: f.env, ...options });
        if (args[0] === 'push' && options.publicationRemote === remote) {
          f.git(f.root, '--git-dir', f[remote], 'update-ref', 'refs/heads/main', f.base, f.candidate);
          throw new Error('Connection reset after the server accepted the update');
        }
        return result;
      };
      const publish = (sha = f.candidate) =>
        publishMain(sha, {
          cwd: f.worktree,
          env: f.env,
          dependencies: { guard: f.guard, networkGit },
        });

      const first = await publish();
      expect(first).toMatchObject({
        outcome: remote === 'origin' ? OUTCOME.DEFERRED : OUTCOME.MIRROR_PENDING,
        disposition: 'UNKNOWN',
        pushes: { origin: 1, mirror: remote === 'mirror' ? 1 : 0 },
      });
      const proof = JSON.parse(readFileSync(path.join(f.commonDir, BATCH_FILE), 'utf8'));
      expect(proof.legs[remote].state).toBe('unknown');
      expect(await publish()).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        gateRuns: 0,
        pushes: { origin: 0, mirror: 0 },
      });
      expect(f.tips()).toEqual([remote === 'mirror' ? f.candidate : f.base, f.base]);
      expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, remote === 'mirror' ? 1 : 0]);
    }
  );

  it('a different candidate cannot overwrite unresolved proof', async () => {
    const f = createFixture();
    const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
    await f.publish();
    allow();
    f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);
    const other = f.sibling(f.base, 'other candidate');
    f.git(f.worktree, 'checkout', '-q', '--detach', other);

    expect(await f.publish(other)).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      gateRuns: 0,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(JSON.parse(readFileSync(path.join(f.commonDir, BATCH_FILE), 'utf8')).sha).toBe(f.candidate);
    f.git(f.worktree, 'checkout', '-q', '--detach', f.candidate);
    expect(await f.publish()).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      gateRuns: 0,
      pushes: { origin: 0, mirror: 0 },
    });
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
  });

  it('a completed publication can be followed by a new candidate', async () => {
    const f = createFixture();
    await f.publish();
    const other = f.sibling(f.candidate, 'next candidate');
    f.git(f.worktree, 'checkout', '-q', '--detach', other);
    expect(await f.publish(other)).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      gateRuns: 1,
      pushes: { origin: 1, mirror: 1 },
    });
    expect(f.tips()).toEqual([other, other]);
  });

  it('a copied proof cannot push while CI is waiting', async () => {
    const f = createFixture();
    const attempts = [];
    const guard = {
      ...f.guard,
      waitForCi: async () => {
        const file = path.join(f.commonDir, BATCH_FILE);
        const original = readFileSync(file, 'utf8');
        for (const [ciReady, state] of [
          [false, 'unknown'],
          [true, 'pending'],
        ]) {
          const proof = JSON.parse(original);
          proof.ciReady = ciReady;
          proof.legs.origin.state = state;
          writeFileSync(file, JSON.stringify(proof));
          attempts.push(
            spawnSync('git', ['push', 'origin', `${f.candidate}:refs/heads/main`], {
              cwd: f.worktree,
              env: { ...f.env, PH_PUBLICATION_BATCH: proof.id },
              encoding: 'utf8',
            })
          );
        }
        writeFileSync(file, original);
        return { outcome: OUTCOME.DEFERRED, reason: 'CI busy' };
      },
    };
    const result = await publishMain(f.candidate, { cwd: f.worktree, env: f.env, dependencies: { guard } });
    expect(result.outcome).toBe(OUTCOME.DEFERRED);
    for (const attempt of attempts) {
      expect(attempt.status).not.toBe(0);
      expect(attempt.stderr).toContain('not in flight');
    }
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 0, 0]);
  });

  it('mirror sync checks the push endpoint even when the fetch URL already has the target', async () => {
    const f = createFixture();
    const fetchMirror = path.join(f.root, 'fetch-mirror.git');
    f.git(f.root, 'clone', '-q', '--bare', f.mirror, fetchMirror);
    f.git(f.work, 'push', '-q', '--no-verify', 'origin', `${f.candidate}:refs/heads/main`);
    f.git(f.work, 'push', '-q', '--no-verify', fetchMirror, `${f.candidate}:refs/heads/main`);
    f.git(f.work, 'remote', 'set-url', 'mirror', fetchMirror);
    f.git(f.work, 'remote', 'set-url', '--push', 'mirror', f.mirror);
    const git = (args) => spawnSync('git', args, { cwd: f.worktree, env: f.env, encoding: 'utf8' });
    let published;
    const publish = async (sha, options) => {
      published = await publishMain(sha, {
        ...options,
        cwd: f.worktree,
        env: f.env,
        dependencies: { guard: f.guard },
      });
      return published;
    };

    expect(await mirrorSync([], git, { publish })).toBe(0);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
    expect(published).toMatchObject({ pushes: { origin: 0, mirror: 1 } });
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
  });

  it('mirror sync can follow an older target contained in a newer pinned origin', async () => {
    const f = createFixture();
    const newer = f.sibling(f.candidate, 'origin advanced');
    f.git(f.work, 'push', '-q', '--no-verify', 'origin', `${newer}:refs/heads/main`);
    const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
    const git = (args) => spawnSync('git', args, { cwd: f.worktree, env: f.env, encoding: 'utf8' });
    const publish = (sha, options) =>
      publishMain(sha, {
        ...options,
        cwd: f.worktree,
        env: f.env,
        dependencies: { guard: f.guard },
      });

    expect(await mirrorSync(['--sha', f.candidate], git, { publish })).toBe(75);
    allow();
    expect(await mirrorSync(['--sha', f.candidate], git, { publish })).toBe(0);
    expect(f.tips()).toEqual([newer, f.candidate]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    const noPublish = () => {
      throw new Error('verified no-op must not publish');
    };
    expect(await mirrorSync(['--sha', f.candidate], git, { publish: noPublish })).toBe(0);
  });

  it('mirror sync cannot push origin if it resets after the wrapper precheck', async () => {
    const f = createFixture();
    f.git(f.work, 'push', '-q', '--no-verify', 'origin', `${f.candidate}:refs/heads/main`);
    const git = (args) => spawnSync('git', args, { cwd: f.worktree, env: f.env, encoding: 'utf8' });
    const publish = (sha, options) => {
      f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);
      return publishMain(sha, { ...options, cwd: f.worktree, env: f.env, dependencies: { guard: f.guard } });
    };

    expect(await mirrorSync([], git, { publish })).toBe(1);
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 1, 0]);
  });

  it('the mirror hook refuses if origin resets after the publisher check', async () => {
    const f = createFixture();
    const networkGit = (args, options) => {
      if (args[0] === 'push' && options.publicationRemote === 'mirror') {
        f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);
      }
      return pinnedGit(args, { env: f.env, ...options });
    };
    const result = await publishMain(f.candidate, {
      cwd: f.worktree,
      env: f.env,
      dependencies: { guard: f.guard, networkGit },
    });
    expect(result).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, disposition: 'UNKNOWN' });
    expect(result.reason).toContain('origin/main could not be confirmed');
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
  });

  it('a delivered origin reset to its starting tip stops a resume without replaying either leg', async () => {
    const f = createFixture();
    const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
    expect(await f.publish()).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING });
    allow();
    f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);

    const stopped = await f.publish();

    expect(stopped).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'PARTIAL',
      gateRuns: 0,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(stopped.reason).toMatch(/origin\/main moved/);
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
    expect(await f.publish()).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      gateRuns: 0,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
  });

  it.each(['unknown', 'delivered'])(
    'an %s origin at the old tip cannot be replayed from the same proof',
    async (state) => {
      const f = createFixture();
      const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
      await f.publish();
      allow();
      f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);
      const file = path.join(f.commonDir, BATCH_FILE);
      const proof = JSON.parse(readFileSync(file, 'utf8'));
      proof.legs.origin.state = state;
      writeFileSync(file, JSON.stringify(proof));

      expect(await f.publish()).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        gateRuns: 0,
        pushes: { origin: 0, mirror: 0 },
      });
      expect(f.tips()).toEqual([f.base, f.base]);
      expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
    }
  );

  it('uses the origin push URL when its fetch URL already has the candidate', async () => {
    const f = createFixture();
    const pushOrigin = path.join(f.root, 'push-origin.git');
    f.git(f.root, 'clone', '-q', '--bare', f.origin, pushOrigin);
    f.git(f.work, 'push', '-q', '--no-verify', 'origin', `${f.candidate}:refs/heads/main`);
    f.git(f.work, 'remote', 'set-url', '--push', 'origin', pushOrigin);
    f.serverHook(pushOrigin, 'post-receive', `printf x >> "${path.join(f.state, 'push-origin-updates')}"`);

    const result = await f.publish();

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1, pushes: { origin: 1, mirror: 1 } });
    expect(f.git(f.root, '--git-dir', pushOrigin, 'rev-parse', 'main')).toBe(f.candidate);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    expect(readFileSync(path.join(f.state, 'push-origin-updates'), 'utf8')).toBe('x');
  });

  it('a refused origin push cannot be mistaken for delivery at its fetch URL', async () => {
    const f = createFixture();
    const pushOrigin = path.join(f.root, 'push-origin.git');
    f.git(f.root, 'clone', '-q', '--bare', f.origin, pushOrigin);
    f.git(f.work, 'push', '-q', '--no-verify', 'origin', `${f.candidate}:refs/heads/main`);
    f.git(f.work, 'remote', 'set-url', '--push', 'origin', pushOrigin);
    f.serverHook(pushOrigin, 'pre-receive', 'exit 1');

    await expect(f.publish()).rejects.toThrow(/origin push failed/);

    expect(f.git(f.root, '--git-dir', pushOrigin, 'rev-parse', 'main')).toBe(f.base);
    expect(f.tips()).toEqual([f.candidate, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
  });

  it('a confirmed origin refusal can be retried on the same proof at its starting tip', async () => {
    const f = createFixture();
    const allow = f.serverHook(f.origin, 'pre-receive', 'exit 1');
    await expect(f.publish()).rejects.toThrow(/origin push failed/);
    allow();

    expect(await f.publish()).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      gateRuns: 0,
      pushes: { origin: 1, mirror: 1 },
    });
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
  });

  it('an unknown mirror at its old tip stops without replaying either leg', async () => {
    const f = createFixture();
    const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
    await f.publish();
    allow();
    const file = path.join(f.commonDir, BATCH_FILE);
    const proof = JSON.parse(readFileSync(file, 'utf8'));
    proof.legs.mirror.state = 'unknown';
    writeFileSync(file, JSON.stringify(proof));

    expect(await f.publish()).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      gateRuns: 0,
      pushes: { origin: 0, mirror: 0 },
    });
    expect(f.tips()).toEqual([f.candidate, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
  });

  it('uses the origin push URL when its fetch URL is behind the candidate', async () => {
    const f = createFixture();
    const pushOrigin = path.join(f.root, 'push-origin.git');
    f.git(f.root, 'clone', '-q', '--bare', f.origin, pushOrigin);
    f.git(f.work, 'push', '-q', '--no-verify', pushOrigin, `${f.candidate}:refs/heads/main`);
    f.git(f.work, 'remote', 'set-url', '--push', 'origin', pushOrigin);

    expect(await f.publish()).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      gateRuns: 1,
      pushes: { origin: 0, mirror: 1 },
    });
    expect(f.tips()).toEqual([f.base, f.candidate]);
    expect(f.git(f.root, '--git-dir', pushOrigin, 'rev-parse', 'main')).toBe(f.candidate);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 0, 1]);
  });

  it.each([false, true])('refuses multiple origin push URLs before any gate, split=%s', async (split) => {
    const f = createFixture();
    const another = path.join(f.root, 'another.git');
    f.git(f.root, 'clone', '-q', '--bare', f.origin, another);
    if (split) f.git(f.work, 'push', '-q', '--no-verify', another, `${f.candidate}:refs/heads/main`);
    f.git(f.work, 'config', '--add', 'remote.origin.pushurl', f.origin);
    f.git(f.work, 'config', '--add', 'remote.origin.pushurl', another);

    await expect(f.publish()).rejects.toThrow(/origin must have exactly one push URL/);
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 0, 0]);
  });

  it('a mirror update that was accepted although the reply was lost is confirmed by reading it back', async () => {
    const f = createFixture();
    // Kills receive-pack right after the ref is committed, before it can report.
    f.serverHook(f.mirror, 'reference-transaction', 'if [ "$1" = committed ]; then kill -9 $PPID; fi');

    const result = await f.publish();

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1, pushes: { origin: 1, mirror: 1 } });
    expect(f.gateStarts()).toBe(1);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
  });

  it('an already delivered candidate runs no gate and pushes nothing', async () => {
    const f = createFixture();
    await f.publish();

    const again = await f.publish();

    expect(again).toMatchObject({ outcome: OUTCOME.ALREADY_DELIVERED, gateRuns: 0, pushes: { origin: 0, mirror: 0 } });
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
  });

  describe('a resume that the proof no longer covers stops without pushing', () => {
    /** Origin delivered, mirror refused once: the state every case below starts from. */
    async function partial() {
      const f = createFixture();
      const allow = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
      await f.publish();
      allow();
      return f;
    }
    const proofFile = (f) => path.join(f.commonDir, BATCH_FILE);
    const rewrite = (f, change) => {
      const proof = JSON.parse(readFileSync(proofFile(f), 'utf8'));
      change(proof);
      writeFileSync(proofFile(f), JSON.stringify(proof));
    };

    it('an expired proof regates only while the original partial delivery remains confirmed', async () => {
      const f = await partial();
      rewrite(f, (proof) => void (proof.passedAtMs -= BATCH_MAX_AGE_MS + 1000));

      expect(await f.publish()).toMatchObject({
        outcome: OUTCOME.PUBLISHED,
        gateRuns: 1,
        pushes: { origin: 0, mirror: 1 },
      });
      expect([f.gateStarts(), ...f.updates()]).toEqual([2, 1, 1]);
    });

    it('an expired proof remains active if the fresh gate fails and origin then resets', async () => {
      const f = await partial();
      rewrite(f, (proof) => void (proof.passedAtMs -= BATCH_MAX_AGE_MS + 1000));
      const original = readFileSync(proofFile(f), 'utf8');
      f.flag('gate-fails');
      await expect(f.publish()).rejects.toThrow(/push gate failed/);
      expect(readFileSync(proofFile(f), 'utf8')).toBe(original);
      f.unflag('gate-fails');
      f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);

      expect(await f.publish()).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        gateRuns: 0,
        pushes: { origin: 0, mirror: 0 },
      });
      expect(readFileSync(proofFile(f), 'utf8')).toBe(original);
      expect(f.tips()).toEqual([f.base, f.base]);
      expect([f.gateStarts(), ...f.updates()]).toEqual([2, 1, 0]);
    });

    it('a changed push destination retains the proof until the original destination is restored', async () => {
      const f = await partial();
      const original = readFileSync(proofFile(f), 'utf8');
      const elsewhere = path.join(f.root, 'elsewhere.git');
      f.git(f.root, 'clone', '-q', '--bare', f.mirror, elsewhere);
      f.git(f.work, 'remote', 'set-url', '--push', 'mirror', elsewhere);

      const stopped = await f.publish();

      expect(stopped).toMatchObject({ outcome: OUTCOME.DEFERRED, gateRuns: 0, disposition: 'UNKNOWN' });
      expect(stopped.reason).toContain('push destination changed');
      expect(readFileSync(proofFile(f), 'utf8')).toBe(original);
      expect(f.tips()).toEqual([f.candidate, f.base]);
      expect(f.git(f.root, '--git-dir', elsewhere, 'rev-parse', 'main')).toBe(f.base);
      f.git(f.work, 'config', '--unset-all', 'remote.mirror.pushurl');
      expect(await f.publish()).toMatchObject({
        outcome: OUTCOME.PUBLISHED,
        gateRuns: 0,
        pushes: { origin: 0, mirror: 1 },
      });
    });

    it('switching both URLs cannot replace unresolved proof for another SHA', async () => {
      const f = await partial();
      const original = readFileSync(proofFile(f), 'utf8');
      const otherOrigin = path.join(f.root, 'other-origin.git');
      const otherMirror = path.join(f.root, 'other-mirror.git');
      f.git(f.root, 'clone', '-q', '--bare', f.origin, otherOrigin);
      f.git(f.root, 'clone', '-q', '--bare', f.origin, otherMirror);
      f.git(f.work, 'remote', 'set-url', '--push', 'origin', otherOrigin);
      f.git(f.work, 'remote', 'set-url', '--push', 'mirror', otherMirror);
      const next = f.sibling(f.candidate, 'next candidate');
      f.git(f.worktree, 'checkout', '-q', '--detach', next);

      expect(await f.publish(next)).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        gateRuns: 0,
        pushes: { origin: 0, mirror: 0 },
      });
      expect(readFileSync(proofFile(f), 'utf8')).toBe(original);
      f.git(f.work, 'config', '--unset-all', 'remote.origin.pushurl');
      f.git(f.work, 'config', '--unset-all', 'remote.mirror.pushurl');
      f.git(f.root, '--git-dir', f.origin, 'update-ref', 'refs/heads/main', f.base, f.candidate);
      f.git(f.worktree, 'checkout', '-q', '--detach', f.candidate);
      expect(await f.publish()).toMatchObject({
        outcome: OUTCOME.DEFERRED,
        gateRuns: 0,
        pushes: { origin: 0, mirror: 0 },
      });
      expect(readFileSync(proofFile(f), 'utf8')).toBe(original);
      expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 0]);
    });

    it('an unrelated movement of either remote refuses', async () => {
      const f = await partial();
      const stray = f.sibling(f.base, 'unrelated');
      f.git(f.work, 'push', '-q', '--no-verify', 'mirror', `${stray}:refs/heads/main`);

      await expect(f.publish()).rejects.toThrow(/audit mirror-only history/);

      expect(f.tips()).toEqual([f.candidate, stray]);
      expect(f.gateStarts()).toBe(1);
    });
  });

  it('a remote that moves while the gate runs stops the publication', async () => {
    const f = createFixture();
    const stray = f.sibling(f.base, 'another publisher');
    f.flag('during-gate', `git -C "${f.work}" push -q --no-verify mirror ${stray}:refs/heads/main`);

    await expect(f.publish()).rejects.toThrow(/audit mirror-only history/);

    expect(f.tips()).toEqual([f.base, stray]);
    expect(f.gateStarts()).toBe(1);
  });

  it('a checkout that is not the candidate, or is dirty, never reaches the gate', async () => {
    const f = createFixture();
    const other = f.sibling(f.candidate, 'not checked out');
    await expect(f.publish(other)).rejects.toThrow(/tests the checked-out tree/);

    writeFileSync(path.join(f.worktree, 'change.txt'), 'edited\n');
    await expect(f.publish()).rejects.toThrow(/not clean/);

    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 0, 0]);
  });

  it('a candidate that merges the two diverged mains publishes both as fast-forwards', async () => {
    const f = createFixture();
    const onMirror = f.sibling(f.base, 'mirror only');
    f.git(f.work, 'push', '-q', '--no-verify', 'mirror', `${onMirror}:refs/heads/main`);
    const merged = f.git(
      f.work,
      'commit-tree',
      `${f.candidate}^{tree}`,
      '-p',
      f.candidate,
      '-p',
      onMirror,
      '-m',
      'merge'
    );
    f.git(f.worktree, 'checkout', '-q', '--detach', merged);

    const result = await f.publish(merged);

    expect(result).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1 });
    expect(f.tips()).toEqual([merged, merged]);
  });
});
