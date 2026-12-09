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

import { spawnSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const BISECT_STATE_DIR = join(REPO_ROOT, '.ci-bisect-state');
const BISECT_LOG = join(BISECT_STATE_DIR, 'bisect-log.json');
const BISECT_CONFIG = join(BISECT_STATE_DIR, 'config.json');

function runCommand(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: options.timeout || 300000,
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

function runCommandAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...options.env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => reject(new Error(`${cmd} ${args.join(' ')} failed: ${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${cmd} ${args.join(' ')} exited with ${code}: ${stderr || stdout}`));
      } else {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    });
  });
}

function ensureStateDir() {
  if (!existsSync(BISECT_STATE_DIR)) {
    mkdirSync(BISECT_STATE_DIR, { recursive: true });
  }
}

function loadConfig() {
  if (!existsSync(BISECT_CONFIG)) return null;
  return JSON.parse(readFileSync(BISECT_CONFIG, 'utf8'));
}

function saveConfig(config) {
  ensureStateDir();
  writeFileSync(BISECT_CONFIG, JSON.stringify(config, null, 2));
}

function loadLog() {
  if (!existsSync(BISECT_LOG)) return [];
  return JSON.parse(readFileSync(BISECT_LOG, 'utf8'));
}

function appendLog(entry) {
  ensureStateDir();
  const log = loadLog();
  log.push({ ...entry, timestamp: new Date().toISOString() });
  writeFileSync(BISECT_LOG, JSON.stringify(log, null, 2));
}

function getCurrentCommit() {
  const result = runCommand('git', ['rev-parse', 'HEAD']);
  if (result.status !== 0) throw new Error('Not a git repository');
  return result.stdout;
}

function getCurrentBranch() {
  const result = runCommand('git', ['symbolic-ref', '--short', 'HEAD']);
  return result.stdout || 'detached';
}

function validateCommit(commit) {
  const result = runCommand('git', ['cat-file', '-t', commit]);
  return result.status === 0 && result.stdout === 'commit';
}

function runTestScript(testScript) {
  console.log(`Running test script: ${testScript}`);
  const startTime = Date.now();
  try {
    const result = runCommand('bash', ['-c', testScript], { timeout: 600000 });
    const duration = Date.now() - startTime;
    return { success: result.status === 0, output: result.stdout, error: result.stderr, duration };
  } catch (error) {
    const duration = Date.now() - startTime;
    return { success: false, output: '', error: error.message, duration };
  }
}

function bisectStart({ good, bad, testScript, name, autoRun }) {
  if (!good || !bad) throw new Error('--good and --bad commits are required');
  if (!testScript) throw new Error('--test-script is required');
  if (!validateCommit(good)) throw new Error(`Invalid good commit: ${good}`);
  if (!validateCommit(bad)) throw new Error(`Invalid bad commit: ${bad}`);

  console.log(`Starting CI bisect:`);
  console.log(`  Good commit: ${good}`);
  console.log(`  Bad commit: ${bad}`);
  console.log(`  Test script: ${testScript}`);

  runCommand('git', ['bisect', 'start']);
  runCommand('git', ['bisect', 'bad', bad]);
  runCommand('git', ['bisect', 'good', good]);

  const config = {
    good,
    bad,
    testScript,
    name: name || `ci-bisect-${Date.now()}`,
    startedAt: new Date().toISOString(),
    originalCommit: getCurrentCommit(),
    originalBranch: getCurrentBranch(),
    autoRun: !!autoRun,
  };
  saveConfig(config);
  appendLog({ action: 'start', good, bad, testScript, config });

  console.log('Bisect started. Run the test script and then use "continue --good|--bad|--skip"');
  console.log(`Current commit: ${getCurrentCommit()}`);

  // Auto-run first test if configured
  if (config.autoRun) {
    bisectAutoRun();
  }
}

function bisectContinue(result) {
  const config = loadConfig();
  if (!config) throw new Error('No active bisect session. Run "start" first.');

  if (!['good', 'bad', 'skip'].includes(result)) {
    throw new Error('Result must be one of: good, bad, skip');
  }

  runCommand('git', ['bisect', result]);
  appendLog({ action: 'continue', result, commit: getCurrentCommit() });

  const statusResult = runCommand('git', ['bisect', 'log']);
  if (statusResult.stdout.includes('first bad commit')) {
    const firstBadMatch = statusResult.stdout.match(/first bad commit:\s*\[?([a-f0-9]{40})\]?/i);
    if (firstBadMatch) {
      const firstBadCommit = firstBadMatch[1];
      console.log(`\n=== BISECT COMPLETE ===`);
      console.log(`First bad commit: ${firstBadCommit}`);
      console.log(`Commit details:`);
      const showResult = runCommand('git', ['show', '--stat', firstBadCommit]);
      console.log(showResult.stdout);

      appendLog({ action: 'complete', firstBadCommit });
      config.firstBadCommit = firstBadCommit;
      config.completedAt = new Date().toISOString();
      saveConfig(config);
      return;
    }
  }

  const currentCommit = getCurrentCommit();
  console.log(`\nBisect step: testing commit ${currentCommit}`);
  console.log(`Run your test script, then use "continue --good|--bad|--skip"`);
}

function bisectAutoRun() {
  const config = loadConfig();
  if (!config) throw new Error('No active bisect session. Run "start" first.');
  if (!config.autoRun) throw new Error('Auto-run not enabled for this session.');

  let iteration = 0;
  const maxIterations = 100;

  while (iteration < maxIterations) {
    iteration++;
    const currentCommit = getCurrentCommit();
    console.log(`\n[Auto-run ${iteration}] Testing commit ${currentCommit}`);

    const testResult = runTestScript(config.testScript);
    console.log(`Auto-run test result: ${testResult.success ? 'PASS' : 'FAIL'}`);
    console.log(`Duration: ${testResult.duration}ms`);
    if (!testResult.success) {
      console.log(`Error: ${testResult.error}`);
    }

    const result = testResult.success ? 'good' : 'bad';
    runCommand('git', ['bisect', result]);
    appendLog({ action: 'continue', result, commit: currentCommit });

    const statusResult = runCommand('git', ['bisect', 'log']);
    if (statusResult.stdout.includes('first bad commit')) {
      const firstBadMatch = statusResult.stdout.match(/first bad commit:\s*\[?([a-f0-9]{40})\]?/i);
      if (firstBadMatch) {
        const firstBadCommit = firstBadMatch[1];
        console.log(`\n=== BISECT COMPLETE ===`);
        console.log(`First bad commit: ${firstBadCommit}`);
        console.log(`Commit details:`);
        const showResult = runCommand('git', ['show', '--stat', firstBadCommit]);
        console.log(showResult.stdout);

        appendLog({ action: 'complete', firstBadCommit });
        config.firstBadCommit = firstBadCommit;
        config.completedAt = new Date().toISOString();
        saveConfig(config);
        return;
      }
    }

    if (statusResult.stdout.includes('bisect: no commits left to test')) {
      console.log(`\n=== BISECT COMPLETE ===`);
      console.log(`No bad commit found - all tested commits passed`);
      appendLog({ action: 'complete', firstBadCommit: null, note: 'all commits passed' });
      config.completedAt = new Date().toISOString();
      saveConfig(config);
      return;
    }
  }

  throw new Error(`Auto-run exceeded maximum iterations (${maxIterations})`);
}

function bisectRun() {
  const config = loadConfig();
  if (!config) throw new Error('No active bisect session. Run "start" first.');

  console.log(`Running automated bisect with test script: ${config.testScript}`);

  const script = `#!/bin/bash\nset -e\n${config.testScript}`;
  const scriptPath = join(BISECT_STATE_DIR, 'bisect-test.sh');
  writeFileSync(scriptPath, script);
  runCommand('chmod', ['+x', scriptPath]);

  const result = runCommand('git', ['bisect', 'run', scriptPath], { timeout: 3600000 });
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);

  if (result.stdout.includes('first bad commit')) {
    const firstBadMatch = result.stdout.match(/first bad commit:\s*\[?([a-f0-9]{40})\]?/i);
    if (firstBadMatch) {
      const firstBadCommit = firstBadMatch[1];
      console.log(`\n=== BISECT COMPLETE ===`);
      console.log(`First bad commit: ${firstBadCommit}`);
      config.firstBadCommit = firstBadCommit;
      config.completedAt = new Date().toISOString();
      saveConfig(config);
      appendLog({ action: 'auto-complete', firstBadCommit });
    }
  }
}

function bisectReset() {
  runCommand('git', ['bisect', 'reset']);
  if (existsSync(BISECT_STATE_DIR)) {
    runCommand('rm', ['-rf', BISECT_STATE_DIR]);
  }
  console.log('Bisect reset and state cleaned up.');
}

function bisectStatus() {
  const config = loadConfig();
  if (!config) {
    console.log('No active bisect session.');
    return;
  }
  console.log(`Session: ${config.name}`);
  console.log(`Started: ${config.startedAt}`);
  console.log(`Good commit: ${config.good}`);
  console.log(`Bad commit: ${config.bad}`);
  console.log(`Test script: ${config.testScript}`);
  console.log(`Current commit: ${getCurrentCommit()}`);
  console.log(`Current branch: ${getCurrentBranch()}`);

  const log = loadLog();
  console.log(`\nLog entries: ${log.length}`);
  for (const entry of log.slice(-10)) {
    console.log(`  ${entry.timestamp} - ${entry.action}: ${entry.result || ''} ${entry.commit || ''}`);
  }
}

function bisectLog() {
  const log = loadLog();
  console.log(JSON.stringify(log, null, 2));
}

function bisectReplay() {
  const config = loadConfig();
  if (!config) throw new Error('No active bisect session.');

  const log = loadLog();
  runCommand('git', ['bisect', 'reset']);
  runCommand('git', ['bisect', 'start']);
  runCommand('git', ['bisect', 'bad', config.bad]);
  runCommand('git', ['bisect', 'good', config.good]);

  for (const entry of log) {
    if (entry.action === 'continue' && entry.result) {
      runCommand('git', ['bisect', entry.result]);
    }
  }
  console.log(`Replayed to commit: ${getCurrentCommit()}`);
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
  --auto-run            Automatically run test script at each step

Examples:
  # Manual bisect
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e"
  # Run tests manually, then:
  node scripts/ci-bisect.mjs continue --good
  node scripts/ci-bisect.mjs continue --bad
  
  # Automated bisect
  node scripts/ci-bisect.mjs start --good abc123 --bad def456 --test-script "npm run test:e2e" --auto-run
  node scripts/ci-bisect.mjs run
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

main();
