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

import {
  BATCH_FILE,
  BATCH_MAX_AGE_MS,
  CI_PRECONDITION_VERSION,
  COALESCING_CI_PRECONDITION_VERSION,
  COALESCING_CI_WORKFLOW_BLOB,
  COALESCING_WORKFLOWS_TREE,
  ciPreconditionForCandidate,
  NON_CANCELLING_CI_WORKFLOW_BLOB,
  NON_CANCELLING_WORKFLOW_PINS,
  NON_CANCELLING_WORKFLOWS_TREE,
} from '../lib/publication-batch.mjs';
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
afterEach(() => {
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
function copyPublicationScripts(work) {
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
}

function createFixture({ workflow = null } = {}) {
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
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

  const origin = path.join(root, 'origin.git');
  const mirror = path.join(root, 'mirror.git');
  const work = path.join(root, 'work');
  for (const bare of [origin, mirror]) git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'init', '-q', '-b', 'main', work);
  copyPublicationScripts(work);
  if (workflow !== null) {
    const workflowPath = path.join(work, '.github', 'workflows');
    mkdirSync(workflowPath, { recursive: true });
    if (workflow === 'approved' || workflow === 'approved-draft-skipping' || workflow === 'coalescing') {
      const fixturePath = path.join(REPOSITORY, 'scripts', '__tests__', 'fixtures', 'non-cancelling-workflows');
      for (const name of [
        'capture-linux-baselines.yml.snapshot',
        'capture-platform-export-baselines.yml.snapshot',
        'ci-failure-analysis.yml.snapshot',
        'ci.yml.snapshot',
        'focused-e2e.yml.snapshot',
        'king-db-guards.yml.snapshot',
      ]) {
        const source =
          name === 'ci.yml.snapshot' && workflow === 'approved-draft-skipping'
            ? 'ci.draft-skipping.yml.snapshot'
            : name;
        cpSync(path.join(fixturePath, source), path.join(workflowPath, name.replace(/\.snapshot$/, '')));
      }
      if (workflow === 'coalescing') {
        // The reviewed coalescing state is the legacy directory with these two files replaced.
        const replaced = path.join(REPOSITORY, 'scripts', '__tests__', 'fixtures', 'coalescing-workflows');
        for (const name of ['ci-failure-analysis.yml.snapshot', 'ci.yml.snapshot']) {
          cpSync(path.join(replaced, name), path.join(workflowPath, name.replace(/\.snapshot$/, '')));
        }
      }
    } else {
      writeFileSync(path.join(workflowPath, 'ci.yml'), workflow);
    }
  }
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

describe('the reviewed workflow pairs', () => {
  const [first, draftSkipping] = NON_CANCELLING_WORKFLOW_PINS;
  const judge = (tree, blob, mode = '100644') =>
    ciPreconditionForCandidate('a'.repeat(40), '.', (args) => ({
      status: 0,
      stdout: args.at(-1).endsWith('ci.yml')
        ? `${mode} blob ${blob}\t.github/workflows/ci.yml\n`
        : `040000 tree ${tree}\t.github/workflows\n`,
    }));

  it('names the pair it matched', () => {
    for (const pin of NON_CANCELLING_WORKFLOW_PINS) {
      expect(judge(pin.workflowTree, pin.workflowBlob)).toEqual({
        version: CI_PRECONDITION_VERSION,
        kind: 'non-cancelling-ci',
        ...pin,
      });
    }
    expect(NON_CANCELLING_WORKFLOW_PINS).toHaveLength(2);
  });

  it.each([
    ['the first tree with the other blob', first.workflowTree, draftSkipping.workflowBlob],
    ['the other tree with the first blob', draftSkipping.workflowTree, first.workflowBlob],
    ['an unknown tree', 'f'.repeat(40), draftSkipping.workflowBlob],
    ['an unknown blob', draftSkipping.workflowTree, 'f'.repeat(40)],
  ])('refuses %s', (_name, tree, blob) => {
    expect(judge(tree, blob)).toBeNull();
  });

  it('refuses a reviewed pair whose ci.yml is not a regular file', () => {
    expect(judge(draftSkipping.workflowTree, draftSkipping.workflowBlob, '100755')).toBeNull();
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

  it.each([
    ['approved', NON_CANCELLING_WORKFLOW_PINS[0]],
    ['approved-draft-skipping', NON_CANCELLING_WORKFLOW_PINS[1]],
  ])(
    'publishes the %s workflows without a hosted CI wait, and the real pre-push hook checks the receipt',
    async (workflow, pin) => {
      const f = createFixture({ workflow });
      let ciWaits = 0;
      const guard = {
        ...f.guard,
        waitForCi: async () => {
          ciWaits += 1;
          throw new Error('the pinned workflow must not wait for hosted CI registration');
        },
      };

      const result = await publishMain(f.candidate, { cwd: f.worktree, env: f.env, dependencies: { guard } });
      const proof = JSON.parse(readFileSync(path.join(f.commonDir, BATCH_FILE), 'utf8'));

      expect(result).toMatchObject({
        outcome: OUTCOME.PUBLISHED,
        pushes: { origin: 1, mirror: 1 },
        priorMirrorSha: f.base,
      });
      expect(ciWaits).toBe(0);
      // The tree and blob in the receipt are the ones git computed for the files on disk.
      expect(proof).toMatchObject({
        ciReady: false,
        ciPrecondition: { version: CI_PRECONDITION_VERSION, kind: 'non-cancelling-ci', ...pin },
      });
      expect(f.tips()).toEqual([f.candidate, f.candidate]);
      expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    }
  );

  it('resumes a partial publication with the pinned workflow without waiting again or replaying origin', async () => {
    const f = createFixture({ workflow: 'approved' });
    const denyMirror = f.serverHook(f.mirror, 'pre-receive', 'exit 1');
    let ciWaits = 0;
    const guard = {
      ...f.guard,
      waitForCi: async () => {
        ciWaits += 1;
        throw new Error('the pinned workflow must not wait for hosted CI registration');
      },
    };

    const first = await publishMain(f.candidate, { cwd: f.worktree, env: f.env, dependencies: { guard } });
    denyMirror();
    const partialProof = JSON.parse(readFileSync(path.join(f.commonDir, BATCH_FILE), 'utf8'));
    const resumed = await publishMain(f.candidate, { cwd: f.worktree, env: f.env, dependencies: { guard } });

    expect(first).toMatchObject({ outcome: OUTCOME.MIRROR_PENDING, pushes: { origin: 1, mirror: 1 } });
    expect(partialProof).toMatchObject({
      ciReady: false,
      ciPrecondition: {
        version: CI_PRECONDITION_VERSION,
        kind: 'non-cancelling-ci',
        workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
        workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
      },
    });
    expect(resumed).toMatchObject({
      outcome: OUTCOME.PUBLISHED,
      pushes: { origin: 0, mirror: 1 },
      priorMirrorSha: f.base,
    });
    expect(ciWaits).toBe(0);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
  });

  const LEGACY_RECEIPT = {
    version: CI_PRECONDITION_VERSION,
    kind: 'non-cancelling-ci',
    workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
    workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
  };
  const DRAFT_SKIPPING_RECEIPT = {
    version: CI_PRECONDITION_VERSION,
    kind: 'non-cancelling-ci',
    ...NON_CANCELLING_WORKFLOW_PINS[1],
  };
  const COALESCING_RECEIPT = {
    version: COALESCING_CI_PRECONDITION_VERSION,
    kind: 'pending-coalescing-ci',
    workflowBlob: COALESCING_CI_WORKFLOW_BLOB,
    workflowTree: COALESCING_WORKFLOWS_TREE,
  };

  /** Publishes while rewriting the receipt on disk just before each push, so the real hook judges the rewrite. */
  async function publishWithReceipt(workflow, rewrite) {
    const f = createFixture({ workflow });
    const seen = [];
    const networkGit = (args, options) => {
      if (args[0] === 'push') {
        const file = path.join(f.commonDir, BATCH_FILE);
        const proof = JSON.parse(readFileSync(file, 'utf8'));
        seen.push(proof.ciPrecondition);
        proof.ciPrecondition = rewrite(proof.ciPrecondition);
        writeFileSync(file, JSON.stringify(proof));
      }
      return pinnedGit(args, options);
    };
    let ciWaits = 0;
    const guard = {
      ...f.guard,
      waitForCi: async () => {
        ciWaits += 1;
        return { outcome: OUTCOME.DEFERRED, reason: 'CI busy' };
      },
    };
    const result = await publishMain(f.candidate, {
      cwd: f.worktree,
      env: f.env,
      dependencies: { guard, networkGit },
    });
    return { f, result, seen, ciWaits };
  }

  it('publishes the reviewed coalescing workflow without the CI wait, under its own receipt', async () => {
    const { f, result, seen, ciWaits } = await publishWithReceipt('coalescing', (receipt) => receipt);
    expect(result.outcome).toBe(OUTCOME.PUBLISHED);
    expect(seen).toEqual([COALESCING_RECEIPT, COALESCING_RECEIPT]);
    expect(ciWaits).toBe(0);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
  });

  it.each([
    ['the legacy receipt on the coalescing workflow', 'coalescing', () => LEGACY_RECEIPT],
    ['the coalescing receipt on the legacy workflow', 'approved', () => COALESCING_RECEIPT],
    ['the coalescing receipt on the draft-only workflow', 'approved-draft-skipping', () => COALESCING_RECEIPT],
    ['the draft-only receipt on the coalescing workflow', 'coalescing', () => DRAFT_SKIPPING_RECEIPT],
    ['the legacy version with the new kind', 'coalescing', (r) => ({ ...r, version: CI_PRECONDITION_VERSION })],
    ['the new version with the legacy kind', 'coalescing', (r) => ({ ...r, kind: 'non-cancelling-ci' })],
    ['an unknown version', 'coalescing', (r) => ({ ...r, version: COALESCING_CI_PRECONDITION_VERSION + 1 })],
  ])('the real hook refuses %s', async (_name, workflow, rewrite) => {
    const { f, result } = await publishWithReceipt(workflow, rewrite);
    expect(result.outcome).not.toBe(OUTCOME.PUBLISHED);
    expect(f.tips()).toEqual([f.base, f.base]);
  });

  it.each([
    ['a future receipt version', (proof) => (proof.ciPrecondition.version += 1)],
    ['a mismatched workflow blob', (proof) => (proof.ciPrecondition.workflowBlob = 'd'.repeat(40))],
    ['an unexpected receipt field', (proof) => (proof.ciPrecondition.extra = 'unexpected')],
    ['a mixed legacy-ready flag', (proof) => (proof.ciReady = true)],
  ])('the real hook refuses %s even with the exact approved workflow', async (_name, tamper) => {
    const f = createFixture({ workflow: 'approved' });
    let changed = 0;
    const networkGit = (args, options) => {
      if (args[0] === 'push') {
        const file = path.join(f.commonDir, BATCH_FILE);
        const proof = JSON.parse(readFileSync(file, 'utf8'));
        expect(proof).toMatchObject({
          ciReady: false,
          ciPrecondition: {
            version: CI_PRECONDITION_VERSION,
            kind: 'non-cancelling-ci',
            workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
            workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
          },
        });
        tamper(proof);
        writeFileSync(file, JSON.stringify(proof));
        changed += 1;
      }
      return pinnedGit(args, options);
    };

    const result = await publishMain(f.candidate, {
      cwd: f.worktree,
      env: f.env,
      dependencies: { networkGit },
    });

    expect(result).toMatchObject({
      outcome: OUTCOME.DEFERRED,
      disposition: 'UNKNOWN',
      pushes: { origin: 1, mirror: 0 },
    });
    expect(result.reason).toContain(
      'this leg is not in flight with a current CI-ready proof or exact workflow precondition'
    );
    expect(changed).toBe(1);
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 0, 0]);
  });

  it('keeps the full hosted CI wait for an altered workflow, with no push until that wait is ready', async () => {
    const source = readFileSync(
      path.join(REPOSITORY, 'scripts', '__tests__', 'fixtures', 'non-cancelling-workflows', 'ci.yml.snapshot'),
      'utf8'
    );
    const f = createFixture({ workflow: source.replace('name: CI', 'name: CI changed') });
    let ciWaits = 0;
    const guard = {
      ...f.guard,
      waitForCi: async ({ priorMirrorSha }) => {
        ciWaits += 1;
        expect(priorMirrorSha).toBe(f.base);
        return { outcome: OUTCOME.DEFERRED, reason: 'CI registration unavailable' };
      },
    };

    const result = await publishMain(f.candidate, { cwd: f.worktree, env: f.env, dependencies: { guard } });

    expect(result).toMatchObject({ outcome: OUTCOME.DEFERRED, pushes: { origin: 0, mirror: 0 } });
    expect(ciWaits).toBe(1);
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 0, 0]);
  });

  it('publishes the pinned isolated snapshot even while designated main is dirty (PEWORK-1512)', async () => {
    const f = createFixture();
    const writeMain = (name, contents) => writeFileSync(path.join(f.work, name), contents);
    writeMain('change.txt', 'staged sentinel\n');
    f.git(f.work, 'add', 'change.txt');
    writeMain('change.txt', 'unstaged sentinel\n');
    writeMain('staged-only.txt', 'second staged sentinel\n');
    f.git(f.work, 'add', 'staged-only.txt');
    writeMain('untracked.txt', 'untracked sentinel\n');

    // The designated checkout is not the gate checkout: capture its branch, every
    // index entry (mode, blob, stage and path) and its unstaged and untracked bytes.
    const observeMain = () => ({
      branch: f.git(f.work, 'symbolic-ref', 'HEAD'),
      head: f.git(f.work, 'rev-parse', 'HEAD'),
      status: f.git(f.work, 'status', '--porcelain=v1', '--untracked-files=all'),
      index: f.git(f.work, 'ls-files', '--stage', '-z'),
      work: readFileSync(path.join(f.work, 'change.txt'), 'utf8'),
      untracked: readFileSync(path.join(f.work, 'untracked.txt'), 'utf8'),
    });
    const dirty = observeMain();
    expect(dirty.branch).toBe('refs/heads/main');
    expect(dirty.status).toContain('MM change.txt');
    expect(dirty.status).toContain('?? untracked.txt');
    expect(dirty.index).toContain('staged-only.txt');

    // The unrelated dirty checkout must not waive the publishing worktree's pin.
    const next = f.sibling(f.candidate, 'next reviewed snapshot');
    await expect(f.publish(next)).rejects.toThrow(/tests the checked-out tree/);
    expect(f.tips()).toEqual([f.base, f.base]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([0, 0, 0]);
    expect(observeMain()).toEqual(dirty);

    const first = await f.publish();
    expect(first).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1, pushes: { origin: 1, mirror: 1 } });
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    expect(observeMain()).toEqual(dirty);

    // A clean checkout of a divergent candidate is still not authorized.
    const divergent = f.sibling(f.base, 'divergent snapshot');
    f.git(f.worktree, 'checkout', '-q', '--detach', divergent);
    await expect(f.publish(divergent)).rejects.toThrow(/not an ancestor|audit mirror-only history/);
    expect(f.tips()).toEqual([f.candidate, f.candidate]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([1, 1, 1]);
    expect(observeMain()).toEqual(dirty);

    // A later valid pin is independently publishable, with main untouched.
    f.git(f.worktree, 'checkout', '-q', '--detach', next);
    const second = await f.publish(next);
    expect(second).toMatchObject({ outcome: OUTCOME.PUBLISHED, gateRuns: 1, pushes: { origin: 1, mirror: 1 } });
    expect(f.tips()).toEqual([next, next]);
    expect([f.gateStarts(), ...f.updates()]).toEqual([2, 2, 2]);
    expect(observeMain()).toEqual(dirty);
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
        for (const { ciReady, state, receipt } of [
          { ciReady: false, state: 'unknown', receipt: null },
          { ciReady: true, state: 'pending', receipt: null },
          {
            ciReady: false,
            state: 'unknown',
            receipt: {
              version: CI_PRECONDITION_VERSION,
              kind: 'non-cancelling-ci',
              workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
              workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
            },
          },
          {
            ciReady: false,
            state: 'unknown',
            receipt: {
              version: CI_PRECONDITION_VERSION + 1,
              kind: 'non-cancelling-ci',
              workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
              workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
            },
          },
          {
            ciReady: true,
            state: 'unknown',
            receipt: {
              version: CI_PRECONDITION_VERSION,
              kind: 'non-cancelling-ci',
              workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
              workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
            },
          },
          {
            ciReady: false,
            state: 'unknown',
            receipt: {
              version: CI_PRECONDITION_VERSION,
              kind: 'non-cancelling-ci',
              workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB,
              workflowTree: NON_CANCELLING_WORKFLOWS_TREE,
              extra: 'unexpected',
            },
          },
          {
            ciReady: false,
            state: 'unknown',
            receipt: {
              version: CI_PRECONDITION_VERSION,
              kind: 'non-cancelling-ci',
              workflowBlob: 'd'.repeat(40),
            },
          },
        ]) {
          const proof = JSON.parse(original);
          proof.ciReady = ciReady;
          proof.ciPrecondition = receipt;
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
