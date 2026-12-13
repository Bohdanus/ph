import { acquireMany } from '../lib/ph-lock/index.mjs';

// `suite` first: the same order as `ph-heavy`'s suite labels, so the two can never wait on each other in a cycle.
export function acquireE2ELocks(options = {}) {
  return acquireMany(['suite', 'e2e', 'heavy'], options);
}
