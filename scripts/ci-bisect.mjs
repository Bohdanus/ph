#!/usr/bin/env node
/**
 * CI Issue Detection - Git Bisect Automation
 *
 * This script automates the process of finding the first commit that introduced
 * a CI failure when multiple commits are pushed together.
 *
 * Usage:
 *   node scripts/ci-bisect.mjs start --good <commit> --bad <commit> --test-script <script>
 *       [--no-first-parent] [--verify-endpoints] [--repeat <1-9>] [--auto-run]
 *   node scripts/ci-bisect.mjs continue --good|--bad|--skip
 *   node scripts/ci-bisect.mjs reset
 *   node scripts/ci-bisect.mjs log
 *   node scripts/ci-bisect.mjs status
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, unlinkSync, rmdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { assertBisectCheckoutSafe } from './lib/bisect-safety.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * Exit codes `git bisect run` gives special meaning: 125 skips the commit, and 128 or more
 * aborts the whole bisect. Any other non-zero code below 128 marks the commit bad, so a test
 * script that dies on "command not found" (127) condemns the commit it was running on.
 */
export const BISECT_SKIP_EXIT_CODE = 125;
export const BISECT_ABORT_MIN_EXIT_CODE = 128;

/** Most times the test script may be repeated per commit; each repeat multiplies the cost of every step. */
export const MAX_REPEAT = 9;

/** Validate `--repeat`: how many times the test runs at each commit (1 keeps the historical single run). */
export function normalizeRepeat(value) {
  if (value === undefined || value === null) return 1;
  const n = typeof value === 'string' && !/^[1-9]$/.test(value) ? NaN : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_REPEAT) {
    throw new Error(`--repeat must be a whole number from 1 to ${MAX_REPEAT}`);
  }
  return n;
}

/** Where one bisect session keeps its files. `root` is the checkout that is being bisected. */
export function makeContext(root = REPO_ROOT) {
  const stateDir = join(root, '.ci-bisect-state');
  return {
    root,
    stateDir,
    logPath: join(stateDir, 'bisect-log.json'),
    configPath: join(stateDir, 'config.json'),
  };
}

const DEFAULT_CONTEXT = makeContext();

function assertNoBisectInProgress(ctx) {
  const marker = runCommand('git', ['rev-parse', '--git-path', 'BISECT_LOG'], { cwd: ctx.root });
  if (marker.status !== 0 || !marker.stdout) {
    throw new Error(`Could not check Git bisect state (exit ${marker.status}): ${marker.stderr || marker.stdout}`);
  }

  const markerPath = resolve(ctx.root, marker.stdout);
  if (existsSync(markerPath)) {
    throw new Error(
      `A Git bisect is already in progress (${markerPath}). This command will leave it untouched; inspect its log and finish or reset it only if you intend to abandon it.`
    );
  }
}

export function runCommand(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd || REPO_ROOT,
    encoding: 'utf8',
    timeout: options.timeout || 300000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...options.env },
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.error.message}`);
  }
  return {
    status: result.status ?? BISECT_ABORT_MIN_EXIT_CODE,
    stdout: String(result.stdout ?? '').trim(),
    stderr: String(result.stderr ?? '').trim(),
  };
}

const SHA = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
// The term is printed bare by older Git and single-quoted since Git 2.56 ("first 'bad' commit"),
// so both spellings are accepted; a quote on one side only is not.
const BAD_TERM = "(?:bad|'bad')";
// `git bisect run` prints "<sha> is the first bad commit" on a line of its own.
const FIRST_BAD_RUN_FORMAT = new RegExp(`^(${SHA}) is the first ${BAD_TERM} commit\\s*$`, 'gim');
// `git bisect log` records "# first bad commit: [<sha>] <subject>"; "# possible first ..." is not a result.
const FIRST_BAD_LOG_FORMAT = new RegExp(`^#\\s*first ${BAD_TERM} commit:\\s*\\[(${SHA})\\]`, 'gim');

/**
 * Extract the first bad commit from git bisect text, or null when the text does not announce one.
 *
 * Git words this differently depending on where it is said: `git bisect run` (and the
 * `bisect good|bad` step that finishes a session) prints "<sha> is the first bad commit",
 * while `git bisect log` writes "# first bad commit: [<sha>] <subject>". Both are accepted here
 * so no caller has to know which stream it holds. Matches are anchored to a whole line, so a
 * subject or test output that merely mentions the phrase is not taken for the result; if a
 * test script prints a matching line itself, the last one wins because git's own is printed last.
 */
export function parseFirstBadCommit(text) {
  const source = String(text ?? '');
  let found = null;
  for (const format of [FIRST_BAD_RUN_FORMAT, FIRST_BAD_LOG_FORMAT]) {
    format.lastIndex = 0;
    for (const match of source.matchAll(format)) {
      if (found === null || match.index >= found.index) found = { sha: match[1], index: match.index };
    }
  }
  return found ? found.sha : null;
}

// When every commit left to test was skipped, `git bisect skip` says so on its own lines and checks the same commit out
// again; `git bisect log` records "# only skipped commits left to test". Both are matched on a whole line, so a commit
// subject that merely mentions the phrase is not taken for the state.
const ONLY_SKIPPED_STEP_FORMAT = /^There are only 'skip'ped commits left to test\./im;
const ONLY_SKIPPED_LOG_FORMAT = /^#\s*only skipped commits left to test\s*$/im;
const ONLY_SKIPPED_CANDIDATES_FORMAT = new RegExp(`could be any of:\\s*((?:\\b${SHA}\\b\\s*)+)`, 'i');

/**
 * Has git run out of commits it is allowed to test? Returns null when the text does not say so, else
 * `{ candidates }`: the commits git lists as "could be any of" (empty when only the log line was seen).
 * From that point git cannot name a first bad commit, and it keeps handing back the same skipped commit.
 */
export function parseOnlySkippedLeft(text) {
  const source = String(text ?? '');
  if (!ONLY_SKIPPED_STEP_FORMAT.test(source) && !ONLY_SKIPPED_LOG_FORMAT.test(source)) return null;
  const listed = ONLY_SKIPPED_CANDIDATES_FORMAT.exec(source);
  return { candidates: listed ? listed[1].split(/\s+/).filter(Boolean) : [] };
}

/**
 * The wrapper `git bisect run` executes around a test script. It adds `set -e` and nothing
 * else: the test script's own exit status reaches git unchanged, so 0 is good, 125 skips the
 * commit, 128 or more aborts the bisect, and any other code marks the commit bad.
 */
export function buildBisectScript(testScript, { repeat = 1 } = {}) {
  if (repeat === 1) return `#!/bin/bash\nset -e\n${testScript}\n`;
  // Unanimous or skip: a commit is judged only when every repeat agrees. A pass and a failure at the same commit
  // is a flaky result, which is skipped (125) instead of guessed. Skip (125) and abort (128+) from the test win.
  return `#!/bin/bash
n_pass=0
n_bad=0
code_bad=1
for run in $(seq 1 ${repeat}); do
  ( set -e
${testScript}
  )
  rc=$?
  if [ "$rc" -eq 0 ]; then n_pass=$((n_pass + 1))
  elif [ "$rc" -eq ${BISECT_SKIP_EXIT_CODE} ]; then exit ${BISECT_SKIP_EXIT_CODE}
  elif [ "$rc" -ge ${BISECT_ABORT_MIN_EXIT_CODE} ]; then exit "$rc"
  else n_bad=$((n_bad + 1)); code_bad=$rc
  fi
  if [ "$n_pass" -gt 0 ] && [ "$n_bad" -gt 0 ]; then
    echo "ci-bisect: mixed results ($n_pass pass, $n_bad fail): flaky at this commit, skipping it" >&2
    exit ${BISECT_SKIP_EXIT_CODE}
  fi
done
if [ "$n_bad" -eq 0 ]; then exit 0; fi
exit "$code_bad"
`;
}

function resolveCommit(ref, cwd) {
  const result = runCommand('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd });
  if (result.status !== 0 || !result.stdout) return null;
  return result.stdout;
}

/**
 * Check that `good` and `bad` can be bisected: both name commits, `good` is a strict ancestor
 * of `bad`, so the range is not empty. Returns the resolved shas and the number of commits in
 * `good..bad`. Throws a message that says which check failed rather than leaving git to fail later.
 */
export function assertBisectRange(good, bad, { cwd = REPO_ROOT } = {}) {
  const goodSha = resolveCommit(good, cwd);
  if (!goodSha) throw new Error(`Invalid good commit: ${good}`);
  const badSha = resolveCommit(bad, cwd);
  if (!badSha) throw new Error(`Invalid bad commit: ${bad}`);
  if (goodSha === badSha) throw new Error(`Good and bad are the same commit (${goodSha}); there is nothing to bisect`);

  const ancestor = runCommand('git', ['merge-base', '--is-ancestor', goodSha, badSha], { cwd });
  if (ancestor.status === 1) {
    throw new Error(`Good commit ${goodSha} is not an ancestor of bad commit ${badSha}`);
  }
  if (ancestor.status !== 0) {
    throw new Error(`git merge-base --is-ancestor failed (exit ${ancestor.status}): ${ancestor.stderr}`);
  }

  const count = runCommand('git', ['rev-list', '--count', `${goodSha}..${badSha}`], { cwd });
  if (count.status !== 0) throw new Error(`git rev-list failed (exit ${count.status}): ${count.stderr}`);
  const commits = Number(count.stdout);
  if (!Number.isInteger(commits) || commits < 1) {
    throw new Error(`No commits between ${goodSha} and ${badSha}`);
  }
  return { good: goodSha, bad: badSha, commits };
}

function ensureStateDir(ctx) {
  if (!existsSync(ctx.stateDir)) {
    mkdirSync(ctx.stateDir, { recursive: true });
  }
}

function loadConfig(ctx) {
  if (!existsSync(ctx.configPath)) return null;
  return JSON.parse(readFileSync(ctx.configPath, 'utf8'));
}

function saveConfig(config, ctx) {
  ensureStateDir(ctx);
  writeFileSync(ctx.configPath, JSON.stringify(config, null, 2));
}

function loadLog(ctx) {
  if (!existsSync(ctx.logPath)) return [];
  return JSON.parse(readFileSync(ctx.logPath, 'utf8'));
}

function appendLog(entry, ctx) {
  ensureStateDir(ctx);
  const log = loadLog(ctx);
  log.push({ ...entry, timestamp: new Date().toISOString() });
  writeFileSync(ctx.logPath, JSON.stringify(log, null, 2));
}

function getCurrentCommit(ctx) {
  const result = runCommand('git', ['rev-parse', 'HEAD'], { cwd: ctx.root });
  if (result.status !== 0) throw new Error('Not a git repository');
  return result.stdout;
}

function getCurrentBranch(ctx) {
  const result = runCommand('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: ctx.root });
  return result.stdout || 'detached';
}

function runTestScript(testScript, ctx) {
  console.log(`Running test script: ${testScript}`);
  const startTime = Date.now();
  try {
    const result = runCommand('bash', ['-c', `set -e\n${testScript}`], { timeout: 600000, cwd: ctx.root });
    const duration = Date.now() - startTime;
    return {
      status: result.status,
      success: result.status === 0,
      output: result.stdout,
      error: result.stderr,
      duration,
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    // A spawn failure or timeout says nothing about the commit's correctness. Make it an
    // abort so --auto-run cannot turn unavailable test infrastructure into a false bad commit.
    return { status: BISECT_ABORT_MIN_EXIT_CODE, success: false, output: '', error: error.message, duration };
  }
}

/** Run the test `repeat` times at the current commit; unanimous results count, mixed results are skipped as flaky. */
function runTestScriptRepeated(testScript, ctx, repeat = 1) {
  if (repeat === 1) return runTestScript(testScript, ctx);
  let passes = 0;
  let fails = 0;
  let lastFail = null;
  let total = 0;
  for (let i = 0; i < repeat; i++) {
    const result = runTestScript(testScript, ctx);
    total += result.duration;
    const action = classifyBisectExitCode(result.status);
    if (action === 'abort' || action === 'skip') return { ...result, duration: total };
    if (action === 'good') passes++;
    else {
      fails++;
      lastFail = result;
    }
    if (passes > 0 && fails > 0) {
      return {
        status: BISECT_SKIP_EXIT_CODE,
        success: false,
        output: '',
        error: `mixed results (${passes} pass, ${fails} fail): flaky at this commit, skipping it`,
        duration: total,
      };
    }
  }
  return fails > 0
    ? { ...lastFail, duration: total }
    : { status: 0, success: true, output: '', error: '', duration: total };
}

/** `git bisect` moves HEAD, so refuse to start over uncommitted changes to tracked files. */
export function assertCleanTree(ctx = DEFAULT_CONTEXT) {
  const result = runCommand('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ctx.root });
  if (result.status !== 0) {
    throw new Error(`Could not read the working tree state (exit ${result.status}): ${result.stderr}`);
  }
  if (result.stdout.trim()) {
    throw new Error(
      'The working tree has uncommitted changes to tracked files. Bisecting moves HEAD and could discard or mix them; commit or stash them, or bisect in a throwaway clone.'
    );
  }
}

function checkoutDetached(sha, ctx) {
  const result = runCommand('git', ['checkout', '--quiet', '--no-overwrite-ignore', '--detach', sha], {
    cwd: ctx.root,
  });
  if (result.status !== 0) throw new Error(`git checkout ${sha} failed (exit ${result.status}): ${result.stderr}`);
}

function restoreCheckout(originalCommit, originalBranch, ctx) {
  if (originalBranch && originalBranch !== 'detached' && resolveCommit(originalBranch, ctx.root) !== originalCommit) {
    throw new Error('Original branch moved; refusing to restore it automatically');
  }
  const args =
    originalBranch && originalBranch !== 'detached'
      ? ['checkout', '--quiet', '--no-overwrite-ignore', originalBranch]
      : ['checkout', '--quiet', '--no-overwrite-ignore', '--detach', originalCommit];
  const result = runCommand('git', args, { cwd: ctx.root });
  if (result.status !== 0) {
    throw new Error(
      `Could not restore the original checkout (${args.join(' ')} exit ${result.status}): ${result.stderr}`
    );
  }
}

/**
 * Run the test at both endpoints before bisecting, so a good commit that already fails, a flaky baseline or a bad
 * commit that does not reproduce is reported up front instead of producing a confident wrong answer.
 * Good must pass on every run; bad must fail on a majority of runs. The original checkout is always restored.
 */
export function verifyEndpoints({ good, bad, testScript, repeat = 1 }, ctx = DEFAULT_CONTEXT) {
  const { good: goodSha, bad: badSha } = assertBisectRange(good, bad, { cwd: ctx.root });
  assertCleanTree(ctx);
  const originalCommit = getCurrentCommit(ctx);
  const originalBranch = getCurrentBranch(ctx);
  const range = { good: goodSha, bad: badSha, originalCommit };
  assertBisectCheckoutSafe(ctx.root, range);
  const outcomes = {};
  let failure = null;
  try {
    for (const [role, sha] of [
      ['good', goodSha],
      ['bad', badSha],
    ]) {
      assertCleanTree(ctx);
      assertBisectCheckoutSafe(ctx.root, range);
      checkoutDetached(sha, ctx);
      const counts = { good: 0, bad: 0 };
      for (let i = 0; i < repeat; i++) {
        const result = runTestScript(testScript, ctx);
        const action = classifyBisectExitCode(result.status);
        if (action === 'abort' || action === 'skip') {
          throw new Error(
            `The test gave no verdict at the ${role} endpoint ${sha} (exit ${result.status}): ${result.error || 'test infrastructure unavailable or the test skipped itself'}`
          );
        }
        counts[action]++;
      }
      outcomes[role] = { sha, ...counts };
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Never discard changes made by the test. A failed restore leaves the checkout for inspection.
    try {
      assertCleanTree(ctx);
      assertBisectCheckoutSafe(ctx.root, range);
      restoreCheckout(originalCommit, originalBranch, ctx);
    } catch (restoreError) {
      if (!failure) throw restoreError;
      failure.message += ` (and the original checkout could not be restored: ${restoreError.message})`;
    }
  }
  if (outcomes.good.bad > 0) {
    throw new Error(
      outcomes.good.good > 0
        ? `Good endpoint ${goodSha} is flaky (${outcomes.good.bad} of ${repeat} runs failed), so it is not a clean baseline`
        : `Good endpoint ${goodSha} already fails the test (${outcomes.good.bad} of ${repeat} runs), so it is not a clean baseline`
    );
  }
  if (outcomes.bad.bad * 2 <= repeat) {
    throw new Error(
      `Bad endpoint ${badSha} does not reproduce the failure reliably (${outcomes.bad.bad} of ${repeat} runs failed)`
    );
  }
  console.log(
    `Endpoints verified: good ${goodSha.slice(0, 12)} passed ${outcomes.good.good}/${repeat}, bad ${badSha.slice(0, 12)} failed ${outcomes.bad.bad}/${repeat}`
  );
  return outcomes;
}

/** Map a test exit code to the action Git's bisect protocol expects. */
export function classifyBisectExitCode(status) {
  if (!Number.isInteger(status) || status < 0) return 'abort';
  if (status === 0) return 'good';
  if (status === BISECT_SKIP_EXIT_CODE) return 'skip';
  if ([124, 126, 127].includes(status)) return 'abort';
  if (status >= BISECT_ABORT_MIN_EXIT_CODE) return 'abort';
  return 'bad';
}

function recordCompletion(config, firstBadCommit, ctx, action) {
  console.log(`\n=== BISECT COMPLETE ===`);
  console.log(`First bad commit: ${firstBadCommit}`);
  const parents = runCommand('git', ['rev-list', '--parents', '-n', '1', firstBadCommit], { cwd: ctx.root })
    .stdout.split(/\s+/)
    .filter(Boolean);
  if (parents.length > 2) {
    const merged = runCommand(
      'git',
      ['log', '--oneline', '--max-count=20', `${firstBadCommit}^1..${firstBadCommit}^2`],
      {
        cwd: ctx.root,
      }
    );
    console.log(
      'This is a merge commit; the change it brought in (inspect these, or bisect that range with --no-first-parent):'
    );
    console.log(merged.stdout);
  }
  appendLog({ action, firstBadCommit }, ctx);
  config.firstBadCommit = firstBadCommit;
  config.completedAt = new Date().toISOString();
  saveConfig(config, ctx);
}

export function bisectStart(
  { good, bad, testScript, name, autoRun, firstParent = true, verifyEndpoints: verify = false, repeat },
  ctx = DEFAULT_CONTEXT
) {
  if (!good || !bad) throw new Error('--good and --bad commits are required');
  if (!testScript) throw new Error('--test-script is required');
  const runs = normalizeRepeat(repeat);
  assertNoBisectInProgress(ctx);
  const range = assertBisectRange(good, bad, { cwd: ctx.root });
  good = range.good;
  bad = range.bad;
  assertCleanTree(ctx);
  const endpointEvidence = verify ? verifyEndpoints({ good, bad, testScript, repeat: runs }, ctx) : null;

  console.log(`Starting CI bisect:`);
  console.log(`  Good commit: ${good}`);
  console.log(`  Bad commit: ${bad}`);
  console.log(`  Test script: ${testScript}`);

  const originalCommit = getCurrentCommit(ctx);
  const originalBranch = getCurrentBranch(ctx);
  assertBisectCheckoutSafe(ctx.root, { good, bad, originalCommit });
  // The commits being inspected may predate this runner. Keep its implementation
  // outside the checkout so subsequent commands use the same safety checks.
  mkdirSync(ctx.stateDir);
  mkdirSync(join(ctx.stateDir, 'lib'));
  writeFileSync(join(ctx.stateDir, 'ci-bisect.mjs'), readFileSync(join(__dirname, 'ci-bisect.mjs')));
  for (const file of ['entrypoint.mjs', 'bisect-safety.mjs']) {
    writeFileSync(join(ctx.stateDir, 'lib', file), readFileSync(join(__dirname, 'lib', file)));
  }
  assertBisectCheckoutSafe(ctx.root, { good, bad, originalCommit });

  let bisectStarted = false;
  try {
    // --first-parent follows the commits that landed on this branch, so the answer is never a side-branch commit
    // that was never the tip of main and was never tested by CI.
    const start = runCommand('git', ['bisect', 'start', ...(firstParent ? ['--first-parent'] : [])], { cwd: ctx.root });
    if (start.status !== 0) throw new Error(`git bisect start failed (exit ${start.status}): ${start.stderr}`);
    bisectStarted = true;

    for (const args of [
      ['bisect', 'bad', bad],
      ['bisect', 'good', good],
    ]) {
      const step = runCommand('git', args, { cwd: ctx.root });
      if (step.status !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${step.status}): ${step.stderr}`);
    }
  } catch (error) {
    if (bisectStarted) {
      try {
        const reset = runCommand('git', ['bisect', 'reset'], { cwd: ctx.root });
        if (reset.status !== 0) console.error(`Warning: partial CI bisect reset failed: ${reset.stderr}`);
      } catch (resetError) {
        console.error(`Warning: partial CI bisect reset failed: ${resetError.message}`);
      }
    }
    throw error;
  }

  const config = {
    good,
    bad,
    testScript,
    name: name || `ci-bisect-${Date.now()}`,
    startedAt: new Date().toISOString(),
    originalCommit,
    originalBranch,
    autoRun: !!autoRun,
    firstParent: !!firstParent,
    repeat: runs,
    endpointEvidence,
  };
  saveConfig(config, ctx);
  appendLog({ action: 'start', good, bad, testScript, config }, ctx);

  console.log(`Bisect started. Use node "${join(ctx.stateDir, 'ci-bisect.mjs')}" for run, continue, and reset.`);
  console.log(`Current commit: ${getCurrentCommit(ctx)}`);

  // Auto-run first test if configured
  if (config.autoRun) {
    bisectAutoRun(ctx);
  }
}

export function bisectContinue(result, ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No active bisect session. Run "start" first.');

  if (!['good', 'bad', 'skip'].includes(result)) {
    throw new Error('Result must be one of: good, bad, skip');
  }
  assertCleanTree(ctx);
  assertBisectCheckoutSafe(ctx.root, config);

  const step = runCommand('git', ['bisect', result], { cwd: ctx.root });
  if (step.status !== 0 && !parseOnlySkippedLeft(step.stdout)) {
    throw new Error(`git bisect ${result} failed: ${step.stderr || step.stdout}`);
  }
  appendLog({ action: 'continue', result, commit: getCurrentCommit(ctx) }, ctx);

  const statusResult = runCommand('git', ['bisect', 'log'], { cwd: ctx.root });
  const firstBadCommit = parseFirstBadCommit(`${step.stdout}\n${statusResult.stdout}`);
  if (firstBadCommit) {
    recordCompletion(config, firstBadCommit, ctx, 'complete');
    console.log(`Commit details:`);
    console.log(runCommand('git', ['show', '--stat', firstBadCommit], { cwd: ctx.root }).stdout);
    return;
  }

  const currentCommit = getCurrentCommit(ctx);
  console.log(`\nBisect step: testing commit ${currentCommit}`);
  console.log(`Run your test script, then use "continue --good|--bad|--skip"`);
}

export function bisectAutoRun(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No active bisect session. Run "start" first.');
  if (!config.autoRun) throw new Error('Auto-run not enabled for this session.');

  let iteration = 0;
  const maxIterations = 100;
  const skipped = [];

  while (iteration < maxIterations) {
    iteration++;
    const currentCommit = getCurrentCommit(ctx);
    console.log(`\n[Auto-run ${iteration}] Testing commit ${currentCommit}`);

    const testResult = runTestScriptRepeated(config.testScript, ctx, config.repeat || 1);
    console.log(`Auto-run test result: ${testResult.success ? 'PASS' : 'FAIL'}`);
    console.log(`Duration: ${testResult.duration}ms`);
    if (!testResult.success) {
      console.log(`Error: ${testResult.error}`);
    }

    const result = classifyBisectExitCode(testResult.status);
    if (result === 'abort') {
      throw new Error(
        `Auto-run aborted without classifying ${currentCommit} (exit ${testResult.status}): ${testResult.error || 'test requested abort'}. The bisect is left in place for inspection or explicit reset.`
      );
    }
    assertCleanTree(ctx);
    assertBisectCheckoutSafe(ctx.root, config);
    const step = runCommand('git', ['bisect', result], { cwd: ctx.root });
    appendLog({ action: 'continue', result, exitCode: testResult.status, commit: currentCommit }, ctx);
    if (result === 'skip')
      skipped.push({ commit: currentCommit, why: testResult.error || 'the test asked to skip it' });

    const statusResult = runCommand('git', ['bisect', 'log'], { cwd: ctx.root });
    const firstBadCommit = parseFirstBadCommit(`${step.stdout}\n${statusResult.stdout}`);
    if (firstBadCommit) {
      recordCompletion(config, firstBadCommit, ctx, 'complete');
      console.log(`Commit details:`);
      console.log(runCommand('git', ['show', '--stat', firstBadCommit], { cwd: ctx.root }).stdout);
      return;
    }
    // Every commit left was skipped (flaky, or the test gave no verdict). Git keeps checking the same commit out, so
    // testing on would only repeat it until the iteration cap, and the skip marks stay in git: no later verdict at one
    // of these commits can finish the bisect either. Stop now and name them.
    const onlySkipped = parseOnlySkippedLeft(`${step.stdout}\n${statusResult.stdout}`);
    if (onlySkipped) {
      const candidates = onlySkipped.candidates.length ? onlySkipped.candidates : skipped.map((entry) => entry.commit);
      throw new Error(
        `Auto-run stopped after ${iteration} test step(s): only skipped commits are left, so git cannot name a first bad commit. ` +
          `It could be any of: ${candidates.join(', ')}. ` +
          `Skipped as flaky or without a verdict: ${skipped.map((entry) => `${entry.commit} (${entry.why})`).join('; ')}. ` +
          'Make the test deterministic at those commits or raise --repeat, then start again. The bisect is left in place for inspection or explicit reset.'
      );
    }
  }

  throw new Error(`Auto-run exceeded maximum iterations (${maxIterations})`);
}

export function bisectRun(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No active bisect session. Run "start" first.');

  console.log(`Running automated bisect with test script: ${config.testScript}`);

  ensureStateDir(ctx);
  const scriptPath = join(ctx.stateDir, 'bisect-test.sh');
  writeFileSync(scriptPath, buildBisectScript(config.testScript, { repeat: config.repeat || 1 }));
  chmodSync(scriptPath, 0o755);

  // Keep the guard outside the changing checkout. Git runs it after the test and before
  // its next automatic checkout, including when the test returns a failure.
  const guardPath = join(ctx.stateDir, 'bisect-safety.mjs');
  const guardedPath = join(ctx.stateDir, 'bisect-guarded.sh');
  writeFileSync(guardPath, readFileSync(join(ctx.stateDir, 'lib', 'bisect-safety.mjs')));
  const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
  const guard = [process.execPath, guardPath, ctx.root, config.good, config.bad, config.originalCommit]
    .map(quote)
    .join(' ');
  writeFileSync(
    guardedPath,
    `#!/bin/bash
bash ${quote(scriptPath)}
rc=$?
${guard} || exit 128
case "$rc" in
  124|126|127) echo "ci-bisect: infrastructure exit $rc; aborting" >&2; exit 128 ;;
esac
exit "$rc"
`
  );
  chmodSync(guardedPath, 0o755);
  assertBisectCheckoutSafe(ctx.root, config);
  const result = runCommand('git', ['bisect', 'run', guardedPath], { timeout: 3600000, cwd: ctx.root });
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);

  const firstBadCommit = parseFirstBadCommit(result.stdout);
  if (firstBadCommit) {
    recordCompletion(config, firstBadCommit, ctx, 'auto-complete');
    return;
  }
  if (result.status !== 0) {
    throw new Error(
      `git bisect run stopped without a result (exit ${result.status}). ` +
        `A test script exit code of ${BISECT_ABORT_MIN_EXIT_CODE} or more aborts the bisect.`
    );
  }
  throw new Error('git bisect run finished without reporting a first bad commit');
}

export function bisectReset(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No recorded bisect session; refusing to reset an unknown checkout');
  assertBisectCheckoutSafe(ctx.root, config);
  if (
    config.originalBranch !== 'detached' &&
    resolveCommit(config.originalBranch, ctx.root) !== config.originalCommit
  ) {
    throw new Error('Original branch moved; refusing to reset the checkout');
  }
  const reset = runCommand('git', ['bisect', 'reset'], { cwd: ctx.root });
  if (reset.status !== 0) throw new Error(`git bisect reset failed: ${reset.stderr}`);
  for (const file of [
    'bisect-test.sh',
    'bisect-guarded.sh',
    'bisect-safety.mjs',
    'ci-bisect.mjs',
    'config.json',
    'bisect-log.json',
    'lib/entrypoint.mjs',
    'lib/bisect-safety.mjs',
  ]) {
    const path = join(ctx.stateDir, file);
    if (existsSync(path)) unlinkSync(path);
  }
  for (const dir of [join(ctx.stateDir, 'lib'), ctx.stateDir]) {
    try {
      rmdirSync(dir);
    } catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
    }
  }
  console.log('Bisect reset; generated state files removed.');
}

function bisectStatus(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) {
    console.log('No active bisect session.');
    return;
  }
  console.log(`Session: ${config.name}`);
  console.log(`Started: ${config.startedAt}`);
  console.log(`Good commit: ${config.good}`);
  console.log(`Bad commit: ${config.bad}`);
  console.log(`Test script: ${config.testScript}`);
  console.log(`Current commit: ${getCurrentCommit(ctx)}`);
  console.log(`Current branch: ${getCurrentBranch(ctx)}`);

  const log = loadLog(ctx);
  console.log(`\nLog entries: ${log.length}`);
  for (const entry of log.slice(-10)) {
    console.log(`  ${entry.timestamp} - ${entry.action}: ${entry.result || ''} ${entry.commit || ''}`);
  }
}

function bisectLog(ctx = DEFAULT_CONTEXT) {
  const log = loadLog(ctx);
  console.log(JSON.stringify(log, null, 2));
}

export function bisectReplay(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No active bisect session.');
  assertBisectCheckoutSafe(ctx.root, config);
  if (
    config.originalBranch !== 'detached' &&
    resolveCommit(config.originalBranch, ctx.root) !== config.originalCommit
  ) {
    throw new Error('Original branch moved; refusing to replay the checkout');
  }

  const log = loadLog(ctx);
  const step = (args) => {
    assertBisectCheckoutSafe(ctx.root, config);
    const result = runCommand('git', ['bisect', ...args], { cwd: ctx.root });
    if (result.status !== 0) throw new Error(`git bisect ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  };
  step(['reset']);
  // A session started with --first-parent must replay over the same commit sequence, or its answers hit other commits.
  step(['start', ...(config.firstParent ? ['--first-parent'] : [])]);
  step(['bad', config.bad]);
  step(['good', config.good]);

  for (const entry of log) {
    if (entry.action === 'continue' && entry.result) {
      step([entry.result]);
    }
  }
  console.log(`Replayed to commit: ${getCurrentCommit(ctx)}`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
CI Bisect - Automated Git Bisect for CI Failures

Usage:
  node scripts/ci-bisect.mjs start --good <commit> --bad <commit> --test-script "<script>" [--name <name>] [--auto-run]
  node scripts/ci-bisect.mjs continue --good|--bad|--skip
  node scripts/ci-bisect.mjs run
  node scripts/ci-bisect.mjs reset
  node scripts/ci-bisect.mjs status
  node scripts/ci-bisect.mjs log
  node scripts/ci-bisect.mjs replay

Commands:
  start     Start a new bisect session
  continue  Mark current commit as good/bad/skip and continue
  run       Run automated bisect using the test script
  reset     Reset bisect and clean up state
  status    Show current bisect status
  log       Show full bisect log as JSON
  replay    Replay bisect steps from log

Options for start:
  --good <commit>       Known good commit (test passes)
  --bad <commit>        Known bad commit (test fails)
  --test-script <script>  Command to run tests (e.g., "npm run test:e2e")
  --name <name>         Optional session name
  --auto-run            Run the test script at every step during start itself (alternative to "run")
  --no-first-parent     Bisect every commit instead of the first-parent line (the default follows commits that landed
                        on the branch, so the answer is never a never-tested side-branch commit)
  --verify-endpoints    Run the test at --good and --bad first; refuse if good already fails or bad does not reproduce
  --repeat <1-9>        Run the test this many times per commit; mixed results are skipped as flaky (default 1)

Test script exit codes under "run" (git bisect run): 0 = good, 125 = skip this commit,
128 or more = abort the bisect, anything else = bad.

Examples:
  # Manual bisect
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e"
  # Run tests manually, then:
  node scripts/ci-bisect.mjs continue --good
  node scripts/ci-bisect.mjs continue --bad
  
  # Automated bisect through git bisect run
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e"
  node scripts/ci-bisect.mjs run

  # Automated bisect driven by this script (finishes inside start)
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e" --auto-run
`);
    process.exit(0);
  }

  const command = args[0];
  const cmdArgs = args.slice(1);

  try {
    switch (command) {
      case 'start': {
        const options = {};
        for (let i = 0; i < cmdArgs.length; i++) {
          if (cmdArgs[i] === '--good') options.good = cmdArgs[++i];
          else if (cmdArgs[i] === '--bad') options.bad = cmdArgs[++i];
          else if (cmdArgs[i] === '--test-script') options.testScript = cmdArgs[++i];
          else if (cmdArgs[i] === '--name') options.name = cmdArgs[++i];
          else if (cmdArgs[i] === '--auto-run') options.autoRun = true;
          else if (cmdArgs[i] === '--first-parent') options.firstParent = true;
          else if (cmdArgs[i] === '--no-first-parent') options.firstParent = false;
          else if (cmdArgs[i] === '--verify-endpoints') options.verifyEndpoints = true;
          else if (cmdArgs[i] === '--repeat') options.repeat = cmdArgs[++i] ?? '';
        }
        bisectStart(options);
        break;
      }
      case 'continue': {
        let result = null;
        for (let i = 0; i < cmdArgs.length; i++) {
          if (cmdArgs[i] === '--good') result = 'good';
          else if (cmdArgs[i] === '--bad') result = 'bad';
          else if (cmdArgs[i] === '--skip') result = 'skip';
        }
        if (!result) throw new Error('Specify --good, --bad, or --skip');
        bisectContinue(result);
        break;
      }
      case 'run':
        bisectRun();
        break;
      case 'reset':
        bisectReset();
        break;
      case 'status':
        bisectStatus();
        break;
      case 'log':
        bisectLog();
        break;
      case 'replay':
        bisectReplay();
        break;
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

if (isEntryPoint(import.meta.url)) main();
