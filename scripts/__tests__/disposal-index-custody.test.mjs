import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureDisposalIndex, assertDisposalIndexUnchanged } from '../lib/ownership/index-custody.mjs';
import { currentBranch, currentGitDir, ensureOwnerRecord } from '../lib/ownership/index.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';

vi.setConfig({ testTimeout: 60_000 });

const roots = [];
// Native Windows reports no owner-only file mode, so self-disposal refuses at the owner record before it reaches the
// index. Agent work runs under WSL there (AGENTS.md); what must hold natively is that the refusal changes nothing.
const selfDisposalRefusal = (reason) =>
  process.platform === 'win32' ? /owner record permissions must be 0600/ : reason;
const gitGlobalConfigNullDevice = (platform = process.platform) => (platform === 'win32' ? 'NUL' : devNull);
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: gitGlobalConfigNullDevice(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ph-disposal-index-'));
  roots.push(root);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const str = (cwd, ...args) =>
    git(cwd, ...args)
      .toString('utf8')
      .trim();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.kilo/\n');
  writeFileSync(join(root, 'file.txt'), 'H');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  registerMainWorktree(root, { required: true });
  const task = join(root, '.kilo', 'worktrees', 'task');
  mkdirSync(join(root, '.kilo', 'worktrees'), { recursive: true });
  git(root, 'worktree', 'add', '-q', '-b', 'task/index-custody', task, 'main');
  const gitDir = currentGitDir(task);
  ensureOwnerRecord({ worktreePath: task, gitDir, branch: currentBranch(task), host: 'codex', nativeChatId: null });
  const head = str(task, 'rev-parse', 'HEAD');
  const child = (body) => {
    const url = JSON.stringify(pathToFileURL(resolve(process.cwd(), 'scripts/dispose-worktree.mjs')).href);
    const source = 'import * as disposer from ' + url + ';' + body;
    return spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: root, env, encoding: 'utf8' });
  };
  const runDispose = () =>
    child(
      'disposer.disposeOwnedSelf({cwd:' +
        JSON.stringify(task) +
        ',getAncestors:()=>new Set([process.pid]),inspectProcesses:()=>({status:"clear",pids:[]})});'
    );
  // The route the abandoned-worktree cleanup takes: the branch stays, the files are salvaged, then the tree is reset.
  const runKeepBranchRemoval = (modified) => {
    const state = {
      absolutePath: task,
      commonDir: join(root, '.git'),
      mainWorktreePath: root,
      branch: 'task/index-custody',
      name: 'task',
      tip: head,
      modified,
      untracked: 0,
    };
    const run = child(
      'console.log(JSON.stringify(disposer.dispose(' +
        JSON.stringify(root) +
        ',' +
        JSON.stringify(state) +
        ',{keepBranch:true})));'
    );
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout);
  };
  return { root, task, gitDir, head, git, str, runDispose, runKeepBranchRemoval };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('isolated Git fixture configuration', () => {
  it('uses Git for Windows NUL for the global config path', () => {
    expect(gitGlobalConfigNullDevice('win32')).toBe('NUL');
  });

  it('keeps the host null device for non-Windows Git', () => {
    expect(gitGlobalConfigNullDevice('linux')).toBe(devNull);
  });

  it('wires the host null device into fixture Git commands by default', () => {
    const expected = process.platform === 'win32' ? 'NUL' : devNull;
    expect(gitGlobalConfigNullDevice()).toBe(expected);
    expect(env.GIT_CONFIG_GLOBAL).toBe(expected);
  });
});

describe('self-disposal index custody', () => {
  it.each(['working-B', 'reverted-H', 'staged-only-A', 'rename', 'delete'])(
    'preserves a distinct staged state: %s',
    (kind) => {
      const f = fixture();
      const file = join(f.task, 'file.txt');
      writeFileSync(file, 'A');
      f.git(f.task, 'add', 'file.txt');
      if (kind === 'working-B') writeFileSync(file, 'B');
      if (kind === 'reverted-H') writeFileSync(file, 'H');
      if (kind === 'rename') {
        renameSync(file, join(f.task, 'renamed.txt'));
        f.git(f.task, 'add', '-A');
      }
      if (kind === 'delete') {
        rmSync(file);
        f.git(f.task, 'add', '-A');
      }
      const sentinel = Buffer.from('must survive refusal');
      writeFileSync(join(f.task, 'sentinel.untracked'), sentinel);
      const index = readFileSync(join(f.gitDir, 'index'));
      const entries = f.git(f.task, 'ls-files', '--stage', '-z');
      const refs = f.git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)');
      const working = kind === 'delete' ? null : readFileSync(kind === 'rename' ? join(f.task, 'renamed.txt') : file);
      expect(() => captureDisposalIndex({ worktreePath: f.task, head: f.head })).toThrow(/staged/);
      const child = f.runDispose();
      expect(child.status).not.toBe(0);
      expect(child.stderr).toMatch(selfDisposalRefusal(/staged/));
      expect(readFileSync(join(f.gitDir, 'index'))).toEqual(index);
      expect(f.git(f.task, 'ls-files', '--stage', '-z')).toEqual(entries);
      expect(f.git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)')).toEqual(refs);
      expect(f.str(f.task, 'rev-parse', 'HEAD')).toBe(f.head);
      expect(readFileSync(join(f.task, 'sentinel.untracked'))).toEqual(sentinel);
      expect(readFileSync(join(f.task, '.git'), 'utf8')).toContain('gitdir:');
      if (working) expect(readFileSync(kind === 'rename' ? join(f.task, 'renamed.txt') : file)).toEqual(working);
    }
  );

  it.each(['--assume-unchanged', '--skip-worktree'])('refuses %s even when status hides changes', (flag) => {
    const f = fixture();
    f.git(f.task, 'update-index', flag, 'file.txt');
    expect(() => captureDisposalIndex({ worktreePath: f.task, head: f.head })).toThrow(/hidden/);
    writeFileSync(join(f.task, 'file.txt'), 'hidden');
    const before = readFileSync(join(f.gitDir, 'index'));
    const refs = f.str(f.root, 'for-each-ref', '--format=%(refname) %(objectname)');
    const child = f.runDispose();
    expect(child.status).not.toBe(0);
    expect(child.stderr).toMatch(selfDisposalRefusal(/hidden/));
    expect(readFileSync(join(f.gitDir, 'index'))).toEqual(before);
    expect(readFileSync(join(f.task, 'file.txt'), 'utf8')).toBe('hidden');
    expect(f.str(f.root, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(refs);
    expect(f.str(f.task, 'rev-parse', 'HEAD')).toBe(f.head);
  });

  it.each(['--assume-unchanged', '--skip-worktree'])('refuses unchanged entries marked %s', (flag) => {
    const f = fixture();
    f.git(f.task, 'update-index', flag, 'file.txt');
    const before = readFileSync(join(f.gitDir, 'index'));
    const refs = f.str(f.root, 'for-each-ref', '--format=%(refname) %(objectname)');
    const child = f.runDispose();
    expect(child.status).not.toBe(0);
    expect(child.stderr).toMatch(selfDisposalRefusal(/hidden/));
    expect(readFileSync(join(f.gitDir, 'index'))).toEqual(before);
    expect(readFileSync(join(f.task, 'file.txt'), 'utf8')).toBe('H');
    expect(f.str(f.task, 'rev-parse', 'HEAD')).toBe(f.head);
    expect(f.str(f.root, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(refs);
  });

  it('rechecks the index after capture and accepts ordinary working-only changes', () => {
    const f = fixture();
    writeFileSync(join(f.task, 'file.txt'), 'working');
    writeFileSync(join(f.task, 'untracked.txt'), 'untracked');
    const captured = captureDisposalIndex({ worktreePath: f.task, head: f.head });
    expect(() => assertDisposalIndexUnchanged({ worktreePath: f.task, head: f.head, captured })).not.toThrow();
    f.git(f.task, 'add', 'file.txt');
    expect(() => assertDisposalIndexUnchanged({ worktreePath: f.task, head: f.head, captured })).toThrow(
      /staged|changed/
    );
    expect(f.git(f.task, 'show', ':file.txt').toString()).toBe('working');
  });
});

describe('kept-branch removal index custody', () => {
  // `modified` is what `git status` reports: nothing at all for an assume-unchanged edit.
  it.each([
    { name: 'a staged edit under a different working one', flag: null, modified: 1, reason: /staged/ },
    { name: 'an edit hidden by assume-unchanged', flag: '--assume-unchanged', modified: 0, reason: /hidden/ },
  ])('keeps the worktree with $name', ({ flag, modified, reason }) => {
    const f = fixture();
    const file = join(f.task, 'file.txt');
    if (flag) f.git(f.task, 'update-index', flag, 'file.txt');
    else {
      writeFileSync(file, 'A');
      f.git(f.task, 'add', 'file.txt');
    }
    writeFileSync(file, 'B');
    const before = readFileSync(join(f.gitDir, 'index'));
    const result = f.runKeepBranchRemoval(modified);
    expect(result.worktreeRemoved).toBe(false);
    expect(result.steps.join('\n')).toMatch(reason);
    expect(readFileSync(join(f.gitDir, 'index'))).toEqual(before);
    expect(readFileSync(file, 'utf8')).toBe('B');
  });

  it('keeps the registration, and its index, of a worktree whose directory is gone', () => {
    const f = fixture();
    writeFileSync(join(f.task, 'file.txt'), 'A');
    f.git(f.task, 'add', 'file.txt');
    const before = readFileSync(join(f.gitDir, 'index'));
    rmSync(f.task, { recursive: true });
    const result = f.runKeepBranchRemoval(1);
    expect(result.worktreeRemoved, result.steps.join('\n')).toBe(false);
    expect(readFileSync(join(f.gitDir, 'index'))).toEqual(before);
  });

  it('refuses to judge an index that a Git path override points elsewhere', () => {
    const f = fixture();
    vi.stubEnv('GIT_INDEX_FILE', join(f.root, 'elsewhere'));
    try {
      expect(() => captureDisposalIndex({ worktreePath: f.task, head: f.head })).toThrow(/overrides/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('still removes a worktree whose edits are only in the working tree, after salvaging them', () => {
    const f = fixture();
    writeFileSync(join(f.task, 'file.txt'), 'B');
    const result = f.runKeepBranchRemoval(1);
    expect(result.worktreeRemoved, result.steps.join('\n')).toBe(true);
    expect(readFileSync(join(result.salvage.dir, 'tracked.patch'), 'utf8')).toContain('+B');
  });
});
