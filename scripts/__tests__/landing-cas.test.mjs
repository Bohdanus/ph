import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { landCas, runCasShadow } from '../lib/landing/cas.mjs';
import {
  convergeCheckout,
  findIgnoredCheckoutConflicts,
  freezeCheckout,
  freezeStatus,
  thawCheckout,
} from '../lib/landing/converge.mjs';
import { withWritableMainMirror } from '../main-landing.mjs';

vi.setConfig({ testTimeout: 30_000 });

const roots = [];
const CHAT_ID = '123e4567-e89b-12d3-a456-426614174000';

function createRepo({ syncCandidate = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ph-landing-cas-'));
  roots.push(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Orchestration Test');
  git('config', 'user.email', 'orchestration-test@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.kilo/\n');
  writeFileSync(join(root, 'README.md'), 'base\n');
  git('add', '.gitignore', 'README.md');
  git('commit', '-qm', 'base');
  let mainSha = git('rev-parse', 'refs/heads/main');

  git('checkout', '-q', '-b', 'task/orchestration-test');
  writeFileSync(join(root, 'README.md'), 'candidate\n');
  git('commit', '-qam', 'candidate');
  if (syncCandidate) {
    git('checkout', '-q', 'main');
    writeFileSync(join(root, 'main-only.txt'), 'main update\n');
    git('add', 'main-only.txt');
    git('commit', '-qm', 'advance main');
    mainSha = git('rev-parse', 'refs/heads/main');
    git('checkout', '-q', 'task/orchestration-test');
    git('merge', '--quiet', '--no-ff', '--no-edit', 'main');
  }
  const incomingSha = git('rev-parse', 'refs/heads/task/orchestration-test');
  git('checkout', '-q', 'main');
  const treeSha = git('merge-tree', '--write-tree', '--merge-base=' + mainSha, mainSha, incomingSha).split(/\s+/)[0];
  const commonDir = resolve(root, git('rev-parse', '--git-common-dir'));
  const mainGitDir = git('rev-parse', '--absolute-git-dir');
  return {
    root,
    git,
    commonDir,
    mainGitDir,
    pins: { mainSha, incomingSha, treeSha, branch: 'task/orchestration-test', chatId: CHAT_ID },
  };
}

function createConvergeRepo({ trackedPath = 'nested/deep/fresh.sh', ignorePattern = trackedPath } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ph-converge-'));
  roots.push(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Orchestration Test');
  git('config', 'user.email', 'orchestration-test@example.invalid');
  writeFileSync(join(root, '.gitignore'), ignorePattern + '\n');
  writeFileSync(join(root, 'delete.txt'), 'delete this\n');
  writeFileSync(join(root, 'rename.txt'), 'move this\n');
  writeFileSync(join(root, 'mode.sh'), 'mode change\n');
  git('add', '.');
  git('commit', '-qm', 'base tree');
  const base = git('rev-parse', 'refs/heads/main');

  git('checkout', '-q', '-b', 'task/tree-change');
  git('rm', '-q', 'delete.txt');
  git('mv', 'rename.txt', 'moved.txt');
  const trackedAbsolutePath = join(root, trackedPath);
  mkdirSync(dirname(trackedAbsolutePath), { recursive: true });
  writeFileSync(trackedAbsolutePath, 'new executable\n');
  chmodSync(join(root, 'mode.sh'), 0o755);
  chmodSync(trackedAbsolutePath, 0o755);
  git('add', '-A', '-f');
  git('commit', '-qm', 'add delete rename and modes');
  const target = git('rev-parse', 'refs/heads/task/tree-change');
  git('checkout', '-q', 'main');
  return {
    root,
    git,
    commonDir: resolve(root, git('rev-parse', '--git-common-dir')),
    mainGitDir: git('rev-parse', '--absolute-git-dir'),
    base,
    target,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      thawCheckout({ cwd: root, gitDir: join(root, '.git') });
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

describe('compare-and-swap main landing', () => {
  it('does not invent original modes for an unjournaled partial freeze', () => {
    const repo = createRepo();
    const readme = join(repo.root, 'README.md');
    chmodSync(readme, 0o444);

    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('partial');
    expect(() => freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir })).toThrow(/unjournaled partial freeze/);
    expect(() => execFileSync('git', ['status', '--porcelain=v1'], { cwd: repo.root, stdio: 'ignore' })).not.toThrow();

    chmodSync(readme, 0o644);
  });

  it('freezes tracked ignored content while keeping the task-worktree container writable', () => {
    const repo = createRepo();
    const trackedPlan = join(repo.root, '.kilo', 'plans', 'tracked.md');
    mkdirSync(join(repo.root, '.kilo', 'plans'), { recursive: true });
    writeFileSync(trackedPlan, 'tracked but ignored by the checkout rule\n');
    repo.git('add', '-f', '.kilo/plans/tracked.md');
    repo.git('commit', '-qm', 'track ignored plan content');
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    const kilo = statSync(join(repo.root, '.kilo'));
    const worktrees = statSync(join(repo.root, '.kilo', 'worktrees'));
    const plans = statSync(join(repo.root, '.kilo', 'plans'));
    expect(kilo.mode & 0o200).toBeTruthy();
    expect(worktrees.mode & 0o200).toBeTruthy();
    expect(plans.mode & 0o222).toBe(0);
    expect(statSync(trackedPlan).mode & 0o222).toBe(0);
    // The root is frozen, so the untracked tool cache directory must already exist and stay writable, or vitest
    // in the frozen main checkout cannot create its module cache.
    const toolCache = statSync(join(repo.root, '.vite'));
    expect(toolCache.isDirectory()).toBe(true);
    expect(toolCache.mode & 0o200).toBeTruthy();
    expect(statSync(repo.root).mode & 0o222).toBe(0);

    const taskPath = join(repo.root, '.kilo', 'worktrees', 'frozen-provisioning');
    repo.git('worktree', 'add', '-q', '-b', 'task/frozen-provisioning', taskPath, 'main');
    expect(repo.git('status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    repo.git('worktree', 'remove', taskPath);
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('leaves the tool cache directory and its contents alone across a thaw and a second freeze', () => {
    const repo = createRepo();
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    const cached = join(repo.root, '.vite', 'vitest-modules', 'entry');
    mkdirSync(dirname(cached));
    writeFileSync(cached, 'cached\n');

    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    expect(readFileSync(cached, 'utf8')).toBe('cached\n');
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    expect(readFileSync(cached, 'utf8')).toBe('cached\n');
    expect(statSync(repo.root).mode & 0o222).toBe(0);
    expect(statSync(join(repo.root, '.vite')).mode & 0o200).toBeTruthy();
  });

  it('still freezes a root that was frozen before the tool cache directory existed', () => {
    const repo = createRepo();
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    // Reopen the root only long enough to put it back the way an older freeze left it: frozen, with no .vite.
    chmodSync(repo.root, 0o755);
    rmSync(join(repo.root, '.vite'), { recursive: true });
    chmodSync(repo.root, 0o555);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');

    expect(() => freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir })).not.toThrow();
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    expect(existsSync(join(repo.root, '.vite'))).toBe(false);
  });

  it('does not let a .vite that is not a directory stop the freeze', () => {
    const repo = createRepo();
    writeFileSync(join(repo.root, '.vite'), 'not a directory\n');

    expect(() => freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir })).not.toThrow();
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    expect(readFileSync(join(repo.root, '.vite'), 'utf8')).toBe('not a directory\n');
  });

  it('opens a frozen legacy mirror only during the pinned operation and refreezes a clean result', async () => {
    const repo = createRepo();
    const paths = { mainPath: repo.root, mainGitDir: repo.mainGitDir };
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    await withWritableMainMirror(
      paths,
      async () => {
        expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('thawed');
        writeFileSync(join(repo.root, 'README.md'), 'pinned landing result\n');
        repo.git('add', 'README.md');
        repo.git('commit', '-qm', 'pinned landing result');
      },
      { isClean: () => true }
    );

    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('leaves a failed in-progress legacy operation writable for recovery', async () => {
    const repo = createRepo();
    const paths = { mainPath: repo.root, mainGitDir: repo.mainGitDir };
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    await expect(
      withWritableMainMirror(
        paths,
        async () => {
          throw new Error('prepared merge needs recovery');
        },
        { isClean: () => false }
      )
    ).rejects.toThrow('prepared merge needs recovery');

    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('thawed');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('creates the reviewed two-parent commit, converges, and freezes the main mirror', async () => {
    const repo = createRepo();
    const result = await landCas({
      cwd: repo.root,
      commonDir: repo.commonDir,
      mainGitDir: repo.mainGitDir,
      pins: repo.pins,
      converge: ({ oldSha, newSha }) =>
        convergeCheckout({
          cwd: repo.root,
          gitDir: repo.mainGitDir,
          commonDir: repo.commonDir,
          oldSha,
          newSha,
        }),
      releaseClaims: async () => true,
      write: () => {},
      error: () => {},
    });

    expect(result).toMatchObject({ exitCode: 0, status: 'landed', tree: repo.pins.treeSha, converged: true });
    expect(runCasShadow({ cwd: repo.root, pins: repo.pins, actualCommit: result.commit })).toMatchObject({
      status: 'shadow-ok',
      commit: result.commit,
    });
    expect(repo.git('rev-parse', 'refs/heads/main')).toBe(result.commit);
    expect(repo.git('rev-list', '--parents', '-n', '1', result.commit).split(/\s+/).slice(1)).toEqual([
      repo.pins.mainSha,
      repo.pins.incomingSha,
    ]);
    expect(repo.git('rev-parse', result.commit + '^{tree}')).toBe(repo.pins.treeSha);
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    expect(() => writeFileSync(join(repo.root, 'README.md'), 'stray edit\n')).toThrow();
    expect(() => writeFileSync(join(repo.root, 'stray.txt'), 'stray file\n')).toThrow();
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(() => repo.git('rev-parse', 'refs/archive/main-checkout')).toThrow();
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('lands and shadows a candidate synced with pinned main as a non-first parent', async () => {
    const repo = createRepo({ syncCandidate: true });
    const result = await landCas({
      cwd: repo.root,
      commonDir: repo.commonDir,
      mainGitDir: repo.mainGitDir,
      pins: repo.pins,
      write: () => {},
      error: () => {},
    });

    expect(result).toMatchObject({ exitCode: 0, status: 'landed', tree: repo.pins.treeSha });
    expect(runCasShadow({ cwd: repo.root, pins: repo.pins, actualCommit: result.commit })).toMatchObject({
      status: 'shadow-ok',
      commit: result.commit,
      tree: repo.pins.treeSha,
    });
  });

  it('hands the exact replaced and new main tips to the claim release', async () => {
    const repo = createRepo();
    const seen = [];
    const result = await landCas({
      cwd: repo.root,
      commonDir: repo.commonDir,
      mainGitDir: repo.mainGitDir,
      pins: repo.pins,
      converge: ({ oldSha, newSha }) =>
        convergeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir, commonDir: repo.commonDir, oldSha, newSha }),
      releaseClaims: async (transition) => seen.push(transition),
      write: () => {},
      error: () => {},
    });

    expect(result).toMatchObject({ exitCode: 0, status: 'landed' });
    expect(seen).toEqual([{ previousBase: repo.pins.mainSha, newBase: result.commit }]);
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('loses a racing compare-and-swap without moving main to the landing commit', async () => {
    const repo = createRepo();
    const result = await landCas({
      cwd: repo.root,
      commonDir: repo.commonDir,
      mainGitDir: repo.mainGitDir,
      pins: repo.pins,
      beforeCompareAndSwap: () => repo.git('update-ref', 'refs/heads/main', repo.pins.incomingSha, repo.pins.mainSha),
      converge: () => {
        throw new Error('converge must not run when compare-and-swap loses');
      },
      write: () => {},
      error: () => {},
    });

    expect(result).toMatchObject({ exitCode: 2, status: 'failed', reason: 'main-moved', retry: true });
    expect(repo.git('rev-parse', 'refs/heads/main')).toBe(repo.pins.incomingSha);
    expect(repo.git('status', '--porcelain=v1')).not.toBe('');
  });

  it('reports a stale main pin as retryable before writing a token or commit ref', async () => {
    const repo = createRepo();
    repo.git('update-ref', 'refs/heads/main', repo.pins.incomingSha, repo.pins.mainSha);
    const result = await landCas({
      cwd: repo.root,
      commonDir: repo.commonDir,
      mainGitDir: repo.mainGitDir,
      pins: repo.pins,
      write: () => {},
      error: () => {},
    });

    expect(result).toMatchObject({ exitCode: 2, reason: 'main-moved', retry: true });
    expect(repo.git('rev-parse', 'refs/heads/main')).toBe(repo.pins.incomingSha);
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/archive/main-checkout')).toBe('');
  });

  it('converges additions, deletion, rename, nested paths, and mode changes both ways', () => {
    const repo = createConvergeRepo();
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    const forward = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });
    expect(forward).toMatchObject({ ok: true });
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(repo.git('show', 'HEAD:moved.txt')).toBe('move this');
    expect(repo.git('show', 'HEAD:nested/deep/fresh.sh')).toBe('new executable');
    expect(repo.git('ls-tree', 'HEAD', 'mode.sh')).toMatch(/^100755 /);
    expect(repo.git('ls-tree', 'HEAD', 'nested/deep/fresh.sh')).toMatch(/^100755 /);
    expect(() => repo.git('cat-file', '-e', 'HEAD:delete.txt')).toThrow();
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');

    repo.git('update-ref', 'refs/heads/main', repo.base, repo.target);
    const backward = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.target,
      newSha: repo.base,
    });
    expect(backward, JSON.stringify(backward)).toMatchObject({ ok: true });
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(repo.git('show', 'HEAD:rename.txt')).toBe('move this');
    expect(() => repo.git('cat-file', '-e', 'HEAD:moved.txt')).toThrow();
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  // A lander that dies after update-ref leaves the mirror one landing behind;
  // a second route that moves main (an override, a hand-made ref move) leaves it
  // further behind. Converge must find the base from the checkout itself.
  function createLaggingMirror({ landings, detach = false }) {
    const repo = createConvergeRepo();
    const shas = [repo.base];
    repo.git('checkout', '-q', 'task/tree-change');
    for (let step = 1; step < landings; step += 1) {
      writeFileSync(join(repo.root, 'nested', 'deep', 'fresh.sh'), 'landing ' + step + '\n');
      repo.git('commit', '-qam', 'landing ' + step);
      shas.push(repo.git('rev-parse', 'HEAD'));
    }
    shas.splice(1, 0, repo.target);
    repo.git('checkout', '-q', 'main');
    if (detach) repo.git('checkout', '-q', '--detach');
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    repo.git('update-ref', 'refs/heads/main', shas.at(-1), repo.base);
    return { ...repo, shas };
  }

  it('converges a mirror that is several landings behind without a recorded position', () => {
    const repo = createLaggingMirror({ landings: 3 });
    expect(repo.git('status', '--porcelain=v1')).not.toBe('');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.shas.at(-2),
      newSha: repo.shas.at(-1),
    });

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, recovered: false });
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.shas.at(-1));
    expect(() => repo.git('cat-file', '-e', 'HEAD:delete.txt')).toThrow();
    expect(repo.git('ls-tree', 'HEAD', 'mode.sh')).toMatch(/^100755 /);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('converges a lagging detached designated main checkout', () => {
    const repo = createLaggingMirror({ landings: 3, detach: true });
    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
    });

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.shas.at(-1));
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('refuses to move a detached local commit that is not reachable from main', () => {
    const repo = createConvergeRepo();
    repo.git('checkout', '-q', '-b', 'local/detached-main');
    writeFileSync(join(repo.root, 'local-only.txt'), 'preserve this commit\n');
    repo.git('add', 'local-only.txt');
    repo.git('commit', '-qm', 'local detached commit');
    const localCommit = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '--detach');
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: localCommit,
      newSha: repo.target,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'detached main checkout HEAD is not reachable from refs/heads/main; preserve it before converge',
    });
    expect(repo.git('rev-parse', 'HEAD')).toBe(localCommit);
    expect(repo.git('show', 'HEAD:local-only.txt')).toBe('preserve this commit');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
  });

  it('preserves a detached local commit when resuming an interrupted converge marker', () => {
    const repo = createConvergeRepo();
    repo.git('checkout', '-q', '-b', 'local/interrupted-converge');
    writeFileSync(join(repo.root, 'local-only.txt'), 'preserve this commit\n');
    repo.git('add', 'local-only.txt');
    repo.git('commit', '-qm', 'local detached commit');
    const localCommit = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '--detach');
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    const markerPath = join(repo.mainGitDir, 'ph-converge.json');
    const marker = JSON.stringify({ schema: 1, new: repo.target });
    writeFileSync(markerPath, marker);

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: localCommit,
      newSha: repo.target,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'detached main checkout HEAD is not reachable from refs/heads/main; preserve it before converge',
    });
    expect(repo.git('rev-parse', 'HEAD')).toBe(localCommit);
    expect(repo.git('show', 'HEAD:local-only.txt')).toBe('preserve this commit');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(readFileSync(markerPath, 'utf8')).toBe(marker);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
  });

  it('archives a locally edited lagging mirror before resetting it to main', () => {
    const repo = createLaggingMirror({ landings: 2 });
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    writeFileSync(join(repo.root, 'mode.sh'), 'local edit\n');
    writeFileSync(join(repo.root, 'stray.txt'), 'stray file\n');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.shas.at(-2),
      newSha: repo.shas.at(-1),
    });

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, recovered: true });
    expect(result.archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
    expect(repo.git('show', result.archiveRef + ':mode.sh')).toBe('local edit');
    expect(repo.git('show', result.archiveRef + ':stray.txt')).toBe('stray file');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('refuses to reset if the checkout changes after its recovery archive is written', () => {
    const repo = createLaggingMirror({ landings: 2 });
    const hooks = join(repo.mainGitDir, 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'reference-transaction'),
      '#!/bin/sh\nwhile IFS=" " read -r old new ref; do\n' +
        '  case "$ref" in refs/archive/main-checkout/*) printf "late edit\\n" > late-edit.txt; break;; esac\n' +
        'done\n',
      { mode: 0o755 }
    );
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    writeFileSync(join(repo.root, 'mode.sh'), 'local edit\n');
    const checkoutHead = repo.git('rev-parse', 'HEAD');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'main checkout changed after its recovery archive was created; preserve it before converge',
    });
    const archiveRef = repo.git('for-each-ref', '--format=%(refname)', 'refs/archive/main-checkout/');
    expect(repo.git('show', `${archiveRef}:mode.sh`)).toBe('local edit');
    expect(() => repo.git('show', `${archiveRef}:late-edit.txt`)).toThrow();
    expect(readFileSync(join(repo.root, 'late-edit.txt'), 'utf8')).toBe('late edit\n');
    expect(repo.git('rev-parse', 'HEAD')).toBe(checkoutHead);
    expect(repo.git('status', '--porcelain=v1', '--untracked-files=all')).not.toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('refuses checkout when an ignored collision appears after the recovery archive', () => {
    const repo = createConvergeRepo();
    repo.git('checkout', '-q', '--detach');
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    const hooks = join(repo.mainGitDir, 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = committed ]; then\n' +
        '  while IFS=" " read -r old new ref; do\n' +
        '    if [ "$ref" = HEAD ]; then mkdir -p nested/deep; printf "late ignored data\\n" > nested/deep/fresh.sh; break; fi\n' +
        '  done\nfi\n',
      { mode: 0o755 }
    );
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    writeFileSync(join(repo.root, 'mode.sh'), 'local edit\n');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    const archiveRef = repo.git('for-each-ref', '--format=%(refname)', 'refs/archive/main-checkout/');
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false });
    expect(result.reason).toContain('untracked working tree files would be overwritten');
    expect(readFileSync(join(repo.root, 'nested/deep/fresh.sh'), 'utf8')).toBe('late ignored data\n');
    expect(archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
    expect(repo.git('show', `${archiveRef}:mode.sh`)).toBe('local edit');
    expect(() => repo.git('show', `${archiveRef}:nested/deep/fresh.sh`)).toThrow();
    expect(repo.git('rev-parse', 'refs/heads/main')).toBe(repo.target);
    expect(repo.git('rev-parse', 'HEAD')).not.toBe(repo.target);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    const retry = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    expect(retry).toMatchObject({ ok: false });
    expect(retry.reason).toContain('new ignored collision appeared during safe converge');
    expect(readFileSync(join(repo.root, 'nested/deep/fresh.sh'), 'utf8')).toBe('late ignored data\n');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('preserves a late replacement of an already archived ignored collision', () => {
    const repo = createConvergeRepo();
    repo.git('checkout', '-q', '--detach');
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    const hooks = join(repo.mainGitDir, 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'reference-transaction'),
      '#!/bin/sh\nif [ "$1" = committed ]; then\n' +
        '  while IFS=" " read -r old new ref; do\n' +
        '    if [ "$ref" = HEAD ]; then mkdir -p nested/deep; printf "replacement ignored data\\n" > nested/deep/fresh.sh; break; fi\n' +
        '  done\nfi\n',
      { mode: 0o755 }
    );
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    writeFileSync(join(repo.root, 'mode.sh'), 'local edit\n');
    mkdirSync(join(repo.root, 'nested/deep'), { recursive: true });
    writeFileSync(join(repo.root, 'nested/deep/fresh.sh'), 'archived ignored data\n');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    const archiveRef = repo.git('for-each-ref', '--format=%(refname)', 'refs/archive/main-checkout/');
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false });
    expect(result.reason).toContain('would be overwritten by checkout');
    expect(archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
    expect(repo.git('show', `${archiveRef}:nested/deep/fresh.sh`)).toBe('archived ignored data');
    expect(readFileSync(join(repo.root, 'nested/deep/fresh.sh'), 'utf8')).toBe('replacement ignored data\n');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    const retry = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    expect(retry).toMatchObject({ ok: false });
    expect(retry.reason).toContain('ignored collision changed after its recovery archive was created');
    expect(readFileSync(join(repo.root, 'nested/deep/fresh.sh'), 'utf8')).toBe('replacement ignored data\n');
    expect(repo.git('show', `${archiveRef}:nested/deep/fresh.sh`)).toBe('archived ignored data');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('archives an ignored collision even when status reports a clean checkout', () => {
    const repo = createConvergeRepo();
    repo.git('checkout', '-q', '--detach');
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    mkdirSync(join(repo.root, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(repo.root, 'nested', 'deep', 'fresh.sh'), 'ignored local data\n');
    expect(repo.git('status', '--porcelain=v1', '--untracked-files=all')).toBe('');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, recovered: true });
    expect(repo.git('show', result.archiveRef + ':nested/deep/fresh.sh')).toBe('ignored local data');
    expect(repo.git('show', 'HEAD:nested/deep/fresh.sh')).toBe('new executable');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('refuses recovery when a new ignored collision appears after the archive is written', () => {
    const repo = createConvergeRepo();
    repo.git('checkout', '-q', '--detach');
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    const hooks = join(repo.mainGitDir, 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'reference-transaction'),
      '#!/bin/sh\nwhile IFS=" " read -r old new ref; do\n' +
        '  case "$ref" in refs/archive/main-checkout/*) mkdir -p nested/deep; printf "late ignored data\\n" > nested/deep/fresh.sh; break;; esac\n' +
        'done\n',
      { mode: 0o755 }
    );
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    writeFileSync(join(repo.root, 'mode.sh'), 'local edit\n');

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    const archiveRef = repo.git('for-each-ref', '--format=%(refname)', 'refs/archive/main-checkout/');
    expect(result).toMatchObject({
      ok: false,
      reason: 'main checkout changed after its recovery archive was created; preserve it before converge',
    });
    expect(archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
    expect(readFileSync(join(repo.root, 'nested/deep/fresh.sh'), 'utf8')).toBe('late ignored data\n');
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.base);
    expect(repo.git('show', `${archiveRef}:mode.sh`)).toBe('local edit');
    expect(() => repo.git('show', `${archiveRef}:nested/deep/fresh.sh`)).toThrow();
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it.each([
    {
      description: 'case-insensitive',
      ignoredPath: 'nested/deep/foo.txt',
      trackedPath: 'nested/deep/Foo.txt',
    },
    {
      description: 'Unicode-normalization',
      ignoredPath: 'nested/deep/cafe\u0301.txt',
      trackedPath: 'nested/deep/caf\u00e9.txt',
    },
  ])('detects ignored $description path aliases', ({ ignoredPath, trackedPath }) => {
    const root = mkdtempSync(join(tmpdir(), 'ph-path-alias-'));
    roots.push(root);
    mkdirSync(dirname(join(root, ignoredPath)), { recursive: true });
    writeFileSync(join(root, ignoredPath), 'ignored local data\n');
    const expected = existsSync(join(root, trackedPath)) ? [ignoredPath] : [];

    expect(
      findIgnoredCheckoutConflicts({ cwd: root, ignoredPaths: [ignoredPath], trackedPaths: [trackedPath] })
    ).toEqual(expected);
  });

  it('does not treat case-fold-equivalent hard links as one directory entry', () => {
    const root = mkdtempSync(join(tmpdir(), 'ph-hardlink-path-'));
    roots.push(root);
    const ignoredPath = 'Stra\u00dfe.txt';
    const trackedPath = 'STRASSE.txt';
    writeFileSync(join(root, ignoredPath), 'ignored local data\n');
    if (existsSync(join(root, trackedPath))) {
      expect(
        findIgnoredCheckoutConflicts({ cwd: root, ignoredPaths: [ignoredPath], trackedPaths: [trackedPath] })
      ).toEqual([ignoredPath]);
      return;
    }
    linkSync(join(root, ignoredPath), join(root, trackedPath));

    expect(
      findIgnoredCheckoutConflicts({ cwd: root, ignoredPaths: [ignoredPath], trackedPaths: [trackedPath] })
    ).toEqual([]);
  });

  it('fails closed when an ignored path comparison traverses a symlinked parent', () => {
    const root = mkdtempSync(join(tmpdir(), 'ph-symlink-path-'));
    roots.push(root);
    const realDirectory = join(root, 'real');
    mkdirSync(realDirectory);
    writeFileSync(join(realDirectory, 'foo.txt'), 'ignored local data\n');
    symlinkSync(realDirectory, join(root, 'alias'), 'dir');

    expect(() =>
      findIgnoredCheckoutConflicts({
        cwd: root,
        ignoredPaths: ['alias/foo.txt'],
        trackedPaths: ['alias/Foo.txt'],
      })
    ).toThrow(/symbolic-link parent/);
  });

  it.each([
    {
      description: 'case-insensitive',
      trackedPath: 'nested/deep/Foo.txt',
      ignoredPath: 'nested/deep/foo.txt',
    },
    {
      description: 'Unicode-normalization',
      trackedPath: 'nested/deep/caf\u00e9.txt',
      ignoredPath: 'nested/deep/cafe\u0301.txt',
    },
    {
      description: 'case-fold expansion that may remain distinct',
      trackedPath: 'nested/deep/STRASSE.txt',
      ignoredPath: 'nested/deep/Stra\u00dfe.txt',
    },
  ])('handles ignored $description paths according to filesystem identity', ({ trackedPath, ignoredPath }) => {
    const repo = createConvergeRepo({ trackedPath, ignorePattern: 'nested/deep/*' });
    repo.git('checkout', '-q', '--detach', repo.base);
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    mkdirSync(join(repo.root, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(repo.root, ignoredPath), 'ignored local data\n');
    writeFileSync(join(repo.root, 'nested', 'deep', 'unrelated.txt'), 'unrelated ignored data\n');
    const pathAlias = existsSync(join(repo.root, trackedPath));

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, recovered: pathAlias });
    if (pathAlias) {
      expect(result.archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
      const archivePaths = execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', result.archiveRef], {
        cwd: repo.root,
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean);
      const archivedAlias = archivePaths.find(
        (filePath) => repo.git('show', result.archiveRef + ':' + filePath) === 'ignored local data'
      );
      expect(archivedAlias).toBeDefined();
      expect(archivePaths).not.toContain('nested/deep/unrelated.txt');
    } else {
      expect(result.archiveRef ?? null).toBeNull();
      expect(readFileSync(join(repo.root, ignoredPath), 'utf8')).toBe('ignored local data\n');
    }
    expect(readFileSync(join(repo.root, 'nested', 'deep', 'unrelated.txt'), 'utf8')).toBe('unrelated ignored data\n');
    expect(readFileSync(join(repo.root, trackedPath), 'utf8')).toBe('new executable\n');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('refuses to replace an ignored directory with a tracked file', () => {
    const repo = createConvergeRepo({ trackedPath: 'nested', ignorePattern: 'nested/' });
    repo.git('checkout', '-q', '--detach', repo.base);
    repo.git('update-ref', 'refs/heads/main', repo.target, repo.base);
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
    mkdirSync(join(repo.root, 'nested'), { recursive: true });
    writeFileSync(join(repo.root, 'nested', 'local.txt'), 'ignored local data\n');
    writeFileSync(join(repo.root, 'nested', 'sibling.txt'), 'unrelated ignored data\n');
    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    const result = convergeCheckout({
      cwd: repo.root,
      gitDir: repo.mainGitDir,
      commonDir: repo.commonDir,
      oldSha: repo.base,
      newSha: repo.target,
    });

    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toMatch(/would replace ignored directory data/);
    expect(statSync(join(repo.root, 'nested')).isDirectory()).toBe(true);
    expect(readFileSync(join(repo.root, 'nested', 'local.txt'), 'utf8')).toBe('ignored local data\n');
    expect(readFileSync(join(repo.root, 'nested', 'sibling.txt'), 'utf8')).toBe('unrelated ignored data\n');
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.base);
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/archive/main-checkout')).toBe('');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });

  it('refuses to thaw a reintroduced hard link without changing its outside alias', () => {
    const repo = createRepo();
    const outsideRoot = mkdtempSync(join(tmpdir(), 'ph-thaw-outside-'));
    roots.push(outsideRoot);
    const tracked = join(repo.root, 'README.md');
    const alias = join(outsideRoot, 'outside-alias.txt');
    linkSync(tracked, alias);
    chmodSync(alias, 0o444);
    const outsideMode = statSync(alias).mode & 0o777;
    writeFileSync(
      join(repo.mainGitDir, 'ph-freeze.json'),
      JSON.stringify({
        schema: 1,
        worktreePath: repo.root,
        entries: [{ path: 'README.md', writeBits: 0o200 }],
      })
    );

    expect(() => thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir })).toThrow(/hard-linked file/);
    expect(statSync(alias).mode & 0o777).toBe(outsideMode);
  });

  it('refuses freeze-manifest paths that escape the checkout', () => {
    const repo = createRepo();
    const outsideRoot = mkdtempSync(join(tmpdir(), 'ph-thaw-path-outside-'));
    roots.push(outsideRoot);
    const outsideFile = join(outsideRoot, 'outside.txt');
    writeFileSync(outsideFile, 'preserve outside file\n', { mode: 0o444 });
    const outsideMode = statSync(outsideFile).mode & 0o777;
    for (const escapedPath of [relative(repo.root, outsideFile), outsideFile]) {
      writeFileSync(
        join(repo.mainGitDir, 'ph-freeze.json'),
        JSON.stringify({
          schema: 1,
          worktreePath: repo.root,
          entries: [{ path: escapedPath, writeBits: 0o200 }],
        })
      );

      expect(() => thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir })).toThrow(/escapes the checkout/);
      expect(statSync(outsideFile).mode & 0o777).toBe(outsideMode);
    }
  });

  it('refuses freeze-manifest paths that traverse a symlinked checkout parent', () => {
    const repo = createRepo();
    const outsideRoot = mkdtempSync(join(tmpdir(), 'ph-thaw-symlink-outside-'));
    roots.push(outsideRoot);
    const outsideFile = join(outsideRoot, 'outside.txt');
    writeFileSync(outsideFile, 'preserve symlink target\n', { mode: 0o444 });
    const outsideMode = statSync(outsideFile).mode & 0o777;
    symlinkSync(outsideRoot, join(repo.root, 'external'));
    writeFileSync(
      join(repo.mainGitDir, 'ph-freeze.json'),
      JSON.stringify({
        schema: 1,
        worktreePath: repo.root,
        entries: [{ path: 'external/outside.txt', writeBits: 0o200 }],
      })
    );

    expect(() => thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir })).toThrow(/symbolic-link parent/);
    expect(statSync(outsideFile).mode & 0o777).toBe(outsideMode);
  });

  it('freezes tracked hard links without changing outside files and never chmods symlink targets', () => {
    const repo = createRepo();
    const outsideRoot = mkdtempSync(join(tmpdir(), 'ph-freeze-outside-'));
    roots.push(outsideRoot);
    const hardTarget = join(outsideRoot, 'hard-target.txt');
    const symTarget = join(outsideRoot, 'sym-target.txt');
    writeFileSync(hardTarget, 'outside hardlink target\\n', { mode: 0o644 });
    writeFileSync(symTarget, 'outside symlink target\\n', { mode: 0o644 });
    linkSync(hardTarget, join(repo.root, 'hard-link.txt'));
    symlinkSync(symTarget, join(repo.root, 'symbolic-link.txt'));
    repo.git('add', 'hard-link.txt', 'symbolic-link.txt');
    repo.git('commit', '-qm', 'tracked aliases');
    const hardMode = statSync(hardTarget).mode & 0o777;
    const symMode = statSync(symTarget).mode & 0o777;
    const outsideInode = statSync(hardTarget).ino;

    freezeCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });

    expect(statSync(hardTarget).mode & 0o777).toBe(hardMode);
    expect(statSync(symTarget).mode & 0o777).toBe(symMode);
    expect(statSync(join(repo.root, 'hard-link.txt')).ino).not.toBe(outsideInode);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.mainGitDir })).toBe('frozen');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    writeFileSync(hardTarget, 'outside hardlink target remains writable\\n');
    writeFileSync(symTarget, 'outside symlink target remains writable\\n');
    expect(repo.git('status', '--porcelain=v1')).toBe('');
    thawCheckout({ cwd: repo.root, gitDir: repo.mainGitDir });
  });
});
