import { verifyE2eMemoryCap } from './e2e-memory-cap.mjs';

/** Verify before Playwright starts its web server. Inventory and config inspection do not run tests. */
export function guardPlaywrightExecution(argv = process.argv) {
  if (argv[2] !== 'test') return;
  const args = argv.slice(3);
  if (args.includes('--list') && !args.some((arg) => /^--(?:ui|debug)(?:[=-]|$)/.test(arg))) return;
  verifyE2eMemoryCap();
}
