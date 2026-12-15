import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const supervisor = join(dirname(fileURLToPath(import.meta.url)), '..', 'supervise-test.mjs');
export const MAX_TEST_MS = 4 * 60 * 60 * 1000;

// A zombie may keep a process group visible until its parent reaps it. It cannot run or consume CPU.
export function groupHasLiveMembers(pgid) {
  const result = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout: 5000 });
  if (result.error || result.status !== 0) throw new Error('Cannot inspect process group');
  return result.stdout.split('\n').some((line) => {
    const match = line.trim().match(/^(\d+)\s+(\S+)/);
    return match && Number(match[1]) === pgid && !match[2].startsWith('Z');
  });
}

export function validateTestCommand(argv, timeoutMs) {
  if (!Array.isArray(argv) || !argv.length || argv.some((arg) => typeof arg !== 'string' || !arg))
    throw new TypeError('Expected a nonempty command and argument array');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TEST_MS)
    throw new RangeError(`timeoutMs must be an integer from 1 to ${MAX_TEST_MS}`);
  if (process.platform === 'win32') throw new Error('Process group supervision requires POSIX; use WSL on Windows');
}

// Run in a separate process so the deadline still works if the test blocks its own event loop.
export function superviseTestSync(
  argv,
  { cwd, env = process.env, input, timeoutMs = 120_000, runSync = spawnSync } = {}
) {
  validateTestCommand(argv, timeoutMs);
  const result = runSync(process.execPath, [supervisor, '--receipt', String(timeoutMs), '--', ...argv], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  let receipt;
  try {
    receipt = JSON.parse(result.output[3]);
  } catch {
    throw new Error(
      `Test supervisor failed to return a receipt: ${result.error?.message ?? result.stderr ?? result.status}`
    );
  }
  return {
    ...receipt,
    status: receipt.timedOut || receipt.cancelled || !receipt.drained || receipt.spawnError ? null : receipt.exitCode,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ?? (receipt.spawnError ? new Error(receipt.spawnError) : undefined),
  };
}

// The command owns a new process group. Only the group created by this invocation is signalled.
export function superviseTest(argv, timeoutMs) {
  validateTestCommand(argv, timeoutMs);
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: ['inherit', 'pipe', 'pipe'], shell: false });
  // Bound captured output even when a test prints indefinitely.
  let outputTruncated = false;
  for (const [source, target] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    let remaining = 1024 * 1024;
    source.on('data', (chunk) => {
      if (chunk.length > remaining) outputTruncated = true;
      if (remaining > 0) target.write(chunk.subarray(0, remaining));
      remaining = Math.max(0, remaining - chunk.length);
    });
  }
  const pgid = child.pid;
  let reason = null;
  let exitCode = null;
  let exitSignal = null;
  let stopping = false;
  let spawnError = null;
  const send = (signal) => {
    if (!pgid) return false;
    try {
      process.kill(-pgid, signal);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM' && !groupHasLiveMembers(pgid)) return false;
      throw error;
    }
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    let timer;
    const stop = async (why) => {
      if (stopping) return;
      stopping = true;
      reason = why;
      clearTimeout(timer);
      let drained = false;
      let cleanupError = null;
      try {
        // The group was created by this invocation. Send TERM before inspecting ps,
        // so an unavailable process listing cannot prevent the first cleanup attempt.
        if (pgid && send('SIGTERM')) {
          const graceEnd = Date.now() + 1000;
          while (Date.now() < graceEnd && groupHasLiveMembers(pgid)) await sleep(50);
          if (groupHasLiveMembers(pgid)) send('SIGKILL');
          const deadline = Date.now() + 2000;
          while (Date.now() < deadline && groupHasLiveMembers(pgid)) await sleep(50);
        }
        drained = !pgid || !groupHasLiveMembers(pgid);
      } catch (error) {
        cleanupError = error.message;
        try {
          send('SIGKILL');
        } catch {
          // The receipt remains undrained if signalling is unavailable.
        }
      }
      // Allow buffered output to drain, even if an escaped descendant keeps a pipe open.
      const closeDeadline = Date.now() + 200;
      while (Date.now() < closeDeadline && (!child.stdout.destroyed || !child.stderr.destroyed)) await sleep(10);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      resolve({
        exitCode,
        signal: exitSignal,
        timedOut: reason === 'timeout',
        cancelled: reason === 'cancelled',
        drained,
        spawnError,
        cleanupError,
        outputTruncated,
      });
    };
    const onTerm = () => void stop('cancelled');
    const onInt = () => void stop('cancelled');
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    timer = setTimeout(() => void stop('timeout'), timeoutMs);
    child.once('error', (error) => {
      spawnError = error.message;
      void stop('spawn-error');
    });
    child.once('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      void stop('exit');
    });
  });
}
