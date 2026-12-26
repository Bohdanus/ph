import { afterAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { entryKind, isGeneratedLauncher, removeLaunchers } from '../install-no-hooks.mjs';
import { samePath } from '../lib/path-identity.mjs';

// Every test builds a throwaway repository and runs real `git` and `npm` in it. Measured here, one test
// takes 0.4 to 2s on Linux; the budget leaves room for a slower machine and for Windows process start-up.
vi.setConfig({ testTimeout: 60_000 });

const SCRIPTS = path.resolve(import.meta.dirname, '..');
const COPIED = [
  'install-git-hooks.js',
  'lib/wsl-task-fleet.mjs',
  'protection-profile.mjs',
  'lib/protection-profile.mjs',
  'lib/entrypoint.mjs',
  'main-worktree-guard.mjs',
  'install-no-hooks.mjs',
  'protection-profile.mjs',
  'lib/protection-profile.mjs',
  'assert-worktree.mjs',
  'lib/ci-flag.mjs',
  'lib/entrypoint.mjs',
  'lib/native-chat-id.mjs',
  'lib/ownership/index.mjs',
  'lib/path-identity.mjs',
  'lib/install-hook.mjs',
  'lib/hook-dispatcher.mjs',
  'lib/ssh-keepalive.mjs',
];
const ALL_HOOKS = ['commit-msg', 'post-merge', 'pre-commit', 'pre-merge-commit', 'pre-push', 'reference-transaction'];
const KEPT_HOOKS = ALL_HOOKS.filter((name) => name !== 'pre-commit' && name !== 'pre-push');
const WINDOWS = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const sandboxes = [];
afterAll(() => {
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
});

/**
 * A disposable repository that has the real hook installer and a pre-commit and
 * pre-push that always refuse, plus a local bare remote. Nothing here can reach a
 * real remote, and the sandbox's own empty global config replaces the caller's.
 */
function makeFixture({ prepare = 'node scripts/install-git-hooks.js', files = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'nohooks fixture '));
  sandboxes.push(root);
  const repo = path.join(root, 'repo with space');
  const remote = path.join(root, 'remote.git');
  const globalConfig = path.join(root, 'global-gitconfig');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey.startsWith('npm_') || normalizedKey === 'husky' || normalizedKey === 'ci') delete env[key];
  }

  const run = (command, args, cwd = repo) =>
    spawnSync(command, args, { cwd, env, encoding: 'utf8', shell: WINDOWS && command === 'npm' });
  const git = (...args) => {
    const result = run('git', args);
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const npm = (...args) => run('npm', args);

  mkdirSync(path.join(repo, 'scripts', 'lib'), { recursive: true });
  mkdirSync(path.join(repo, '.husky'));
  for (const file of COPIED) {
    const target = path.join(repo, 'scripts', file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(SCRIPTS, file), target);
  }
  const exitCodes = { 'pre-commit': 1, 'pre-push': 1 };
  for (const name of ALL_HOOKS) {
    const code = exitCodes[name] ?? 0;
    const refusal = code ? `echo "fixture ${name} refuses" >&2\n` : '';
    writeFileSync(path.join(repo, '.husky', name), `#!/bin/sh\n${refusal}exit ${code}\n`, { mode: 0o755 });
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(repo, name), text);
  writeFileSync(path.join(repo, '.npmrc'), 'package-lock=false\naudit=false\nfund=false\nupdate-notifier=false\n');
  writeFileSync(path.join(repo, '.gitignore'), 'node_modules\ninstall-ran\n');
  writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      scripts: {
        prepare,
        postinstall: "node -e \"require('node:fs').writeFileSync('install-ran','')\"",
        'install:no-hooks': 'node scripts/install-no-hooks.mjs',
        nohooks: 'npm run install:no-hooks',
        prebuild: 'node scripts/assert-worktree.mjs --build',
        build: 'node -e "console.log(123)"',
        predist: 'node scripts/assert-worktree.mjs --dist',
        dist: 'node -e "console.log(789)"',
        pretest: 'node scripts/assert-worktree.mjs',
        test: 'node -e "console.log(456)"',
      },
    })
  );
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main');

  const gate = path.join(repo, '.git', 'hooks-gate');
  let counter = 0;
  return {
    root,
    repo,
    remote,
    gate,
    globalConfig,
    git,
    npm,
    run,
    launchers: () => (existsSync(gate) ? readdirSync(gate).sort() : []),
    launcherText: (name) => readFileSync(path.join(gate, name), 'utf8'),
    snapshot() {
      const launchers = Object.fromEntries(
        this.launchers().map((name) => [name, readFileSync(path.join(gate, name), 'utf8')])
      );
      return {
        launchers,
        hooksPath: git('config', '--local', '--get', 'core.hooksPath'),
        status: git('status', '--porcelain'),
        tracked: git('ls-files', '-s'),
      };
    },
    /** Stages a new change and commits it; returns the git result. */
    commit(extraArgs = []) {
      counter += 1;
      writeFileSync(path.join(repo, 'change.txt'), `change ${counter}\n`);
      git('add', 'change.txt');
      return run('git', ['commit', '-q', '-m', `change ${counter}`, ...extraArgs]);
    },
    push: () => run('git', ['push', '-q', 'origin', 'main']),
    remoteHead: () => run('git', ['--git-dir', remote, 'rev-parse', 'main']).stdout.trim(),
  };
}

describe('install:no-hooks', () => {
  it('builds a fresh single checkout after nohooks and restores the guard on prepare', () => {
    const fx = makeFixture();
    const before = fx.npm('run', 'build');
    expect(before.status, before.stderr).toBe(0);

    const optOut = fx.npm('run', 'nohooks');
    expect(optOut.status, optOut.stderr).toBe(0);
    const build = fx.npm('run', 'build');
    expect(build.status, build.stderr).toBe(0);
    expect(build.stdout).toContain('build allowed in this single-worktree nohooks clone');
    expect(build.stdout).toContain('123');
    expect(fx.npm('run', 'dist').status).toBe(0);

    const otherCommand = fx.npm('test');
    expect(otherCommand.status).not.toBe(0);
    expect(otherCommand.stderr).toContain('must run in a task worktree');

    const again = fx.npm('run', 'nohooks');
    expect(again.status, again.stderr).toBe(0);
    expect(fx.npm('run', 'build').status).toBe(0);
    const prepare = fx.npm('run', 'prepare');
    expect(prepare.status, prepare.stderr).toBe(0);
    const restored = fx.npm('run', 'build');
    expect(restored.status).not.toBe(0);
    expect(restored.stderr).toContain('must run in a task worktree');
  }, 180_000);

  it('does not allow a build when only the launchers or only the marker are absent', () => {
    const fx = makeFixture();
    expect(fx.npm('run', 'prepare').status).toBe(0);
    expect(removeLaunchers(fx.gate).failed).toEqual([]);
    expect(fx.npm('run', 'build').status).not.toBe(0);
    expect(fx.npm('run', 'nohooks').status).toBe(0);
    const marker = path.join(fx.repo, '.git', '.ph-nohooks-opt-out');
    expect(existsSync(marker)).toBe(true);
    writeFileSync(path.join(fx.gate, 'pre-push'), '#!/bin/sh\nexit 0\n');
    expect(fx.npm('run', 'build').status).not.toBe(0);
  });

  it.skipIf(WINDOWS)('rejects a remaining hook that Git cannot execute', () => {
    const fx = makeFixture();
    expect(fx.npm('run', 'nohooks').status).toBe(0);
    chmodSync(path.join(fx.gate, 'reference-transaction'), 0o644);
    const build = fx.npm('run', 'build');
    expect(build.status).not.toBe(0);
    expect(build.stderr).toContain('must run in a task worktree');
  });

  it('leaves the hooks installed if the opt-out marker cannot be created', () => {
    const fx = makeFixture({
      prepare: 'node scripts/install-git-hooks.js && node create-conflicting-marker.cjs',
      files: {
        'create-conflicting-marker.cjs': "require('node:fs').writeFileSync('.git/.ph-nohooks-opt-out', 'unexpected')",
      },
    });
    const result = fx.npm('run', 'nohooks');
    expect(result.status).not.toBe(0);
    expect(fx.launchers()).toEqual(ALL_HOOKS);
  });

  it('keeps the primary checkout guarded when a linked worktree exists', () => {
    const fx = makeFixture();
    expect(fx.npm('run', 'nohooks').status).toBe(0);
    const linked = path.join(fx.root, 'linked worktree');
    fx.git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
    const primaryBuild = fx.npm('run', 'build');
    expect(primaryBuild.status).not.toBe(0);
    expect(primaryBuild.stderr).toContain('must run in a task worktree');
    const linkedBuild = fx.run('npm', ['run', 'build'], linked);
    expect(linkedBuild.status, linkedBuild.stderr).toBe(0);
  });

  it('removes only the pre-commit and pre-push launchers, is repeatable, and leaves a new clone with every hook', () => {
    const fx = makeFixture();
    expect(fx.npm('run', 'prepare').status).toBe(0);
    expect(fx.launchers()).toEqual(ALL_HOOKS);
    const before = fx.snapshot();

    const first = fx.npm('run', 'nohooks');
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('Dependencies installed');
    expect(first.stdout).toContain('Still active: commit-msg, pre-merge-commit, post-merge, reference-transaction');
    expect(fx.launchers()).toEqual(KEPT_HOOKS);
    expect(existsSync(path.join(fx.repo, 'install-ran'))).toBe(true);

    const after = fx.snapshot();
    for (const name of KEPT_HOOKS) expect(after.launchers[name]).toBe(before.launchers[name]);
    expect(after.hooksPath).toBe(before.hooksPath);
    expect(after.status).toBe(before.status);
    expect(after.tracked).toBe(before.tracked);
    expect(existsSync(fx.globalConfig)).toBe(false);

    const second = fx.npm('run', 'nohooks');
    expect(second.status, second.stderr).toBe(0);
    expect(fx.launchers()).toEqual(KEPT_HOOKS);

    const clone = path.join(fx.root, 'independent clone');
    fx.run('git', ['clone', '-q', fx.repo, clone], fx.root);
    const install = fx.run('npm', ['install'], clone);
    expect(install.status, install.stderr).toBe(0);
    expect(readdirSync(path.join(clone, '.git', 'hooks-gate')).sort()).toEqual(ALL_HOOKS);
  });

  it('blocks commit and push before the opt-out, allows both after it, and blocks again after prepare', () => {
    const fx = makeFixture();
    expect(fx.npm('run', 'prepare').status).toBe(0);

    const blockedCommit = fx.commit();
    expect(blockedCommit.status).not.toBe(0);
    expect(blockedCommit.stderr).toContain('fixture pre-commit refuses');
    expect(fx.commit(['--no-verify']).status).toBe(0);
    const blockedPush = fx.push();
    expect(blockedPush.status).not.toBe(0);
    expect(blockedPush.stderr).toContain('fixture pre-push refuses');

    const optOut = fx.npm('run', 'nohooks');
    expect(optOut.status, optOut.stderr).toBe(0);
    expect(fx.commit().status).toBe(0);
    const push = fx.push();
    expect(push.status, push.stderr).toBe(0);
    expect(fx.remoteHead()).toBe(fx.git('rev-parse', 'main'));

    expect(fx.npm('run', 'prepare').status).toBe(0);
    expect(fx.launchers()).toEqual(ALL_HOOKS);
    expect(fx.commit().stderr).toContain('fixture pre-commit refuses');
    expect(fx.commit(['--no-verify']).status).toBe(0);
    expect(fx.push().stderr).toContain('fixture pre-push refuses');
  });

  it('works in a fresh clone where no hook was ever installed, and still runs install lifecycle scripts', () => {
    const fx = makeFixture();
    expect(fx.launchers()).toEqual([]);

    const result = fx.npm('run', 'nohooks');
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(fx.repo, 'install-ran'))).toBe(true);
    expect(fx.launchers()).toEqual(KEPT_HOOKS);
    expect(samePath(fx.git('config', '--local', '--get', 'core.hooksPath'), fx.gate)).toBe(true);
    expect(fx.commit().status).toBe(0);
    expect(fx.push().status).toBe(0);
  });

  it('exits nonzero without a success message or any cleanup when npm install fails', () => {
    const fx = makeFixture();
    expect(fx.npm('run', 'prepare').status).toBe(0);
    const manifest = JSON.parse(readFileSync(path.join(fx.repo, 'package.json'), 'utf8'));
    manifest.scripts.postinstall = 'node -e "process.exit(3)"';
    writeFileSync(path.join(fx.repo, 'package.json'), JSON.stringify(manifest));

    const result = fx.npm('run', 'nohooks');
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('Dependencies installed');
    expect(result.stderr).toContain('npm install failed; the hook launchers were not touched');
    expect(fx.launchers()).toEqual(ALL_HOOKS);
  });

  it.skipIf(WINDOWS || IS_ROOT)(
    'exits nonzero and says so when the install succeeded but a launcher cannot be removed',
    () => {
      const fx = makeFixture();
      expect(fx.npm('run', 'prepare').status).toBe(0);
      chmodSync(fx.gate, 0o555);
      try {
        const result = fx.npm('run', 'nohooks');
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('Dependencies installed');
        expect(result.stderr).toContain('dependencies were installed, but removal failed for: pre-commit');
        expect(fx.launchers()).toEqual(ALL_HOOKS);
      } finally {
        chmodSync(fx.gate, 0o755);
      }
    }
  );

  it('refuses to delete a launcher that install-git-hooks.js did not generate, and removes neither', () => {
    const fx = makeFixture({
      prepare: 'node scripts/install-git-hooks.js && node scripts/tamper.mjs',
      files: {
        'scripts/tamper.mjs':
          "import { writeFileSync } from 'node:fs';\nwriteFileSync('.git/hooks-gate/pre-push', '#!/bin/sh\\necho custom\\n');\n",
      },
    });

    const result = fx.npm('run', 'nohooks');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/dependencies were installed, but the hooks were NOT removed/);
    expect(result.stderr).toMatch(/Refusing to delete .*pre-push/);
    expect(result.stdout).not.toContain('Dependencies installed');
    expect(fx.launcherText('pre-push')).toBe('#!/bin/sh\necho custom\n');
    expect(fx.launchers()).toContain('pre-commit');
  });

  it('refuses a run that is not started through npm, before touching anything', () => {
    const fx = makeFixture();
    const result = fx.run('node', ['scripts/install-no-hooks.mjs']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('run this through npm');
    expect(fx.launchers()).toEqual([]);
  });

  const refusals = [
    {
      name: 'a custom core.hooksPath',
      prepare: true,
      setup: (fx) => fx.git('config', 'core.hooksPath', path.join(fx.root, 'elsewhere')),
      message: /Unsupported core\.hooksPath/,
    },
    {
      name: 'a native pre-push hook while the default hooks path is active',
      prepare: false,
      setup: (fx) => writeFileSync(path.join(fx.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n'),
      message: /Custom native pre-push hook/,
    },
    {
      name: 'a linked worktree',
      prepare: true,
      setup: (fx) => fx.git('worktree', 'add', '-q', '-b', 'linked', path.join(fx.root, 'linked worktree')),
      message: /Linked or shared worktrees need manual review/,
    },
    {
      name: 'a pre-push entry that is a directory',
      prepare: true,
      setup: (fx) => {
        rmSync(path.join(fx.gate, 'pre-push'));
        mkdirSync(path.join(fx.gate, 'pre-push'));
      },
      message: /Unexpected pre-push launcher \(directory\)/,
    },
    ...(WINDOWS
      ? []
      : [
          {
            name: 'a symlinked hooks-gate directory',
            prepare: true,
            setup: (fx) => {
              renameSync(fx.gate, `${fx.gate}-real`);
              symlinkSync(`${fx.gate}-real`, fx.gate);
            },
            message: /Unexpected hooks-gate \(symlink\)/,
          },
          {
            name: 'a dangling pre-commit symlink',
            prepare: true,
            setup: (fx) => {
              rmSync(path.join(fx.gate, 'pre-commit'));
              symlinkSync('missing-target', path.join(fx.gate, 'pre-commit'));
            },
            message: /Unexpected pre-commit launcher \(symlink\)/,
          },
        ]),
  ];

  it.each(refusals)('fails closed before installing for $name', (scenario) => {
    const fx = makeFixture();
    if (scenario.prepare) expect(fx.npm('run', 'prepare').status).toBe(0);
    scenario.setup(fx);
    const launchersBefore = fx.launchers();

    const result = fx.npm('run', 'nohooks');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(scenario.message);
    expect(result.stdout).not.toContain('Dependencies installed');
    expect(existsSync(path.join(fx.repo, 'install-ran'))).toBe(false);
    expect(fx.launchers()).toEqual(launchersBefore);
    expect(existsSync(fx.globalConfig)).toBe(false);
  });

  describe('helpers', () => {
    it('recognizes only launchers generated for the same hook name', () => {
      const header =
        '#!/usr/bin/env sh\n# Generated by scripts/install-git-hooks.js. Do not edit: edit .husky/pre-push.\n';
      const body = 'sh -e "$hook" "$@"\n';
      expect(isGeneratedLauncher(header + body, 'pre-push')).toBe(true);
      expect(isGeneratedLauncher(header + body, 'pre-commit')).toBe(false);
      expect(isGeneratedLauncher('#!/bin/sh\necho custom\n', 'pre-push')).toBe(false);
      expect(isGeneratedLauncher(header, 'pre-push')).toBe(false);
    });

    it('reports a dangling symlink as a symlink rather than as missing', { skip: WINDOWS }, () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'nohooks kind '));
      sandboxes.push(dir);
      symlinkSync('nowhere', path.join(dir, 'dangling'));
      writeFileSync(path.join(dir, 'file'), '');
      mkdirSync(path.join(dir, 'directory'));
      expect(entryKind(path.join(dir, 'dangling'))).toBe('symlink');
      expect(lstatSync(path.join(dir, 'dangling')).isSymbolicLink()).toBe(true);
      expect(entryKind(path.join(dir, 'file'))).toBe('file');
      expect(entryKind(path.join(dir, 'directory'))).toBe('directory');
      expect(entryKind(path.join(dir, 'absent'))).toBe('missing');
    });

    it('attempts both removals and reports a partial failure separately from what it removed', () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'nohooks removal '));
      sandboxes.push(dir);
      mkdirSync(path.join(dir, 'pre-commit'));
      writeFileSync(path.join(dir, 'pre-commit', 'inner'), '');
      writeFileSync(path.join(dir, 'pre-push'), '');

      const result = removeLaunchers(dir);
      expect(result.removed).toEqual(['pre-push']);
      expect(result.failed.map(({ name }) => name)).toEqual(['pre-commit']);
      expect(result.absent).toEqual([]);
      expect(existsSync(path.join(dir, 'pre-commit', 'inner'))).toBe(true);
      expect(removeLaunchers(path.join(dir, 'absent')).absent).toEqual(['pre-commit', 'pre-push']);
    });
  });
});
