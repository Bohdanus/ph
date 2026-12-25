import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BISECT_ABORT_MIN_EXIT_CODE,
  BISECT_SKIP_EXIT_CODE,
  classifyBisectExitCode,
  assertBisectRange,
  bisectContinue,
  bisectReset,
  bisectRun,
  bisectStart,
  buildBisectScript,
  makeContext,
  parseFirstBadCommit,
} from '../ci-bisect.mjs';
import { git, isBisecting, makeRepo, makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

vi.setConfig({ testTimeout: 30_000 });

/** The pattern the code used on `git bisect run` output before the shared parser existed. */
const OLD_LOG_STYLE_PATTERN = /first (?:bad|'bad') commit:\s*\[?([a-f0-9]{40})\]?/i;

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

describe('classifyBisectExitCode', () => {
  it.each([
    [0, 'good'],
    [1, 'bad'],
    [124, 'abort'],
    [BISECT_SKIP_EXIT_CODE, 'skip'],
    [126, 'abort'],
    [127, 'abort'],
    [BISECT_ABORT_MIN_EXIT_CODE, 'abort'],
    [128, 'abort'],
    [-1, 'abort'],
    [null, 'abort'],
  ])('maps exit code %s to %s', (status, expected) => {
    expect(classifyBisectExitCode(status)).toBe(expected);
  });
});

describe('parseFirstBadCommit', () => {
  it('reads the `git bisect run` form', () => {
    expect(parseFirstBadCommit(`running 'x'\n${SHA_A} is the first bad commit\ncommit ${SHA_A}\n`)).toBe(SHA_A);
  });

  it('reads the `git bisect log` form', () => {
    expect(parseFirstBadCommit(`git bisect good ${SHA_B}\n# first bad commit: [${SHA_A}] commit 3\n`)).toBe(SHA_A);
  });

  it('reads a 64-character object name', () => {
    const sha256 = 'c'.repeat(64);
    expect(parseFirstBadCommit(`${sha256} is the first bad commit`)).toBe(sha256);
    expect(parseFirstBadCommit(`# first bad commit: [${sha256}] subject`)).toBe(sha256);
  });

  it('reads the single-quoted term that Git 2.56 and later print, in both forms and with CRLF', () => {
    expect(parseFirstBadCommit(`${SHA_A} is the first 'bad' commit\n`)).toBe(SHA_A);
    expect(parseFirstBadCommit(`${SHA_A} is the first 'bad' commit\r\ncommit ${SHA_A}\r\n`)).toBe(SHA_A);
    expect(parseFirstBadCommit(`git bisect good ${SHA_B}\n# first 'bad' commit: [${SHA_A}] commit 3\n`)).toBe(SHA_A);
    expect(parseFirstBadCommit(`# first 'bad' commit: [${SHA_A}] commit 3\r\n`)).toBe(SHA_A);
  });

  it('does not treat a half-quoted term, another term or a possible-first list as a result', () => {
    expect(parseFirstBadCommit(`${SHA_A} is the first 'bad commit`)).toBeNull();
    expect(parseFirstBadCommit(`${SHA_A} is the first bad' commit`)).toBeNull();
    expect(parseFirstBadCommit(`${SHA_A} is the first 'new' commit`)).toBeNull();
    expect(parseFirstBadCommit(`# possible first 'bad' commit: [${SHA_A}] commit 3\n`)).toBeNull();
    expect(parseFirstBadCommit(`${SHA_A.slice(0, 39)} is the first 'bad' commit`)).toBeNull();
  });

  it('returns null when no result is announced', () => {
    expect(parseFirstBadCommit('')).toBeNull();
    expect(parseFirstBadCommit(null)).toBeNull();
    expect(parseFirstBadCommit(undefined)).toBeNull();
    expect(parseFirstBadCommit('Bisecting: 3 revisions left to test after this (roughly 2 steps)')).toBeNull();
    expect(parseFirstBadCommit(`# bad: [${SHA_A}] commit 5\n# good: [${SHA_B}] commit 1\n`)).toBeNull();
  });

  it('does not take a mention of the phrase for the result', () => {
    expect(parseFirstBadCommit(`    ${SHA_A} is the first bad commit`)).toBeNull();
    expect(parseFirstBadCommit(`note: ${SHA_A} is the first bad commit, probably`)).toBeNull();
    expect(parseFirstBadCommit('abc123 is the first bad commit')).toBeNull();
    expect(parseFirstBadCommit(`first bad commit: [${SHA_A}]`)).toBeNull();
  });

  it('takes the last announcement when a test script printed one of its own', () => {
    expect(parseFirstBadCommit(`${SHA_B} is the first bad commit\n${SHA_A} is the first bad commit\n`)).toBe(SHA_A);
  });
});

describe('parseFirstBadCommit against a real git bisect', () => {
  let repo;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
  });
  afterEach(() => removeDir(repo.dir));

  it('finds the same commit in the `git bisect run` output and in `git bisect log`', () => {
    const scriptDir = makeTempDir('ph-ci-script-');
    try {
      const script = join(scriptDir, 'bisect-test.sh');
      writeFileSync(script, buildBisectScript('test ! -f broken'));
      chmodSync(script, 0o755);

      git(repo.dir, ['bisect', 'start', repo.shas[4], repo.shas[0]]);
      const run = git(repo.dir, ['bisect', 'run', script]);
      const log = git(repo.dir, ['bisect', 'log']);
      git(repo.dir, ['bisect', 'reset']);

      expect(run.status).toBe(0);
      expect(parseFirstBadCommit(run.stdout)).toBe(repo.shas[2]);
      expect(parseFirstBadCommit(log.stdout)).toBe(repo.shas[2]);
      // The bug this pins: the log-style pattern never matches what `git bisect run` prints.
      expect(OLD_LOG_STYLE_PATTERN.exec(run.stdout)).toBeNull();
      expect(OLD_LOG_STYLE_PATTERN.exec(log.stdout)?.[1]).toBe(repo.shas[2]);
      expect(OLD_LOG_STYLE_PATTERN.exec(`# first 'bad' commit: [${repo.shas[2]}] commit 3`)?.[1]).toBe(repo.shas[2]);
    } finally {
      removeDir(scriptDir);
    }
  });

  // A Git that prints the single-quoted term (2.56 and later) is simulated with a `git` shim on PATH that
  // rewrites the bare wording of real output, so this runs real bisect state through both parser formats.
  it.skipIf(process.platform === 'win32')(
    'finds the commit when git prints the single-quoted wording in `bisect run` and `bisect log`',
    () => {
      const scriptDir = makeTempDir('ph-ci-script-');
      const shimDir = makeTempDir('ph-ci-shim-');
      try {
        const script = join(scriptDir, 'bisect-test.sh');
        writeFileSync(script, buildBisectScript('test ! -f broken'));
        chmodSync(script, 0o755);
        const shim = join(shimDir, 'git');
        writeFileSync(
          shim,
          [
            '#!/bin/sh',
            'PATH=${PATH#"' + shimDir + ':"}',
            `git "$@" | sed -e "s/first bad commit/first 'bad' commit/"`,
            '',
          ].join('\n')
        );
        chmodSync(shim, 0o755);
        const shimEnv = { ...process.env, PATH: `${shimDir}:${process.env.PATH}` };
        const shimGit = (args) =>
          spawnSync('git', args, { cwd: repo.dir, encoding: 'utf8', env: shimEnv, windowsHide: true });

        git(repo.dir, ['bisect', 'start', repo.shas[4], repo.shas[0]]);
        const run = shimGit(['bisect', 'run', script]);
        const log = shimGit(['bisect', 'log']);
        git(repo.dir, ['bisect', 'reset']);

        expect(run.stdout).toContain(`${repo.shas[2]} is the first 'bad' commit`);
        expect(log.stdout).toContain(`# first 'bad' commit: [${repo.shas[2]}]`);
        expect(parseFirstBadCommit(run.stdout)).toBe(repo.shas[2]);
        expect(parseFirstBadCommit(log.stdout)).toBe(repo.shas[2]);
        expect(OLD_LOG_STYLE_PATTERN.exec(log.stdout)?.[1]).toBe(repo.shas[2]);
      } finally {
        removeDir(scriptDir);
        removeDir(shimDir);
      }
    }
  );
});

describe('buildBisectScript', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempDir('ph-ci-wrapper-');
  });
  afterEach(() => removeDir(dir));

  function exitCodeOf(testScript) {
    const path = join(dir, 'bisect-test.sh');
    writeFileSync(path, buildBisectScript(testScript));
    return spawnSync('bash', [path], { encoding: 'utf8' }).status;
  }

  it('hands the test script exit status to git unchanged', () => {
    expect(exitCodeOf('true')).toBe(0);
    expect(exitCodeOf('exit 1')).toBe(1);
    expect(exitCodeOf('exit 3')).toBe(3);
    expect(exitCodeOf(`exit ${BISECT_SKIP_EXIT_CODE}`)).toBe(BISECT_SKIP_EXIT_CODE);
    expect(exitCodeOf(`exit ${BISECT_ABORT_MIN_EXIT_CODE + 2}`)).toBe(BISECT_ABORT_MIN_EXIT_CODE + 2);
  });

  it('stops at the first failing command, as `set -e` does', () => {
    expect(exitCodeOf('false\ntrue')).toBe(1);
  });

  it('uses the exit codes git bisect run documents', () => {
    expect(BISECT_SKIP_EXIT_CODE).toBe(125);
    expect(BISECT_ABORT_MIN_EXIT_CODE).toBe(128);
  });
});

describe('assertBisectRange', () => {
  let repo;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
  });
  afterEach(() => removeDir(repo.dir));

  it('accepts an ancestor and a descendant, by sha or by ref', () => {
    expect(assertBisectRange(repo.shas[0], repo.shas[4], { cwd: repo.dir })).toEqual({
      good: repo.shas[0],
      bad: repo.shas[4],
      commits: 4,
    });
    expect(assertBisectRange('HEAD~4', 'HEAD', { cwd: repo.dir }).commits).toBe(4);
  });

  it('rejects a commit that does not exist', () => {
    expect(() => assertBisectRange('does-not-exist', repo.shas[4], { cwd: repo.dir })).toThrow(/Invalid good commit/);
    expect(() => assertBisectRange(repo.shas[0], 'does-not-exist', { cwd: repo.dir })).toThrow(/Invalid bad commit/);
  });

  it('rejects good and bad swapped', () => {
    expect(() => assertBisectRange(repo.shas[4], repo.shas[0], { cwd: repo.dir })).toThrow(/not an ancestor/);
  });

  it('rejects a good commit on a diverged branch', () => {
    git(repo.dir, ['checkout', '-q', '-b', 'side', repo.shas[1]]);
    writeFileSync(join(repo.dir, 'side.txt'), 'side\n');
    git(repo.dir, ['add', '-A']);
    git(repo.dir, ['commit', '-q', '-m', 'side']);
    const sideTip = git(repo.dir, ['rev-parse', 'HEAD']).stdout;
    expect(() => assertBisectRange(sideTip, repo.shas[4], { cwd: repo.dir })).toThrow(/not an ancestor/);
  });

  it('rejects an empty range', () => {
    expect(() => assertBisectRange(repo.shas[2], repo.shas[2], { cwd: repo.dir })).toThrow(/nothing to bisect/);
  });

  it('reports a directory that is not a repository as an invalid commit', () => {
    const elsewhere = makeTempDir('ph-ci-norepo-');
    try {
      expect(() => assertBisectRange('HEAD~1', 'HEAD', { cwd: elsewhere })).toThrow(/Invalid good commit/);
    } finally {
      removeDir(elsewhere);
    }
  });
});

describe('bisect sessions', () => {
  let repo;
  let ctx;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
    ctx = makeContext(repo.dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeDir(repo.dir);
  });

  const readConfig = () => JSON.parse(readFileSync(ctx.configPath, 'utf8'));
  const readLog = () => JSON.parse(readFileSync(ctx.logPath, 'utf8'));

  it('refuses to start on a range git could not bisect', () => {
    expect(() => bisectStart({ good: repo.shas[4], bad: repo.shas[0], testScript: 'true' }, ctx)).toThrow(
      /not an ancestor/
    );
    expect(isBisecting(repo.dir)).toBe(false);
    expect(existsSync(ctx.configPath)).toBe(false);
  });

  it('does not reset a Git bisect it did not start', () => {
    git(repo.dir, ['bisect', 'start', repo.shas[4], repo.shas[0]]);
    const originalLog = git(repo.dir, ['bisect', 'log']).stdout;
    const originalHead = git(repo.dir, ['rev-parse', 'HEAD']).stdout;

    expect(() => bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx)).toThrow(
      /already in progress/
    );

    expect(isBisecting(repo.dir)).toBe(true);
    expect(git(repo.dir, ['bisect', 'log']).stdout).toBe(originalLog);
    expect(git(repo.dir, ['rev-parse', 'HEAD']).stdout).toBe(originalHead);
    expect(existsSync(ctx.configPath)).toBe(false);
  });

  it('records the first bad commit when `run` finishes (the result was never recorded before)', () => {
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken' }, ctx);
    bisectRun(ctx);

    expect(readConfig().firstBadCommit).toBe(repo.shas[2]);
    expect(readConfig().completedAt).toBeTruthy();
    expect(readLog().at(-1)).toMatchObject({ action: 'auto-complete', firstBadCommit: repo.shas[2] });

    bisectReset(ctx);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(existsSync(ctx.stateDir)).toBe(false);
    expect(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']).stdout).toBe('main');
  });

  it('records the first bad commit when a manual session reaches it', () => {
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken' }, ctx);
    for (let step = 0; step < 5 && !readConfig().firstBadCommit; step++) {
      bisectContinue(existsSync(join(repo.dir, 'broken')) ? 'bad' : 'good', ctx);
    }

    expect(readConfig().firstBadCommit).toBe(repo.shas[2]);
    expect(readLog().at(-1)).toMatchObject({ action: 'complete', firstBadCommit: repo.shas[2] });
    bisectReset(ctx);
  });

  it('reports an aborted run instead of finishing silently', () => {
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: `exit ${BISECT_ABORT_MIN_EXIT_CODE + 2}` }, ctx);
    expect(() => bisectRun(ctx)).toThrow(/without a result/);
    expect(readConfig().firstBadCommit).toBeUndefined();
    bisectReset(ctx);
  });

  it('auto-run aborts on an infrastructure exit without recording the tested commit as bad', () => {
    expect(() =>
      bisectStart(
        { good: repo.shas[0], bad: repo.shas[4], testScript: `exit ${BISECT_ABORT_MIN_EXIT_CODE}`, autoRun: true },
        ctx
      )
    ).toThrow(/aborted without classifying/);

    expect(isBisecting(repo.dir)).toBe(true);
    expect(readConfig().firstBadCommit).toBeUndefined();
    expect(readLog().map((entry) => entry.action)).toEqual(['start']);
    bisectReset(ctx);
  });
});

describe('entry point guard', () => {
  const script = join(import.meta.dirname, '..', 'ci-bisect.mjs');

  it('importing the module runs nothing and prints nothing', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)});`],
      { encoding: 'utf8' }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
    expect(result.status).toBe(0);
  });

  it('still runs as a command', () => {
    const result = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CI Bisect');
  });
});
