import { acquireMany } from '../lib/ph-lock/index.mjs';

export function acquireE2ELocks(options = {}) {
  return acquireMany(['e2e', 'heavy'], options);
}
