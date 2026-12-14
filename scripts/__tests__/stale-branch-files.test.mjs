import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inspectBranch } from '../stale-branch-files.mjs';
import { PUSH_GATE_COMMANDS } from '../gate-push.mjs';

vi.setConfig({ testTimeout: 60_000 });

let cwd;

function git(args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(path, contents) {
  writeFileSync(join(cwd, path), contents);
}

function commit(message) {
  git(['add', '-A']);
  git(['commit', '-qm', message]);
}

function startStaleBranch() {
  write('asset with spaces.txt', 'old version\n');
  commit('old version');
  const oldCommit = git(['rev-parse', 'HEAD']);

  write('asset with spaces.txt', 'main version\n');
  commit('main update');
  const mergeBase = git(['rev-parse', 'HEAD']);
  git(['checkout', '-qb', 'feature']);
  write('asset with spaces.txt', 'old version\n');
  commit('stale snapshot');

  return { branchSha: git(['rev-parse', 'HEAD']), oldCommit, mergeBase };
}

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'stale-branch-files-')));
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'test']);
  git(['config', 'commit.gpgsign', 'false']);
});

afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('pre-push stale branch detection', () => {
  it('reports changed files whose content matches an older main ancestor, including paths with spaces', () => {
    const { branchSha, oldCommit, mergeBase } = startStaleBranch();
    const result = inspectBranch({ cwd, branchSha });

    expect(result.mergeBase).toBe(mergeBase);
    expect(result.skipped).toBeNull();
    expect(result.findings).toEqual([{ path: 'asset with spaces.txt', ancestor: oldCommit }]);
  });

  it('leaves unique branch content alone', () => {
    write('asset.txt', 'old version\n');
    commit('old version');
    write('asset.txt', 'main version\n');
    commit('main update');
    git(['checkout', '-qb', 'feature']);
    write('new.txt', 'new feature\n');
    commit('new feature');

    expect(inspectBranch({ cwd, branchSha: git(['rev-parse', 'HEAD']) }).findings).toEqual([]);
  });

  it('skips a first-parent line containing a merge commit', () => {
    const { branchSha } = startStaleBranch();
    git(['checkout', '-qb', 'side', 'main']);
    write('side.txt', 'side change\n');
    commit('side change');
    git(['checkout', 'feature']);
    git(['merge', '--no-ff', '-qm', 'merge side', 'side']);

    const result = inspectBranch({ cwd, branchSha: git(['rev-parse', 'HEAD']) });
    expect(result.skipped).toBe('first-parent merge');
    expect(result.findings).toEqual([]);
    expect(branchSha).not.toBe(git(['rev-parse', 'HEAD']));
  });

  it('reads the standard pre-push input and refuses a stale branch snapshot', () => {
    const { branchSha, mergeBase } = startStaleBranch();
    const script = resolve(import.meta.dirname, '../stale-branch-files.mjs');
    const result = spawnSync(process.execPath, [script], {
      cwd,
      input: `refs/heads/feature ${branchSha} refs/heads/feature ${mergeBase}\n`,
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('"asset with spaces.txt"');
    expect(result.stderr).toContain('verify this is intentional');
  });

  it('runs before the final push-test gate in the tracked hook', () => {
    const hook = readFileSync(resolve(import.meta.dirname, '../../.husky/pre-push'), 'utf8')
      .trim()
      .replace(/\r\n/g, '\n')
      .split('\n');

    expect(hook).toContain('node scripts/stale-branch-files.mjs');
    expect(hook.at(-1)).toBe('npm run --silent gate:push');
  });

  describe('through the real tracked hook', () => {
    const HOOK = resolve(import.meta.dirname, '../../.husky/pre-push');

    /**
     * Runs `.husky/pre-push` with git-style stdin in the fixture repository. `node` is the real one, because the
     * point is the input the check really receives; only `npm` is a stub, so reaching the gate is observable and
     * costs nothing. The hook's own text is not what this reads: the earlier tests looked at the hook's lines and
     * never ran it, which is how a loop that drained git's stdin before this check ran went unseen.
     */
    function runHook(input, { stubNode = '' } = {}) {
      const bin = join(cwd, '.hook-bin');
      const log = join(cwd, '.hook-log');
      mkdirSync(join(cwd, 'scripts/lib'), { recursive: true });
      mkdirSync(bin, { recursive: true });
      for (const file of ['stale-branch-files.mjs', 'lib/entrypoint.mjs']) {
        writeFileSync(join(cwd, 'scripts', file), readFileSync(resolve(import.meta.dirname, '..', file)));
      }
      writeFileSync(
        join(bin, 'npm'),
        `#!/bin/sh\necho "npm $*" >> ${JSON.stringify(log)}\necho "env PH_PUSH_INPUT=\${PH_PUSH_INPUT-unset}" >> ${JSON.stringify(log)}\n`,
        { mode: 0o755 }
      );
      if (stubNode) writeFileSync(join(bin, 'node'), stubNode.replaceAll('$LOG', JSON.stringify(log)), { mode: 0o755 });
      const result = spawnSync('sh', [HOOK], {
        cwd,
        input,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      return { status: result.status, stderr: result.stderr, log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
    }

    it('refuses a stale branch snapshot, and never reaches the gate', () => {
      const { branchSha, mergeBase } = startStaleBranch();
      const { status, stderr, log } = runHook(`refs/heads/feature ${branchSha} refs/heads/feature ${mergeBase}\n`);

      expect(stderr).toContain('"asset with spaces.txt"');
      expect(status).not.toBe(0);
      expect(log).not.toContain('gate:push');
    });

    it('lets a branch with its own content through to the gate', () => {
      write('asset.txt', 'old version\n');
      commit('old version');
      write('asset.txt', 'main version\n');
      commit('main update');
      const mergeBase = git(['rev-parse', 'HEAD']);
      git(['checkout', '-qb', 'feature']);
      write('new.txt', 'new feature\n');
      commit('new feature');
      const { status, stderr, log } = runHook(
        `refs/heads/feature ${git(['rev-parse', 'HEAD'])} refs/heads/feature ${mergeBase}\n`
      );

      expect(stderr).not.toContain('stale-branch-files:');
      expect(status).toBe(0);
      expect(log).toContain('npm run --silent gate:push');
      // The captured refs are a shell variable of the hook, not part of what the gate's children inherit.
      expect(log).toContain('env PH_PUSH_INPUT=unset');
    });

    it('hands the check every pushed line exactly once, with or without a final newline', () => {
      // `node` records what `stale-branch-files.mjs` reads on stdin and answers 1 to every other script, so the
      // stamp check says "no reusable pass" and the stub `npm` is reached.
      const stubNode = '#!/bin/sh\ncase "$1" in *stale-branch-files.mjs) cat > "$LOG.stale"; exit 0;; esac\nexit 1\n';
      const lines = [
        `refs/heads/a ${'a'.repeat(40)} refs/heads/a ${'0'.repeat(40)}`,
        `refs/heads/main ${'b'.repeat(40)} refs/heads/main ${'c'.repeat(40)}`,
      ];
      for (const input of [`${lines.join('\n')}\n`, lines.join('\n')]) {
        const { status } = runHook(input, { stubNode });
        expect(status).toBe(0);
        expect(readFileSync(join(cwd, '.hook-log.stale'), 'utf8').trim().split('\n')).toEqual(lines);
      }
    });
  });

  it('runs unit tests and the single-worker performance suite in the push gate', () => {
    const scripts = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8')).scripts;
    expect(scripts['gate:push']).toContain('node scripts/ph-heavy.mjs gate:push -- npm run --silent gate:push:inner');
    expect(scripts['gate:push:inner']).toBe('node scripts/gate-push.mjs');
    expect(PUSH_GATE_COMMANDS).toEqual([
      ['npm', ['run', '--silent', 'test', '--', '--silent']],
      ['npm', ['run', '--silent', 'test:performance']],
    ]);
    expect(scripts.test).toContain("--exclude '**/*.performance.test.ts'");
    expect(scripts['test:performance']).toContain(
      '--pool=forks --maxWorkers=1 src/util/__tests__/floodFill.performance.test.ts'
    );
  });
});
