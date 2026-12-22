import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_REPEAT,
  assertCleanTree,
  bisectReplay,
  bisectReset,
  bisectRun,
  bisectStart,
  buildBisectScript,
  makeContext,
  normalizeRepeat,
  parseOnlySkippedLeft,
  verifyEndpoints,
} from '../ci-bisect.mjs';
import { git, isBisecting, makeRepo, makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

vi.setConfig({ testTimeout: 30_000 });

const dirs = [];
const track = (dir) => {
  dirs.push(dir);
  return dir;
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) removeDir(dirs.pop());
});

const head = (dir) => git(dir, ['rev-parse', 'HEAD']).stdout;
const branch = (dir) => git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout;
const readConfig = (ctx) => JSON.parse(readFileSync(ctx.configPath, 'utf8'));
const thrownBy = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};
/** How many test steps the auto-run printed so far. */
const autoRunSteps = () =>
  (
    console.log.mock.calls
      .flat()
      .join('\n')
      .match(/\[Auto-run \d+\]/g) ?? []
  ).length;

/**
 * main: m1 - m2 - m3 ---- merge - m4. A side branch off m2 (s1, s2, s3) is merged at `merge`.
 * The bug (a file named `broken`) is introduced by s2 on the side branch, so on main the first commit that fails is
 * the merge, and a plain bisect reports s2, a commit that was never the tip of main and was never tested by CI.
 */
function makeMergeRepo() {
  const dir = track(makeTempDir('ph-ci-merge-'));
  git(dir, ['init', '-q', '-b', 'main']);
  const commit = (file, content, message) => {
    writeFileSync(join(dir, file), `${content}\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', message]);
    return head(dir);
  };
  const m1 = commit('step.txt', '1', 'main 1');
  const m2 = commit('step.txt', '2', 'main 2');
  git(dir, ['checkout', '-q', '-b', 'feature']);
  const s1 = commit('side.txt', '1', 'side 1');
  const s2 = commit('broken', 'x', 'side 2 introduces the bug');
  const s3 = commit('side.txt', '3', 'side 3');
  git(dir, ['checkout', '-q', 'main']);
  const m3 = commit('step.txt', '3', 'main 3 unrelated');
  git(dir, ['merge', '--no-ff', '-q', '-m', 'Merge feature into main', 'feature']);
  const merge = head(dir);
  const m4 = commit('step.txt', '4', 'main 4');
  return { dir, m1, m2, m3, merge, m4, s1, s2, s3 };
}

/** A flaky test script: with failFirst it fails on its 1st run, passes on its 2nd, fails on its 3rd, and so on. */
function flakyScript(counterPath, failFirst = true) {
  const parity = failFirst ? 0 : 1;
  return `c='${counterPath}'; n=$(cat "$c" 2>/dev/null || echo 0); echo $((n + 1)) > "$c"; [ $((n % 2)) -eq ${parity} ] && exit 1; exit 0`;
}

describe('first-parent bisect', () => {
  it('reports the commit that landed on main (the merge), not a never-tested side-branch commit', () => {
    const repo = makeMergeRepo();
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.m2, bad: repo.m4, testScript: 'test ! -f broken' }, ctx);
    bisectRun(ctx);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.merge);
    expect(readConfig(ctx).firstParent).toBe(true);
    const printed = console.log.mock.calls.flat().join('\n');
    expect(printed).toContain('merge commit');
    expect(printed).toContain('side 2 introduces the bug');
    bisectReset(ctx);
    expect(branch(repo.dir)).toBe('main');
  });

  it('--no-first-parent still finds the side-branch commit that actually introduced the change', () => {
    const repo = makeMergeRepo();
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.m2, bad: repo.m4, testScript: 'test ! -f broken', firstParent: false }, ctx);
    bisectRun(ctx);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.s2);
    expect(readConfig(ctx).firstParent).toBe(false);
    bisectReset(ctx);
  });
});

describe('verifyEndpoints', () => {
  it('passes when good passes, bad fails, and leaves the checkout where it was', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const before = head(repo.dir);
    const outcomes = verifyEndpoints(
      { good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken' },
      makeContext(repo.dir)
    );
    expect(outcomes.good).toMatchObject({ good: 1, bad: 0 });
    expect(outcomes.bad).toMatchObject({ good: 0, bad: 1 });
    expect(head(repo.dir)).toBe(before);
    expect(branch(repo.dir)).toBe('main');
  });

  it('refuses a good endpoint that already fails', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    expect(() =>
      verifyEndpoints({ good: repo.shas[3], bad: repo.shas[4], testScript: 'test ! -f broken' }, makeContext(repo.dir))
    ).toThrow(/already fails/);
    expect(branch(repo.dir)).toBe('main');
  });

  it('refuses a bad endpoint that does not reproduce the failure', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    expect(() =>
      verifyEndpoints({ good: repo.shas[0], bad: repo.shas[1], testScript: 'test ! -f broken' }, makeContext(repo.dir))
    ).toThrow(/does not reproduce/);
    expect(branch(repo.dir)).toBe('main');
  });

  it('treats an aborting or unavailable test as no verdict, not as a failing commit', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    expect(() =>
      verifyEndpoints({ good: repo.shas[0], bad: repo.shas[4], testScript: 'exit 130' }, makeContext(repo.dir))
    ).toThrow(/no verdict/);
    expect(branch(repo.dir)).toBe('main');
  });

  it('detects a flaky good endpoint when repeated', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const counter = join(track(makeTempDir('ph-ci-counter-')), 'n');
    expect(() =>
      verifyEndpoints(
        { good: repo.shas[0], bad: repo.shas[4], testScript: flakyScript(counter, true), repeat: 3 },
        makeContext(repo.dir)
      )
    ).toThrow(/flaky/);
  });

  it('refuses a bad endpoint that fails on exactly half of the runs (a majority is required)', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const counter = join(track(makeTempDir('ph-ci-counter-')), 'n');
    // At the bad commit the script fails on its 1st run and passes on its 2nd; the good commit never touches the counter.
    const script = `if [ -f broken ]; then ${flakyScript(counter, true)}; fi; exit 0`;
    expect(() =>
      verifyEndpoints({ good: repo.shas[0], bad: repo.shas[4], testScript: script, repeat: 2 }, makeContext(repo.dir))
    ).toThrow(/does not reproduce/);
    expect(branch(repo.dir)).toBe('main');
  });

  it('is wired into start: a refused endpoint starts no bisect and moves nothing', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const before = head(repo.dir);
    expect(() =>
      bisectStart(
        { good: repo.shas[0], bad: repo.shas[1], testScript: 'test ! -f broken', verifyEndpoints: true },
        makeContext(repo.dir)
      )
    ).toThrow(/does not reproduce/);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(head(repo.dir)).toBe(before);
  });

  it('start records the endpoint evidence when verification passes', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken', verifyEndpoints: true }, ctx);
    expect(readConfig(ctx).endpointEvidence.bad.bad).toBe(1);
    bisectRun(ctx);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    bisectReset(ctx);
  });
});

describe('parseOnlySkippedLeft', () => {
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  const sha256a = 'c'.repeat(64);
  const sha256b = 'd'.repeat(64);

  it('reads what git prints when every commit left was skipped, and lists the candidates', () => {
    const step = `There are only 'skip'ped commits left to test.\nThe first bad commit could be any of:\n${sha1}\n${sha2}\nWe cannot bisect more!`;
    expect(parseOnlySkippedLeft(step)).toEqual({ candidates: [sha1, sha2] });
    // Git 2.56 single-quotes the term, SHA-256 repositories print 64 hex digits, and Windows git may use CRLF.
    const quoted = step.replace('first bad', "first 'bad'").replaceAll('\n', '\r\n');
    expect(parseOnlySkippedLeft(quoted)).toEqual({ candidates: [sha1, sha2] });
    const long = `There are only 'skip'ped commits left to test.\nThe first bad commit could be any of:\n${sha256a}\n${sha256b}\nWe cannot bisect more!`;
    expect(parseOnlySkippedLeft(long)).toEqual({ candidates: [sha256a, sha256b] });
  });

  it('reads the line `git bisect log` records, with no candidates', () => {
    expect(
      parseOnlySkippedLeft(
        `git bisect skip ${sha1}\n# only skipped commits left to test\n# possible first bad commit: [${sha2}] x`
      )
    ).toEqual({
      candidates: [],
    });
  });

  it('says nothing for a bisect that can still go on, a finished one, or a subject that merely mentions the phrase', () => {
    expect(parseOnlySkippedLeft('')).toBeNull();
    expect(parseOnlySkippedLeft(undefined)).toBeNull();
    expect(
      parseOnlySkippedLeft(`Bisecting: 3 revisions left to test after this (roughly 2 steps)\n[${sha1}] commit 4`)
    ).toBeNull();
    expect(parseOnlySkippedLeft(`${sha1} is the first bad commit`)).toBeNull();
    expect(
      parseOnlySkippedLeft(`# first bad commit: [${sha1}] fix: there are only 'skip'ped commits left to test.`)
    ).toBeNull();
    expect(parseOnlySkippedLeft('# skip: [abc] note: # only skipped commits left to test')).toBeNull();
  });
});

describe('flaky tests', () => {
  it('a single run can blame the wrong commit; repeating refuses to guess', () => {
    // c1 good, c2 flaky (fails on its first run), c3 bad. The true first bad commit is c3.
    const single = makeRepo({ commits: 3, badFrom: 3 });
    track(single.dir);
    const counterA = join(track(makeTempDir('ph-ci-counter-')), 'n');
    const script = (counter) =>
      `[ -f broken ] && exit 1; if [ "$(cat step.txt)" = "2" ]; then ${flakyScript(counter, true)}; fi; exit 0`;
    const ctxA = makeContext(single.dir);
    bisectStart({ good: single.shas[0], bad: single.shas[2], testScript: script(counterA) }, ctxA);
    bisectRun(ctxA);
    expect(readConfig(ctxA).firstBadCommit).toBe(single.shas[1]); // wrong: the flake was believed
    bisectReset(ctxA);

    const repeated = makeRepo({ commits: 3, badFrom: 3 });
    track(repeated.dir);
    const counterB = join(track(makeTempDir('ph-ci-counter-')), 'n');
    const ctxB = makeContext(repeated.dir);
    bisectStart({ good: repeated.shas[0], bad: repeated.shas[2], testScript: script(counterB), repeat: 2 }, ctxB);
    expect(() => bisectRun(ctxB)).toThrow(/stopped without a result|finished without reporting/);
    expect(readConfig(ctxB).firstBadCommit).toBeUndefined(); // no confident wrong answer
    bisectReset(ctxB);
  });
});

describe('restoring the checkout', () => {
  it('preserves tracked changes made by a test and refuses an unsafe restore', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    expect(() =>
      verifyEndpoints(
        { good: repo.shas[0], bad: repo.shas[4], testScript: 'echo dirty >> step.txt; test ! -f broken' },
        makeContext(repo.dir)
      )
    ).toThrow(/uncommitted changes/);
    expect(head(repo.dir)).toBe(repo.shas[0]);
    expect(readFileSync(join(repo.dir, 'step.txt'), 'utf8')).toContain('dirty');
    expect(git(repo.dir, ['status', '--porcelain', '--untracked-files=no']).stdout).not.toBe('');
  });

  it('a refused endpoint after a dirtying test still restores and still reports the real reason', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    expect(() =>
      verifyEndpoints(
        { good: repo.shas[3], bad: repo.shas[4], testScript: 'echo dirty >> step.txt; test ! -f broken' },
        makeContext(repo.dir)
      )
    ).toThrow(/uncommitted changes/);
    expect(head(repo.dir)).toBe(repo.shas[3]);
    expect(readFileSync(join(repo.dir, 'step.txt'), 'utf8')).toContain('dirty');
  });

  it('works from a detached HEAD', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    git(repo.dir, ['checkout', '-q', '--detach', repo.shas[1]]);
    verifyEndpoints({ good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken' }, makeContext(repo.dir));
    expect(head(repo.dir)).toBe(repo.shas[1]);
    expect(branch(repo.dir)).toBe('HEAD');
  });
});

describe('replay', () => {
  it('replays a first-parent session over the first-parent sequence', () => {
    const repo = makeMergeRepo();
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.m2, bad: repo.m4, testScript: 'test ! -f broken' }, ctx);
    const first = head(repo.dir); // the first commit the bisect asks about
    bisectReplay(ctx);
    expect(head(repo.dir)).toBe(first);
    expect(git(repo.dir, ['rev-list', '--first-parent', `${repo.m2}..${repo.m4}`]).stdout.split('\n')).toContain(first);
    bisectReset(ctx);
  });
});

describe('auto-run', () => {
  it('judges a test like the run path does: a failing step in the middle of the script is a bad commit', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    // `false; true` exits 0 without errexit; both paths must agree it is bad wherever broken exists.
    bisectStart(
      { good: repo.shas[0], bad: repo.shas[4], testScript: 'if [ -f broken ]; then false; true; fi', autoRun: true },
      ctx
    );
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    bisectReset(ctx);
  });

  it('reports mixed repeat results as flaky, skips the commit, and stops at once when only skipped commits are left', () => {
    // c1 good, c2 flaky, c3 bad: with c2 skipped git cannot name a first bad commit, and keeps handing c2 back.
    const repo = makeRepo({ commits: 3, badFrom: 3 });
    track(repo.dir);
    const counter = join(track(makeTempDir('ph-ci-counter-')), 'n');
    const ctx = makeContext(repo.dir);
    const script = `[ -f broken ] && exit 1; if [ "$(cat step.txt)" = "2" ]; then ${flakyScript(counter, true)}; fi; exit 0`;
    const error = thrownBy(() =>
      bisectStart({ good: repo.shas[0], bad: repo.shas[2], testScript: script, autoRun: true, repeat: 2 }, ctx)
    );
    expect(error?.message).toMatch(/only skipped commits are left/);
    expect(error.message).not.toMatch(/exceeded maximum iterations/);
    expect(error.message).toContain(`${repo.shas[1]} (mixed results (1 pass, 1 fail)`); // the flaky commit, by name
    const listed = /could be any of: ([0-9a-f]{40}), ([0-9a-f]{40})\./.exec(error.message);
    expect(listed?.slice(1).sort()).toEqual([repo.shas[1], repo.shas[2]].sort()); // the candidates git lists
    const printed = console.log.mock.calls.flat().join('\n');
    expect(printed).toMatch(/mixed results \(1 pass, 1 fail\)/);
    expect(autoRunSteps()).toBe(1); // one test step, not the 100-iteration cap
    expect(readConfig(ctx)?.firstBadCommit).toBeUndefined();
    expect(isBisecting(repo.dir)).toBe(true); // left in place for inspection, like the other auto-run stops
    bisectReset(ctx);
  });

  it('stops the same way when the test itself skips the only commit that could be tested', () => {
    const repo = makeRepo({ commits: 3, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const error = thrownBy(() =>
      bisectStart(
        {
          good: repo.shas[0],
          bad: repo.shas[2],
          testScript: 'if [ "$(cat step.txt)" = "2" ]; then exit 125; fi; test ! -f broken',
          autoRun: true,
        },
        ctx
      )
    );
    expect(error?.message).toMatch(/only skipped commits are left/);
    expect(error.message).toContain(`${repo.shas[1]} (the test asked to skip it)`);
    expect(autoRunSteps()).toBe(1);
    bisectReset(ctx);
  });

  it('an isolated skip does not stop the run: the first bad commit is still found around it', () => {
    const repo = makeRepo({ commits: 8, badFrom: 7 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart(
      {
        good: repo.shas[0],
        bad: repo.shas[7],
        testScript: 'if [ "$(cat step.txt)" = "4" ]; then exit 125; fi; test ! -f broken',
        autoRun: true,
      },
      ctx
    );
    const skips = JSON.parse(readFileSync(ctx.logPath, 'utf8')).filter((entry) => entry.result === 'skip');
    expect(skips.map((entry) => entry.commit)).toEqual([repo.shas[3]]); // the skip really happened
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[6]);
    bisectReset(ctx);
  });
});

describe('auto-run repeat', () => {
  it('honours --repeat: the test runs --repeat times at every commit it classifies', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const counter = join(track(makeTempDir('ph-ci-counter-')), 'runs');
    const ctx = makeContext(repo.dir);
    bisectStart(
      {
        good: repo.shas[0],
        bad: repo.shas[4],
        testScript: `echo x >> '${counter}'; test ! -f broken`,
        autoRun: true,
        repeat: 2,
      },
      ctx
    );
    const printed = console.log.mock.calls.flat().join('\n');
    const steps = (printed.match(/\[Auto-run \d+\]/g) ?? []).length;
    const runs = readFileSync(counter, 'utf8').trim().split('\n').length;
    expect(steps).toBeGreaterThan(0);
    expect(runs).toBe(steps * 2);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    bisectReset(ctx);
  });
});

describe('command line', () => {
  it('rejects --repeat without a value instead of silently running once', () => {
    const cli = join(import.meta.dirname, '..', 'ci-bisect.mjs');
    const result = spawnSync(
      process.execPath,
      [cli, 'start', '--good', 'a', '--bad', 'b', '--test-script', 'true', '--repeat'],
      { encoding: 'utf8' }
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/--repeat must be a whole number/);
  });
});

describe('buildBisectScript', () => {
  const run = (testScript, repeat) => {
    const dir = track(makeTempDir('ph-ci-script-'));
    const file = join(dir, 'wrapper.sh');
    writeFileSync(file, buildBisectScript(testScript, { repeat }));
    chmodSync(file, 0o755);
    const result = spawnSync('bash', [file], { encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr };
  };

  it('keeps the historical single-run wrapper byte for byte', () => {
    expect(buildBisectScript('npm test')).toBe('#!/bin/bash\nset -e\nnpm test\n');
    expect(buildBisectScript('npm test', { repeat: 1 })).toBe('#!/bin/bash\nset -e\nnpm test\n');
  });

  it('is unanimous or skip when repeated, and passes the special exit codes through', () => {
    expect(run('true', 3).status).toBe(0);
    expect(run('false', 3).status).toBe(1);
    expect(run('exit 3', 3).status).toBe(3);
    expect(run('exit 125', 3).status).toBe(125);
    expect(run('exit 130', 3).status).toBe(130);
    expect(run('false; true', 3).status).toBe(1); // set -e still applies inside each run
    expect(run('true # trailing comment', 2).status).toBe(0); // a comment cannot swallow the subshell's closing paren
  });

  it('skips mixed results in either order and stops early', () => {
    const dir = track(makeTempDir('ph-ci-counter-'));
    for (const failFirst of [true, false]) {
      const counter = join(dir, `n-${failFirst}`);
      const outcome = run(flakyScript(counter, failFirst), 5);
      expect(outcome.status).toBe(125);
      expect(outcome.stderr).toContain('mixed results');
      expect(readFileSync(counter, 'utf8').trim()).toBe('2'); // stopped after the first disagreement
    }
  });
});

describe('guards', () => {
  it('runs the pinned safety runner after checkout removes the original scripts', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken' }, ctx);
    const runner = join(ctx.stateDir, 'ci-bisect.mjs');
    const run = spawnSync(process.execPath, [runner, 'run'], { cwd: repo.dir, encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    const reset = spawnSync(process.execPath, [runner, 'reset'], { cwd: repo.dir, encoding: 'utf8' });
    expect(reset.status).toBe(0);
    expect(existsSync(ctx.stateDir)).toBe(false);
  });

  it('pins range refs and refuses to reset to a moved original branch', () => {
    const repo = makeRepo({ commits: 5, badFrom: 5 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: 'main', testScript: 'true' }, ctx);
    expect(readConfig(ctx).bad).toBe(repo.shas[4]);
    git(repo.dir, ['update-ref', 'refs/heads/main', repo.shas[3]]);
    expect(() => bisectReset(ctx)).toThrow(/Original branch moved/);
    expect(existsSync(ctx.configPath)).toBe(true);
    expect(isBisecting(repo.dir)).toBe(true);
  });

  it.each([false, true])('refuses a colliding untracked or ignored file before checkout (ignored=%s)', (ignored) => {
    const repo = makeRepo({ commits: 5, badFrom: 5 });
    track(repo.dir);
    git(repo.dir, ['checkout', '-q', '--detach', repo.shas[0]]);
    if (ignored) writeFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'broken\n');
    writeFileSync(join(repo.dir, 'broken'), 'private bytes');
    expect(() =>
      bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, makeContext(repo.dir))
    ).toThrow(/overwrite untracked or ignored/);
    expect(head(repo.dir)).toBe(repo.shas[0]);
    expect(readFileSync(join(repo.dir, 'broken'), 'utf8')).toBe('private bytes');
    expect(isBisecting(repo.dir)).toBe(false);
  });

  it('aborts automatic bisect before checkout when the test creates a colliding ignored file', () => {
    const repo = makeRepo({ commits: 5, badFrom: 5 });
    track(repo.dir);
    git(repo.dir, ['checkout', '-q', '--detach', repo.shas[0]]);
    writeFileSync(join(repo.dir, '.git', 'info', 'exclude'), 'broken\n');
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'printf private > broken; exit 1' }, ctx);
    expect(() => bisectRun(ctx)).toThrow(/without a result/);
    expect(readFileSync(join(repo.dir, 'broken'), 'utf8')).toBe('private');
    expect(() => bisectReset(ctx)).toThrow(/overwrite untracked or ignored/);
    expect(existsSync(ctx.configPath)).toBe(true);
    expect(isBisecting(repo.dir)).toBe(true);
  });

  it.each([124, 126, 127])('aborts hosted-style run for infrastructure exit %s', (code) => {
    const repo = makeRepo({ commits: 5, badFrom: 5 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: `exit ${code}` }, ctx);
    expect(() => bisectRun(ctx)).toThrow(/without a result/);
    expect(readConfig(ctx).firstBadCommit).toBeUndefined();
    bisectReset(ctx);
  });

  it('refuses to start over uncommitted changes to tracked files and starts nothing', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    writeFileSync(join(repo.dir, 'step.txt'), 'local edit\n');
    expect(() => assertCleanTree(makeContext(repo.dir))).toThrow(/uncommitted changes/);
    expect(() =>
      bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, makeContext(repo.dir))
    ).toThrow(/uncommitted changes/);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(readFileSync(join(repo.dir, 'step.txt'), 'utf8')).toBe('local edit\n');
  });

  it('ignores untracked files such as the session state directory', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    writeFileSync(join(repo.dir, 'scratch.txt'), 'untracked\n');
    expect(() => assertCleanTree(makeContext(repo.dir))).not.toThrow();
    expect(existsSync(join(repo.dir, 'scratch.txt'))).toBe(true);
  });

  it('validates --repeat', () => {
    expect(normalizeRepeat(undefined)).toBe(1);
    expect(normalizeRepeat('3')).toBe(3);
    expect(normalizeRepeat(MAX_REPEAT)).toBe(MAX_REPEAT);
    for (const bad of [0, -1, MAX_REPEAT + 1, 2.5, 'abc', '', '0x3', '1e0', ' 2 ', '10'])
      expect(() => normalizeRepeat(bad)).toThrow(/--repeat/);
    // The ceiling itself is part of the contract: each repeat multiplies the cost of every bisect step.
    expect(MAX_REPEAT).toBe(9);
    expect(() => normalizeRepeat(10)).toThrow(/--repeat/);
  });
});
