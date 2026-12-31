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
 * Every other command is run from the copy that `start` writes into the state directory, because the commits being
 * tested may lack this file or hold an older one:
 *   node .ci-bisect-state/ci-bisect.mjs continue --good|--bad|--skip | run | replay | reset | status | log
 */

import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  unlinkSync,
  rmdirSync,
  lstatSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { assertBisectCheckoutSafe, assertNoHiddenIndexEntries } from './lib/bisect-safety.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * Exit codes `git bisect run` gives special meaning: 125 skips the commit, and 128 or more
 * aborts the whole bisect. Any other non-zero code below 128 marks the commit bad, so with Git alone
 * a test script that dies on "command not found" (127) would condemn the commit it was running on; this runner
 * aborts on the codes in BISECT_INFRASTRUCTURE_EXIT_CODES instead.
 */
export const BISECT_SKIP_EXIT_CODE = 125;
export const BISECT_ABORT_MIN_EXIT_CODE = 128;

/**
 * Exit codes that say the test could not run, not that the commit is bad: 124 is a timeout, 126 a command that exists
 * but may not be executed, 127 a command that does not exist. They give no verdict, so they abort in every path.
 */
export const BISECT_INFRASTRUCTURE_EXIT_CODES = [124, 126, 127];

/** The most output kept from one command: a test's own output or a listing of a working tree can pass the 1 MiB default. */
const OUTPUT_LIMIT = 64 * 1024 * 1024;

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

function bisectMarkerPath(ctx) {
  const marker = runCommand('git', ['rev-parse', '--git-path', 'BISECT_LOG'], { cwd: ctx.root });
  if (marker.status !== 0 || !marker.stdout) {
    throw new Error(`Could not check Git bisect state (exit ${marker.status}): ${marker.stderr || marker.stdout}`);
  }
  return resolve(ctx.root, marker.stdout);
}

const isBisectInProgress = (ctx) => existsSync(bisectMarkerPath(ctx));

function assertNoBisectInProgress(ctx) {
  const markerPath = bisectMarkerPath(ctx);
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
    killSignal: options.killSignal,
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
 * The wrapper `git bisect run` executes around a test script. A single run adds `set -e` and nothing else: the
 * script's own exit status reaches git unchanged, so 0 is good, 125 skips the commit, 128 or more aborts the bisect,
 * and any other code marks the commit bad. `bisectRun` runs it inside a guard that turns 124, 126 and 127 into an
 * abort and checks the checkout is still safe before git moves it.
 */
export function buildBisectScript(testScript, { repeat = 1 } = {}) {
  if (repeat === 1) return `#!/bin/bash\nset -e\n${testScript}\n`;
  // Unanimous or skip: a commit is judged only when every repeat agrees. A pass and a failure at the same commit
  // is a flaky result, which is skipped (125) instead of guessed. Skip (125) and abort (128+) from the test win.
  // Every trial is judged on its own, as the Node auto-run judges it: an infrastructure exit (124, 126, 127) gives no
  // verdict and aborts at once instead of being counted as one more failure, and a trial that moves HEAD or adds,
  // removes or changes a status entry aborts too, because the next trial would not be independent of it.
  const infrastructure = BISECT_INFRASTRUCTURE_EXIT_CODES.map((code) => `[ "$rc" -eq ${code} ]`).join(' || ');
  return `#!/bin/bash
snapshot() {
  local head state
  head=$(git rev-parse HEAD 2>/dev/null) || return 1
  state=$(git status --porcelain=v1 --untracked-files=all 2>/dev/null) || return 1
  printf '%s\\n%s' "$head" "$state"
}
before=$(snapshot) || { echo "ci-bisect: cannot read the working tree state; aborting" >&2; exit ${BISECT_ABORT_MIN_EXIT_CODE}; }
n_pass=0
n_bad=0
code_bad=1
for run in $(seq 1 ${repeat}); do
  ( set -e
${testScript}
  )
  rc=$?
  index=$(git ls-files -v 2>/dev/null) || { echo "ci-bisect: cannot read the index; aborting" >&2; exit ${BISECT_ABORT_MIN_EXIT_CODE}; }
  if hidden=$(printf '%s\\n' "$index" | LC_ALL=C grep -m 1 '^[a-zS] '); then
    echo "ci-bisect: trial $run left an index entry that git status cannot see (\${hidden#? }); bisect in a separate clean clone; aborting" >&2
    exit ${BISECT_ABORT_MIN_EXIT_CODE}
  fi
  if [ "$rc" -eq 0 ]; then n_pass=$((n_pass + 1))
  elif [ "$rc" -eq ${BISECT_SKIP_EXIT_CODE} ]; then exit ${BISECT_SKIP_EXIT_CODE}
  elif [ "$rc" -ge ${BISECT_ABORT_MIN_EXIT_CODE} ]; then exit "$rc"
  elif ${infrastructure}; then
    echo "ci-bisect: infrastructure exit $rc in trial $run: no verdict; aborting" >&2
    exit ${BISECT_ABORT_MIN_EXIT_CODE}
  else n_bad=$((n_bad + 1)); code_bad=$rc
  fi
  after=$(snapshot) || { echo "ci-bisect: cannot read the working tree state; aborting" >&2; exit ${BISECT_ABORT_MIN_EXIT_CODE}; }
  if [ "$after" != "$before" ]; then
    echo "ci-bisect: trial $run changed the working tree; later trials would not be independent; aborting" >&2
    exit ${BISECT_ABORT_MIN_EXIT_CODE}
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

function resolveCommit(ref, cwd, run = runCommand) {
  const result = run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd });
  if (result.status !== 0 || !result.stdout) return null;
  return result.stdout;
}

/**
 * Check that `good` and `bad` can be bisected: both name commits, `good` is a strict ancestor
 * of `bad`, so the range is not empty. Returns the resolved shas and the number of commits in
 * `good..bad`. Throws a message that says which check failed rather than leaving git to fail later.
 */
export function assertBisectRange(good, bad, { cwd = REPO_ROOT, run = runCommand } = {}) {
  const goodSha = resolveCommit(good, cwd, run);
  if (!goodSha) throw new Error(`Invalid good commit: ${good}`);
  const badSha = resolveCommit(bad, cwd, run);
  if (!badSha) throw new Error(`Invalid bad commit: ${bad}`);
  if (goodSha === badSha) throw new Error(`Good and bad are the same commit (${goodSha}); there is nothing to bisect`);

  const ancestor = run('git', ['merge-base', '--is-ancestor', goodSha, badSha], { cwd });
  if (ancestor.status === 1) {
    throw new Error(`Good commit ${goodSha} is not an ancestor of bad commit ${badSha}`);
  }
  if (ancestor.status !== 0) {
    throw new Error(`git merge-base --is-ancestor failed (exit ${ancestor.status}): ${ancestor.stderr}`);
  }

  const count = run('git', ['rev-list', '--count', `${goodSha}..${badSha}`], { cwd });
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

/** Every Node-side trial goes through here: a flag the test sets would hide its edits from all later checks. */
function runTestScript(testScript, ctx) {
  const outcome = spawnTestScript(testScript, ctx);
  assertNoHiddenIndexEntries(ctx.root);
  return outcome;
}

function spawnTestScript(testScript, ctx) {
  console.log(`Running test script: ${testScript}`);
  const startTime = Date.now();
  try {
    const result = runCommand('bash', ['-c', `set -e\n${testScript}`], {
      timeout: 600000,
      cwd: ctx.root,
      maxBuffer: OUTPUT_LIMIT,
    });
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

/**
 * HEAD and every status entry (tracked change, staged change, untracked path): what the next trial would start from.
 * Content changes to a file that was already untracked or ignored leave no mark here and are not seen.
 */
function workTreeFingerprint(ctx) {
  const head = runCommand('git', ['rev-parse', 'HEAD'], { cwd: ctx.root });
  const status = runCommand('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: ctx.root,
    maxBuffer: OUTPUT_LIMIT,
  });
  for (const result of [head, status]) {
    if (result.status !== 0) {
      throw new Error(`Could not read the working tree state (exit ${result.status}): ${result.stderr}`);
    }
  }
  return { head: head.stdout, status: status.stdout };
}

/** Null when HEAD and the status entries are as `before` recorded them; otherwise what moved or appeared or vanished. */
function treeChangeSince(before, ctx) {
  const after = workTreeFingerprint(ctx);
  if (after.head !== before.head) return `HEAD moved from ${before.head.slice(0, 12)} to ${after.head.slice(0, 12)}`;
  if (after.status === before.status) return null;
  const was = new Set(before.status.split('\0').filter(Boolean));
  const now = new Set(after.status.split('\0').filter(Boolean));
  const changed = [...now].filter((entry) => !was.has(entry)).concat([...was].filter((entry) => !now.has(entry)));
  const shown = changed.slice(0, 5).map((entry) => entry.trim());
  return shown.join(', ') + (changed.length > shown.length ? `, and ${changed.length - shown.length} more` : '');
}

/**
 * Run the test `repeat` times at the current commit; unanimous results count, mixed results are skipped as flaky.
 * A trial that moves HEAD or adds, removes or changes a status entry (a file written, a change staged) makes the
 * next one depend on it, so the run gives no verdict (abort) instead of counting trials that were not independent.
 * Nothing is cleaned up here.
 */
function runTestScriptRepeated(testScript, ctx, repeat = 1) {
  if (repeat === 1) return runTestScript(testScript, ctx);
  const before = workTreeFingerprint(ctx);
  let passes = 0;
  let fails = 0;
  let lastFail = null;
  let total = 0;
  for (let i = 0; i < repeat; i++) {
    const result = runTestScript(testScript, ctx);
    total += result.duration;
    const action = classifyBisectExitCode(result.status);
    if (action === 'abort' || action === 'skip') return { ...result, duration: total };
    const changed = treeChangeSince(before, ctx);
    if (changed) {
      return {
        status: BISECT_ABORT_MIN_EXIT_CODE,
        success: false,
        output: '',
        error: `trial ${i + 1} of ${repeat} changed the working tree (${changed}); later trials would not be independent, so no verdict is given`,
        duration: total,
      };
    }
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
  if (
    originalBranch &&
    originalBranch !== 'detached' &&
    resolveCommit(`refs/heads/${originalBranch}`, ctx.root) !== originalCommit
  ) {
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
 * Good must pass on every run; bad must fail on a majority of runs. The original checkout is restored unless that
 * would discard or overwrite something; then it is left as it is for inspection and the error says so.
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
      const before = repeat > 1 ? workTreeFingerprint(ctx) : null;
      for (let i = 0; i < repeat; i++) {
        const result = runTestScript(testScript, ctx);
        const action = classifyBisectExitCode(result.status);
        if (action === 'abort' || action === 'skip') {
          throw new Error(
            `The test gave no verdict at the ${role} endpoint ${sha} (exit ${result.status}): ${result.error || 'test infrastructure unavailable or the test skipped itself'}`
          );
        }
        const changed = before === null ? null : treeChangeSince(before, ctx);
        if (changed) {
          throw new Error(
            `Trial ${i + 1} of ${repeat} at the ${role} endpoint ${sha} changed the working tree (${changed}); later trials would not be independent, so no verdict is given`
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
      assertBisectCheckoutSafe(ctx.root, range, { restoring: true });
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
  if (BISECT_INFRASTRUCTURE_EXIT_CODES.includes(status)) return 'abort';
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

/**
 * What this runner writes into its state directory. Reset and a failed start remove exactly these; anything else a
 * person left there (a note, a saved log) is theirs, so it is never touched and never makes a later start fail.
 */
const GENERATED_STATE_FILES = [
  'bisect-test.sh',
  'bisect-guarded.sh',
  'ci-bisect.mjs',
  'config.json',
  'bisect-log.json',
  'lib/entrypoint.mjs',
  'lib/bisect-safety.mjs',
];

/** What is at `path`, looked at without following a link: 'none', 'file', 'dir' or 'other' (a link, a device, ...). */
function entryKind(path) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other';
  } catch (error) {
    if (error.code === 'ENOENT') return 'none';
    throw error;
  }
}

/**
 * The runner writes and removes its files by name. A link planted at one of those names (or at the state directory
 * itself) would make that a write or a delete somewhere else, so anything but a plain file or directory is refused
 * before a single byte is written.
 */
function assertStateWritable(ctx, files = GENERATED_STATE_FILES) {
  for (const dir of [ctx.stateDir, join(ctx.stateDir, 'lib')]) {
    if (!['none', 'dir'].includes(entryKind(dir))) {
      throw new Error(`${dir} is not a plain directory; refusing to write the runner's files through it`);
    }
  }
  for (const file of files) {
    const path = join(ctx.stateDir, file);
    if (!['none', 'file'].includes(entryKind(path))) {
      throw new Error(`${path} is not a plain file; refusing to write through it`);
    }
  }
}

/** Removes the plain files and empty directories this runner generates and nothing else, never following a link. */
function removeGeneratedState(ctx) {
  // A link at the state directory or at lib/ would turn the removals below into deletions somewhere else: the kind of
  // the last path component alone does not say so, because every component before it is followed.
  if (entryKind(ctx.stateDir) !== 'dir') return;
  const libIsPlain = entryKind(join(ctx.stateDir, 'lib')) === 'dir';
  for (const file of GENERATED_STATE_FILES) {
    if (file.startsWith('lib/') && !libIsPlain) continue;
    const path = join(ctx.stateDir, file);
    if (entryKind(path) === 'file') unlinkSync(path);
  }
  for (const dir of [join(ctx.stateDir, 'lib'), ctx.stateDir]) {
    if (entryKind(dir) !== 'dir') continue;
    try {
      rmdirSync(dir);
    } catch (error) {
      // Not empty: whatever else is there is not ours to remove.
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
    }
  }
}

/** Git is not bisecting, so a recorded session here is left over: say so instead of mixing a new one into it. */
function assertNoRecordedSession(ctx) {
  if (entryKind(ctx.configPath) !== 'none') {
    throw new Error(
      `A previous CI bisect session is still recorded in ${ctx.stateDir} although Git is not bisecting. ` +
        'Run its "reset" to remove the files this runner generated; nothing else in that directory is removed.'
    );
  }
  if (entryKind(ctx.logPath) !== 'none') {
    throw new Error(
      `${ctx.logPath} was left behind by an earlier session whose config is gone, so "reset" cannot clear it. ` +
        'Delete that file if it is no longer needed; nothing else in the directory is touched.'
    );
  }
}

/**
 * The commits being inspected may predate this runner: keep its implementation in the untracked state directory,
 * where a checkout of another commit cannot replace it. The guard Git runs between steps lives here too.
 */
function installRunner(ctx) {
  mkdirSync(join(ctx.stateDir, 'lib'), { recursive: true });
  writeFileSync(join(ctx.stateDir, 'ci-bisect.mjs'), readFileSync(join(__dirname, 'ci-bisect.mjs')));
  for (const file of ['entrypoint.mjs', 'bisect-safety.mjs']) {
    writeFileSync(join(ctx.stateDir, 'lib', file), readFileSync(join(__dirname, 'lib', file)));
  }
}

export function bisectStart(
  { good, bad, testScript, name, autoRun, firstParent = true, verifyEndpoints: verify = false, repeat },
  ctx = DEFAULT_CONTEXT
) {
  if (!good || !bad) throw new Error('--good and --bad commits are required');
  if (!testScript) throw new Error('--test-script is required');
  const runs = normalizeRepeat(repeat);
  assertNoBisectInProgress(ctx);
  // Before any endpoint trial or checkout: a start that will be refused should cost nothing.
  assertNoRecordedSession(ctx);
  assertStateWritable(ctx);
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

  let bisectStarted = false;
  try {
    installRunner(ctx);
    assertBisectCheckoutSafe(ctx.root, { good, bad, originalCommit });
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
    saveConfig(config, ctx);
    appendLog({ action: 'start', good, bad, testScript, config }, ctx);
  } catch (error) {
    if (bisectStarted) {
      try {
        const reset = runCommand('git', ['bisect', 'reset'], { cwd: ctx.root });
        if (reset.status !== 0) {
          console.error(
            `Warning: partial CI bisect reset failed: ${reset.stderr}\nGit is still bisecting; run "git bisect reset" yourself once the cause is fixed.`
          );
        }
      } catch (resetError) {
        console.error(`Warning: partial CI bisect reset failed: ${resetError.message}`);
      }
    }
    // A start that did not finish leaves no session behind: remove what it generated, so a retry starts clean.
    try {
      removeGeneratedState(ctx);
    } catch (cleanupError) {
      console.error(`Warning: could not remove the files a failed start generated: ${cleanupError.message}`);
    }
    throw error;
  }

  console.log(
    `Bisect started. Use node "${join(ctx.stateDir, 'ci-bisect.mjs')}" for run, continue, replay, and reset.`
  );
  console.log(`Current commit: ${getCurrentCommit(ctx)}`);

  // Auto-run first test if configured
  if (config.autoRun) {
    bisectAutoRun(ctx);
  }
}

/** A `git bisect good|bad|skip` that exits 2 because only skipped commits are left has still recorded the answer. */
const bisectStepApplied = (step) => step.status === 0 || !!parseOnlySkippedLeft(`${step.stdout}\n${step.stderr}`);

export function bisectContinue(result, ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No active bisect session. Run "start" first.');

  if (!['good', 'bad', 'skip'].includes(result)) {
    throw new Error('Result must be one of: good, bad, skip');
  }
  assertCleanTree(ctx);
  assertBisectCheckoutSafe(ctx.root, config);

  // The answer belongs to the commit that was tested, which is the one checked out now; the step moves HEAD on.
  const testedCommit = getCurrentCommit(ctx);
  const step = runCommand('git', ['bisect', result], { cwd: ctx.root });
  if (!bisectStepApplied(step)) {
    throw new Error(`git bisect ${result} failed: ${step.stderr || step.stdout}`);
  }
  appendLog({ action: 'continue', result, commit: testedCommit, testedCommit, nextCommit: getCurrentCommit(ctx) }, ctx);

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
    // Git applies the answer to wherever HEAD is now, so a test that moved HEAD would mark the wrong commit.
    const afterTest = getCurrentCommit(ctx);
    if (afterTest !== currentCommit) {
      throw new Error(
        `The test moved HEAD from ${currentCommit} to ${afterTest}; no answer was recorded, because Git would apply it ` +
          'to the wrong commit. Nothing was reset or cleaned up.'
      );
    }
    assertCleanTree(ctx);
    assertBisectCheckoutSafe(ctx.root, config);
    const step = runCommand('git', ['bisect', result], { cwd: ctx.root });
    if (!bisectStepApplied(step)) {
      throw new Error(
        `git bisect ${result} failed at ${currentCommit} (exit ${step.status}): ${step.stderr || step.stdout}. ` +
          'Nothing was reset or cleaned up.'
      );
    }
    appendLog(
      {
        action: 'continue',
        result,
        exitCode: testResult.status,
        commit: currentCommit,
        testedCommit: currentCommit,
        nextCommit: getCurrentCommit(ctx),
      },
      ctx
    );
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

  assertBisectCheckoutSafe(ctx.root, config);
  assertStateWritable(ctx, ['bisect-test.sh', 'bisect-guarded.sh']);
  ensureStateDir(ctx);
  const scriptPath = join(ctx.stateDir, 'bisect-test.sh');
  writeFileSync(scriptPath, buildBisectScript(config.testScript, { repeat: config.repeat || 1 }));
  chmodSync(scriptPath, 0o755);

  // Keep the guard in the state directory, outside what a checkout replaces. Git runs it after the test and
  // before its next automatic checkout, including when the test returns a failure.
  const guardPath = join(ctx.stateDir, 'lib', 'bisect-safety.mjs');
  const guardedPath = join(ctx.stateDir, 'bisect-guarded.sh');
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
  ${BISECT_INFRASTRUCTURE_EXIT_CODES.join('|')}) echo "ci-bisect: infrastructure exit $rc; aborting" >&2; exit ${BISECT_ABORT_MIN_EXIT_CODE} ;;
esac
exit "$rc"
`
  );
  chmodSync(guardedPath, 0o755);
  const result = runCommand('git', ['bisect', 'run', guardedPath], {
    timeout: 3600000,
    cwd: ctx.root,
    maxBuffer: OUTPUT_LIMIT,
  });
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);

  if (result.status !== 0) {
    const reason = /^ci-bisect: .+$/m.exec(result.stderr)?.[0];
    throw new Error(
      `git bisect run stopped without a result (exit ${result.status})${reason ? `: ${reason}` : ''}. ` +
        `The test exiting ${BISECT_ABORT_MIN_EXIT_CODE} or more, an infrastructure exit (${BISECT_INFRASTRUCTURE_EXIT_CODES.join(', ')}), ` +
        'a failed safety check or a trial that changed the working tree aborts the bisect; the lines above say which.'
    );
  }
  // Only Git's own record names the result. `run` also prints the test's output, which could say anything.
  const record = runCommand('git', ['bisect', 'log'], { cwd: ctx.root });
  const firstBadCommit = record.status === 0 ? parseFirstBadCommit(record.stdout) : null;
  if (firstBadCommit) {
    recordCompletion(config, firstBadCommit, ctx, 'auto-complete');
    return;
  }
  throw new Error('git bisect run finished without reporting a first bad commit');
}

export function bisectReset(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No recorded bisect session; refusing to reset an unknown checkout');
  if (!isBisectInProgress(ctx)) {
    // Git ended the bisect without this runner (a plain `git bisect reset`): the checkout needs nothing, only the
    // recorded session is left to clear, whatever the original branch has done since.
    removeGeneratedState(ctx);
    console.log('Git was not bisecting; generated state files removed.');
    return;
  }
  assertBisectCheckoutSafe(ctx.root, config, { restoring: true });
  if (
    config.originalBranch !== 'detached' &&
    resolveCommit(`refs/heads/${config.originalBranch}`, ctx.root) !== config.originalCommit
  ) {
    throw new Error('Original branch moved; refusing to reset the checkout');
  }
  const reset = runCommand('git', ['bisect', 'reset'], { cwd: ctx.root });
  if (reset.status !== 0) throw new Error(`git bisect reset failed: ${reset.stderr}`);
  removeGeneratedState(ctx);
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
    resolveCommit(`refs/heads/${config.originalBranch}`, ctx.root) !== config.originalCommit
  ) {
    throw new Error('Original branch moved; refusing to replay the checkout');
  }

  const log = loadLog(ctx);
  // An answer replayed at another commit marks the wrong commit. Refuse a log that cannot say which commit each answer
  // was for (written by an older runner, which recorded the commit after the step) before anything is changed.
  const answers = log.filter((entry) => entry.action === 'continue' && entry.result);
  const untied = answers.findIndex((entry) => !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(String(entry.testedCommit ?? '')));
  if (untied !== -1) {
    throw new Error(
      `Log answer ${untied + 1} (${answers[untied].result}) does not record the commit it was tested at, so it cannot be ` +
        'replayed safely; nothing was changed. Reset and start the bisect again.'
    );
  }
  const step = (args) => {
    assertBisectCheckoutSafe(ctx.root, config);
    const result = runCommand('git', ['bisect', ...args], { cwd: ctx.root });
    if (!bisectStepApplied(result)) {
      throw new Error(`git bisect ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
    }
  };
  step(['reset']);
  // A session started with --first-parent must replay over the same commit sequence, or its answers hit other commits.
  step(['start', ...(config.firstParent ? ['--first-parent'] : [])]);
  step(['bad', config.bad]);
  step(['good', config.good]);

  answers.forEach((entry, index) => {
    const offered = getCurrentCommit(ctx);
    if (offered !== entry.testedCommit) {
      throw new Error(
        `Replay diverged at log answer ${index + 1}: it was "${entry.result}" for ${entry.testedCommit}, but git offered ` +
          `${offered}. The replay stopped there: Git's bisect holds the answers replayed so far, and the recorded log is unchanged.`
      );
    }
    step([entry.result]);
  });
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
  reset     Reset bisect and remove the files this runner generated (anything else in .ci-bisect-state stays)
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
  --repeat <1-9>        Run the test this many times per commit; mixed results are skipped as flaky (default 1).
                        A trial that moves HEAD, adds or removes untracked paths or changes tracked ones, or exits
                        124/126/127, gives no verdict and aborts. Edits to a file that was already untracked or
                        ignored are not seen.

A sparse checkout, core.ignorestat, or an index entry marked assume-unchanged or skip-worktree is refused: git status
cannot see changes there. No flag or setting is ever changed for you; bisect in a separate full, clean clone.
"reset" still restores a checkout that turned sparse mid-session. Flags inside submodules are not checked.

Test script exit codes: 0 = good, 125 = skip this commit, 124 (timeout), 126 and 127 (could not run), a signal or
128 or more = no verdict, the bisect aborts, anything else = bad. A range of more than 2000 commits is refused.

Examples:
  # Manual bisect (after start, use the copy it wrote: the checked-out commits may lack this file)
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e"
  # Run tests manually, then:
  node .ci-bisect-state/ci-bisect.mjs continue --good
  node .ci-bisect-state/ci-bisect.mjs continue --bad
  
  # Automated bisect through git bisect run
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e"
  node .ci-bisect-state/ci-bisect.mjs run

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
