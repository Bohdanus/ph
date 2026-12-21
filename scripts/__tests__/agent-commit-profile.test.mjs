import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatcher } from '../lib/hook-dispatcher.mjs';
import { HOOK_NAMES } from '../lib/protection-profile.mjs';

// Real Git hooks on Windows can take over 20 seconds before the final guard checks.
vi.setConfig({ testTimeout: 60_000 });

const source = join(import.meta.dirname, '..', '..');
const roots = [];
const chat = '01234567-89ab-4def-8123-456789abcdef';
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ph-agent-commit-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const task = join(root, 'task');
  const log = join(root, 'gates');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    CODEX_THREAD_ID: chat,
    GATE_LOG: log,
  };
  const run = (cwd, command, args, extra = {}) =>
    spawnSync(command, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  const ok = (cwd, command, args, extra) => {
    const r = run(cwd, command, args, extra);
    if (r.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${r.stderr} ${r.stdout}`);
    return r.stdout.trim();
  };
  mkdirSync(repo);
  ok(repo, 'git', ['init', '-b', 'main']);
  ok(repo, 'git', ['config', 'user.name', 'Fixture']);
  ok(repo, 'git', ['config', 'user.email', 'fixture@example.invalid']);
  cpSync(join(source, 'scripts'), join(repo, 'scripts'), { recursive: true });
  cpSync(join(source, '.husky'), join(repo, '.husky'), { recursive: true });
  mkdirSync(join(repo, '.kilo'));
  writeFileSync(join(repo, 'AGENTS.md'), 'fixture');
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: {
        'gate:commit:light': 'node scripts/fixture-gate.mjs light',
        'gate:commit': 'node scripts/fixture-gate.mjs strict',
      },
    })
  );
  writeFileSync(
    join(repo, 'scripts/fixture-gate.mjs'),
    "import {appendFileSync} from 'node:fs'; appendFileSync(process.env.GATE_LOG, process.argv[2]+'\\n');"
  );
  writeFileSync(join(repo, 'file.txt'), 'base\n');
  ok(repo, 'git', ['add', '.']);
  ok(repo, 'git', ['commit', '-m', 'base']);
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  for (const name of HOOK_NAMES) {
    writeFileSync(join(hooks, name), dispatcher(name));
    chmodSync(join(hooks, name), 0o755);
  }
  ok(repo, 'git', ['config', 'core.hooksPath', hooks]);
  ok(repo, 'git', ['worktree', 'add', '-b', 'task/test', task]);
  symlinkSync(join(source, 'node_modules'), join(task, 'node_modules'), 'junction');
  ok(task, 'node', [
    '--input-type=module',
    '-e',
    `import {ensureOwnerRecord} from './scripts/lib/ownership/index.mjs'; ensureOwnerRecord({worktreePath:process.cwd(),host:'codex',nativeChatId:process.env.CODEX_THREAD_ID})`,
  ]);
  return { repo, task, log, run, ok, env };
}

describe('agent commit profile in real Git hooks', () => {
  it('uses the light gate and adds the verified chat, while strict and mismatched identities retain the full gate', () => {
    const f = fixture();
    // Windows cannot verify POSIX private permissions, so the strict profile applies.
    if (process.platform === 'win32') {
      const rejected = f.run(f.task, 'git', ['commit', '--allow-empty', '-m', 'agent']);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toMatch(/Chat/);
      f.ok(f.task, 'git', ['commit', '--allow-empty', '-m', `strict\n\nChat: ${chat}`]);
      expect(readFileSync(f.log, 'utf8')).toBe('strict\nstrict\n');
      return;
    }
    f.ok(f.task, 'git', ['commit', '--allow-empty', '-m', 'agent']);
    expect(readFileSync(f.log, 'utf8')).toBe('light\n');
    expect(f.ok(f.task, 'git', ['log', '-1', '--format=%B'])).toContain(`Chat: ${chat}`);
    f.ok(f.task, 'git', ['commit', '--allow-empty', '-m', `strict\n\nChat: ${chat}`], { CODEX_THREAD_ID: 'different' });
    expect(readFileSync(f.log, 'utf8')).toBe('light\nstrict\n');
    f.ok(f.task, 'git', [
      '-c',
      'ph.protectionProfile=strict',
      'commit',
      '--allow-empty',
      '-m',
      `explicit\n\nChat: ${chat}`,
    ]);
    // The configuration override must also reach the Git hook.
    expect(readFileSync(f.log, 'utf8')).toBe('light\nstrict\nstrict\n');
  });

  it('allows ordinary feature merges and refuses mismatched chat and protected main commits', () => {
    const f = fixture();
    f.ok(f.task, 'git', ['switch', '-c', 'task/incoming']);
    writeFileSync(join(f.task, 'incoming.txt'), 'incoming');
    f.ok(f.task, 'git', ['add', 'incoming.txt']);
    f.ok(f.task, 'git', ['commit', '-m', 'incoming', '-m', `Chat: ${chat}`], { CODEX_THREAD_ID: 'different' });
    f.ok(f.task, 'git', ['switch', 'task/test']);
    if (process.platform === 'win32') {
      const direct = f.run(f.task, 'git', ['merge', '--no-ff', 'task/incoming', '-m', `merge\n\nChat: ${chat}`]);
      expect(direct.status).not.toBe(0);
      expect(direct.stderr).toMatch(/direct self-committing merges/);
      if (f.run(f.task, 'git', ['rev-parse', '--verify', 'MERGE_HEAD']).status === 0) {
        f.ok(f.task, 'git', ['merge', '--abort']);
      }
      f.ok(f.task, 'git', ['merge', '--no-commit', '--no-ff', 'task/incoming']);
      f.ok(f.task, 'git', ['commit', '-m', `merge\n\nChat: ${chat}`]);
    } else f.ok(f.task, 'git', ['merge', '--no-ff', 'task/incoming', '-m', 'merge']);
    expect(f.ok(f.task, 'git', ['log', '-1', '--format=%B'])).toContain(`Chat: ${chat}`);
    expect(
      f.run(f.task, 'git', [
        'commit',
        '--allow-empty',
        '-m',
        'bad',
        '-m',
        process.platform === 'win32' ? 'Chat:' : 'Chat: wrong',
      ]).status
    ).not.toBe(0);
    expect(f.run(f.repo, 'git', ['commit', '--allow-empty', '-m', `main\n\nChat: ${chat}`]).status).not.toBe(0);
    expect(f.run(f.repo, 'git', ['merge', '--no-ff', 'task/test', '-m', 'unsafe']).status).not.toBe(0);
    expect(f.run(f.task, 'git', ['update-ref', 'refs/heads/main', 'HEAD']).status).not.toBe(0);
    expect(f.ok(f.repo, 'git', ['rev-parse', 'main'])).not.toBe(f.ok(f.task, 'git', ['rev-parse', 'HEAD']));
  });

  it('completes a resolved conflict through the light gate', () => {
    const f = fixture();
    f.ok(f.task, 'git', ['switch', '-c', 'task/incoming']);
    writeFileSync(join(f.task, 'file.txt'), 'incoming\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', `incoming\n\nChat: ${chat}`]);
    f.ok(f.task, 'git', ['switch', 'task/test']);
    writeFileSync(join(f.task, 'file.txt'), 'local\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', process.platform === 'win32' ? `local\n\nChat: ${chat}` : 'local']);
    expect(f.run(f.task, 'git', ['merge', '--no-ff', 'task/incoming']).status).not.toBe(0);
    writeFileSync(join(f.task, 'file.txt'), 'local and incoming\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', process.platform === 'win32' ? `resolved\n\nChat: ${chat}` : 'resolved']);
    // The incoming branch does not match the recorded owner, so its commit
    // uses the strict fallback; the task branch uses the light gate twice.
    expect(readFileSync(f.log, 'utf8')).toBe(
      process.platform === 'win32' ? 'strict\nstrict\nstrict\n' : 'strict\nlight\nlight\n'
    );
    expect(f.ok(f.task, 'git', ['log', '-1', '--format=%B'])).toContain(`Chat: ${chat}`);
  });

  it('warns on a feature merge that discards incoming work and blocks the same loss in strict mode', () => {
    const f = fixture();
    f.ok(f.task, 'git', ['switch', '-c', 'task/incoming']);
    writeFileSync(join(f.task, 'file.txt'), 'incoming\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', `incoming\n\nChat: ${chat}`]);
    f.ok(f.task, 'git', ['switch', 'task/test']);
    writeFileSync(join(f.task, 'file.txt'), 'local\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', process.platform === 'win32' ? `local\n\nChat: ${chat}` : 'local']);
    const strict = f.run(f.task, 'git', [
      '-c',
      'ph.protectionProfile=strict',
      'merge',
      '-X',
      'ours',
      '--no-ff',
      'task/incoming',
      '-m',
      `merge\n\nChat: ${chat}`,
    ]);
    expect(strict.status).not.toBe(0);
    expect(strict.stderr).toMatch(/direct self-committing merges|drop committed work/);
    f.ok(f.task, 'git', ['merge', '--abort']);
    if (process.platform === 'win32') {
      f.ok(f.task, 'git', ['merge', '--no-commit', '--no-ff', '-X', 'ours', 'task/incoming']);
      const rejected = f.run(f.task, 'git', ['commit', '-m', `merge\n\nChat: ${chat}`]);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toMatch(/would drop committed work|discarded-incoming-change/);
      f.ok(f.task, 'git', ['merge', '--abort']);
      return;
    }
    const merge = f.run(f.task, 'git', [
      'merge',
      '-X',
      'ours',
      '--no-ff',
      'task/incoming',
      '-m',
      `merge\n\nChat: ${chat}`,
    ]);
    expect(merge.status, merge.stderr).toBe(0);
    expect(merge.stderr).toMatch(/would drop committed work|discarded-incoming-change/);
    expect(readFileSync(join(f.task, 'file.txt'), 'utf8')).toBe('local\n');
  });
});
