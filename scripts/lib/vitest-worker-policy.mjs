import { totalmem } from 'node:os';

const LOW_MEMORY_WORKER_LIMIT = 8 * 1024 ** 3;

export function isTruthyCi(env = process.env) {
  const ciValue = String(env.CI ?? '')
    .trim()
    .toLowerCase();
  return ciValue !== '' && !['0', 'false', 'no', 'off'].includes(ciValue);
}

export function resolveVitestMaxWorkers({
  env = process.env,
  platform = process.platform,
  memoryBytes = totalmem(),
} = {}) {
  const override = Number(env.VITEST_MAX_WORKERS);
  if (Number.isSafeInteger(override) && override > 0) return override;

  if (isTruthyCi(env)) return 2;
  if (platform === 'win32' || memoryBytes <= LOW_MEMORY_WORKER_LIMIT) return 2;
  return 4;
}

/**
 * Workers for a Vitest run that holds no slot (a branch push's gate), so nothing accounts for its memory: at most
 * two, one on native Windows as in `pushGateEnvironment`. An inherited VITEST_MAX_WORKERS can only lower it. On the
 * 18 GB Mac two workers peak near 0.8 GB and four near 1.4 GB.
 */
export function slotlessVitestWorkers({ env = process.env, platform = process.platform } = {}) {
  const limit = platform === 'win32' ? 1 : 2;
  const asked = Number(env.VITEST_MAX_WORKERS);
  return Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, limit) : limit;
}

export function pushGateEnvironment({ env = process.env, platform = process.platform } = {}) {
  const childEnv = { ...env };

  if (platform === 'win32' && !isTruthyCi(childEnv) && !childEnv.VITEST_MAX_WORKERS) {
    childEnv.VITEST_MAX_WORKERS = '1';
  }

  return childEnv;
}
