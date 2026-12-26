import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const E2E_MEMORY_LIMIT = 8589934592;
const ROOT = '/sys/fs/cgroup';

function read(path) {
  return readFileSync(path, 'utf8').trim();
}
function limit(value) {
  if (value === 'max') return Infinity;
  if (!/^\d+$/.test(value)) throw new Error('Invalid cgroup limit');
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error('Invalid cgroup limit');
  return n;
}
const REQUIRED_EVENTS = ['max', 'oom', 'oom_kill'];

export function parseMemoryEvents(text) {
  const events = {};
  for (const line of text.trim().split('\n')) {
    const match = /^([a-z_]+) (\d+)$/.exec(line);
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('Invalid cgroup memory.events');
    events[match[1]] = Number(match[2]);
  }
  if (REQUIRED_EVENTS.some((key) => !Object.hasOwn(events, key))) throw new Error('Incomplete cgroup memory.events');
  return events;
}
export function readMemoryEvents(path) {
  return parseMemoryEvents(read(join(path, 'memory.events')));
}
// A counter that is absent or went backwards is unknown, which is not zero.
export function memoryEventsDelta(before, after) {
  if (!before || !after || REQUIRED_EVENTS.some((key) => !(key in before) || !(key in after))) return null;
  const delta = Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - (before[key] ?? 0)]));
  return Object.values(delta).every((value) => Number.isSafeInteger(value) && value >= 0) ? delta : null;
}
export function classifyLinuxRun({ cancelled, delta, peakBytes, done, serviceExit }) {
  const oom = delta?.oom_kill > 0 || delta?.oom > 0;
  const complete = Boolean(delta && peakBytes > 0 && done);
  const exitCode = cancelled || (oom || !complete ? 1 : done.exitCode || serviceExit || 0);
  const classification = cancelled
    ? 'cancelled'
    : oom
      ? 'oom'
      : !complete
        ? 'unsupported'
        : done.lingering
          ? 'lingering-descendants'
          : exitCode === 0
            ? 'success'
            : 'failure';
  const causes = [
    cancelled && 'cancelled',
    oom && 'memory-oom',
    delta?.max > 0 && 'memory-limit-pressure',
    done?.lingering && 'lingering-descendants',
    done?.childExitCode > 0 && 'child-failure',
    !complete && 'evidence-incomplete',
  ].filter(Boolean);
  return { classification, exitCode, complete, causes };
}

const SHA = /^[0-9a-f]{40}$/;
// Only shape-checked values enter the receipt, so it cannot carry paths or unbounded text.
export function receiptIdentity({ env, command, provenance }) {
  const match = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : null);
  const runId = match(env.GITHUB_RUN_ID, /^\d{1,20}$/);
  const attempt = match(env.GITHUB_RUN_ATTEMPT, /^[1-9]\d{0,5}$/);
  const runAttempt = attempt ? Number(attempt) : null;
  const shard = command.map((arg) => /^--shard=(\d{1,4}\/\d{1,4})$/.exec(arg)?.[1]).find(Boolean) ?? null;
  // GITHUB_SHA names the workflow revision on dispatched runs, so the source comes
  // from the shard provenance record, and only from the same run and attempt.
  const current = runId && provenance?.runId === runId && provenance.runAttempt === runAttempt;
  return {
    runId,
    runAttempt,
    job: match(env.GITHUB_JOB, /^[\w.-]{1,100}$/),
    shard,
    sourceSha: current ? match(provenance.sourceSha, SHA) : null,
    workflowSha: match(env.GITHUB_WORKFLOW_SHA, SHA),
  };
}
export function verifyE2eMemoryCap({ limitBytes = E2E_MEMORY_LIMIT } = {}) {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 1 || limitBytes > E2E_MEMORY_LIMIT)
    throw new Error('Invalid E2E memory limit');
  if (process.platform === 'darwin') return { backend: 'not-applicable' };
  if (process.platform === 'win32') {
    const helper = process.env.PH_E2E_WINDOWS_JOB_HELPER;
    if (!helper || !isAbsolute(helper)) throw new Error('A Windows job supervisor is required');
    let result;
    for (let attempt = 0; attempt < 4; attempt++) {
      // libuv normally adds its own immediate job to spawned processes.
      // Detached spawning avoids that extra job without requesting breakaway
      // from the enclosing memory boundary.
      try {
        result = spawnSync(helper, ['--verify-job', String(limitBytes)], {
          encoding: 'utf8',
          detached: true,
          windowsHide: true,
          timeout: 10000,
        });
      } catch (error) {
        result = { error };
      }
      if (!result.error || result.pid || !['UNKNOWN', 'EBUSY', 'EACCES', 'EPERM'].includes(result.error.code)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
    if (result.error || result.status !== 0)
      throw new Error(
        'Windows job memory boundary could not be verified: ' +
          (result.error?.message || result.stderr || result.status)
      );
    let receipt;
    try {
      receipt = JSON.parse(result.stdout);
    } catch {
      throw new Error('Invalid Windows job verification receipt');
    }
    if (
      receipt.backend !== 'windows-job-object' ||
      receipt.metric !== 'job-committed-bytes' ||
      !Number.isSafeInteger(receipt.memoryMaxBytes) ||
      receipt.memoryMaxBytes < 1 ||
      receipt.memoryMaxBytes > limitBytes
    )
      throw new Error('Invalid Windows job verification receipt');
    return { ...receipt, swapMaxBytes: null };
  }
  if (process.platform !== 'linux') throw new Error('Unsupported E2E memory boundary platform');

  const entry = read('/proc/self/cgroup')
    .split('\n')
    .find((line) => line.startsWith('0::/'));
  if (!entry || !read(join(ROOT, 'cgroup.controllers')).split(/\s+/).includes('memory'))
    throw new Error('Unified cgroup v2 memory controller is required');
  const cgroup = realpathSync(resolve(ROOT, '.' + entry.slice(3)));
  const rel = relative(ROOT, cgroup);
  if (!rel || rel.startsWith('..')) throw new Error('A delegated non-root cgroup is required');
  let memoryMaxBytes = Infinity;
  let swapMaxBytes = Infinity;
  for (let path = cgroup; ; path = resolve(path, '..')) {
    // The hierarchy root may omit memory.max and memory.swap.max.
    if (path !== ROOT) {
      memoryMaxBytes = Math.min(memoryMaxBytes, limit(read(join(path, 'memory.max'))));
      swapMaxBytes = Math.min(swapMaxBytes, limit(read(join(path, 'memory.swap.max'))));
    }
    if (path === ROOT) break;
  }
  if (memoryMaxBytes > limitBytes || swapMaxBytes !== 0)
    throw new Error('E2E cgroup memory or swap limit is not enforced');
  return { cgroup, memoryMaxBytes, swapMaxBytes };
}
export function readMemoryPeak(path) {
  return limit(read(join(path, 'memory.peak')));
}
