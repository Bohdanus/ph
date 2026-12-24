import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  activityFile,
  currentBranch,
  currentGitDir,
  ensureOwnerRecord,
  evaluateActivity,
  readOwnerRecord,
  touchActivity,
} from '../lib/ownership/index.mjs';
import { createArchiveSnapshot, pruneArchiveRefs } from '../lib/ownership/archive.mjs';
import { inspectAbandonedWorktree } from '../dispose-worktree.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';

vi.setConfig({ testTimeout: 60_000 });

const roots = [];

function createRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ph-owner-test-'));
  roots.push(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const gitRaw = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const gitBuffer = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Ownership Test');
  git('config', 'user.email', 'ownership@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.kilo/\n');
  writeFileSync(join(root, 'README.md'), 'base bytes\\n');
  git('add', '.gitignore', 'README.md');
  git('commit', '-qm', 'base');
  expect(registerMainWorktree(root, { required: true })).toBe(true);
  return { root, git, gitRaw, gitBuffer };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The two process-scan cases below pin the macOS lsof/ps path. On Linux the /proc scan fails
// closed (`unknown`) as soon as any other user's process is unreadable, which on a CI runner is
// always true of pid 1, so a `clear` result cannot be asserted there.
const onMacOS = it.runIf(process.platform === 'darwin');

describe('worktree ownership and archives', () => {
  onMacOS('does not report its own process scan when called from inside the scanned worktree', () => {
    const root = mkdtempSync(join(tmpdir(), 'ph-owner-scan-'));
    roots.push(root);
    const moduleUrl = pathToFileURL(resolve(import.meta.dirname, '../lib/ownership/index.mjs')).href;
    const script = [
      `const { findProcessesInWorktree } = await import(${JSON.stringify(moduleUrl)});`,
      'const result = findProcessesInWorktree(process.cwd(), { allowPids: new Set([process.pid]) });',
      'process.stdout.write(JSON.stringify(result));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(JSON.parse(output)).toEqual({ status: 'clear', pids: [] });
  });

  onMacOS('treats the shell that launched the scan from inside the worktree as its own ancestor', () => {
    const root = mkdtempSync(join(tmpdir(), 'ph-owner-parent-'));
    roots.push(root);
    const moduleUrl = pathToFileURL(resolve(import.meta.dirname, '../lib/ownership/index.mjs')).href;
    const script = [
      `const { currentAncestorPids, findProcessesInWorktree } = await import(${JSON.stringify(moduleUrl)});`,
      'const result = findProcessesInWorktree(process.cwd(), { allowPids: currentAncestorPids() });',
      'process.stdout.write(JSON.stringify(result));',
    ].join('\n');
    // The trailing `:` stops the shell from exec-ing node, so the shell stays alive
    // as a parent whose cwd is inside the scanned directory, as `npm run` does.
    const output = execFileSync('/bin/sh', ['-c', '"$0" --input-type=module -e "$1"; :', process.execPath, script], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(JSON.parse(output)).toEqual({ status: 'clear', pids: [] });
  });

  it('accepts the Copilot SDK host session URI in owner records', () => {
    const repo = createRepo();
    const taskPath = join(repo.root, '.kilo', 'worktrees', 'copilot-owned');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '--quiet', '-b', 'task/copilot-owned', taskPath, 'main');

    const nativeChatId = 'ahp-session:/01234567-89ab-4def-8123-456789abcdef';
    const record = ensureOwnerRecord({
      worktreePath: taskPath,
      gitDir: currentGitDir(taskPath),
      branch: currentBranch(taskPath),
      host: 'copilot',
      nativeChatId,
    });

    expect(record.nativeChatId).toBe(nativeChatId);
    expect(() =>
      ensureOwnerRecord({
        worktreePath: taskPath,
        gitDir: currentGitDir(taskPath),
        branch: currentBranch(taskPath),
        host: 'codex',
        nativeChatId: '01234567-89ab-4def-8123-456789abcdef',
      })
    ).toThrow('owner record host does not match the requested host');
    expect(() =>
      ensureOwnerRecord({
        worktreePath: taskPath,
        gitDir: currentGitDir(taskPath),
        branch: currentBranch(taskPath),
        host: 'copilot',
        nativeChatId: 'ahp-session:/11234567-89ab-4def-8123-456789abcdef',
      })
    ).toThrow('owner record nativeChatId does not match the requested chat');
  });

  it('rejects a host-native chat ID that does not match the owner host before writing', () => {
    const repo = createRepo();
    const taskPath = join(repo.root, '.kilo', 'worktrees', 'mismatched-owner');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '--quiet', '-b', 'task/mismatched-owner', taskPath, 'main');
    const gitDir = currentGitDir(taskPath);

    expect(() =>
      ensureOwnerRecord({
        worktreePath: taskPath,
        gitDir,
        branch: currentBranch(taskPath),
        host: 'kilo',
        nativeChatId: 'ahp-session:/01234567-89ab-4def-8123-456789abcdef',
      })
    ).toThrow('PH_NATIVE_CHAT_ID must match the declared host');
    expect(readOwnerRecord(gitDir)).toBeNull();
  });

  describe('when another adopter publishes between the absence check and the hard link', () => {
    const chatA = '01234567-89ab-4def-8123-456789abcdef';
    const chatB = '11234567-89ab-4def-8123-456789abcdef';

    // The link seam is the barrier: the late contender has already seen no owner file when `publish` runs.
    function race(publish, late) {
      const repo = createRepo();
      const taskPath = join(repo.root, '.kilo', 'worktrees', 'raced');
      mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
      repo.git('worktree', 'add', '--quiet', '-b', 'task/raced', taskPath, 'main');
      const gitDir = currentGitDir(taskPath);
      const target = { worktreePath: taskPath, gitDir, branch: currentBranch(taskPath) };
      const path = join(gitDir, 'ph-owner.json');
      let links = 0;
      let published;
      let record = null;
      let error = null;
      try {
        record = ensureOwnerRecord({
          ...target,
          ...late,
          link: (from, to) => {
            links += 1;
            expect(existsSync(path)).toBe(false);
            publish(target, path);
            published = readFileSync(path);
            linkSync(from, to);
          },
        });
      } catch (caught) {
        error = caught;
      }
      expect(links).toBe(1);
      expect(readFileSync(path)).toEqual(published);
      expect(statSync(path).nlink).toBe(1);
      expect(readdirSync(gitDir).filter((name) => name.startsWith('ph-owner'))).toEqual(['ph-owner.json']);
      return { record, error, path, target };
    }

    const winnerIs = (identity) => (target) => ensureOwnerRecord({ ...target, ...identity });

    it.each([
      ['chat', { host: 'codex', nativeChatId: chatA }],
      ['unknown chat', { host: 'codex', nativeChatId: null }],
    ])('returns the published record to the same %s', (_label, identity) => {
      const { record, error, path, target } = race(winnerIs(identity), identity);
      expect(error).toBeNull();
      expect(record).toEqual(JSON.parse(readFileSync(path, 'utf8')));
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(ensureOwnerRecord({ ...target, ...identity })).toEqual(record);
    });

    it.each([
      ['another chat', chatA, 'codex', chatB, 'owner record nativeChatId does not match the requested chat'],
      ['a winner with no chat', null, 'codex', chatB, 'owner record nativeChatId does not match the requested chat'],
      ['a requester with no chat', chatA, 'codex', null, 'owner record nativeChatId does not match the requested chat'],
      [
        'another host',
        chatA,
        'copilot',
        'ahp-session:/' + chatA,
        'owner record host does not match the requested host',
      ],
      ['another host with no chats', null, 'kilo', null, 'owner record host does not match the requested host'],
    ])('refuses %s with the same error as a pre-existing record', (_label, winnerChat, host, nativeChatId, message) => {
      const late = { host, nativeChatId };
      const { record, error, path, target } = race(winnerIs({ host: 'codex', nativeChatId: winnerChat }), late);
      expect(record).toBeNull();
      expect(error?.message).toBe(message);
      expect(error.message).not.toContain(JSON.parse(readFileSync(path, 'utf8')).token);
      expect(() => ensureOwnerRecord({ ...target, ...late })).toThrow(message);
    });

    it('refuses a corrupt published record without replacing it', () => {
      const { record, error } = race((_target, path) => writeFileSync(path, '{}\n', { flag: 'wx', mode: 0o600 }), {
        host: 'codex',
        nativeChatId: chatA,
      });
      expect(record).toBeNull();
      expect(error?.message).toBe('owner record schema is unsupported');
    });

    it('refuses when the published record is gone before it can be read', () => {
      const repo = createRepo();
      const gitDir = currentGitDir(repo.root);
      expect(() =>
        ensureOwnerRecord({
          worktreePath: repo.root,
          gitDir,
          branch: 'main',
          host: 'codex',
          nativeChatId: chatA,
          link: () => {
            throw Object.assign(new Error('injected'), { code: 'EEXIST' });
          },
        })
      ).toThrow('owner record schema is unsupported');
      expect(readdirSync(gitDir).filter((name) => name.startsWith('ph-owner'))).toEqual([]);
    });
  });

  it('archives staged, unstaged, and untracked bytes without changing the real index or stash', () => {
    const repo = createRepo();
    repo.git('checkout', '-q', '-b', 'task/archive');
    writeFileSync(join(repo.root, 'README.md'), 'staged bytes\\n');
    repo.git('add', 'README.md');
    writeFileSync(join(repo.root, 'README.md'), 'final working bytes\\n');
    const untracked = Buffer.from([0, 1, 2, 10, 127, 255]);
    writeFileSync(join(repo.root, 'scratch.bin'), untracked);
    const indexPath = join(repo.root, '.git', 'index');
    const indexBefore = createHash('sha256').update(readFileSync(indexPath)).digest('hex');
    const stashBefore = repo.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/stash');
    const statusBefore = repo.gitRaw('status', '--porcelain=v1', '-z', '--untracked-files=all');

    const archived = createArchiveSnapshot({
      worktreePath: repo.root,
      branch: 'task/archive',
      now: new Date('2026-11-28T12:00:00.000Z'),
    });

    expect(archived.ref).toBe('refs/archive/20261128/task/archive');
    expect(repo.git('rev-list', '--parents', '-n', '1', archived.commit).split(' ').slice(1)).toHaveLength(1);
    expect(repo.gitRaw('show', archived.commit + ':README.md')).toBe('final working bytes\\n');
    expect(repo.gitBuffer('show', archived.commit + ':scratch.bin')).toEqual(untracked);
    expect(createHash('sha256').update(readFileSync(indexPath)).digest('hex')).toBe(indexBefore);
    expect(repo.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/stash')).toBe(stashBefore);
    expect(repo.gitRaw('status', '--porcelain=v1', '-z', '--untracked-files=all')).toBe(statusBefore);

    const restoredPath = join(tmpdir(), 'ph-owner-restore-' + process.pid + '-' + roots.length);
    roots.push(restoredPath);
    repo.git('worktree', 'add', '--quiet', '--detach', restoredPath, archived.commit);
    expect(readFileSync(join(restoredPath, 'README.md'))).toEqual(Buffer.from('final working bytes\\n'));
    expect(readFileSync(join(restoredPath, 'scratch.bin'))).toEqual(untracked);
  });

  it('self-disposes only from an owned task worktree and preserves its uncommitted state in a ref', () => {
    const repo = createRepo();
    const taskPath = join(repo.root, '.kilo', 'worktrees', 'self-owned');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '--quiet', '-b', 'task/self-owned', taskPath, 'main');
    const branch = currentBranch(taskPath);
    const gitDir = currentGitDir(taskPath);
    ensureOwnerRecord({ worktreePath: taskPath, gitDir, branch, host: 'codex', nativeChatId: null });
    writeFileSync(join(taskPath, 'README.md'), 'owned dirty bytes\\n');
    writeFileSync(join(taskPath, 'untracked.txt'), 'owned untracked bytes\\n');

    const moduleUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'dispose-worktree.mjs')).href;
    const childScript = [
      'import { disposeOwnedSelf } from ' + JSON.stringify(moduleUrl) + ';',
      "disposeOwnedSelf({ cwd: process.cwd(), getAncestors: () => new Set([process.pid]), inspectProcesses: () => ({ status: 'clear', pids: [] }) });",
    ].join('\n');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: taskPath,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    expect(child.error?.message).toBeUndefined();
    expect(child.status, child.stderr + child.stdout).toBe(0);
    expect(readFileSync(join(repo.root, 'README.md'), 'utf8')).toBe('base bytes\\n');
    expect(repo.git('show-ref', '--verify', 'refs/heads/task/self-owned')).toBeTruthy();
    const ref = repo.git('for-each-ref', '--format=%(refname)', 'refs/archive', '--sort=refname');
    expect(ref).toContain('refs/archive/');
    const archive = repo.git('for-each-ref', '--format=%(objectname)', 'refs/archive').split('\\n')[0];
    expect(repo.gitRaw('show', archive + ':README.md')).toBe('owned dirty bytes\\n');
    expect(repo.gitRaw('show', archive + ':untracked.txt')).toBe('owned untracked bytes\\n');
  });

  it('lets the owner dispose a clean worktree by path despite a lone stale AUTO_MERGE, and still refuses a real marker', () => {
    const repo = createRepo();
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    const make = (name) => {
      const taskPath = join(repo.root, '.kilo', 'worktrees', name);
      repo.git('worktree', 'add', '--quiet', '-b', 'task/' + name, taskPath, 'main');
      const gitDir = currentGitDir(taskPath);
      ensureOwnerRecord({
        worktreePath: taskPath,
        gitDir,
        branch: currentBranch(taskPath),
        host: 'codex',
        nativeChatId: null,
      });
      return { taskPath, gitDir };
    };
    const moduleUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'dispose-worktree.mjs')).href;
    const run = (taskPath) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import { disposeOwnedSelf } from ' +
            JSON.stringify(moduleUrl) +
            ';disposeOwnedSelf({ cwd: ' +
            JSON.stringify(taskPath) +
            ", getAncestors: () => new Set([process.pid]), inspectProcesses: () => ({ status: 'clear', pids: [] }) });",
        ],
        { cwd: repo.root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );

    const stale = make('stale-auto-merge');
    writeFileSync(join(stale.gitDir, 'AUTO_MERGE'), repo.git('rev-parse', 'HEAD') + '\n');
    const ok = run(stale.taskPath);
    expect(ok.status, ok.stderr + ok.stdout).toBe(0);
    expect(existsSync(stale.taskPath)).toBe(false);

    const real = make('real-marker');
    writeFileSync(join(real.gitDir, 'MERGE_HEAD'), repo.git('rev-parse', 'HEAD') + '\n');
    const refused = run(real.taskPath);
    expect(refused.status).not.toBe(0);
    expect(existsSync(real.taskPath)).toBe(true);
  });

  it('refuses abandoned disposal when process liveness is unknown', () => {
    const repo = createRepo();
    const taskPath = join(repo.root, '.kilo', 'worktrees', 'unknown-process');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '--quiet', '-b', 'task/unknown-process', taskPath, 'main');
    const gitDir = currentGitDir(taskPath);
    ensureOwnerRecord({
      worktreePath: taskPath,
      gitDir,
      branch: currentBranch(taskPath),
      host: 'codex',
      nativeChatId: null,
    });
    const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
    touchActivity({ cwd: taskPath, now: stale });
    for (const path of [join(gitDir, 'index'), join(gitDir, 'logs', 'HEAD'), activityFile(gitDir)]) {
      utimesSync(path, stale, stale);
    }

    const result = inspectAbandonedWorktree(repo.root, taskPath, Date.now(), {
      getAncestors: () => new Set([process.pid]),
      scanActivityProcesses: () => ({ status: 'clear', pids: [] }),
      inspectProcesses: () => ({ status: 'unknown', reason: 'injected process scan failure', pids: [] }),
    });

    expect(result.candidate).toBeNull();
    expect(result.reason).toContain('process liveness is unknown');
    expect(result.reason).toContain('injected process scan failure');
  });

  it('does not report an old worktree as abandoned when the process check is unknown', () => {
    const repo = createRepo();
    const taskPath = join(repo.root, '.kilo', 'worktrees', 'unknown-owner');
    mkdirSync(join(repo.root, '.kilo', 'worktrees'), { recursive: true });
    repo.git('worktree', 'add', '--quiet', '-b', 'task/unknown-owner', taskPath, 'main');
    const gitDir = currentGitDir(taskPath);
    ensureOwnerRecord({
      worktreePath: taskPath,
      gitDir,
      branch: currentBranch(taskPath),
      host: 'codex',
      nativeChatId: null,
    });
    const stale = new Date('2026-11-26T00:00:00.000Z');
    touchActivity({ cwd: taskPath, now: stale });
    for (const path of [join(gitDir, 'index'), join(gitDir, 'logs', 'HEAD'), activityFile(gitDir)]) {
      utimesSync(path, stale, stale);
    }

    const activity = evaluateActivity({
      gitDir,
      worktreePath: taskPath,
      nowMs: Date.parse('2026-11-28T12:00:00.000Z'),
      scanProcesses: () => ({ status: 'unknown', reason: 'test could not inspect processes', pids: [] }),
    });

    expect(activity).toMatchObject({ state: 'unknown', processCheck: 'unknown' });
    expect(activity.reason).toBe('test could not inspect processes');
  });
  it('prunes only archive refs past the 90-day default retention boundary', () => {
    const repo = createRepo();
    repo.git('checkout', '-q', '-b', 'task/archive-prune');
    writeFileSync(join(repo.root, 'README.md'), 'old archived bytes\\n');
    const archived = createArchiveSnapshot({
      worktreePath: repo.root,
      branch: 'task/archive-prune',
      now: new Date('2026-08-01T12:00:00.000Z'),
    });

    const preview = pruneArchiveRefs({
      cwd: repo.root,
      nowMs: Date.parse('2026-11-28T12:00:00.000Z'),
      dryRun: true,
    });
    expect(preview.retentionDays).toBe(90);
    expect(preview.expired.map((entry) => entry.ref)).toContain(archived.ref);
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/archive')).toContain(archived.ref);

    const pruned = pruneArchiveRefs({
      cwd: repo.root,
      nowMs: Date.parse('2026-11-28T12:00:00.000Z'),
    });
    expect(pruned.deleted).toContain(archived.ref);
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/archive')).not.toContain(archived.ref);
  });
});
