import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = join(import.meta.dirname, '..', '..');
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ph-profile-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (cmd, args, cwd = repo, input) => spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8' });
  const ok = (cmd, args, cwd = repo) => {
    const result = run(cmd, args, cwd);
    if (result.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ': ' + result.stderr + result.stdout);
    return result.stdout.trim();
  };
  ok('git', ['init', '-b', 'main', repo], root);
  cpSync(join(source, 'scripts'), join(repo, 'scripts'), { recursive: true });
  cpSync(join(source, '.husky'), join(repo, '.husky'), { recursive: true });
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: {
        prepare: 'node scripts/install-git-hooks.js && node scripts/install-tsc-guard.mjs',
        pretest: 'node scripts/assert-worktree.mjs',
        prebuild: 'node scripts/assert-worktree.mjs --build',
        build: 'node -e "process.exit(0)"',
        test: 'node -e "process.exit(0)"',
      },
    })
  );
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  ok('git', ['config', 'user.name', 'Fixture']);
  ok('git', ['config', 'user.email', 'fixture@example.invalid']);
  ok('git', ['add', '.']);
  ok('git', ['commit', '-m', 'fixture']);
  // A real terminal is required for provisioning. The fixture supplies a PTY,
  // with no agent environment or connection to a real remote.
  const provision = (args, cwd = repo) =>
    run(
      'python3',
      [
        '-c',
        [
          'import os,pty,subprocess,sys',
          'master,slave=pty.openpty()',
          'p=subprocess.Popen(["node","scripts/protection-profile.mjs",*sys.argv[1:]],stdin=slave,stdout=slave,stderr=slave)',
          'os.close(slave)',
          'while True:',
          ' try:',
          '  b=os.read(master,65536)',
          '  if not b: break',
          '  os.write(1,b)',
          ' except OSError: break',
          'sys.exit(p.wait())',
        ].join('\n'),
        ...args,
      ],
      cwd
    );
  return { root, repo, env, run, ok, provision };
}

describe.skipIf(process.platform === 'win32')('operator protection profiles', () => {
  vi.setConfig({ testTimeout: 60_000 });

  it('keeps standalone human mode through prepare, branch changes, commits and feature pushes', () => {
    const f = fixture();
    const remote = join(f.root, 'remote.git');
    f.ok('git', ['init', '--bare', remote], f.root);
    f.ok('git', ['remote', 'add', 'origin', remote]);
    expect(f.run('node', ['scripts/protection-profile.mjs', 'human']).status).not.toBe(0);
    expect(f.provision(['human']).status).toBe(0);
    const prepare = () => f.ok('npm', ['run', 'prepare']);
    expect(prepare()).toContain('human profile');
    expect(f.run('npm', ['install', '--offline', '--no-audit', '--no-fund']).status).toBe(0);
    expect(f.run('node', ['scripts/assert-worktree.mjs']).status).toBe(0);
    expect(f.run('npm', ['run', 'build']).status).toBe(0);
    expect(f.run('npm', ['test']).status).toBe(0);
    expect(f.run('git', ['config', '--local', '--get', 'ph.mainWorktreeIdentity']).status).toBe(1);
    f.ok('git', ['switch', '-c', 'feature']);
    writeFileSync(join(f.repo, 'change'), 'one');
    f.ok('git', ['add', 'change']);
    f.ok('git', ['commit', '-m', 'human change']);
    f.ok('git', ['push', 'origin', 'feature']);
    f.ok('git', ['switch', 'main']);
    f.ok('git', ['merge', 'feature']);
    prepare();
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'])).mode).toBe('human');
    expect(f.provision(['strict']).status).toBe(0);
    expect(f.run('git', ['commit', '--allow-empty', '-m', 'no chat']).status).not.toBe(0);
    prepare();
    expect(existsSync(join(f.repo, '.git', 'hooks-gate', 'reference-transaction'))).toBe(true);
    expect(f.run('node', ['scripts/assert-worktree.mjs']).status).not.toBe(0);
  });

  it('isolates linked opt-outs, preserves main protection and restores strict', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    const task = join(f.root, 'task');
    const sibling = join(f.root, 'sibling');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    f.ok('git', ['worktree', 'add', '-b', 'sibling', sibling]);
    const gate = join(f.repo, '.git', 'hooks-gate');
    const snapshot = () => Object.fromEntries(readdirSync(gate).map((n) => [n, readFileSync(join(gate, n), 'utf8')]));
    const before = snapshot();
    const main = f.ok('git', ['rev-parse', 'main']);
    expect(f.provision(['human'], task).status).not.toBe(0);
    expect(f.provision(['linked', 'reference-transaction'], task).status).not.toBe(0);
    const result = f.provision(['linked', 'pre-commit', 'pre-push'], task);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    f.ok('npm', ['run', 'prepare'], task);
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], sibling)).mode).toBe('strict');
    writeFileSync(join(task, 'change'), 'two');
    f.ok('git', ['add', 'change'], task);
    // commit-msg remains active even when pre-commit validation is omitted.
    expect(f.run('git', ['commit', '-m', 'missing chat'], task).status).not.toBe(0);
    f.ok('git', ['commit', '-m', 'task change', '-m', 'Chat: fixture'], task);
    const next = f.ok('git', ['rev-parse', 'HEAD'], task);
    expect(f.run('git', ['update-ref', 'refs/heads/main', next, main], task).status).not.toBe(0);
    expect(f.ok('git', ['rev-parse', 'main'])).toBe(main);
    const taskGit = f.ok('git', ['rev-parse', '--absolute-git-dir'], task);
    const privatePush = join(taskGit, 'ph-profile-hooks', 'pre-push');
    const sharedPush = join(gate, 'pre-push');
    const originalPush = readFileSync(sharedPush, 'utf8');
    try {
      // The stub proves main publication reaches the original gate without running a full suite.
      writeFileSync(sharedPush, '#!/bin/sh\nexit 27\n');
      const feature = 'refs/heads/task ' + next + ' refs/heads/task ' + main + '\n';
      const publish = 'refs/heads/task ' + next + ' refs/heads/main ' + main + '\n';
      expect(f.run('sh', [privatePush, 'origin', 'fixture'], task, feature).status).toBe(0);
      expect(f.run('sh', [privatePush, 'origin', 'fixture'], task, feature + publish).status).toBe(27);
      expect(f.run('sh', [privatePush, 'origin', 'fixture'], task, publish + 'bad\n').status).toBe(1);
      expect(f.run('sh', [privatePush, 'origin', 'fixture'], task, '').status).toBe(1);
    } finally {
      writeFileSync(sharedPush, originalPush);
    }
    expect(f.provision(['strict'], task).status).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], task)).mode).toBe('strict');
  });

  it('rejects custom hooks, aliases and invalid modes without deleting user files', () => {
    const f = fixture();
    const hook = join(f.repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    expect(f.provision(['human']).status).not.toBe(0);
    expect(readFileSync(hook, 'utf8')).toContain('exit 0');
    rmSync(hook);
    const manifest = join(f.repo, '.git', 'ph-protection-profile.json');
    symlinkSync(hook, manifest);
    expect(f.provision(['human']).status).not.toBe(0);
    rmSync(manifest);
    f.ok('git', ['config', 'ph.protectionProfile', 'bogus']);
    expect(f.run('node', ['scripts/protection-profile.mjs', 'status']).status).not.toBe(0);
  });
});
