import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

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
  if (process.platform !== 'linux') throw new Error('Linux cgroup v2 is required');
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 1 || limitBytes > E2E_MEMORY_LIMIT)
    throw new Error('Invalid E2E memory limit');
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
