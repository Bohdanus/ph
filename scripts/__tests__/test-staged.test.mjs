import { spawnSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_PATH_CHARS, VITEST_ENTRY, parseInventory, runStagedTests } from '../test-staged.mjs';

vi.setConfig({ testTimeout: 180_000 });

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A spawn that answers the git call with `diff` and records the Vitest call. */
function stub(diff, run = { status: 0 }) {
  const spawn = vi.fn((command) => (command === 'git' ? diff : run));
  const log = vi.fn();
  return { spawn, log, code: () => runStagedTests({ cwd: '/repo', spawn, log }) };
}
const listed = (...files) => ({ status: 0, stdout: files.map((file) => `${file}\0`).join('') });

describe('test:staged', () => {
  it('runs nothing and succeeds when nothing is staged', () => {
    const { spawn, log, code } = stub(listed());
    expect(code()).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no staged files'));
  });

  it.each([
    ['git exits non-zero', { status: 128, stdout: '' }],
    ['git cannot start', { error: new Error('ENOENT'), status: null }],
    ['git is killed', { signal: 'SIGKILL', status: null, stdout: 'a.ts\0' }],
    ['the list is cut short', { status: 0, stdout: 'a.ts\0b.t' }],
    ['the list holds an empty name', { status: 0, stdout: 'a.ts\0\0' }],
  ])('fails without starting Vitest when %s', (_name, diff) => {
    const { spawn, code } = stub(diff);
    expect(code()).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('hands each staged path to Vitest as its own argument, none readable as an option', () => {
    const { spawn, code } = stub(listed('src/a b.ts', 'src/ü.ts', '-x.ts'));
    expect(code()).toBe(0);
    expect(spawn).toHaveBeenLastCalledWith(
      process.execPath,
      [path.join('/repo', VITEST_ENTRY), 'related', '--run', 'src/a b.ts', 'src/ü.ts', './-x.ts'],
      { cwd: '/repo', stdio: 'inherit' }
    );
  });

  it.each([
    ['Vitest fails', { status: 2 }, 2],
    ['Vitest is killed', { status: null, signal: 'SIGTERM' }, 1],
    ['Vitest cannot start', { status: null, error: new Error('ENOENT') }, 1],
  ])('reports failure when %s', (_name, run, expected) => {
    expect(stub(listed('a.ts'), run).code()).toBe(expected);
  });

  it('refuses a selection too large for one command line', () => {
    const { spawn, code } = stub(listed('a'.repeat(MAX_PATH_CHARS)));
    expect(code()).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('reads added, copied-or-renamed and modified paths from a real index, and not deleted ones', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ph-test-staged-'));
    roots.push(root);
    // Under a git hook GIT_DIR and GIT_INDEX_FILE are set and would aim these commands at the real repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
      expect(result.status, result.stderr).toBe(0);
    };
    const write = (name, body) => writeFileSync(path.join(root, name), body);
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'fixture');
    git('config', 'commit.gpgsign', 'false');
    write('kept.ts', 'a\n');
    write('renamed.ts', 'b\nb\nb\n');
    write('deleted.ts', 'c\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    write('kept.ts', 'changed\n');
    renameSync(path.join(root, 'renamed.ts'), path.join(root, 'new name ü.ts'));
    rmSync(path.join(root, 'deleted.ts'));
    write('-dash.ts', 'd\n');
    git('add', '-A');

    const diff = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    expect(parseInventory(diff.stdout).sort()).toEqual(['-dash.ts', 'kept.ts', 'new name ü.ts']);

    const calls = [];
    const spawn = (command, args, options) => {
      if (command === 'git') return spawnSync(command, args, { ...options, env });
      calls.push(args.slice(3).sort());
      return { status: 0 };
    };
    expect(runStagedTests({ cwd: root, spawn, log: () => {} })).toBe(0);
    expect(calls).toEqual([['./-dash.ts', 'kept.ts', 'new name ü.ts']]);
  });
});
