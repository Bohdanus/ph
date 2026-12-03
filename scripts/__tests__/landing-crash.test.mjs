import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { freezeCheckout, freezeStatus, thawCheckout } from '../lib/landing/converge.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';
import { land, newOwner, resolvePaths } from '../main-landing.mjs';
import { acquire } from '../lib/ph-lock/index.mjs';
import { killAtFault } from './helpers/fault.mjs';

vi.setConfig({ testTimeout: 60_000 });

const SCRIPT_DIR = resolve(import.meta.dirname, '..');
const PROJECT_DIR = resolve(SCRIPT_DIR, '..');
const LANDING_CLI = join(SCRIPT_DIR, 'main-landing.mjs');
const FREEZE_CLI = join(SCRIPT_DIR, 'main-freeze.mjs');
const LAND_RUNNER = join(SCRIPT_DIR, 'ph-land-command.mjs');
const REFERENCE_HOOK = join(PROJECT_DIR, '.husky', 'reference-transaction');
const CHAT_ID = '123e4567-e89b-12d3-a456-426614174000';
const roots = [];
const faultPoints = [
  'after-verify',
  'after-commit-tree',
  'before-update-ref',
  'after-update-ref',
  'converge-after-thaw',
  'converge-after-safe-marker',
  'legacy-converge-after-safe-marker',
  'converge-after-read-tree',
  'before-merge-release',
];

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runCli(script, args, cwd, env) {
  try {
    return execFileSync(process.execPath, [LAND_RUNNER, '--', process.execPath, script, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    }).trim();
  } catch (error) {
    throw new Error(
      'CLI failed (status=' + error.status + '):\n' + String(error.stderr ?? '') + '\n' + String(error.stdout ?? ''),
      { cause: error }
    );
  }
}

function waitForLine(child, prefix, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let output = '';
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('error', onError);
      child.off('close', onClose);
    };
    const onData = (chunk) => {
      output += chunk.toString();
      const line = output.split('\n').find((entry) => entry.startsWith(prefix));
      if (!line) return;
      cleanup();
      resolve(line);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code) => {
      cleanup();
      reject(new Error('child exited ' + code + '; got ' + output));
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('timed out waiting for ' + prefix + '; got ' + output));
    }, timeoutMs);
    child.stdout.on('data', onData);
    child.once('error', onError);
    child.once('close', onClose);
  });
}

function landingArgs(pins) {
  return [
    'land',
    '--main-sha',
    pins.mainSha,
    '--incoming-sha',
    pins.incomingSha,
    '--tree-sha',
    pins.treeSha,
    '--branch',
    pins.branch,
    '--chat',
    CHAT_ID,
  ];
}

function mergeTree(cwd, mainSha, incomingSha) {
  return git(cwd, 'merge-tree', '--write-tree', '--merge-base=' + mainSha, mainSha, incomingSha).split(/\s+/)[0];
}

function createCrashRepo({ syncCandidate = false, emptyCandidate = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ph-landing-crash-'));
  roots.push(root);
  const commonDir = join(root, '.git');
  mkdirSync(join(root, '.kilo', 'worktrees'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.kilo/\n');
  writeFileSync(join(root, 'README.md'), 'base\n');
  writeFileSync(join(root, 'AGENTS.md'), 'fixture root\\n');
  git(root, 'init', '--quiet', '--initial-branch=main');
  git(root, 'config', 'user.name', 'Orchestration Crash Test');
  git(root, 'config', 'user.email', 'orchestration-crash@example.invalid');
  git(root, 'add', '.gitignore', 'AGENTS.md', 'README.md');
  git(root, 'commit', '--quiet', '-m', 'base');
  let mainSha = git(root, 'rev-parse', 'refs/heads/main');

  const firstPath = join(root, '.kilo', 'worktrees', 'first');
  git(root, 'worktree', 'add', '--quiet', '-b', 'task/crash-first', firstPath, mainSha);
  if (emptyCandidate) {
    git(firstPath, 'commit', '--quiet', '--allow-empty', '-m', 'empty candidate');
  } else {
    writeFileSync(join(firstPath, 'first.txt'), 'first candidate\\\n');
    git(firstPath, 'add', 'first.txt');
    git(firstPath, 'commit', '--quiet', '-m', 'first candidate');
  }
  if (syncCandidate) {
    writeFileSync(join(root, 'main-only.txt'), 'main update\\\n');
    git(root, 'add', 'main-only.txt');
    git(root, 'commit', '--quiet', '-m', 'advance main');
    mainSha = git(root, 'rev-parse', 'refs/heads/main');
    git(firstPath, 'merge', '--quiet', '--no-ff', '--no-edit', 'main');
  }
  const incomingSha = git(firstPath, 'rev-parse', 'HEAD');
  const firstPins = {
    mainSha,
    incomingSha,
    treeSha: mergeTree(root, mainSha, incomingSha),
    branch: 'task/crash-first',
  };

  expect(registerMainWorktree(root, { required: true })).toBe(true);
  const hooksDir = join(commonDir, 'ph-test-hooks');
  mkdirSync(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, 'reference-transaction');
  copyFileSync(REFERENCE_HOOK, hookPath);
  chmodSync(hookPath, 0o755);
  git(root, 'config', 'core.hooksPath', hooksDir);

  const lockDir = join(commonDir, 'ph-test-locks');
  const env = { PH_LOCK_DIR: lockDir, PH_LANDING_MODE: 'cas' };
  freezeCheckout({ cwd: root, gitDir: commonDir });

  return { root, commonDir, lockDir, mainSha, firstPins, env };
}

function addFollowupCandidate(repo) {
  const currentMain = git(repo.root, 'rev-parse', 'refs/heads/main');
  const branch = 'task/crash-followup';
  const path = join(repo.root, '.kilo', 'worktrees', 'followup');
  git(repo.root, 'worktree', 'add', '--quiet', '-b', branch, path, currentMain);
  writeFileSync(join(path, 'followup.txt'), 'followup candidate\\\n');
  git(path, 'add', 'followup.txt');
  git(path, 'commit', '--quiet', '-m', 'followup candidate');
  const incomingSha = git(path, 'rev-parse', 'HEAD');
  return {
    mainSha: currentMain,
    incomingSha,
    treeSha: mergeTree(repo.root, currentMain, incomingSha),
    branch,
  };
}

function expectNoGitOperationResidue(repo) {
  for (const marker of ['MERGE_HEAD', 'AUTO_MERGE', 'index.lock', 'ph-converge.json']) {
    const gitPath = git(repo.root, 'rev-parse', '--git-path', marker);
    expect(existsSync(resolve(repo.root, gitPath)), marker).toBe(false);
  }
}

function expectValidLanding(repo, mainSha, pins) {
  const parents = git(repo.root, 'rev-list', '--parents', '-n', '1', mainSha).split(/\s+/).slice(1);
  expect(parents).toEqual([pins.mainSha, pins.incomingSha]);
  expect(git(repo.root, 'rev-parse', mainSha + '^{tree}')).toBe(pins.treeSha);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      thawCheckout({ cwd: root, gitDir: join(root, '.git') });
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

const crashDescribe = process.platform === 'win32' ? describe.skip : describe;
crashDescribe('real CLI landing crash matrix', () => {
  it('rejects empty legacy candidates synced through a second parent', async () => {
    const repo = createCrashRepo({ syncCandidate: true, emptyCandidate: true });
    const originalMode = process.env.PH_LANDING_MODE;
    process.env.PH_LANDING_MODE = 'legacy';
    const release = vi.fn(async () => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await land(
        resolvePaths(repo.root),
        {
          'main-sha': repo.firstPins.mainSha,
          'incoming-sha': repo.firstPins.incomingSha,
          'tree-sha': repo.firstPins.treeSha,
          branch: repo.firstPins.branch,
          chat: CHAT_ID,
        },
        repo.root,
        {
          acquireLock: async () => ({ protected: true, release }),
          watcherStarter: async () => {},
        }
      );
      expect(result).toBe(1);
      expect(stderr.mock.calls.flat().join('')).toContain('candidate merge has no tree changes');
      expect(release).toHaveBeenCalledOnce();
    } finally {
      stderr.mockRestore();
      if (originalMode === undefined) delete process.env.PH_LANDING_MODE;
      else process.env.PH_LANDING_MODE = originalMode;
    }

    expect(git(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.mainSha);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  it('refuses a landing when the serializing land lock is unprotected', async () => {
    const repo = createCrashRepo();
    const originalMode = process.env.PH_LANDING_MODE;
    process.env.PH_LANDING_MODE = 'cas';
    const release = vi.fn(async () => {});
    try {
      await expect(
        land(
          resolvePaths(repo.root),
          {
            'main-sha': repo.firstPins.mainSha,
            'incoming-sha': repo.firstPins.incomingSha,
            'tree-sha': repo.firstPins.treeSha,
            branch: repo.firstPins.branch,
            chat: 'ses_0123456789ABCDEF0123456789',
          },
          repo.root,
          {
            acquireLock: async () => ({ protected: false, release }),
          }
        )
      ).rejects.toThrow(/land lock is unavailable/);
    } finally {
      if (originalMode === undefined) delete process.env.PH_LANDING_MODE;
      else process.env.PH_LANDING_MODE = originalMode;
    }

    expect(release).toHaveBeenCalledOnce();
    expect(git(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.mainSha);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  it('self-heals CAS status while the CLI supervisor already owns the land slot', () => {
    const repo = createCrashRepo();
    const emptyHooks = join(repo.commonDir, 'empty-hooks');
    mkdirSync(emptyHooks, { recursive: true });
    git(repo.root, '-c', 'core.hooksPath=' + emptyHooks, 'update-ref', 'refs/heads/main', repo.firstPins.incomingSha);

    const status = JSON.parse(
      runCli(LANDING_CLI, ['status', '--json'], repo.root, {
        ...repo.env,
        PH_LANDING_MODE: 'cas',
        PH_LOCK_MAX_WAIT: '5s',
      })
    );
    expect(status.mainCheckout).toMatchObject({
      behind: false,
      head: repo.firstPins.incomingSha,
      ref: repo.firstPins.incomingSha,
    });
    expect(status.mainCheckout.convergeError).toBeUndefined();
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  it('starts the detached recovery watcher without taking an occupied land slot', async () => {
    const repo = createCrashRepo();
    const paths = resolvePaths(repo.root);
    const owner = newOwner({ ...repo.firstPins, chatId: CHAT_ID }, 'landing', repo.root);
    mkdirSync(paths.lockDir, { recursive: true });
    writeFileSync(join(paths.lockDir, 'owner.json'), JSON.stringify(owner));

    const env = { ...process.env, ...repo.env };
    delete env.PH_LOCK_MAX_WAIT;
    delete env.PH_LAND_HELD;
    const held = await acquire('land', { env, cwd: repo.root, command: 'watcher-startup-test', log: () => {} });
    expect(held.protected).toBe(true);
    const watcher = spawn(process.execPath, [LANDING_CLI, 'watch', owner.leaseId], {
      cwd: repo.root,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = new Promise((resolvePromise) => watcher.once('close', resolvePromise));
    try {
      expect(await waitForLine(watcher, 'KILO_MAIN_LANDING_WATCHER_READY:', 2_000)).toBe(
        'KILO_MAIN_LANDING_WATCHER_READY:' + owner.leaseId
      );
    } finally {
      if (watcher.pid) {
        try {
          process.kill(-watcher.pid, 'SIGKILL');
        } catch {}
      }
      await closed;
      await held.release();
    }
  });

  it('aborts a pristine hook-refused merge when main:converge recovers abandoned state', () => {
    const repo = createCrashRepo();
    thawCheckout({ cwd: repo.root, gitDir: repo.commonDir });
    const before = git(repo.root, 'rev-parse', 'refs/heads/main');
    const refused = spawnSync('git', ['merge', '--no-ff', '--no-edit', repo.firstPins.branch], {
      cwd: repo.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(refused.status).not.toBe(0);
    expect(existsSync(join(repo.commonDir, 'MERGE_HEAD'))).toBe(true);

    const recovered = JSON.parse(runCli(FREEZE_CLI, ['converge'], repo.root, repo.env));
    expect(recovered).toMatchObject({ ok: true, abortedRefusedMerge: true });
    expect(recovered.archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
    expect(git(repo.root, 'cat-file', '-e', recovered.archiveRef + '^{commit}')).toBe('');
    expect(git(repo.root, 'rev-parse', 'refs/heads/main')).toBe(before);
    expectNoGitOperationResidue(repo);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  it.each(['freeze-after-plan', 'freeze-after-entry'])(
    'keeps a frozen main checkout closed after SIGKILL at %s',
    async (point) => {
      const repo = createCrashRepo();
      const killed = await killAtFault(process.execPath, [LAND_RUNNER, '--', process.execPath, FREEZE_CLI, 'freeze'], {
        cwd: repo.root,
        env: repo.env,
        point,
      });
      expect(killed.signal).toBe('SIGKILL');
      expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');

      runCli(FREEZE_CLI, ['freeze'], repo.root, repo.env);
      expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
      expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    }
  );

  it('removes an old index.lock only with a dead owner and no live open writer', async () => {
    const repo = createCrashRepo();
    const indexLock = join(repo.commonDir, 'index.lock');
    writeFileSync(indexLock, 'test lock');
    const blocked = spawnSync(process.execPath, [FREEZE_CLI, 'converge'], {
      cwd: repo.root,
      env: { ...process.env, ...repo.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain('younger than 10 seconds');
    expect(existsSync(indexLock)).toBe(true);

    const old = new Date(Date.now() - 15_000);
    utimesSync(indexLock, old, old);
    const noOwner = spawnSync(process.execPath, [FREEZE_CLI, 'converge'], {
      cwd: repo.root,
      env: { ...process.env, ...repo.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(noOwner.status).toBe(1);
    expect(noOwner.stdout).toContain('no dead orchestration recovery owner');
    expect(existsSync(indexLock)).toBe(true);

    writeFileSync(
      join(repo.commonDir, 'ph-converge.json'),
      JSON.stringify({
        schema: 1,
        old: repo.mainSha,
        new: repo.mainSha,
        pid: 2_147_483_647,
        processStartToken: 'dead-owner',
      })
    );
    const holder = spawn(
      process.execPath,
      [
        '-e',
        "const fs = require('node:fs'); fs.openSync(process.argv[1], 'r'); console.log('OPEN'); setInterval(() => {}, 1000);",
        indexLock,
      ],
      { cwd: repo.root, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('live index.lock holder did not start')), 5000);
      holder.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (output.includes('OPEN')) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      holder.once('close', (code) => {
        clearTimeout(timer);
        reject(new Error('index.lock holder exited ' + code));
      });
    });
    const liveOwner = spawnSync(process.execPath, [FREEZE_CLI, 'converge'], {
      cwd: repo.root,
      env: { ...process.env, ...repo.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(liveOwner.status).toBe(1);
    expect(liveOwner.stdout).toContain('still has a live writer');
    expect(existsSync(indexLock)).toBe(true);
    holder.kill('SIGTERM');
    await new Promise((resolve) => holder.once('close', resolve));

    const recovered = JSON.parse(runCli(FREEZE_CLI, ['converge'], repo.root, repo.env));
    expect(recovered).toMatchObject({ ok: true });
    expect(existsSync(indexLock)).toBe(false);
    expectNoGitOperationResidue(repo);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  it.each([
    ['AUTO_MERGE', 'ambiguous'],
    ['SQUASH_MSG', 'non-abortable'],
  ])('archives and preserves %s instead of resetting it', (markerName, description) => {
    const repo = createCrashRepo();
    thawCheckout({ cwd: repo.root, gitDir: repo.commonDir });
    writeFileSync(join(repo.root, 'README.md'), 'operator recovery evidence\n');
    writeFileSync(join(repo.commonDir, markerName), 'unresolved operation\n');

    const before = git(repo.root, 'rev-parse', 'refs/heads/main');
    const result = spawnSync(process.execPath, [FREEZE_CLI, 'converge'], {
      cwd: repo.root,
      env: { ...process.env, ...repo.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(result.status).toBe(1);
    const outcome = JSON.parse(result.stdout);
    expect(outcome.ok).toBe(false);
    expect(outcome.archiveRef).toMatch(/^refs\/archive\/main-checkout\//);
    expect(outcome.reason).toContain(description);
    expect(git(repo.root, 'rev-parse', 'refs/heads/main')).toBe(before);
    expect(git(repo.root, 'show', outcome.archiveRef + ':README.md')).toBe('operator recovery evidence');
    expect(git(repo.root, 'show', 'HEAD:README.md')).toBe('base');
    expect(existsSync(join(repo.commonDir, markerName))).toBe(true);
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
    expect(existsSync(join(repo.commonDir, 'ph-residue-recovery.json'))).toBe(true);
  });

  it.each([
    'residue-after-journal',
    'residue-after-archive',
    'residue-after-thaw',
    'residue-after-abort',
    'residue-before-freeze',
    'freeze-after-entry',
    'residue-after-freeze',
  ])('resumes hook-refused merge recovery after SIGKILL at %s', async (point) => {
    const repo = createCrashRepo();
    thawCheckout({ cwd: repo.root, gitDir: repo.commonDir });
    const refused = spawnSync('git', ['merge', '--no-ff', '--no-edit', repo.firstPins.branch], {
      cwd: repo.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(refused.status).not.toBe(0);
    expect(existsSync(join(repo.commonDir, 'MERGE_HEAD'))).toBe(true);

    const killed = await killAtFault(process.execPath, [LAND_RUNNER, '--', process.execPath, FREEZE_CLI, 'converge'], {
      cwd: repo.root,
      env: repo.env,
      point,
    });
    expect(killed.signal).toBe('SIGKILL');

    const recovered = JSON.parse(runCli(FREEZE_CLI, ['converge'], repo.root, repo.env));
    expect(recovered).toMatchObject({ ok: true, recovered: true, abortedRefusedMerge: true });
    expectNoGitOperationResidue(repo);
    expect(existsSync(join(repo.commonDir, 'ph-residue-recovery.json'))).toBe(false);
    expect(git(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.mainSha);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  it.each(faultPoints)('recovers and lands again after SIGKILL at %s', async (scenario) => {
    const repo = createCrashRepo();
    const legacyJournal = scenario === 'legacy-converge-after-safe-marker';
    const point = legacyJournal ? 'converge-after-safe-marker' : scenario;
    const killed = await killAtFault(
      process.execPath,
      [LAND_RUNNER, '--', process.execPath, LANDING_CLI, ...landingArgs(repo.firstPins)],
      {
        cwd: repo.root,
        env: repo.env,
        point,
      }
    );
    expect(killed.signal).toBe('SIGKILL');
    if (point === 'converge-after-safe-marker') {
      expect(git(repo.root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
      expect(git(repo.root, 'rev-parse', 'HEAD')).not.toBe(repo.mainSha);
      expect(git(repo.root, 'write-tree')).toBe(git(repo.root, 'rev-parse', repo.mainSha + '^{tree}'));
      if (legacyJournal) {
        const markerPath = join(repo.commonDir, 'ph-converge.json');
        const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
        expect(marker.phase).toBe('prepared');
        delete marker.phase;
        delete marker.indexBase;
        writeFileSync(markerPath, JSON.stringify(marker));
      }
    }

    const recovered = runCli(FREEZE_CLI, ['converge'], repo.root, repo.env);
    expect(recovered).toContain('"ok":true');
    expectNoGitOperationResidue(repo);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
    expect(existsSync(join(repo.commonDir, 'ph-landing', 'token'))).toBe(false);

    const afterRecovery = git(repo.root, 'rev-parse', 'refs/heads/main');
    if (afterRecovery === repo.mainSha) {
      expect(git(repo.root, 'rev-parse', afterRecovery + '^{tree}')).toBe(
        git(repo.root, 'rev-parse', repo.mainSha + '^{tree}')
      );
    } else {
      expectValidLanding(repo, afterRecovery, repo.firstPins);
    }

    const followupPins = addFollowupCandidate(repo);
    const landed = runCli(LANDING_CLI, landingArgs(followupPins), repo.root, repo.env);
    expect(landed).toContain('"status":"landed"');
    const finalMain = git(repo.root, 'rev-parse', 'refs/heads/main');
    expectValidLanding(repo, finalMain, followupPins);
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
  });

  // I12: no explicit converge runs between the kill and the next landing, so the
  // next landing must heal the stale mirror itself instead of being refused.
  it.each(['after-update-ref', 'converge-after-freeze'])(
    'heals the mirror before the next landing after %s',
    async (point) => {
      const repo = createCrashRepo();
      const killed = await killAtFault(
        process.execPath,
        [LAND_RUNNER, '--', process.execPath, LANDING_CLI, ...landingArgs(repo.firstPins)],
        { cwd: repo.root, env: repo.env, point }
      );
      expect(killed.signal).toBe('SIGKILL');
      const firstLanding = git(repo.root, 'rev-parse', 'refs/heads/main');
      expectValidLanding(repo, firstLanding, repo.firstPins);
      const status = git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all');
      if (point === 'converge-after-freeze') {
        expect(status).toBe('');
        expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
        expect(existsSync(join(repo.commonDir, 'ph-converge.json'))).toBe(true);
      } else {
        expect(status).not.toBe('');
      }

      const followupPins = addFollowupCandidate(repo);
      const landed = runCli(LANDING_CLI, landingArgs(followupPins), repo.root, repo.env);
      expect(landed).toContain('"status":"landed"');
      expect(landed).not.toContain('deferred');
      const finalMain = git(repo.root, 'rev-parse', 'refs/heads/main');
      expectValidLanding(repo, finalMain, followupPins);
      expectNoGitOperationResidue(repo);
      expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
      expect(git(repo.root, 'rev-parse', 'HEAD')).toBe(finalMain);
      expect(freezeStatus({ cwd: repo.root, gitDir: repo.commonDir })).toBe('frozen');
    }
  );
  it('refuses a follow-up landing when mirror recovery fails and preserves the evidence', () => {
    const repo = createCrashRepo();
    const followupPins = addFollowupCandidate(repo);
    const markerPath = join(repo.commonDir, 'ph-converge.json');
    const invalidMarker = JSON.stringify({ schema: 2, new: 'invalid' });
    writeFileSync(markerPath, invalidMarker);
    thawCheckout({ cwd: repo.root, gitDir: repo.commonDir });
    writeFileSync(join(repo.root, 'README.md'), 'operator recovery evidence\n');

    const result = spawnSync(
      process.execPath,
      [LAND_RUNNER, '--', process.execPath, LANDING_CLI, ...landingArgs(followupPins)],
      {
        cwd: repo.root,
        env: { ...process.env, ...repo.env },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      }
    );

    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toContain('main mirror recovery failed');
    expect(git(repo.root, 'rev-parse', 'refs/heads/main')).toBe(repo.mainSha);
    expect(git(repo.root, 'diff', '--', 'README.md')).toContain('operator recovery evidence');
    expect(git(repo.root, 'status', '--porcelain=v1', '--untracked-files=all')).not.toBe('');
    expect(readFileSync(markerPath, 'utf8')).toBe(invalidMarker);
  });
});
