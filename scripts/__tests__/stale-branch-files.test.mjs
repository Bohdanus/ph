import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inspectBranch, parseAllowedCommits, refExists, runPrePush } from '../stale-branch-files.mjs';
import { PUBLISH_GATE_COMMANDS, PUSH_GATE_COMMANDS } from '../gate-push.mjs';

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
    function runHook(input, { stubNode = '', env = {} } = {}) {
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
        env: { ...process.env, PH_STALE_BRANCH_ALLOW: '', PATH: `${bin}:${process.env.PATH}`, ...env },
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

    it('pushes a stale branch whose exact commit is named in PH_STALE_BRANCH_ALLOW, and says so', () => {
      const { branchSha, mergeBase } = startStaleBranch();
      const input = `refs/heads/feature ${branchSha} refs/heads/feature ${mergeBase}\n`;
      const { status, stderr, log } = runHook(input, { env: { PH_STALE_BRANCH_ALLOW: branchSha } });

      expect(stderr).toContain('pushed on PH_STALE_BRANCH_ALLOW');
      expect(stderr).toContain('"asset with spaces.txt"');
      expect(status).toBe(0);
      expect(log).toContain('npm run --silent gate:push');
    });

    it('does not let PH_STALE_BRANCH_ALLOW for another commit through', () => {
      const { branchSha, oldCommit, mergeBase } = startStaleBranch();
      const input = `refs/heads/feature ${branchSha} refs/heads/feature ${mergeBase}\n`;
      const { status, stderr, log } = runHook(input, { env: { PH_STALE_BRANCH_ALLOW: oldCommit } });

      expect(stderr).toContain('verify this is intentional');
      expect(status).not.toBe(0);
      expect(log).not.toContain('gate:push');
    });

    it('lets a repository with no local main reach the gate, with a visible notice', () => {
      const { branchSha, mergeBase } = startStaleBranch();
      git(['branch', '-D', 'main']);
      const { status, stderr, log } = runHook(`refs/heads/feature ${branchSha} refs/heads/feature ${mergeBase}\n`);

      expect(stderr).toContain('no local main branch');
      expect(status).toBe(0);
      expect(log).toContain('npm run --silent gate:push');
    });

    it('hands the check every pushed line exactly once, with or without a final newline', () => {
      // `node` records what `stale-branch-files.mjs` reads on stdin and answers 1 to every other script, so the
      // stamp check says "no reusable pass" and the stub `npm` is reached; the publication check says "not a
      // publication" (3).
      const stubNode =
        '#!/bin/sh\ncase "$1" in *stale-branch-files.mjs) cat > "$LOG.stale"; exit 0;; *publication-push-check.mjs) exit 3;; esac\nexit 1\n';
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

  it('keeps the unit and performance suites out of both push gate lists, and both on demand', () => {
    const scripts = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8')).scripts;
    expect(scripts['gate:push']).toContain('node scripts/ph-heavy.mjs gate:push -- npm run --silent gate:push:inner');
    expect(scripts['gate:push:inner']).toBe('node scripts/gate-push.mjs');
    expect(PUSH_GATE_COMMANDS).toEqual([['npm', ['run', '--silent', 'test:meta']]]);
    expect(PUBLISH_GATE_COMMANDS).toEqual([
      ['npm', ['run', '--silent', 'test:meta']],
      ['npm', ['run', '--silent', 'tsc']],
      ['npm', ['run', '--silent', 'build']],
      ['npm', ['run', '--silent', 'test:smoke']],
    ]);
    const names = [...PUSH_GATE_COMMANDS, ...PUBLISH_GATE_COMMANDS].map(([, args]) => args[2]);
    expect(names).not.toContain('test');
    expect(names).not.toContain('test:performance');
    expect(scripts.test).toContain("--exclude '**/*.performance.test.ts'");
    expect(scripts['test:performance']).toContain(
      '--pool=forks --maxWorkers=1 src/util/__tests__/floodFill.performance.test.ts'
    );
  });
});

describe('PH_STALE_BRANCH_ALLOW and a repository with no local main', () => {
  const FULL = 'a'.repeat(40);

  function run(input, env = {}) {
    const lines = [];
    const status = runPrePush(input, { cwd, stderr: { write: (line) => lines.push(line) }, env });
    return { status, text: lines.join('') };
  }

  const pushOf = (ref, sha) => `${ref} ${sha} ${ref} ${'0'.repeat(40)}\n`;

  it('parses full commit ids separated by spaces or commas, case-insensitively, and reports everything else', () => {
    const upper = 'B'.repeat(40);
    const { allowed, ignored } = parseAllowedCommits(
      ` ${FULL},${upper}\n${'c'.repeat(64)} abc123 feature/x ${'d'.repeat(39)} `
    );

    expect([...allowed].sort()).toEqual([FULL, 'b'.repeat(40), 'c'.repeat(64)].sort());
    expect(ignored).toEqual(['abc123', 'feature/x', 'd'.repeat(39)]);
    expect(parseAllowedCommits(undefined)).toEqual({ allowed: new Set(), ignored: [] });
    expect(parseAllowedCommits('')).toEqual({ allowed: new Set(), ignored: [] });
  });

  it('refuses a stale branch and names the exact override in the refusal', () => {
    const { branchSha } = startStaleBranch();
    const { status, text } = run(pushOf('refs/heads/feature', branchSha));

    expect(status).toBe(1);
    expect(text).toContain('"asset with spaces.txt"');
    expect(text).toContain(`PH_STALE_BRANCH_ALLOW=${branchSha}`);
  });

  it('lets exactly the allowed commit through, and says which files matched', () => {
    const { branchSha } = startStaleBranch();
    const { status, text } = run(pushOf('refs/heads/feature', branchSha), {
      PH_STALE_BRANCH_ALLOW: branchSha.toUpperCase(),
    });

    expect(status).toBe(0);
    expect(text).toContain(`feature at ${branchSha} pushed on PH_STALE_BRANCH_ALLOW`);
    expect(text).toContain('"asset with spaces.txt"');
    expect(text).not.toContain('verify this is intentional');
  });

  it('does not let a different commit, an abbreviation or a branch name through, and reports the bad entries', () => {
    const { branchSha, oldCommit } = startStaleBranch();
    for (const allow of [oldCommit, branchSha.slice(0, 12), 'feature', `${branchSha.slice(0, 39)}`]) {
      const { status, text } = run(pushOf('refs/heads/feature', branchSha), { PH_STALE_BRANCH_ALLOW: allow });
      expect(status, `allow list ${allow}`).toBe(1);
      expect(text).toContain('verify this is intentional');
    }
    const { text } = run(pushOf('refs/heads/feature', branchSha), { PH_STALE_BRANCH_ALLOW: 'feature' });
    expect(text).toContain('PH_STALE_BRANCH_ALLOW entry "feature" ignored');
  });

  it('allows one ref of a multi-ref push without allowing the other stale one', () => {
    const { branchSha } = startStaleBranch();
    git(['checkout', '-q', 'main']);
    git(['checkout', '-qb', 'feature2']);
    write('asset with spaces.txt', 'old version\n');
    commit('stale again');
    const second = git(['rev-parse', 'HEAD']);
    const input = pushOf('refs/heads/feature', branchSha) + pushOf('refs/heads/feature2', second);

    const { status, text } = run(input, { PH_STALE_BRANCH_ALLOW: branchSha });
    expect(status).toBe(1);
    expect(text).toContain(`feature at ${branchSha} pushed on PH_STALE_BRANCH_ALLOW`);
    expect(text).toContain('refs/heads/feature2 has "asset with spaces.txt"');
    expect(text).toContain(`PH_STALE_BRANCH_ALLOW=${second} set`);
    expect(text).not.toContain(`PH_STALE_BRANCH_ALLOW=${branchSha} set`);
    expect(run(input, { PH_STALE_BRANCH_ALLOW: `${branchSha} ${second}` }).status).toBe(0);
  });

  it('names the id to allow for every refused ref of a multi-ref push, each with its own commit', () => {
    const { branchSha } = startStaleBranch();
    git(['checkout', '-q', 'main']);
    git(['checkout', '-qb', 'feature2']);
    write('asset with spaces.txt', 'old version\n');
    commit('stale again');
    const second = git(['rev-parse', 'HEAD']);

    const { status, text } = run(pushOf('refs/heads/feature', branchSha) + pushOf('refs/heads/feature2', second));
    expect(status).toBe(1);
    expect(text).toContain(`PH_STALE_BRANCH_ALLOW=${branchSha} set`);
    expect(text).toContain(`PH_STALE_BRANCH_ALLOW=${second} set`);
  });

  it('allows nothing for an id that merely starts with the real commit id', () => {
    const { branchSha } = startStaleBranch();
    const longer = `${branchSha}${'0'.repeat(24)}`;
    const { status, text } = run(pushOf('refs/heads/feature', branchSha), { PH_STALE_BRANCH_ALLOW: longer });

    expect(status).toBe(1);
    expect(text).toContain('verify this is intentional');
  });

  it('does not announce an override for a branch that was never refused', () => {
    startStaleBranch();
    git(['checkout', '-q', 'main']);
    git(['checkout', '-qb', 'clean']);
    write('new.txt', 'new work\n');
    commit('clean work');
    const clean = git(['rev-parse', 'HEAD']);

    const { status, text } = run(pushOf('refs/heads/clean', clean), { PH_STALE_BRANCH_ALLOW: clean });
    expect(status).toBe(0);
    expect(text).toBe('');
  });

  it('honours the override in a repository that uses 64-character object ids', (testContext) => {
    rmSync(join(cwd, '.git'), { recursive: true, force: true });
    try {
      git(['init', '-q', '-b', 'main', '--object-format=sha256']);
    } catch {
      testContext.skip();
      return;
    }
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'commit.gpgsign', 'false']);
    const { branchSha } = startStaleBranch();
    expect(branchSha).toMatch(/^[0-9a-f]{64}$/);

    expect(run(pushOf('refs/heads/feature', branchSha)).status).toBe(1);
    expect(run(pushOf('refs/heads/feature', branchSha), { PH_STALE_BRANCH_ALLOW: branchSha }).status).toBe(0);
    const truncated = run(pushOf('refs/heads/feature', branchSha), { PH_STALE_BRANCH_ALLOW: branchSha.slice(0, 40) });
    expect(truncated.status).toBe(1);
  });

  it('still checks a branch when main exists only in packed-refs', () => {
    const { branchSha } = startStaleBranch();
    git(['pack-refs', '--all']);
    expect(existsSync(join(cwd, '.git/refs/heads/main'))).toBe(false);

    expect(refExists('refs/heads/main', cwd)).toBe(true);
    expect(run(pushOf('refs/heads/feature', branchSha)).status).toBe(1);
  });

  it('still checks a branch when main is a symbolic ref to an existing branch', () => {
    const { branchSha } = startStaleBranch();
    git(['branch', 'trunk', 'main']);
    git(['symbolic-ref', 'refs/heads/main', 'refs/heads/trunk']);

    expect(run(pushOf('refs/heads/feature', branchSha)).status).toBe(1);
  });

  it('treats a branch named main/x without a main as no main', () => {
    const { branchSha } = startStaleBranch();
    git(['branch', '-m', 'main', 'trunk']);
    git(['branch', 'main/x', 'trunk']);

    expect(refExists('refs/heads/main', cwd)).toBe(false);
    expect(run(pushOf('refs/heads/feature', branchSha)).text).toContain('no local main branch');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'still fails closed when the main ref file exists but cannot be read',
    () => {
      const { branchSha } = startStaleBranch();
      const refFile = join(cwd, '.git/refs/heads/main');
      chmodSync(refFile, 0o000);
      try {
        expect(() => run(pushOf('refs/heads/feature', branchSha))).toThrow(/cannot tell whether refs\/heads\/main/);
      } finally {
        chmodSync(refFile, 0o644);
      }
    }
  );

  it('reports a repository problem from the existence check instead of treating it as an absent main', () => {
    const outside = mkdtempSync(join(tmpdir(), 'stale-branch-files-ref-'));
    try {
      expect(() => refExists('refs/heads/main', outside)).toThrow(/cannot tell whether refs\/heads\/main exists/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('skips with a visible notice when there is no local main, and reports why from inspectBranch', () => {
    const { branchSha } = startStaleBranch();
    git(['branch', '-D', 'main']);

    expect(inspectBranch({ cwd, branchSha })).toEqual({ mergeBase: null, skipped: 'no local main', findings: [] });
    const { status, text } = run(pushOf('refs/heads/feature', branchSha));
    expect(status).toBe(0);
    expect(text).toContain('refs/heads/feature not checked: this repository has no local main branch');
  });

  it('still fails closed when main exists but points at a missing object', () => {
    const { branchSha } = startStaleBranch();
    writeFileSync(join(cwd, '.git/refs/heads/main'), `${'1'.repeat(40)}\n`);

    expect(() => run(pushOf('refs/heads/feature', branchSha))).toThrow(
      /bad object|Needed a single revision|not a valid/i
    );
  });

  it('still fails closed when the main ref file is damaged, not absent', () => {
    const { branchSha } = startStaleBranch();
    for (const content of ['not-a-commit-id\n', '']) {
      writeFileSync(join(cwd, '.git/refs/heads/main'), content);
      expect(() => run(pushOf('refs/heads/feature', branchSha)), `main file ${JSON.stringify(content)}`).toThrow(
        /cannot tell whether refs\/heads\/main/
      );
    }
  });

  it('still fails closed when main is a symbolic ref to a branch that does not exist', () => {
    const { branchSha } = startStaleBranch();
    git(['symbolic-ref', 'refs/heads/main', 'refs/heads/nowhere']);

    expect(() => run(pushOf('refs/heads/feature', branchSha))).toThrow(/cannot tell whether refs\/heads\/main/);
  });

  it('still fails closed outside a git repository', () => {
    const { branchSha } = startStaleBranch();
    const outside = mkdtempSync(join(tmpdir(), 'stale-branch-files-outside-'));
    try {
      const script = resolve(import.meta.dirname, '../stale-branch-files.mjs');
      const result = spawnSync(process.execPath, [script], {
        cwd: outside,
        input: pushOf('refs/heads/feature', branchSha),
        encoding: 'utf8',
        env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('cannot verify pushed branches');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
