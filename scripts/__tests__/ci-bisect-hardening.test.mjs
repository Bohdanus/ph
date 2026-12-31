import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_REPEAT,
  assertCleanTree,
  bisectContinue,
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
  // The repeated wrapper compares the working tree between trials, so it runs inside a throwaway repository, as it does
  // under `git bisect run`; the wrapper file itself and any counters live outside it.
  const run = (testScript, repeat, commits = 1) => {
    const dir = track(makeTempDir('ph-ci-script-'));
    const work = track(makeRepo({ commits, badFrom: commits + 1 }).dir);
    const file = join(dir, 'wrapper.sh');
    writeFileSync(file, buildBisectScript(testScript, { repeat }));
    chmodSync(file, 0o755);
    const result = spawnSync('bash', [file], { cwd: work, encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr, work };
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

  it('gives no verdict, at once, for an infrastructure exit in any trial instead of counting it as one more failure', () => {
    const dir = track(makeTempDir('ph-ci-counter-'));
    for (const code of [124, 126, 127]) {
      for (const then of [0, 1]) {
        const counter = join(dir, `n-${code}-${then}`);
        // First trial: the infrastructure exit. Later trials would pass (then=0) or fail (then=1).
        const script = `c='${counter}'; n=$(cat "$c" 2>/dev/null || echo 0); echo $((n + 1)) > "$c"; [ "$n" -eq 0 ] && exit ${code}; exit ${then}`;
        const outcome = run(script, 3);
        expect({ code, then, status: outcome.status }).toEqual({ code, then, status: 128 }); // not 125 (skip) and not 1 (bad)
        expect(outcome.stderr).toContain(`infrastructure exit ${code} in trial 1`);
        expect(readFileSync(counter, 'utf8').trim()).toBe('1'); // the later trials never ran
      }
    }
  });

  it('gives no verdict when a trial is killed by a signal', () => {
    // The child shell kills itself, as a test killed by the OOM killer or a timeout wrapper would die.
    expect(run("sh -c 'kill -9 $$'", 3).status).toBeGreaterThanOrEqual(128);
  });

  it('aborts when a trial moves HEAD, not only when it changes files', () => {
    const outcome = run('git checkout -q --detach HEAD~1', 3, 2);
    expect(outcome.status).toBe(128);
    expect(outcome.stderr).toContain('trial 1 changed the working tree');
  });

  it('aborts when a trial leaves the working tree different, and leaves what it left alone', () => {
    const outcome = run('echo trial >> leftover.log', 3);
    expect(outcome.status).toBe(128);
    expect(outcome.stderr).toContain('trial 1 changed the working tree');
    expect(readFileSync(join(outcome.work, 'leftover.log'), 'utf8')).toBe('trial\n'); // only the first trial ran
    expect(run('true', 3).status).toBe(0); // control: a clean trial is not mistaken for contamination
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
    expect(() => bisectRun(ctx)).toThrow(
      new RegExp(`without a result \\(exit 128\\): ci-bisect: infrastructure exit ${code}; aborting`)
    );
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

/** Exits `code` on its first run and 0 afterwards. The counter lives outside the repository, so it is no change to the tree. */
function failsOnceScript(counterPath, code) {
  return `c='${counterPath}'; n=$(cat "$c" 2>/dev/null || echo 0); echo $((n + 1)) > "$c"; [ "$n" -eq 0 ] && exit ${code}; exit 0`;
}

const answersIn = (ctx) => JSON.parse(readFileSync(ctx.logPath, 'utf8')).filter((entry) => entry.action === 'continue');

describe('the journal of tested commits (PEWORK-1174)', () => {
  it('manual continue records the commit that was tested, apart from the one git offers next', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx);
    const tested = head(repo.dir);
    bisectContinue('bad', ctx);
    const [entry] = answersIn(ctx);
    expect(entry).toMatchObject({ result: 'bad', commit: tested, testedCommit: tested, nextCommit: head(repo.dir) });
    expect(entry.nextCommit).not.toBe(tested);
    bisectReset(ctx);
  });

  it('auto-run records the tested commit and the next one as well', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'test ! -f broken', autoRun: true }, ctx);
    const entries = answersIn(ctx);
    expect(entries[0]).toMatchObject({ result: 'bad', testedCommit: repo.shas[2], nextCommit: repo.shas[1] });
    for (const entry of entries) expect(entry.commit).toBe(entry.testedCommit);
    bisectReset(ctx);
  });

  it('replays an answer only at the commit it was given for', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx);
    bisectContinue('bad', ctx);
    const afterAnswer = head(repo.dir);
    bisectReplay(ctx);
    expect(head(repo.dir)).toBe(afterAnswer);
    bisectReset(ctx);
  });

  it('stops a replay that is offered another commit than the one an answer was given for, and discards nothing', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx);
    bisectContinue('bad', ctx);
    const log = JSON.parse(readFileSync(ctx.logPath, 'utf8'));
    log.find((entry) => entry.action === 'continue').testedCommit = repo.shas[0];
    writeFileSync(ctx.logPath, JSON.stringify(log));
    expect(() => bisectReplay(ctx)).toThrow(
      /Replay diverged at log answer 1: it was "bad" for [0-9a-f]{40}, but git offered/
    );
    expect(isBisecting(repo.dir)).toBe(true);
    bisectReset(ctx);
  });

  it('refuses a log from an older runner before it changes anything', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx);
    bisectContinue('bad', ctx);
    // What the older runner wrote: no tested commit, and `commit` was HEAD after the step.
    const log = JSON.parse(readFileSync(ctx.logPath, 'utf8'));
    for (const entry of log) {
      if (entry.action !== 'continue') continue;
      delete entry.testedCommit;
      delete entry.nextCommit;
    }
    writeFileSync(ctx.logPath, JSON.stringify(log));
    const before = { head: head(repo.dir), bisectLog: git(repo.dir, ['bisect', 'log']).stdout };
    expect(() => bisectReplay(ctx)).toThrow(/does not record the commit it was tested at/);
    expect(head(repo.dir)).toBe(before.head);
    expect(git(repo.dir, ['bisect', 'log']).stdout).toBe(before.bisectLog);
    bisectReset(ctx);
  });
});

describe('auto-run and the git step (PEWORK-1174)', () => {
  it('stops at once when git refuses an answer, and records no answer for it', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    // A lock the test leaves behind makes the checkout that the answer triggers fail, with HEAD and the tree untouched.
    expect(() =>
      bisectStart(
        {
          good: repo.shas[0],
          bad: repo.shas[4],
          testScript: 'touch "$(git rev-parse --git-path index.lock)"; true',
          autoRun: true,
        },
        ctx
      )
    ).toThrow(/git bisect good failed at [0-9a-f]{40} \(exit \d+\).*index\.lock.*Nothing was reset/s);
    expect(answersIn(ctx)).toEqual([]);
    expect(isBisecting(repo.dir)).toBe(true);
  });

  it('refuses to answer for a commit the test moved HEAD away from', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    expect(() =>
      bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'git checkout -q main', autoRun: true }, ctx)
    ).toThrow(/The test moved HEAD from [0-9a-f]{40} to [0-9a-f]{40}; no answer was recorded/);
    expect(answersIn(ctx)).toEqual([]);
    expect(head(repo.dir)).toBe(repo.shas[4]); // left where the test put it, not reset
  });

  it('replays a session that auto-run stopped on, even though git exits 2 for its last skip', () => {
    const repo = makeRepo({ commits: 3, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const options = {
      good: repo.shas[0],
      bad: repo.shas[2],
      testScript: 'if [ "$(cat step.txt)" = "2" ]; then exit 125; fi; test ! -f broken',
      autoRun: true,
    };
    expect(() => bisectStart(options, ctx)).toThrow(/only skipped commits are left/);
    expect(() => bisectReplay(ctx)).not.toThrow();
    expect(isBisecting(repo.dir)).toBe(true);
    bisectReset(ctx);
  });
});

describe('repeated trials stay independent (PEWORK-1174)', () => {
  const leftover = 'echo trial >> leftover.log';

  it('auto-run: a trial that leaves a file behind gives no verdict, and the file is kept as it was left', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    expect(() =>
      bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: leftover, autoRun: true, repeat: 2 }, ctx)
    ).toThrow(
      /aborted without classifying [0-9a-f]{40} \(exit 128\).*trial 1 of 2 changed the working tree \(\?\? leftover\.log\)/s
    );
    expect(readFileSync(join(repo.dir, 'leftover.log'), 'utf8')).toBe('trial\n'); // the second trial never ran
    expect(answersIn(ctx)).toEqual([]);
    expect(isBisecting(repo.dir)).toBe(true);
    bisectReset(ctx);
    expect(readFileSync(join(repo.dir, 'leftover.log'), 'utf8')).toBe('trial\n');
  });

  it('auto-run: a change one trial staged is not carried into the next, and the index is left as the test made it', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    expect(() =>
      bisectStart(
        {
          good: repo.shas[0],
          bad: repo.shas[4],
          testScript: 'echo staged > staged.txt; git add staged.txt',
          autoRun: true,
          repeat: 2,
        },
        ctx
      )
    ).toThrow(/trial 1 of 2 changed the working tree \(.*staged\.txt\)/);
    expect(git(repo.dir, ['diff', '--cached', '--name-only']).stdout).toBe('staged.txt');
    expect(git(repo.dir, ['show', ':staged.txt']).stdout).toBe('staged');
    expect(answersIn(ctx)).toEqual([]);
  });

  it('auto-run: a trial that moves HEAD gives no verdict either', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    expect(() =>
      bisectStart(
        { good: repo.shas[0], bad: repo.shas[4], testScript: 'git checkout -q main', autoRun: true, repeat: 2 },
        ctx
      )
    ).toThrow(/trial 1 of 2 changed the working tree \(HEAD moved from [0-9a-f]{12} to [0-9a-f]{12}\)/);
    expect(answersIn(ctx)).toEqual([]);
  });

  it('endpoint verification: refused with the real reason, the checkout restored, the file kept', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    expect(() =>
      verifyEndpoints({ good: repo.shas[0], bad: repo.shas[4], testScript: leftover, repeat: 2 }, ctx)
    ).toThrow(/Trial 1 of 2 at the good endpoint [0-9a-f]{40} changed the working tree/);
    expect(head(repo.dir)).toBe(repo.shas[4]);
    expect(branch(repo.dir)).toBe('main');
    expect(readFileSync(join(repo.dir, 'leftover.log'), 'utf8')).toBe('trial\n');
  });

  it('run: the repeated wrapper aborts the bisect and says why', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: leftover, repeat: 2 }, ctx);
    expect(() => bisectRun(ctx)).toThrow(/without a result \(exit 128\): ci-bisect: trial 1 changed the working tree/);
    expect(console.error.mock.calls.flat().join('\n')).toContain('trial 1 changed the working tree');
    expect(readFileSync(join(repo.dir, 'leftover.log'), 'utf8')).toBe('trial\n');
    expect(readConfig(ctx).firstBadCommit).toBeUndefined();
    bisectReset(ctx);
  });

  it.each([1, 2])('a trial that does not touch the tree is judged as before (--repeat %i)', (repeat) => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart(
      {
        good: repo.shas[0],
        bad: repo.shas[4],
        testScript: 'test ! -f broken',
        autoRun: true,
        repeat,
      },
      ctx
    );
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    bisectReset(ctx);
  });
});

describe('a test that could not run gives no verdict, in every path (PEWORK-1174)', () => {
  it.each([124, 126, 127])('exit %s aborts auto-run at the first trial, even when repeated', (code) => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const counter = join(track(makeTempDir('ph-ci-counter-')), 'n');
    expect(() =>
      bisectStart(
        { good: repo.shas[0], bad: repo.shas[4], testScript: failsOnceScript(counter, code), autoRun: true, repeat: 2 },
        ctx
      )
    ).toThrow(new RegExp(`aborted without classifying [0-9a-f]{40} \\(exit ${code}\\)`));
    expect(readFileSync(counter, 'utf8').trim()).toBe('1'); // not [127, 0] -> skip, and not [127, 1] -> bad
    expect(answersIn(ctx)).toEqual([]);
    bisectReset(ctx);
  });

  it.each([124, 126, 127])('exit %s aborts the repeated hosted-style run at the first trial', (code) => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const counter = join(track(makeTempDir('ph-ci-counter-')), 'n');
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: failsOnceScript(counter, code), repeat: 2 }, ctx);
    expect(() => bisectRun(ctx)).toThrow(/without a result/);
    expect(readFileSync(counter, 'utf8').trim()).toBe('1');
    expect(readConfig(ctx).firstBadCommit).toBeUndefined();
    bisectReset(ctx);
  });

  describe('a test killed by a signal', () => {
    const killed = 'kill -9 $$';
    const fresh = () => {
      const repo = makeRepo({ commits: 5, badFrom: 3 });
      track(repo.dir);
      return { repo, ctx: makeContext(repo.dir) };
    };

    it('is no verdict in endpoint verification', () => {
      const { repo, ctx } = fresh();
      expect(() => verifyEndpoints({ good: repo.shas[0], bad: repo.shas[4], testScript: killed }, ctx)).toThrow(
        /no verdict at the good endpoint [0-9a-f]{40} \(exit \d+\)/
      );
      expect(head(repo.dir)).toBe(repo.shas[4]);
    });

    it('is no verdict in auto-run', () => {
      const { repo, ctx } = fresh();
      expect(() =>
        bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: killed, autoRun: true }, ctx)
      ).toThrow(/aborted without classifying [0-9a-f]{40} \(exit \d+\)/);
      expect(answersIn(ctx)).toEqual([]);
    });

    it('is no verdict in the hosted-style run', () => {
      const { repo, ctx } = fresh();
      bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: killed }, ctx);
      expect(() => bisectRun(ctx)).toThrow(/without a result/);
      expect(readConfig(ctx).firstBadCommit).toBeUndefined();
      bisectReset(ctx);
    });
  });

  it('a product failure (1) and a pass (0) keep their meaning', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart(
      { good: repo.shas[0], bad: repo.shas[4], testScript: 'if [ -f broken ]; then exit 1; fi', autoRun: true },
      ctx
    );
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    expect(answersIn(ctx).map((entry) => entry.result)).toEqual(['bad', 'good']);
    bisectReset(ctx);
  });
});

describe('the state directory (PEWORK-1174)', () => {
  it('reset removes only what the runner generated, and the next start works beside a note left there', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const options = { good: repo.shas[0], bad: repo.shas[4], testScript: 'true' };
    bisectStart(options, ctx);
    const note = join(ctx.stateDir, 'NOTES.txt');
    writeFileSync(note, 'mine\n');
    bisectReset(ctx);
    expect(readFileSync(note, 'utf8')).toBe('mine\n');
    expect(existsSync(ctx.configPath)).toBe(false);
    expect(existsSync(join(ctx.stateDir, 'lib'))).toBe(false);
    expect(existsSync(join(ctx.stateDir, 'ci-bisect.mjs'))).toBe(false);
    bisectStart(options, ctx); // used to throw: the state directory already existed
    expect(isBisecting(repo.dir)).toBe(true);
    expect(readFileSync(note, 'utf8')).toBe('mine\n');
    bisectReset(ctx);
    expect(readFileSync(note, 'utf8')).toBe('mine\n');
  });

  it('a start over a session that is recorded but no longer bisecting is refused with its files untouched', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const options = { good: repo.shas[0], bad: repo.shas[4], testScript: 'true' };
    bisectStart(options, ctx);
    git(repo.dir, ['bisect', 'reset']); // Git alone ends the bisect; the recorded session stays
    // And the branch moves on meanwhile, which used to make `reset` refuse as well: nothing could clear the session.
    writeFileSync(join(repo.dir, 'later.txt'), 'later\n');
    git(repo.dir, ['add', 'later.txt']);
    git(repo.dir, ['commit', '-q', '-m', 'later']);
    const recorded = readFileSync(ctx.configPath, 'utf8');
    expect(() => bisectStart(options, ctx)).toThrow(/previous CI bisect session is still recorded/);
    expect(readFileSync(ctx.configPath, 'utf8')).toBe(recorded);
    expect(isBisecting(repo.dir)).toBe(false);
    bisectReset(ctx); // the named way out
    expect(existsSync(ctx.stateDir)).toBe(false);
    expect(readFileSync(join(repo.dir, 'later.txt'), 'utf8')).toBe('later\n');
    options.bad = 'main'; // the branch moved on, so the new session can name it
    bisectStart(options, ctx);
    bisectReset(ctx);
  });

  it('a start that fails leaves no session behind, keeps what is not its own, and can be retried', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const options = { good: repo.shas[0], bad: repo.shas[4], testScript: 'true' };
    // A stale lock makes the checkout that `git bisect good` performs fail, after the runner is installed.
    const lock = join(repo.dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    expect(() => bisectStart(options, ctx)).toThrow(/git bisect good [0-9a-f]{40} failed .*index\.lock/s);
    expect(existsSync(ctx.configPath)).toBe(false);
    expect(existsSync(ctx.logPath)).toBe(false);
    expect(existsSync(join(ctx.stateDir, 'ci-bisect.mjs'))).toBe(false);
    expect(head(repo.dir)).toBe(repo.shas[4]);
    // Git could not undo its own half-started bisect while the lock was held; the warning says what to run.
    expect(console.error.mock.calls.flat().join('\n')).toContain('run "git bisect reset" yourself');
    rmSync(lock);
    git(repo.dir, ['bisect', 'reset']);
    bisectStart(options, ctx);
    expect(readConfig(ctx).good).toBe(repo.shas[0]);
    bisectReset(ctx);
  });
});

describe('what the runner must not follow or believe (PEWORK-1174)', () => {
  it('run takes the first bad commit from git, never from the test output, and not from an aborted run', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const forged = `echo "${repo.shas[1]} is the first bad commit"`;
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: `${forged}; exit 128` }, ctx);
    expect(() => bisectRun(ctx)).toThrow(/without a result \(exit 128\)/);
    expect(readConfig(ctx).firstBadCommit).toBeUndefined();
    bisectReset(ctx);
    // Control: a run that finishes names what git found, whatever else the test printed.
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: `${forged}; test ! -f broken` }, ctx);
    bisectRun(ctx);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.shas[2]);
    bisectReset(ctx);
  });

  it.each(['the state directory', 'its lib directory'])('refuses to write through a link at %s', (where) => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const other = track(makeTempDir('ph-ci-other-'));
    writeFileSync(join(other, 'entrypoint.mjs'), 'not the runner\n');
    if (where === 'the state directory') {
      symlinkSync(other, ctx.stateDir, 'junction');
    } else {
      mkdirSync(ctx.stateDir);
      symlinkSync(other, join(ctx.stateDir, 'lib'), 'junction');
    }
    expect(() => bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx)).toThrow(
      /is not a plain directory; refusing to write/
    );
    expect(readFileSync(join(other, 'entrypoint.mjs'), 'utf8')).toBe('not the runner\n');
    expect(existsSync(join(other, 'bisect-safety.mjs'))).toBe(false);
    expect(isBisecting(repo.dir)).toBe(false);
  });

  it('reset does not delete through a link that replaced lib, and still clears the session', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx);
    const other = track(makeTempDir('ph-ci-other-'));
    writeFileSync(join(other, 'entrypoint.mjs'), 'not the runner\n');
    rmSync(join(ctx.stateDir, 'lib'), { recursive: true });
    symlinkSync(other, join(ctx.stateDir, 'lib'), 'junction');
    bisectReset(ctx);
    expect(readFileSync(join(other, 'entrypoint.mjs'), 'utf8')).toBe('not the runner\n');
    expect(existsSync(ctx.configPath)).toBe(false);
    expect(isBisecting(repo.dir)).toBe(false);
  });

  it('a tag named like the original branch does not make reset think the branch moved', () => {
    const repo = makeRepo({ commits: 5, badFrom: 3 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.shas[0], bad: repo.shas[4], testScript: 'true' }, ctx);
    git(repo.dir, ['tag', 'main', repo.shas[0]]); // `main` now also names an older commit
    bisectReset(ctx);
    expect(isBisecting(repo.dir)).toBe(false);
    expect(git(repo.dir, ['symbolic-ref', 'HEAD']).stdout).toBe('refs/heads/main');
    expect(head(repo.dir)).toBe(repo.shas[4]);
  });

  it('the guard between git steps fails closed: through a linked directory it still refuses a collision', () => {
    const repo = makeRepo({ commits: 5, badFrom: 5 });
    track(repo.dir);
    const ctx = makeContext(repo.dir);
    const options = { good: repo.shas[0], bad: repo.shas[4], testScript: 'true' };
    bisectStart(options, ctx);
    const start = readConfig(ctx);
    writeFileSync(join(repo.dir, 'broken'), 'private bytes'); // what a test might leave, in the way of a later commit
    const holder = track(makeTempDir('ph-ci-link-'));
    const linked = join(holder, 'repo');
    symlinkSync(repo.dir, linked, 'junction');
    const args = [repo.dir, start.good, start.bad, start.originalCommit];
    const guard = (base) =>
      spawnSync(process.execPath, [join(base, '.ci-bisect-state', 'lib', 'bisect-safety.mjs'), ...args], {
        encoding: 'utf8',
      });
    for (const base of [repo.dir, linked]) {
      const outcome = guard(base);
      expect({ base: base === repo.dir ? 'real' : 'linked', status: outcome.status }).toEqual({
        base: base === repo.dir ? 'real' : 'linked',
        status: 128,
      });
      expect(outcome.stderr).toContain('could overwrite untracked or ignored path: broken');
    }
    // Too few arguments is not a pass either.
    expect(spawnSync(process.execPath, [join(repo.dir, '.ci-bisect-state', 'lib', 'bisect-safety.mjs')]).status).toBe(
      128
    );
    expect(readFileSync(join(repo.dir, 'broken'), 'utf8')).toBe('private bytes');
  });
});

/**
 * c1 adds check.sh, which passes; c3 makes it read settings.txt, which holds "ok" in every commit; c5 adds the real
 * bug (`broken`). With settings.txt edited behind an index flag, c1 still passes, c5 still fails and c3 is blamed.
 */
function makeReadingRepo({ retired = false } = {}) {
  const dir = track(makeTempDir('ph-ci-hidden-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']); // a CR in check.sh or settings.txt would fail every commit
  writeFileSync(join(dir, 'settings.txt'), 'ok\n');
  writeFileSync(join(dir, 'check.sh'), 'true\n');
  const shas = [];
  for (let n = 1; n <= 6; n++) {
    writeFileSync(join(dir, 'step.txt'), `${n}\n`);
    // With `retired`, only c1 to c4 hold docs/old.md: a sparse checkout of the last commit has nothing to leave out.
    if (retired && n === 1) {
      mkdirSync(join(dir, 'docs'));
      writeFileSync(join(dir, 'docs', 'old.md'), 'old\n');
    }
    if (retired && n === 5) rmSync(join(dir, 'docs'), { recursive: true });
    if (n === 3) writeFileSync(join(dir, 'check.sh'), 'grep -qx ok settings.txt\n');
    if (n === 5) writeFileSync(join(dir, 'broken'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', `commit ${n}`]);
    shas.push(head(dir));
  }
  return { dir, shas, good: shas[0], bad: shas[5], culprit: shas[4] };
}

const READING_TEST = 'sh check.sh && test ! -f broken';
const EDITED = 'edited where git status cannot see it\n';
const settingsIn = (dir) => readFileSync(join(dir, 'settings.txt'), 'utf8');
const tagOfSettings = (dir) => git(dir, ['ls-files', '-v', '--', 'settings.txt']).stdout.slice(0, 1);
const statusOf = (dir) => git(dir, ['status', '--porcelain', '--untracked-files=no']).stdout;

const HIDING_FLAGS = [
  { name: 'assume-unchanged', flags: ['--assume-unchanged'], tag: 'h', says: /assume-unchanged/ },
  { name: 'skip-worktree', flags: ['--skip-worktree'], tag: 'S', says: /skip-worktree/ },
  { name: 'both flags', flags: ['--assume-unchanged', '--skip-worktree'], tag: 's', says: /assume-unchanged/ },
];

function hide(dir, flags = ['--assume-unchanged']) {
  for (const flag of flags) git(dir, ['update-index', flag, 'settings.txt']);
  writeFileSync(join(dir, 'settings.txt'), EDITED);
}

/** A test script that sets the flag and edits the file on its first run only, and counts its runs outside the repo. */
function hidingScript(counterPath, flag = '--assume-unchanged') {
  return (
    `c='${counterPath}'; n=$(cat "$c" 2>/dev/null || echo 0); echo $((n + 1)) > "$c"; ` +
    `if [ "$n" -eq 0 ]; then git update-index ${flag} settings.txt; echo changed > settings.txt; fi; test ! -f broken`
  );
}

const newCounter = () => join(track(makeTempDir('ph-ci-counter-')), 'n');
const runsIn = (counterPath) => readFileSync(counterPath, 'utf8').trim();

describe('index entries git status cannot see (PEWORK-1174)', () => {
  it('a clean checkout still finds the commit that introduced the bug', () => {
    const repo = makeReadingRepo();
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.good, bad: repo.bad, testScript: READING_TEST, verifyEndpoints: true }, ctx);
    bisectRun(ctx);
    expect(readConfig(ctx).firstBadCommit).toBe(repo.culprit);
    bisectReset(ctx);
  });

  describe.each(HIDING_FLAGS)('$name set before the start', ({ flags, tag, says }) => {
    it.each([false, true])('refuses before anything is checked out or written (verify=%s)', (verify) => {
      const repo = makeReadingRepo();
      const ctx = makeContext(repo.dir);
      hide(repo.dir, flags);
      expect(statusOf(repo.dir)).toBe(''); // the premise: a clean-looking tree
      const runs = newCounter();

      const error = thrownBy(() =>
        bisectStart(
          {
            good: repo.good,
            bad: repo.bad,
            testScript: `echo x >> '${runs}'; ${READING_TEST}`,
            verifyEndpoints: verify,
            autoRun: true,
          },
          ctx
        )
      );

      expect(error?.message).toContain('"settings.txt"');
      expect(error.message).toMatch(says);
      expect(error.message).toMatch(/separate (clean|full) clone/);
      expect(existsSync(runs)).toBe(false);
      expect(existsSync(ctx.stateDir)).toBe(false);
      expect(isBisecting(repo.dir)).toBe(false);
      expect(head(repo.dir)).toBe(repo.bad);
      expect(branch(repo.dir)).toBe('main');
      expect(settingsIn(repo.dir)).toBe(EDITED);
      expect(tagOfSettings(repo.dir)).toBe(tag); // the flag is the user's: still set
    });
  });

  it.each(['continue', 'run', 'replay', 'reset'])('refuses "%s" when a flag appears after the start', (command) => {
    const repo = makeReadingRepo();
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.good, bad: repo.bad, testScript: READING_TEST }, ctx);
    hide(repo.dir);
    const before = { head: head(repo.dir), log: git(repo.dir, ['bisect', 'log']).stdout };
    const commands = {
      continue: () => bisectContinue('good', ctx),
      run: () => bisectRun(ctx),
      replay: () => bisectReplay(ctx),
      reset: () => bisectReset(ctx),
    };

    expect(commands[command]).toThrow(/"settings\.txt" is marked assume-unchanged/);

    expect(head(repo.dir)).toBe(before.head);
    expect(git(repo.dir, ['bisect', 'log']).stdout).toBe(before.log);
    expect(existsSync(join(ctx.stateDir, 'bisect-test.sh'))).toBe(false);
    expect(answersIn(ctx)).toEqual([]);
    expect(settingsIn(repo.dir)).toBe(EDITED);
    expect(tagOfSettings(repo.dir)).toBe('h');
  });

  describe.each(HIDING_FLAGS.slice(0, 2))('$name set by the test itself', ({ flags: [flag], tag }) => {
    it.each([1, 2])('"run" gives no verdict and runs no further trial (repeat=%s)', (repeat) => {
      const repo = makeReadingRepo();
      const ctx = makeContext(repo.dir);
      const runs = newCounter();
      bisectStart({ good: repo.good, bad: repo.bad, testScript: hidingScript(runs, flag), repeat }, ctx);
      const tested = head(repo.dir);

      expect(() => bisectRun(ctx)).toThrow(/without a result .*settings\.txt/);

      expect(runsIn(runs)).toBe('1');
      expect(head(repo.dir)).toBe(tested);
      expect(readConfig(ctx).firstBadCommit).toBeUndefined();
      expect(settingsIn(repo.dir)).toBe('changed\n');
      expect(tagOfSettings(repo.dir)).toBe(tag);
    });

    it.each([1, 2])('auto-run records no answer and runs no further trial (repeat=%s)', (repeat) => {
      const repo = makeReadingRepo();
      const ctx = makeContext(repo.dir);
      const runs = newCounter();

      expect(() =>
        bisectStart(
          { good: repo.good, bad: repo.bad, testScript: hidingScript(runs, flag), autoRun: true, repeat },
          ctx
        )
      ).toThrow(/settings\.txt/);

      expect(runsIn(runs)).toBe('1');
      expect(answersIn(ctx)).toEqual([]);
      expect(settingsIn(repo.dir)).toBe('changed\n');
      expect(tagOfSettings(repo.dir)).toBe(tag);
    });

    it.each([1, 2])('endpoint verification stops at the first trial and leaves the checkout (repeat=%s)', (repeat) => {
      const repo = makeReadingRepo();
      const runs = newCounter();

      expect(() =>
        verifyEndpoints(
          { good: repo.good, bad: repo.bad, testScript: hidingScript(runs, flag), repeat },
          makeContext(repo.dir)
        )
      ).toThrow(/settings\.txt.*could not be restored/s);

      expect(runsIn(runs)).toBe('1');
      expect(head(repo.dir)).toBe(repo.good);
      expect(settingsIn(repo.dir)).toBe('changed\n');
      expect(tagOfSettings(repo.dir)).toBe(tag);
    });
  });

  it.each([false, true])(
    'refuses a sparse checkout up front, even when only older commits hold what it would leave out (verify=%s)',
    (verify) => {
      const repo = makeReadingRepo({ retired: true });
      git(repo.dir, ['sparse-checkout', 'set', 'src']);
      expect(git(repo.dir, ['ls-files', '-v']).stdout).not.toMatch(/^S /m); // the premise: nothing is flagged yet
      const ctx = makeContext(repo.dir);
      const runs = newCounter();

      expect(() =>
        bisectStart(
          {
            good: repo.good,
            bad: repo.bad,
            testScript: `echo x >> '${runs}'; ${READING_TEST}`,
            verifyEndpoints: verify,
          },
          ctx
        )
      ).toThrow(/sparse checkout.*separate full clone/);

      expect(existsSync(runs)).toBe(false);
      expect(existsSync(ctx.stateDir)).toBe(false);
      expect(isBisecting(repo.dir)).toBe(false);
      expect(branch(repo.dir)).toBe('main');
      expect(head(repo.dir)).toBe(repo.bad);
    }
  );

  it.each(['continue', 'run', 'replay'])(
    'refuses "%s" once the checkout turns sparse mid-session, and "reset" still restores it',
    (command) => {
      const repo = makeReadingRepo({ retired: true });
      const ctx = makeContext(repo.dir);
      bisectStart({ good: repo.good, bad: repo.bad, testScript: READING_TEST }, ctx);
      git(repo.dir, ['sparse-checkout', 'set', 'src']);
      expect(git(repo.dir, ['ls-files', '-v']).stdout).toMatch(/^S docs\/old\.md$/m); // git's own doing
      const before = head(repo.dir);
      const commands = {
        continue: () => bisectContinue('good', ctx),
        run: () => bisectRun(ctx),
        replay: () => bisectReplay(ctx),
      };

      expect(commands[command]).toThrow(/sparse checkout.*separate full clone/);
      expect(head(repo.dir)).toBe(before);
      bisectReset(ctx);

      expect(branch(repo.dir)).toBe('main');
      expect(head(repo.dir)).toBe(repo.bad);
      expect(isBisecting(repo.dir)).toBe(false);
    }
  );

  it.each([
    ['turns the checkout sparse', 'git sparse-checkout set src', /skip-worktree|sparse checkout/],
    ['sets core.ignorestat', 'git config core.ignorestat true', /core\.ignorestat/],
  ])('restores the original checkout when the endpoint test %s', (_what, change, says) => {
    const repo = makeReadingRepo({ retired: true });

    expect(() =>
      verifyEndpoints({ good: repo.good, bad: repo.bad, testScript: change }, makeContext(repo.dir))
    ).toThrow(says);

    expect(branch(repo.dir)).toBe('main');
    expect(head(repo.dir)).toBe(repo.bad);
  });

  it('keeps a present skip-worktree file in place on "reset": its bytes could be hidden edits', () => {
    const repo = makeReadingRepo();
    const ctx = makeContext(repo.dir);
    bisectStart({ good: repo.good, bad: repo.bad, testScript: READING_TEST }, ctx);
    hide(repo.dir, ['--skip-worktree']);
    const before = head(repo.dir);

    expect(() => bisectReset(ctx)).toThrow(/"settings\.txt" is marked skip-worktree/);

    expect(head(repo.dir)).toBe(before);
    expect(settingsIn(repo.dir)).toBe(EDITED);
  });

  it('refuses core.ignorestat, under which git sets assume-unchanged itself at each checkout', () => {
    const repo = makeReadingRepo();
    git(repo.dir, ['config', 'core.ignorestat', 'true']);
    const ctx = makeContext(repo.dir);

    expect(() =>
      bisectStart({ good: repo.good, bad: repo.bad, testScript: READING_TEST, verifyEndpoints: true }, ctx)
    ).toThrow(/core\.ignorestat/);

    expect(head(repo.dir)).toBe(repo.bad);
    expect(branch(repo.dir)).toBe('main');
    expect(isBisecting(repo.dir)).toBe(false);
  });
});
