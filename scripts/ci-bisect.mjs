#!/usr/bin/env node
/**
 * CI Issue Detection - Git Bisect Automation
 *
 * This script automates the process of finding the first commit that introduced
 * a CI failure when multiple commits are pushed together.
 *
 * Usage:
 *   node scripts/ci-bisect.mjs start --good <commit> --bad <commit> --test-script <script>
 *   node scripts/ci-bisect.mjs continue --good|--bad|--skip
 *   node scripts/ci-bisect.mjs reset
 *   node scripts/ci-bisect.mjs log
 *   node scripts/ci-bisect.mjs status
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from './lib/entrypoint.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * Exit codes `git bisect run` gives special meaning: 125 skips the commit, and 128 or more
 * aborts the whole bisect. Any other non-zero code below 128 marks the commit bad, so a test
 * script that dies on "command not found" (127) condemns the commit it was running on.
 */
export const BISECT_SKIP_EXIT_CODE = 125;
export const BISECT_ABORT_MIN_EXIT_CODE = 128;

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
    status: result.status ?? 1,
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

/**
 * The wrapper `git bisect run` executes around a test script. It adds `set -e` and nothing
 * else: the test script's own exit status reaches git unchanged, so 0 is good, 125 skips the
 * commit, 128 or more aborts the bisect, and any other code marks the commit bad.
 */
export function buildBisectScript(testScript) {
  return `#!/bin/bash\nset -e\n${testScript}\n`;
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
    const result = runCommand('bash', ['-c', testScript], { timeout: 600000, cwd: ctx.root });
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

/** Map a test exit code to the action Git's bisect protocol expects. */
export function classifyBisectExitCode(status) {
  if (!Number.isInteger(status) || status < 0) return 'abort';
  if (status === 0) return 'good';
  if (status === BISECT_SKIP_EXIT_CODE) return 'skip';
  if (status >= BISECT_ABORT_MIN_EXIT_CODE) return 'abort';
  return 'bad';
}

function recordCompletion(config, firstBadCommit, ctx, action) {
  console.log(`\n=== BISECT COMPLETE ===`);
  console.log(`First bad commit: ${firstBadCommit}`);
  appendLog({ action, firstBadCommit }, ctx);
  config.firstBadCommit = firstBadCommit;
  config.completedAt = new Date().toISOString();
  saveConfig(config, ctx);
}

export function bisectStart({ good, bad, testScript, name, autoRun }, ctx = DEFAULT_CONTEXT) {
  if (!good || !bad) throw new Error('--good and --bad commits are required');
  if (!testScript) throw new Error('--test-script is required');
  assertNoBisectInProgress(ctx);
  assertBisectRange(good, bad, { cwd: ctx.root });

  console.log(`Starting CI bisect:`);
  console.log(`  Good commit: ${good}`);
  console.log(`  Bad commit: ${bad}`);
  console.log(`  Test script: ${testScript}`);

  const originalCommit = getCurrentCommit(ctx);
  const originalBranch = getCurrentBranch(ctx);

  let bisectStarted = false;
  try {
    const start = runCommand('git', ['bisect', 'start'], { cwd: ctx.root });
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
  };
  saveConfig(config, ctx);
  appendLog({ action: 'start', good, bad, testScript, config }, ctx);

  console.log('Bisect started. Run the test script and then use "continue --good|--bad|--skip"');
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

  const step = runCommand('git', ['bisect', result], { cwd: ctx.root });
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

  while (iteration < maxIterations) {
    iteration++;
    const currentCommit = getCurrentCommit(ctx);
    console.log(`\n[Auto-run ${iteration}] Testing commit ${currentCommit}`);

    const testResult = runTestScript(config.testScript, ctx);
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
    const step = runCommand('git', ['bisect', result], { cwd: ctx.root });
    appendLog({ action: 'continue', result, exitCode: testResult.status, commit: currentCommit }, ctx);

    const statusResult = runCommand('git', ['bisect', 'log'], { cwd: ctx.root });
    const firstBadCommit = parseFirstBadCommit(`${step.stdout}\n${statusResult.stdout}`);
    if (firstBadCommit) {
      recordCompletion(config, firstBadCommit, ctx, 'complete');
      console.log(`Commit details:`);
      console.log(runCommand('git', ['show', '--stat', firstBadCommit], { cwd: ctx.root }).stdout);
      return;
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
  writeFileSync(scriptPath, buildBisectScript(config.testScript));
  chmodSync(scriptPath, 0o755);

  const result = runCommand('git', ['bisect', 'run', scriptPath], { timeout: 3600000, cwd: ctx.root });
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
  runCommand('git', ['bisect', 'reset'], { cwd: ctx.root });
  rmSync(ctx.stateDir, { recursive: true, force: true });
  console.log('Bisect reset and state cleaned up.');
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

function bisectReplay(ctx = DEFAULT_CONTEXT) {
  const config = loadConfig(ctx);
  if (!config) throw new Error('No active bisect session.');

  const log = loadLog(ctx);
  runCommand('git', ['bisect', 'reset'], { cwd: ctx.root });
  runCommand('git', ['bisect', 'start'], { cwd: ctx.root });
  runCommand('git', ['bisect', 'bad', config.bad], { cwd: ctx.root });
  runCommand('git', ['bisect', 'good', config.good], { cwd: ctx.root });

  for (const entry of log) {
    if (entry.action === 'continue' && entry.result) {
      runCommand('git', ['bisect', entry.result], { cwd: ctx.root });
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
