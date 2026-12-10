import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCommand } from '../ci-bisect.mjs';
import { GH_AUTH_HINT, getCommitRange, runBisectForPush, runGhApi } from '../ci-issue-detect.mjs';
import { git, isBisecting, makeRepo, makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

vi.setConfig({ testTimeout: 30_000 });

const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
const fail = (stderr, status = 1) => ({ status, stdout: '', stderr });

/** A fake `run` that answers from a queue and remembers how it was called. */
function scripted(...responses) {
  const calls = [];
  const run = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { run, calls };
}

describe('runGhApi', () => {
  it('returns the parsed response and scopes the call to the repository', () => {
    const { run, calls } = scripted(ok({ id: 7 }));
    const sleep = vi.fn();
    expect(runGhApi('/repos/o/r/actions/runs/7', 'o/r', { run, sleep })).toEqual({ id: 7 });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['api', '/repos/o/r/actions/runs/7']);
    expect(calls[0].options.env).toEqual({ GH_REPO: 'o/r' });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries a transient failure with doubling backoff and then succeeds', () => {
    const { run, calls } = scripted(
      fail('HTTP 502: Bad Gateway'),
      fail('HTTP 403: API rate limit exceeded'),
      ok({ done: true })
    );
    const sleep = vi.fn();
    expect(runGhApi('/x', 'o/r', { run, sleep })).toEqual({ done: true });
    expect(calls).toHaveLength(3);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it('retries a call that timed out', () => {
    const { run, calls } = scripted(new Error('gh api /x failed: spawnSync gh ETIMEDOUT'), ok({ n: 1 }));
    expect(runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toEqual({ n: 1 });
    expect(calls).toHaveLength(2);
  });

  it('gives up after three attempts and says so', () => {
    const { run, calls } = scripted(fail('HTTP 503'), fail('HTTP 503'), fail('HTTP 503'), ok({}));
    const sleep = vi.fn();
    expect(() => runGhApi('/x', 'o/r', { run, sleep })).toThrow(/HTTP 503.*gave up after 3 attempts/s);
    expect(calls).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('fails at once, with the fix, when gh is not authenticated', () => {
    const { run, calls } = scripted(
      fail('To get started with GitHub CLI, please run:  gh auth login\nOr set the GH_TOKEN environment variable.', 4)
    );
    const sleep = vi.fn();
    expect(() => runGhApi('/x', 'o/r', { run, sleep })).toThrow(GH_AUTH_HINT);
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('treats HTTP 401 as an authentication failure', () => {
    const { run } = scripted(fail('gh: Bad credentials (HTTP 401)'));
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/GH_TOKEN/);
  });

  it('does not retry a permanent failure', () => {
    const { run, calls } = scripted(fail('gh: Not Found (HTTP 404)'), ok({}));
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/HTTP 404/);
    expect(calls).toHaveLength(1);
  });

  it('names the missing gh CLI instead of retrying', () => {
    const { run, calls } = scripted(new Error('gh api /x failed: spawnSync gh ENOENT'));
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/gh CLI not found/);
    expect(calls).toHaveLength(1);
  });

  it('explains an empty response rather than leaking a JSON parse error', () => {
    const { run } = scripted({ status: 0, stdout: '', stderr: '' });
    let message = '';
    try {
      runGhApi('/x', 'o/r', { run, sleep: vi.fn() });
    } catch (error) {
      message = error.message;
    }
    expect(message).toMatch(/returned no output/);
    expect(message).toContain(GH_AUTH_HINT);
    expect(message).not.toMatch(/Unexpected end of JSON/);
  });

  it('reports output that is not JSON', () => {
    const { run } = scripted({ status: 0, stdout: '<html>sign in</html>', stderr: '' });
    expect(() => runGhApi('/x', 'o/r', { run, sleep: vi.fn() })).toThrow(/not JSON: <html>/);
  });
});

describe('getCommitRange', () => {
  let repo;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
  });
  afterEach(() => removeDir(repo.dir));

  it('lists the commits after `before` up to `after`, oldest first', () => {
    expect(getCommitRange(repo.shas[0], repo.shas[4], { cwd: repo.dir })).toEqual(repo.shas.slice(1));
  });

  it('throws, rather than returning an empty list, when git cannot resolve a commit', () => {
    expect(() => getCommitRange('f'.repeat(40), repo.shas[4], { cwd: repo.dir })).toThrow(/Invalid good commit/);
    expect(() => getCommitRange(repo.shas[0], 'f'.repeat(40), { cwd: repo.dir })).toThrow(/Invalid bad commit/);
  });

  it('throws outside a repository', () => {
    const elsewhere = makeTempDir('ph-ci-norepo-');
    try {
      expect(() => getCommitRange('HEAD~1', 'HEAD', { cwd: elsewhere })).toThrow();
    } finally {
      removeDir(elsewhere);
    }
  });

  it('rejects a `before` that is not an ancestor of `after`', () => {
    expect(() => getCommitRange(repo.shas[4], repo.shas[0], { cwd: repo.dir })).toThrow(/not an ancestor/);
  });

  it('treats an empty range as an error', () => {
    expect(() => getCommitRange(repo.shas[3], repo.shas[3], { cwd: repo.dir })).toThrow(/nothing to bisect|No commits/);
  });
});

describe('runBisectForPush', () => {
  let repo;
  let reportDir;
  beforeEach(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
    reportDir = makeTempDir('ph-ci-reports-');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeDir(repo.dir);
    removeDir(reportDir);
  });

  const push = (extra = {}) => ({ commitsInPush: repo.shas.slice(1), baseSha: null, ...extra });
  const options = (extra = {}) => ({ cwd: repo.dir, reportDir, ...extra });

  /** A runner that really runs git, remembers each bisect call, and can be told to throw. */
  function recording({ throwOn } = {}) {
    const calls = [];
    const run = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'clone') {
        calls.push({ command: 'clone', args: [...args], cwd: opts?.cwd });
      }
      if (cmd === 'git' && args[0] === 'bisect') {
        calls.push({ command: args.slice(0, 2).join(' '), args: [...args], cwd: opts?.cwd });
      }
      if (throwOn && cmd === 'git' && args.join(' ').startsWith(throwOn)) throw new Error('simulated timeout');
      return runCommand(cmd, args, opts);
    };
    return { run, calls };
  }

  it('finds the first bad commit and leaves the checkout out of bisect mode', () => {
    const result = runBisectForPush(push(), 'o/r', 'test ! -f broken', options());
    expect(result.firstBadCommit).toBe(repo.shas[2]);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']).stdout).toBe('main');
  });

  it('uses the push base when one is given', () => {
    const result = runBisectForPush(push({ baseSha: repo.shas[1] }), 'o/r', 'test ! -f broken', options());
    expect(result.firstBadCommit).toBe(repo.shas[2]);
  });

  it('resets the bisect even when `bisect run` throws', () => {
    const { run, calls } = recording({ throwOn: 'bisect run' });
    expect(() => runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ run }))).toThrow(/simulated timeout/);
    expect(calls.at(-1).command).toBe('bisect reset');
    expect(calls.at(-1).cwd).not.toBe(repo.dir);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']).stdout).toBe('main');
  });

  it('keeps an existing manual bisect in the calling checkout intact', () => {
    git(repo.dir, ['bisect', 'start', repo.shas[4], repo.shas[0]]);
    const originalLog = git(repo.dir, ['bisect', 'log']).stdout;
    const originalHead = git(repo.dir, ['rev-parse', 'HEAD']).stdout;

    const result = runBisectForPush(push(), 'o/r', 'test ! -f broken', options());

    expect(result.firstBadCommit).toBe(repo.shas[2]);
    expect(isBisecting(repo.dir)).toBe(true);
    expect(git(repo.dir, ['bisect', 'log']).stdout).toBe(originalLog);
    expect(git(repo.dir, ['rev-parse', 'HEAD']).stdout).toBe(originalHead);
  });

  it('runs every bisect command in a disposable clone', () => {
    const { run, calls } = recording();
    runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ run }));
    const bisectCalls = calls.filter((call) => call.command.startsWith('bisect'));
    expect(bisectCalls.map((call) => call.command)).toEqual([
      'bisect start',
      'bisect bad',
      'bisect good',
      'bisect run',
      'bisect reset',
    ]);
    const clone = calls.find((call) => call.command === 'clone');
    const checkout = bisectCalls[0].cwd;
    expect(clone.args.slice(0, 3)).toEqual(['clone', '--no-checkout', realpathSync(repo.dir)]);
    expect(clone.args).not.toContain('--shared');
    expect(clone.args[3]).toBe(checkout);
    expect(checkout).not.toBe(repo.dir);
    expect(relative(repo.dir, checkout).startsWith('..')).toBe(true);
    expect(bisectCalls.every((call) => call.cwd === checkout)).toBe(true);
    expect(existsSync(checkout)).toBe(false);
  });

  it('links installed dependencies into the clone and removes only the link during cleanup', () => {
    const sourceNodeModules = join(repo.dir, 'node_modules');
    mkdirSync(sourceNodeModules);
    const dependencySentinel = join(sourceNodeModules, 'bisect-cleanup-sentinel.txt');
    writeFileSync(dependencySentinel, 'source dependencies must survive clone cleanup');
    const { run: recordedRun } = recording();
    let cloneRoot;
    let cloneNodeModules;
    const run = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'checkout') {
        cloneRoot = opts.cwd;
        cloneNodeModules = realpathSync(join(cloneRoot, 'node_modules'));
      }
      return recordedRun(cmd, args, opts);
    };

    runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ run }));

    expect(cloneNodeModules).toBe(realpathSync(sourceNodeModules));
    expect(existsSync(join(cloneRoot, 'node_modules'))).toBe(false);
    expect(readFileSync(dependencySentinel, 'utf8')).toBe('source dependencies must survive clone cleanup');
  });

  it('refuses an in-checkout temp path before creating the report directory', () => {
    const originalEntries = readdirSync(repo.dir).sort();
    const unsafeReportDir = join(repo.dir, '.ci-reports-from-rejected-bisect');
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, repo.dir);

    expect(() => runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ reportDir: unsafeReportDir }))).toThrow(
      /Temporary CI bisect directory must be outside the source checkout/
    );
    expect(readdirSync(repo.dir).sort()).toEqual(originalEntries);
    expect(existsSync(unsafeReportDir)).toBe(false);
  });

  it('reports a run that git aborted as an error, and still resets', () => {
    const result = runBisectForPush(push(), 'o/r', 'exit 130', options());
    expect(result.firstBadCommit).toBeUndefined();
    expect(result.error).toMatch(/did not complete/);
    expect(isBisecting(repo.dir)).toBe(false);
  });

  it('passes a per-run test wrapper to Git and removes it with the temporary clone', () => {
    let wrapperContents = '';
    const run = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'bisect' && args[1] === 'run') {
        wrapperContents = readFileSync(args[2], 'utf8');
      }
      return runCommand(cmd, args, opts);
    };

    runBisectForPush(push(), 'o/r', 'test ! -f broken', options({ run }));

    expect(wrapperContents).toContain('set -e\ntest ! -f broken');
    expect(existsSync(join(reportDir, 'bisect-test.sh'))).toBe(false);
  });

  it('throws before touching git when the range is not bisectable', () => {
    const { run, calls } = recording();
    expect(() => runBisectForPush(push({ baseSha: repo.shas[4] }), 'o/r', 'true', options({ run }))).toThrow(
      /not an ancestor|nothing to bisect/
    );
    expect(calls).toEqual([]);
  });

  it('does not bisect a push of one commit', () => {
    const { run, calls } = recording();
    const result = runBisectForPush({ commitsInPush: [repo.shas[4]] }, 'o/r', 'true', options({ run }));
    expect(result).toEqual({ firstBadCommit: repo.shas[4] });
    expect(calls).toEqual([]);
  });
});

describe('entry point guard', () => {
  const script = join(import.meta.dirname, '..', 'ci-issue-detect.mjs');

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
    expect(result.stdout).toContain('CI Issue Detection');
  });
});

describe('assertSafeId', () => {
  it('accepts hex shas and numeric run ids and rejects path traversal', async () => {
    const { assertSafeId } = await import('../ci-issue-detect.mjs');
    expect(() => assertSafeId('abc1234', /^[0-9a-f]{7,64}$/i, '--sha')).not.toThrow();
    expect(() => assertSafeId('123456789', /^\d{1,20}$/, '--run-id')).not.toThrow();
    expect(() => assertSafeId('../../etc/passwd', /^[0-9a-f]{7,64}$/i, '--sha')).toThrow(/--sha/);
    expect(() => assertSafeId('12 34', /^\d{1,20}$/, '--run-id')).toThrow(/--run-id/);
  });
});

describe('flagValue', () => {
  it('returns the following value and rejects a missing one or another flag', async () => {
    const { flagValue } = await import('../ci-issue-detect.mjs');
    expect(flagValue(['--sha', 'abc1234'], 0, '--sha')).toBe('abc1234');
    expect(() => flagValue(['--sha'], 0, '--sha')).toThrow(/--sha requires a value/);
    expect(() => flagValue(['--run-id', '--repo', 'o/r'], 0, '--run-id')).toThrow(/--run-id requires a value/);
  });
});
