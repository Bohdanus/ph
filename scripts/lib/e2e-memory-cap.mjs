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
export function readMemoryEvents(path) {
  return Object.fromEntries(
    read(join(path, 'memory.events'))
      .split('\n')
      .map((line) => {
        const [key, value] = line.split(/\s+/);
        return [key, Number(value)];
      })
  );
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
