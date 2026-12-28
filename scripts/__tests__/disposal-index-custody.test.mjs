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
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: devNull,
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
  const runDispose = () => {
    const url = pathToFileURL(resolve(process.cwd(), 'scripts/dispose-worktree.mjs')).href;
    const source =
      'import {disposeOwnedSelf} from ' +
      JSON.stringify(url) +
      ';disposeOwnedSelf({cwd:' +
      JSON.stringify(task) +
      ',getAncestors:()=>new Set([process.pid]),inspectProcesses:()=>({status:"clear",pids:[]})});';
    return spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: root, env, encoding: 'utf8' });
  };
  return { root, task, gitDir, head, git, str, runDispose };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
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
      expect(child.stderr).toMatch(/staged/);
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
    const child = f.runDispose();
    expect(child.status).not.toBe(0);
    expect(child.stderr).toMatch(/hidden/);
    expect(readFileSync(join(f.gitDir, 'index'))).toEqual(before);
    expect(readFileSync(join(f.task, 'file.txt'), 'utf8')).toBe('hidden');
  });

  it.each(['--assume-unchanged', '--skip-worktree'])('refuses unchanged entries marked %s', (flag) => {
    const f = fixture();
    f.git(f.task, 'update-index', flag, 'file.txt');
    const before = readFileSync(join(f.gitDir, 'index'));
    const child = f.runDispose();
    expect(child.status).not.toBe(0);
    expect(child.stderr).toMatch(/hidden/);
    expect(readFileSync(join(f.gitDir, 'index'))).toEqual(before);
    expect(readFileSync(join(f.task, 'file.txt'), 'utf8')).toBe('H');
    expect(f.str(f.task, 'rev-parse', 'HEAD')).toBe(f.head);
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
