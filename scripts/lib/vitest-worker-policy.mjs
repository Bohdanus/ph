import { cpus } from 'node:os';

export const LOGICAL_CPUS = cpus().length;
export const DEFAULT_WINDOWS_WORKERS = Math.max(2, LOGICAL_CPUS - 1);

export function isTruthyCi(env = process.env) {
  const ciValue = String(env.CI ?? '')
    .trim()
    .toLowerCase();
  return ciValue !== '' && !['0', 'false', 'no', 'off'].includes(ciValue);
}

export function resolveVitestMaxWorkers({ env = process.env, platform = process.platform } = {}) {
  const override = Number(env.VITEST_MAX_WORKERS);
  if (Number.isSafeInteger(override) && override > 0) return override;

  if (isTruthyCi(env)) return 2;
  if (platform === 'win32') return DEFAULT_WINDOWS_WORKERS;
  return 4;
}

export function pushGateEnvironment({ env = process.env, platform = process.platform } = {}) {
  const childEnv = { ...env };

  if (platform === 'win32' && !isTruthyCi(childEnv) && !childEnv.VITEST_MAX_WORKERS) {
    childEnv.VITEST_MAX_WORKERS = '1';
  }

  return childEnv;
}
