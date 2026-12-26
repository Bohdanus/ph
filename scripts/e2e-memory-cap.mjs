#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  E2E_MEMORY_LIMIT,
  classifyLinuxRun,
  memoryEventsDelta,
  readMemoryEvents,
  readMemoryPeak,
  receiptIdentity,
  verifyE2eMemoryCap,
} from './lib/e2e-memory-cap.mjs';
import { superviseWindowsMemory } from './e2e-run/windows-memory-cap.mjs';

const self = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => {
  writeFileSync(path + '.tmp', JSON.stringify(value) + '\n', { mode: 0o600 });
  renameSync(path + '.tmp', path);
};
const signalCode = (signal) => 128 + (constants.signals[signal] || 1);

// The temporary name is unique and created exclusively, so whatever is removed here was created here.
function writeReceipt(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* The write failure is the one to report. */
    }
    throw error;
  }
}

// Refuses a destination before any workload starts. It also removes a receipt left by an earlier attempt, which
// must never stand in for this one.
function prepareReceipt(path) {
  try {
    rmSync(path, { force: true });
    writeReceipt(path, {});
    rmSync(path);
  } catch (error) {
    throw new Error('Receipt path is not writable, no command was started: ' + error.message);
  }
}

// A cleanup failure is reported, and never replaces the outcome of the run.
function retire(directory) {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    console.error('E2E memory cap: could not remove ' + directory + ': ' + error.message);
  }
}

// Linux process start time distinguishes a reused PID from the original supervisor.
function processIdentity(pid) {
  const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return fields[0] === 'Z' ? null : fields[19];
}

function supervisorAlive(request) {
  try {
    return processIdentity(request.supervisorPid) === request.supervisorStart;
  } catch {
    return false;
  }
}

function otherProcesses(cgroup) {
  return readFileSync(join(cgroup, 'cgroup.procs'), 'utf8')
    .trim()
    .split(/\s+/)
    .filter((pid) => pid && Number(pid) !== process.pid);
}

async function worker(dir) {
  const name = basename(dir);
  if (
    !/^e2e-memory-cap-[A-Za-z0-9]{6}$/.test(name) ||
    realpathSync(dir) !== join(realpathSync(tmpdir()), name) ||
    realpathSync(dirname(dir)) !== realpathSync(tmpdir())
  )
    throw new Error('Invalid memory supervisor directory');
  const request = readJson(join(dir, 'request.json'));
  const cap = verifyE2eMemoryCap({ limitBytes: request.limitBytes });
  // A killed supervisor cannot run its signal handler. Exit the service when its
  // original supervisor disappears, letting systemd stop the entire cgroup.
  const abandon = () => {
    for (const file of [
      'request.json',
      'ready.json',
      'done.json',
      'ack',
      'request.json.tmp',
      'ready.json.tmp',
      'done.json.tmp',
    ])
      rmSync(join(dir, file), { force: true });
    try {
      rmdirSync(dir);
    } catch {
      /* Leave unexpected files untouched. */
    }
    process.exit(1);
  };
  if (!supervisorAlive(request)) abandon();
  const watchdog = setInterval(() => {
    if (!supervisorAlive(request)) abandon();
  }, 250);
  watchdog.unref();
  const events = readMemoryEvents(cap.cgroup);
  writeJson(join(dir, 'ready.json'), { ...cap, events });
  const child = spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdio: 'inherit',
  });
  const outcome = await new Promise((done) => {
    child.once('error', () => done({ exitCode: 1, childSignal: null }));
    child.once('exit', (code, signal) =>
      done({ exitCode: signal ? signalCode(signal) : (code ?? 1), childSignal: signal })
    );
  });
  // A command may exit while its browser or server descendants are still alive.
  // Allow a short shutdown grace, then refuse qualification if the group is not quiet.
  let lingering = otherProcesses(cap.cgroup).length > 0;
  for (let i = 0; lingering && i < 40; i++) {
    await sleep(50);
    lingering = otherProcesses(cap.cgroup).length > 0;
  }
  writeJson(join(dir, 'done.json'), {
    ...outcome,
    childExitCode: outcome.exitCode,
    lingering,
    exitCode: lingering ? 1 : outcome.exitCode,
  });
  // Keep the cgroup alive until the outside supervisor has captured its counters.
  for (let i = 0; i < 600 && !existsSync(join(dir, 'ack')); i++) await sleep(50);
  process.exitCode = outcome.exitCode;
}

function readProvenance() {
  try {
    return readJson('e2e-provenance.json');
  } catch {
    return undefined;
  }
}

function allowedEnv() {
  const exact = new Set([
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'CI',
    'LANG',
    'TMPDIR',
    'DISPLAY',
    'CODEX_THREAD_ID',
    'XDG_CACHE_HOME',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
  ]);
  const prefixes = /^(NODE_|npm_|NPM_|PLAYWRIGHT_|PW_|VITEST_|DEBUG$|E2E_|PH_|VITE_|GITHUB_|RUNNER_|LC_)/;
  const sensitive = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|API_KEY|ACCESS_KEY)/i;
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => (exact.has(key) || prefixes.test(key)) && !sensitive.test(key))
  );
}

async function supervise(argv) {
  let limitBytes = E2E_MEMORY_LIMIT;
  let receiptPath;
  while (argv.length && argv[0] !== '--') {
    const option = argv.shift();
    const value = argv.shift();
    if (option === '--limit-bytes') limitBytes = Number(value);
    else if (option === '--receipt' && value) {
      receiptPath = resolve(value);
      prepareReceipt(receiptPath);
    } else throw new Error('Usage: e2e-memory-cap.mjs [--limit-bytes N] [--receipt PATH] -- command [args]');
  }
  if (
    argv.shift() !== '--' ||
    !argv.length ||
    !Number.isSafeInteger(limitBytes) ||
    limitBytes < 1 ||
    limitBytes > E2E_MEMORY_LIMIT
  )
    throw new Error('A command and a valid limit no larger than 8 GiB are required');
  const linux = process.platform === 'linux';
  const receipt = {
    version: 2,
    platform: process.platform,
    backend: linux ? 'linux-cgroup-v2' : 'not-applicable',
    metric: linux ? 'cgroup-memory-bytes' : null,
    swapPolicy: linux ? 'swap-disabled' : null,
    enforcement: process.platform === 'darwin' ? 'not-applicable' : 'unavailable',
    ...receiptIdentity({ env: process.env, command: argv.slice(), provenance: readProvenance() }),
    classification: 'unsupported',
    complete: false,
    causes: process.platform === 'darwin' ? [] : ['evidence-incomplete'],
    childExitCode: null,
    childSignal: null,
    limitBytes,
    memoryMaxBytes: null,
    swapMaxBytes: null,
    peakBytes: null,
    eventsDelta: null,
    exitCode: 1,
  };
  // Publishing never throws, so it cannot hide the run's own error or skip cleanup. Returns the exit status: a run
  // without its receipt is never a success, and a run that had already failed keeps its own status.
  const publish = () => {
    console.error('E2E_MEMORY_CAP_RECEIPT ' + JSON.stringify(receipt));
    try {
      if (receiptPath) writeReceipt(receiptPath, receipt);
    } catch (error) {
      console.error(
        `E2E memory cap: the run ended as ${receipt.classification} (exit ${receipt.exitCode}), ` +
          `but its receipt could not be written: ${error.message}`
      );
      return receipt.exitCode || 1;
    }
    return receipt.exitCode;
  };
  if (process.platform === 'win32') {
    Object.assign(receipt, await superviseWindowsMemory(argv, limitBytes), { version: 2 });
    return publish();
  }
  if (process.platform !== 'linux') {
    receipt.classification = 'not-applicable';
    const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', env: process.env });
    const forward = (signal) => {
      child.kill(signal);
    };
    const onInt = () => forward('SIGINT');
    const onTerm = () => forward('SIGTERM');
    const onHup = () => forward('SIGHUP');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    receipt.exitCode = await new Promise((done) => {
      child.once('error', () => done(1));
      child.once('exit', (code, signal) => {
        receipt.childExitCode = code;
        receipt.childSignal = signal;
        done(signal ? signalCode(signal) : (code ?? 1));
      });
    });
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
    return publish();
  }
  const dir = mkdtempSync(join(tmpdir(), 'e2e-memory-cap-'));
  const unit = 'ph-e2e-cap-' + randomUUID() + '.service';
  let cancelled = 0;
  let service;
  let status;
  const stop = () => spawnSync('systemctl', ['--user', 'stop', unit], { timeout: 15000, stdio: 'ignore' });
  const onSignal = (signal) => {
    cancelled = signalCode(signal);
    stop();
    service?.kill('SIGTERM');
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  const onHup = () => onSignal('SIGHUP');
  process.on('SIGTERM', onTerm);
  process.on('SIGHUP', onHup);
  try {
    writeJson(join(dir, 'request.json'), {
      limitBytes,
      command: argv[0],
      args: argv.slice(1),
      cwd: process.cwd(),
      env: allowedEnv(),
      supervisorPid: process.pid,
      supervisorStart: processIdentity(process.pid),
    });
    service = spawn(
      'systemd-run',
      [
        '--user',
        '--quiet',
        '--wait',
        '--pipe',
        '--unit=' + unit,
        '--setenv=TMPDIR=' + tmpdir(),
        '--property=MemoryMax=' + limitBytes,
        '--property=MemorySwapMax=0',
        '--property=KillMode=control-group',
        '--property=OOMPolicy=continue',
        process.execPath,
        self,
        '--worker',
        dir,
      ],
      { stdio: 'inherit' }
    );
    let ended = false;
    let serviceExit = 1;
    service.once('error', () => {
      ended = true;
    });
    service.once('exit', (code) => {
      ended = true;
      serviceExit = code ?? 1;
    });
    let ready;
    let done;
    let peak = 0;
    let latestEvents;
    while (!ended && !cancelled) {
      if (!ready && existsSync(join(dir, 'ready.json'))) {
        ready = readJson(join(dir, 'ready.json'));
        receipt.memoryMaxBytes = ready.memoryMaxBytes;
        receipt.swapMaxBytes = ready.swapMaxBytes;
        receipt.enforcement = 'verified';
      }
      if (ready) {
        try {
          peak = Math.max(peak, readMemoryPeak(ready.cgroup));
          latestEvents = readMemoryEvents(ready.cgroup);
        } catch {
          /* The manager may remove a failed unit before the next poll. */
        }
        if (existsSync(join(dir, 'done.json'))) {
          done = readJson(join(dir, 'done.json'));
          // Capture final counters while the worker is still holding the service alive.
          try {
            peak = Math.max(peak, readMemoryPeak(ready.cgroup));
            latestEvents = readMemoryEvents(ready.cgroup);
          } catch {
            latestEvents = undefined;
          }
          writeFileSync(join(dir, 'ack'), '', { mode: 0o600 });
          break;
        }
      }
      await sleep(25);
    }
    if (!ended)
      await new Promise((doneWait) => {
        service.once('exit', doneWait);
        service.once('error', doneWait);
      });
    receipt.peakBytes = peak > 0 ? peak : null;
    receipt.eventsDelta = memoryEventsDelta(ready?.events, latestEvents);
    receipt.childExitCode = done?.childExitCode ?? null;
    receipt.childSignal = done?.childSignal ?? null;
    Object.assign(
      receipt,
      classifyLinuxRun({ cancelled, delta: receipt.eventsDelta, peakBytes: receipt.peakBytes, done, serviceExit })
    );
  } finally {
    stop();
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
    status = publish();
    retire(dir);
  }
  return status;
}

if (process.argv[2] === '--worker') {
  await worker(process.argv[3]);
} else {
  try {
    process.exitCode = await supervise(process.argv.slice(2));
  } catch (error) {
    console.error('E2E memory cap: ' + error.message);
    process.exitCode = 1;
  }
}
