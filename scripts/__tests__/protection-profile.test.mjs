import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dispatcher } from '../lib/hook-dispatcher.mjs';
import { HOOK_NAMES, agentSessionEnvironment, humanProvisioningAllowed } from '../lib/protection-profile.mjs';
import { requireHumanProvisioning } from '../protection-profile.mjs';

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
  const run = (cmd, args, cwd = repo, input, extraEnv = {}) =>
    spawnSync(cmd, args, { cwd, env: { ...env, ...extraEnv }, input, encoding: 'utf8' });
  const ok = (cmd, args, cwd = repo) => {
    const result = run(cmd, args, cwd);
    if (result.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ': ' + result.stderr + result.stdout);
    return result.stdout.trim();
  };
  ok('git', ['init', '-b', 'main', repo], root);
  cpSync(join(source, 'scripts'), join(repo, 'scripts'), { recursive: true });
  cpSync(join(source, '.husky'), join(repo, '.husky'), { recursive: true });
  cpSync(join(source, '.gitattributes'), join(repo, '.gitattributes'));
  const scripts = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).scripts;
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: {
        prepare: 'node scripts/install-git-hooks.js && node scripts/install-tsc-guard.mjs',
        human: scripts.human,
        nohuman: scripts.nohuman,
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
  const provision = (args, cwd = repo, extraEnv = {}, npmScript = false) =>
    run(
      'python3',
      [
        '-c',
        [
          'import os,pty,subprocess,sys',
          'master,slave=pty.openpty()',
          npmScript
            ? 'p=subprocess.Popen(["npm","run",*sys.argv[1:]],stdin=slave,stdout=slave,stderr=slave)'
            : 'p=subprocess.Popen(["node","scripts/protection-profile.mjs",*sys.argv[1:]],stdin=slave,stdout=slave,stderr=slave)',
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
      cwd,
      undefined,
      extraEnv
    );
  const independent = () => {
    // A standalone operator clone has no agent main registration.
    for (const key of ['ph.mainWorktreeIdentity', 'ph.mainWorktreePath', 'ph.mainWorktreeGitDir']) {
      if (run('git', ['config', '--local', '--get', key]).status === 0)
        ok('git', ['config', '--local', '--unset-all', key]);
    }
  };
  return { root, repo, env, run, ok, provision, independent };
}

describe('hook-free human provisioning needs no machine opt-in', () => {
  it('detects an agent session by its environment variables only', () => {
    for (const key of ['CODEX_THREAD_ID', 'KILO_SESSION', 'COPILOT_X', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDECODE']) {
      expect(agentSessionEnvironment({ [key]: '1' }), key).toBe(true);
      expect(humanProvisioningAllowed({ [key]: '1' }), key).toBe(false);
    }
    expect(agentSessionEnvironment({ PATH: '/usr/bin', HOME: '/home/a', CLAUDEX: '1' })).toBe(false);
    expect(humanProvisioningAllowed({ PATH: '/usr/bin' })).toBe(true);
  });

  it('refuses inside an agent session with a message that says where to run it, and allows a person', () => {
    expect(() => requireHumanProvisioning({ CODEX_THREAD_ID: 'x' })).toThrow(/own terminal, not from an agent session/);
    expect(() => requireHumanProvisioning({ PATH: '/usr/bin' })).not.toThrow();
  });

  it('no longer mentions sudo or an /etc marker anywhere in the profile scripts', () => {
    for (const file of ['protection-profile.mjs', join('lib', 'protection-profile.mjs')]) {
      const text = readFileSync(join(source, 'scripts', file), 'utf8');
      expect(text, file).not.toMatch(/sudo|\/etc\/ph-human-machine/);
    }
  });
});

describe.skipIf(process.platform === 'win32')('operator protection profiles', () => {
  vi.setConfig({ testTimeout: 60_000 });

  it('provisions an opted-in clone before prepare without weakening linked worktrees', () => {
    const f = fixture();
    // An agent session is refused; the same command from a person's environment is not, with no marker anywhere.
    const refused = f.run('npm', ['run', 'human'], f.repo, undefined, { CODEX_THREAD_ID: 'fixture' });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/own terminal, not from an agent session/);
    const enabled = f.run('npm', ['run', 'human']);
    expect(enabled.status, enabled.stderr).toBe(0);
    const hooks = f.ok('git', ['config', '--get', 'core.hooksPath']);
    expect(readdirSync(hooks)).toEqual([]);
    f.ok('npm', ['run', 'prepare']);
    expect(f.ok('git', ['config', '--get', 'core.hooksPath'])).toBe(hooks);
    writeFileSync(join(f.repo, 'change'), 'human');
    f.ok('git', ['add', 'change']);
    f.ok('git', ['commit', '-m', 'human without a trailer']);
    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    expect(f.ok('git', ['config', '--get', 'core.hooksPath'], task)).not.toBe(hooks);
    expect(f.run('git', ['commit', '--allow-empty', '-m', 'missing chat'], task).status).not.toBe(0);
    expect(f.run('npm', ['run', 'human'], task).status).not.toBe(0);
    expect(f.run('npm', ['run', 'mode', '--', 'linked', 'pre-commit'], task).status).not.toBe(0);
    const config = join(f.repo, '.git', 'ph-human-clone.config');
    const original = readFileSync(config, 'utf8');
    writeFileSync(config, original + '\n[custom]\n\tvalue = keep\n');
    expect(f.run('npm', ['run', 'nohuman']).status).not.toBe(0);
    expect(readFileSync(config, 'utf8')).toContain('keep');
    writeFileSync(config, original);

    const gitDir = realpathSync(join(f.repo, '.git'));
    const includeKey = `includeIf.gitdir:${gitDir}.path`;
    const includeScope = JSON.parse(readFileSync(join(gitDir, 'ph-protection-profile.json'), 'utf8')).includeScope;
    const originalInclude = f.ok('git', ['config', includeScope, '--get', includeKey]);
    f.ok('git', ['config', includeScope, '--add', includeKey, join(f.root, 'unowned-human-config')]);
    const changedInclude = f.run('npm', ['run', 'nohuman']);
    expect(changedInclude.status).not.toBe(0);
    expect(changedInclude.stdout + changedInclude.stderr).toContain('human clone configuration changed');
    f.ok('git', ['config', includeScope, '--unset-all', includeKey]);
    f.ok('git', ['config', includeScope, '--add', includeKey, originalInclude]);

    f.ok('npm', ['run', 'nohuman']);
    expect(f.ok('git', ['config', '--get', 'core.hooksPath'])).not.toBe(hooks);
    expect(f.run('git', ['commit', '--allow-empty', '-m', 'missing chat']).status).not.toBe(0);
  });

  it('keeps the shared main-push guard in a linked worktree created after hook-free human setup', () => {
    const f = fixture();
    const remote = join(f.root, 'remote.git');
    f.ok('git', ['init', '--bare', remote], f.root);
    f.ok('git', ['remote', 'add', 'origin', remote]);
    f.ok('npm', ['run', 'prepare']);
    const main = f.ok('git', ['rev-parse', 'refs/heads/main']);
    // Seed the isolated bare fixture before enabling the profile; this is setup,
    // not the behavior under test.
    f.ok('git', ['-c', 'core.hooksPath=/dev/null', 'push', 'origin', 'refs/heads/main:refs/heads/main']);

    const enabled = f.provision(['human'], f.repo, {}, true);
    expect(enabled.status, enabled.stdout + enabled.stderr).toBe(0);
    const emptyHooks = f.ok('git', ['config', '--get', 'core.hooksPath']);
    expect(readdirSync(emptyHooks)).toEqual([]);

    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    const common = realpathSync(join(f.repo, '.git'));
    const sharedHooks = join(common, 'hooks-gate');
    expect(f.ok('git', ['config', '--get', 'core.hooksPath'], task)).toBe(sharedHooks);

    const next = f.ok('git', ['commit-tree', 'HEAD^{tree}', '-p', main, '-m', 'fixture'], task);
    f.ok('git', ['update-ref', 'refs/heads/task', next, main], task);
    const prePush = join(sharedHooks, 'pre-push');
    const original = readFileSync(prePush, 'utf8');
    try {
      writeFileSync(
        prePush,
        '#!/bin/sh\ninput=$(cat)\ncase "$input" in *refs/heads/main*) echo "fixture main-ref guard" >&2; exit 27;; *) exit 0;; esac\n'
      );
      const featurePush = f.run('git', ['push', 'origin', 'refs/heads/task:refs/heads/feature'], task);
      expect(featurePush.status, featurePush.stderr).toBe(0);
      expect(f.ok('git', ['ls-remote', 'origin', 'refs/heads/feature'])).toContain(`${next}\trefs/heads/feature`);

      const mainPush = f.run('git', ['push', 'origin', 'refs/heads/task:refs/heads/main'], task);
      expect(mainPush.status).not.toBe(0);
      expect(mainPush.stderr).toContain('fixture main-ref guard');
      expect(f.ok('git', ['ls-remote', 'origin', 'refs/heads/main'])).toContain(`${main}\trefs/heads/main`);
    } finally {
      writeFileSync(prePush, original);
    }
  });

  it('keeps human mode through prepare, branch changes, commits and feature pushes', () => {
    const f = fixture();
    const remote = join(f.root, 'remote.git');
    f.ok('git', ['init', '--bare', remote], f.root);
    f.ok('git', ['remote', 'add', 'origin', remote]);
    expect(f.run('node', ['scripts/protection-profile.mjs', 'human']).status).toBe(0);
    const restored = f.run('npm', ['run', 'nohuman']);
    expect(restored.status, restored.stderr).toBe(0);
    f.independent();
    expect(f.provision(['guarded-human'], f.repo, { CLAUDECODE: '1' }).status).not.toBe(0);
    f.independent();
    const trackedCommit = join(f.repo, '.husky', 'pre-commit');
    const originalCommit = readFileSync(trackedCommit, 'utf8');
    writeFileSync(trackedCommit, '#!/bin/sh\nexit 42\n');
    expect(f.provision(['guarded-human'], f.repo, {}, true).status).not.toBe(0);
    writeFileSync(trackedCommit, originalCommit);
    const guarded = f.provision(['guarded-human']);
    expect(guarded.status, guarded.stdout + guarded.stderr).toBe(0);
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
    for (const [hook, args] of [
      ['pre-commit', ['commit', '--allow-empty', '-m', 'changed hook']],
      ['pre-push', ['push', 'origin', 'HEAD:refs/heads/changed-hook']],
    ]) {
      const tracked = join(f.repo, '.husky', hook);
      const original = readFileSync(tracked, 'utf8');
      writeFileSync(tracked, '#!/bin/sh\nexit 42\n');
      const blocked = f.run('git', args);
      expect(blocked.status).not.toBe(0);
      expect(blocked.stderr).toContain('custom or changed tracked hook');
      writeFileSync(tracked, original);
    }
    expect(f.run('git', ['push', 'origin', 'main']).status).not.toBe(0);
    f.ok('git', ['switch', 'main']);
    f.ok('git', ['merge', 'feature']);
    expect(f.run('git', ['push', 'origin', 'main']).status).not.toBe(0);
    prepare();
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'])).mode).toBe('human');
    expect(f.provision(['nohuman'], f.repo, {}, true).status).toBe(0);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'])).mode).toBe('strict');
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
    expect(f.provision(['linked', 'reference-transaction'], task).status).not.toBe(0);
    const trackedCommit = join(task, '.husky', 'pre-commit');
    const trackedPush = join(task, '.husky', 'pre-push');
    const commitSource = readFileSync(trackedCommit, 'utf8');
    const pushSource = readFileSync(trackedPush, 'utf8');
    writeFileSync(trackedCommit, '#!/bin/sh\nexit 42\n');
    expect(f.provision(['linked', 'pre-commit'], task).status).not.toBe(0);
    writeFileSync(trackedCommit, commitSource);
    writeFileSync(trackedPush, '#!/bin/sh\nexit 42\n');
    expect(f.provision(['linked', 'pre-push'], task).status).not.toBe(0);
    writeFileSync(trackedPush, pushSource);
    const result = f.provision(['linked', 'pre-commit', 'pre-push'], task);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    f.ok('npm', ['run', 'prepare'], task);
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], sibling)).mode).toBe('strict');
    writeFileSync(join(task, 'change'), 'two');
    f.ok('git', ['add', 'change'], task);
    // A hook changed after provisioning must also be checked at invocation.
    writeFileSync(trackedCommit, '#!/bin/sh\nexit 42\n');
    const blocked = f.run('git', ['commit', '-m', 'blocked', '-m', 'Chat: fixture'], task);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain('custom or changed tracked hook');
    writeFileSync(trackedCommit, commitSource);
    writeFileSync(trackedPush, '#!/bin/sh\nexit 42\n');
    const changedPush = f.run('git', ['push', '.', 'HEAD:refs/heads/fixture-push'], task);
    expect(changedPush.status).not.toBe(0);
    expect(changedPush.stderr).toContain('custom or changed tracked hook');
    writeFileSync(trackedPush, pushSource);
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

  it('refuses human on the primary checkout with linked worktrees', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    const task = join(f.root, 'task');
    const sibling = join(f.root, 'sibling');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    f.ok('git', ['worktree', 'add', '-b', 'sibling', sibling]);
    const status = (cwd) => JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], cwd));
    expect(f.provision(['guarded-human'], f.repo).status).not.toBe(0);
    expect(status(f.repo).mode).toBe('strict');
    expect(status(task).mode).toBe('strict');
    expect(status(sibling).mode).toBe('strict');
    writeFileSync(join(f.repo, 'primary'), 'human');
    f.ok('git', ['add', 'primary'], f.repo);
    expect(f.run('git', ['commit', '-m', 'no chat'], f.repo).status).not.toBe(0);
    const old = f.ok('git', ['rev-parse', 'main']);
    const next = f.ok('git', ['commit-tree', 'HEAD^{tree}', '-p', old, '-m', 'fixture']);
    expect(f.run('git', ['update-ref', 'refs/heads/main', next, old], f.repo).status).not.toBe(0);
    expect(f.ok('git', ['rev-parse', 'main'])).toBe(old);
    writeFileSync(join(task, 'task'), 'blocked');
    f.ok('git', ['add', 'task'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
    expect(f.provision(['nohuman'], f.repo, {}, true).status).toBe(0);
    expect(status(f.repo).mode).toBe('strict');
    writeFileSync(join(f.repo, 'primary2'), 'strict');
    f.ok('git', ['add', 'primary2'], f.repo);
    expect(f.run('git', ['commit', '-m', 'no chat'], f.repo).status).not.toBe(0);
  });

  it('retains shared protections on a linked worktree and restores strict there', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    const status = (cwd) => JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], cwd));
    expect(status(f.repo).mode).toBe('strict');
    expect(status(task).mode).toBe('strict');
    expect(f.provision(['guarded-human'], task).status).not.toBe(0);
    expect(status(task).mode).toBe('strict');
    expect(status(f.repo).mode).toBe('strict');
    writeFileSync(join(task, 'task'), 'human');
    f.ok('git', ['add', 'task'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
    writeFileSync(join(f.repo, 'primary'), 'blocked');
    f.ok('git', ['add', 'primary'], f.repo);
    expect(f.run('git', ['commit', '-m', 'no chat'], f.repo).status).not.toBe(0);
    expect(f.provision(['nohuman'], task, {}, true).status).toBe(0);
    expect(status(task).mode).toBe('strict');
    writeFileSync(join(task, 'task2'), 'strict');
    f.ok('git', ['add', 'task2'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
  });

  it('allows human in a detached linked checkout and restores strict there', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    f.ok('git', ['switch', '--detach'], task);
    const status = (cwd) => JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], cwd));
    expect(status(f.repo).mode).toBe('strict');
    expect(status(task).mode).toBe('strict');
    expect(f.provision(['guarded-human'], task).status).not.toBe(0);
    expect(status(task).mode).toBe('strict');
    expect(status(f.repo).mode).toBe('strict');
    writeFileSync(join(task, 'task'), 'human');
    f.ok('git', ['add', 'task'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
    expect(f.provision(['nohuman'], task, {}, true).status).toBe(0);
    expect(status(task).mode).toBe('strict');
    writeFileSync(join(task, 'task2'), 'strict');
    f.ok('git', ['add', 'task2'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
  });

  it('refuses conversion to human and restores a linked profile through strict', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    const status = (cwd) => JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], cwd));
    expect(f.provision(['linked', 'pre-commit'], task).status).toBe(0);
    expect(status(task).mode).toBe('linked');
    if (process.platform !== 'win32') {
      const hook = join(status(task).hooksDir, 'pre-commit');
      chmodSync(hook, 0o644);
      expect(f.run('node', ['scripts/protection-profile.mjs', 'status'], task).status).not.toBe(0);
      chmodSync(hook, 0o755);
    }
    expect(f.provision(['guarded-human'], task).status).not.toBe(0);
    expect(status(task).mode).toBe('linked');
    writeFileSync(join(task, 'task'), 'human');
    f.ok('git', ['add', 'task'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
    expect(f.provision(['strict'], task).status).toBe(0);
    expect(status(task).mode).toBe('strict');
    const taskGit = f.ok('git', ['rev-parse', '--absolute-git-dir'], task);
    expect(existsSync(join(taskGit, 'ph-protection-profile.json'))).toBe(false);
    expect(existsSync(join(taskGit, 'ph-profile-hooks'))).toBe(false);
    expect(existsSync(join(taskGit, 'ph-no-hooks'))).toBe(false);
    writeFileSync(join(task, 'task2'), 'strict');
    f.ok('git', ['add', 'task2'], task);
    expect(f.run('git', ['commit', '-m', 'no chat'], task).status).not.toBe(0);
  });

  it('restores a pre-linked agent profile after refusing human conversion', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    const status = (cwd) => JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], cwd));
    expect(f.provision(['agent'], task).status).toBe(0);
    expect(status(task).mode).toBe('agent');
    expect(f.provision(['linked', 'pre-commit'], task).status).toBe(0);
    expect(status(task).mode).toBe('linked');
    expect(f.provision(['guarded-human'], task).status).not.toBe(0);
    expect(status(task).mode).toBe('linked');
    expect(f.provision(['strict'], task).status).toBe(0);
    expect(status(task).mode).toBe('agent');
    expect(f.run('git', ['commit', '--allow-empty', '-m', 'no chat'], task).status).not.toBe(0);
  });

  // PEWORK-1982: a half-written gate reads as a custom one, so every later run refused it until someone removed it.
  // A killed process runs no cleanup, so only a set installed in one step survives that case.
  it.each([
    ['fails', "throw Object.assign(new Error('ENOSPC: injected hook write failure'), { code: 'ENOSPC' });"],
    ['kills the process', "process.kill(process.pid, 'SIGKILL');"],
  ])('leaves no shared gate when writing one of its hooks %s, so the next run installs it', (_, fail) => {
    const f = fixture();
    const gate = join(f.repo, '.git', 'hooks-gate');
    const fault = join(f.root, 'fail-hook-write.mjs');
    // Fails the write of a hook in the middle of the set, after its predecessors are on disk.
    expect(HOOK_NAMES.indexOf('pre-merge-commit')).toBeGreaterThan(0);
    writeFileSync(
      fault,
      [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const write = fs.writeFileSync;',
        'fs.writeFileSync = (file, ...rest) => {',
        `  if (/hooks-gate[^/]*\\/pre-merge-commit\\./.test(String(file))) { ${fail} }`,
        '  return write(file, ...rest);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n')
    );

    const failed = f.provision(['guarded-human'], f.repo, { NODE_OPTIONS: `--import=${pathToFileURL(fault).href}` });
    expect(failed.status).not.toBe(0);
    expect(existsSync(gate)).toBe(false);
    expect(f.run('git', ['config', '--get', 'core.hooksPath']).status).toBe(1);

    const retried = f.provision(['guarded-human']);
    expect(retried.status, retried.stdout).toBe(0);
    expect(readdirSync(gate).sort()).toEqual([...HOOK_NAMES].sort());
    for (const name of HOOK_NAMES) expect(readFileSync(join(gate, name), 'utf8'), name).toBe(dispatcher(name));
  });

  // A failure that can be caught also removes the staged copy.
  it('removes its staged hooks when writing one of them fails', () => {
    const f = fixture();
    const fault = join(f.root, 'fail-hook-write.mjs');
    writeFileSync(
      fault,
      [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const write = fs.writeFileSync;',
        'fs.writeFileSync = (file, ...rest) => {',
        "  if (String(file).includes('pre-merge-commit.')) throw new Error('injected hook write failure');",
        '  return write(file, ...rest);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n')
    );
    const failed = f.provision(['guarded-human'], f.repo, { NODE_OPTIONS: `--import=${pathToFileURL(fault).href}` });
    expect(failed.stdout).toContain('injected hook write failure');
    expect(readdirSync(join(f.repo, '.git')).filter((name) => name.startsWith('hooks-gate'))).toEqual([]);
  });

  it('keeps a pre-worktreeConfig primary profile readable after the extension is enabled', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.ok('git', ['config', '--local', 'ph.protectionProfile', 'agent'], f.repo);
    expect(f.provision(['linked', 'pre-commit'], f.repo).status).not.toBe(0);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], f.repo)).mode).toBe('agent');
  });

  it('restores a legacy standalone human profile at its original config scope', () => {
    const f = fixture();
    const gitDir = realpathSync(join(f.repo, '.git'));
    const hooks = join(gitDir, 'ph-profile-hooks');
    // Recreate the on-disk format written by the original standalone profile.
    const hookSource = f.ok('node', [
      '--input-type=module',
      '-e',
      "import {humanHook} from './scripts/lib/protection-profile.mjs'; console.log(JSON.stringify(['pre-commit','pre-push'].map(humanHook)))",
    ]);
    f.ok('mkdir', [hooks]);
    JSON.parse(hookSource).forEach((body, i) =>
      writeFileSync(join(hooks, ['pre-commit', 'pre-push'][i]), body, { mode: 0o755 })
    );
    writeFileSync(
      join(gitDir, 'ph-protection-profile.json'),
      JSON.stringify({
        mode: 'human',
        gitDir,
        commonDir: gitDir,
        hooks: [],
        previousHooksPath: null,
        previousProfile: null,
      })
    );
    f.ok('git', ['config', '--local', 'core.hooksPath', hooks]);
    f.ok('git', ['config', '--local', 'ph.protectionProfile', 'human']);
    expect(f.provision(['nohuman']).status).toBe(0);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'])).mode).toBe('strict');
    expect(f.ok('git', ['config', '--local', '--get', 'core.hooksPath'])).toBe(join(gitDir, 'hooks-gate'));
    expect(f.run('git', ['config', '--worktree', '--get', 'core.hooksPath']).status).toBe(1);
    expect(existsSync(hooks)).toBe(false);
  });

  it('restores inherited settings as inherited and explicit worktree settings as explicit', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.independent();
    const gate = f.ok('git', ['config', '--local', '--get', 'core.hooksPath']);
    f.ok('git', ['config', '--local', 'ph.protectionProfile', 'agent']);
    expect(f.provision(['guarded-human']).status).toBe(0);
    expect(f.provision(['nohuman']).status).toBe(0);
    expect(f.run('git', ['config', '--worktree', '--get', 'core.hooksPath']).status).toBe(1);
    expect(f.run('git', ['config', '--worktree', '--get', 'ph.protectionProfile']).status).toBe(1);
    f.ok('git', ['config', '--local', 'ph.protectionProfile', 'strict']);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'])).mode).toBe('strict');
    f.ok('git', ['config', '--worktree', 'ph.protectionProfile', 'agent']);
    f.ok('git', ['config', '--worktree', 'core.hooksPath', gate]);
    f.independent();
    expect(f.provision(['guarded-human']).status).toBe(0);
    expect(f.provision(['nohuman']).status).toBe(0);
    expect(f.ok('git', ['config', '--worktree', '--get', 'core.hooksPath'])).toBe(gate);
    expect(f.ok('git', ['config', '--worktree', '--get', 'ph.protectionProfile'])).toBe('agent');
  });

  it('preserves an intermediate primary profile when the old manifest lacks config scope', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.independent();
    expect(f.provision(['guarded-human']).status).toBe(0);
    const path = join(realpathSync(join(f.repo, '.git')), 'ph-protection-profile.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    delete manifest.configScope;
    delete manifest.humanGuard;
    const oldHooks = join(realpathSync(join(f.repo, '.git')), 'ph-no-hooks');
    f.ok('mkdir', [oldHooks]);
    f.ok('git', ['config', '--worktree', 'core.hooksPath', oldHooks]);
    manifest.hooksDir = oldHooks;
    manifest.previousHooksPath = f.ok('git', ['config', '--local', '--get', 'core.hooksPath']);
    writeFileSync(path, JSON.stringify(manifest));
    const restore = f.provision(['nohuman']);
    expect(restore.status).not.toBe(0);
    expect(restore.stdout).toContain('config scope is ambiguous');
    expect(f.run('node', ['scripts/protection-profile.mjs', 'status']).status).not.toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it('refuses restoration when worktree config has been disabled', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.independent();
    expect(f.provision(['guarded-human']).status).toBe(0);
    const gitDir = realpathSync(join(f.repo, '.git'));
    const manifest = join(gitDir, 'ph-protection-profile.json');
    f.ok('git', ['config', '--local', 'extensions.worktreeConfig', 'false']);
    expect(f.provision(['nohuman']).status).not.toBe(0);
    expect(existsSync(manifest)).toBe(true);
    expect(f.ok('git', ['config', '--local', '--get', 'core.hooksPath'])).toBe(join(gitDir, 'hooks-gate'));
    f.ok('git', ['config', '--local', 'extensions.worktreeConfig', 'true']);
    const restored = f.provision(['nohuman']);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
  });

  it('refuses a modified manifest that would restore an unmanaged hooks path', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.independent();
    expect(f.provision(['guarded-human']).status).toBe(0);
    const path = join(realpathSync(join(f.repo, '.git')), 'ph-protection-profile.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.previousHooksPath = join(f.root, 'unmanaged');
    writeFileSync(path, JSON.stringify(manifest));
    expect(f.provision(['nohuman']).status).not.toBe(0);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'])).mode).toBe('human');
    expect(existsSync(path)).toBe(true);
  });

  it('restores shared ref protection when a standalone clone gains a linked worktree', () => {
    const f = fixture();
    expect(f.provision(['guarded-human']).status).toBe(0);
    const old = f.ok('git', ['rev-parse', 'main']);
    const next = f.ok('git', ['commit-tree', 'HEAD^{tree}', '-p', old, '-m', 'fixture']);
    const task = join(f.root, 'task');
    f.ok('git', ['worktree', 'add', '-b', 'task', task]);
    expect(f.run('git', ['update-ref', 'refs/heads/main', next, old]).status).not.toBe(0);
    expect(f.run('git', ['update-ref', 'refs/heads/main', next, old], task).status).not.toBe(0);
    const remote = join(f.root, 'remote.git');
    f.ok('git', ['init', '--bare', remote], f.root);
    f.ok('git', ['remote', 'add', 'origin', remote]);
    expect(f.run('git', ['push', 'origin', 'main']).status).not.toBe(0);
    expect(f.run('git', ['push', 'origin', 'main'], task).status).not.toBe(0);
    expect(f.ok('git', ['rev-parse', 'main'])).toBe(old);
    expect(f.run('node', ['scripts/assert-worktree.mjs']).status).not.toBe(0);
    expect(f.provision(['nohuman']).status).not.toBe(0);
    const strict = f.provision(['strict'], task);
    expect(strict.status, strict.stdout + strict.stderr).toBe(0);
    const restored = f.provision(['nohuman']);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
  });

  it('restores the normal compiler launcher when switching a standalone clone to human', () => {
    const f = fixture();
    f.ok('mkdir', ['-p', 'node_modules/.bin', 'node_modules/typescript/bin']);
    writeFileSync(join(f.repo, 'node_modules/typescript/bin/tsc'), 'process.exit(0);\n', { mode: 0o755 });
    f.ok('node', ['scripts/install-tsc-guard.mjs']);
    expect(f.ok('node', ['-e', "console.log(require('fs').readlinkSync('node_modules/.bin/tsc'))"])).toContain(
      'tsc-guard.mjs'
    );
    f.ok('node', ['scripts/install-tsc-guard.mjs', '--restore-human']);
    expect(f.ok('node', ['-e', "console.log(require('fs').readlinkSync('node_modules/.bin/tsc'))"])).toContain(
      'tsc-guard.mjs'
    );
    expect(f.provision(['human'], f.repo, {}, true).status).toBe(0);
    f.ok('node', ['scripts/install-tsc-guard.mjs']);
    expect(f.ok('node', ['-e', "console.log(require('fs').readlinkSync('node_modules/.bin/tsc'))"])).toContain(
      'typescript/bin/tsc'
    );
    expect(f.run('node', ['node_modules/.bin/tsc', '--noEmit']).status).toBe(0);
    const restored = f.provision(['nohuman']);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(f.ok('node', ['-e', "console.log(require('fs').readlinkSync('node_modules/.bin/tsc'))"])).toContain(
      'tsc-guard.mjs'
    );
    expect(f.run('node', ['node_modules/.bin/tsc', '--noEmit']).status).not.toBe(0);
  });

  it('restores inherited legacy empty hooks before removing the primary profile', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.independent();
    f.ok('git', ['config', '--local', 'extensions.worktreeConfig', 'true']);
    const gitDir = realpathSync(join(f.repo, '.git'));
    const empty = join(gitDir, 'ph-no-hooks');
    f.ok('mkdir', [empty]);
    writeFileSync(
      join(gitDir, 'ph-protection-profile.json'),
      JSON.stringify({
        mode: 'human',
        configScope: 'worktree',
        gitDir,
        commonDir: gitDir,
        hooks: [],
        hooksDir: empty,
        previousHooksPath: null,
        previousProfile: null,
      })
    );
    f.ok('git', ['config', '--worktree', 'core.hooksPath', empty]);
    f.ok('git', ['config', '--worktree', 'ph.protectionProfile', 'human']);
    const task = join(f.root, 'legacy-task');
    f.ok('git', ['worktree', 'add', '-b', 'legacy-task', task]);
    f.ok('mkdir', ['-p', 'node_modules/.bin', 'node_modules/typescript/bin'], task);
    writeFileSync(join(task, 'node_modules/typescript/bin/tsc'), 'process.exit(0);\n', { mode: 0o755 });
    expect(f.provision(['nohuman']).status).not.toBe(0);
    const restored = f.provision(['strict'], task);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(f.ok('node', ['-e', "console.log(require('fs').readlinkSync('node_modules/.bin/tsc'))"], task)).toContain(
      'tsc-guard.mjs'
    );
    const primary = f.provision(['nohuman']);
    expect(primary.status, primary.stdout + primary.stderr).toBe(0);
    expect(f.run('git', ['commit', '--allow-empty', '-m', 'no chat'], task).status).not.toBe(0);
  });

  it('refuses human when the effective hooks path is a custom shared path', () => {
    const f = fixture();
    f.ok('npm', ['run', 'prepare']);
    f.independent();
    f.ok('git', ['config', '--file', join(f.repo, '.git', 'config'), 'core.hooksPath', '.git/hooks'], f.repo);
    expect(f.provision(['guarded-human']).status).not.toBe(0);
    expect(JSON.parse(f.ok('node', ['scripts/protection-profile.mjs', 'status'], f.repo)).mode).toBe('strict');
  });

  it('preserves custom native hooks and rejects symlinked or invalid profiles', () => {
    const f = fixture();
    const hook = join(f.repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 42\n');
    expect(f.provision(['guarded-human']).status).not.toBe(0);
    expect(readFileSync(hook, 'utf8')).toContain('exit 42');
    rmSync(hook);
    expect(f.provision(['guarded-human']).status).toBe(0);
    writeFileSync(join(f.repo, 'change'), 'human');
    f.ok('git', ['add', 'change'], f.repo);
    f.ok('git', ['commit', '-m', 'human bypasses native hooks'], f.repo);
    const manifest = join(f.repo, '.git', 'ph-protection-profile.json');
    rmSync(manifest);
    symlinkSync(hook, manifest);
    expect(f.provision(['guarded-human']).status).not.toBe(0);
    rmSync(manifest);
    f.ok('git', ['config', '--worktree', 'ph.protectionProfile', 'bogus']);
    expect(f.run('node', ['scripts/protection-profile.mjs', 'status']).status).not.toBe(0);
  });

  it('refuses a moved detached designated main by Git identity', () => {
    const f = fixture();
    const main = join(f.root, 'designated');
    const moved = join(f.root, 'moved');
    f.ok('git', ['switch', '-c', 'feature']);
    f.ok('git', ['worktree', 'add', main, 'main']);
    f.ok('npm', ['run', 'prepare'], main);
    f.ok('git', ['switch', '--detach'], main);
    f.ok('git', ['worktree', 'move', main, moved]);
    expect(f.provision(['linked', 'pre-commit'], moved).status).not.toBe(0);
    expect(f.run('node', ['scripts/protection-profile.mjs', 'status'], moved).status).toBe(0);
  });

  it('checks out managed hooks as LF with Git autocrlf enabled', () => {
    const f = fixture();
    f.ok('git', ['config', 'core.autocrlf', 'true']);
    for (const name of HOOK_NAMES) rmSync(join(f.repo, '.husky', name));
    f.ok('git', ['checkout-index', '--force', '--', ...HOOK_NAMES.map((name) => '.husky/' + name)]);
    for (const name of HOOK_NAMES) {
      expect(readFileSync(join(f.repo, '.husky', name), 'utf8')).not.toContain('\r');
    }
    expect(f.run('node', ['scripts/protection-profile.mjs', 'check-hooks', 'pre-commit', 'pre-push']).status).toBe(0);
    expect(f.provision(['guarded-human']).status).toBe(0);
  });
});
