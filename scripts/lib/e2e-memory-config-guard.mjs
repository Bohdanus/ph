import { verifyE2eMemoryCap } from './e2e-memory-cap.mjs';

// Playwright `test` options that consume the following token as their value (per `playwright test --help`).
const VALUE_OPTIONS = new Set([
  '--add-reporter',
  '--browser',
  '--config',
  '--global-timeout',
  '--grep',
  '--grep-invert',
  '--last-failed-file',
  '--max-failures',
  '--output',
  '--project',
  '--repeat-each',
  '--reporter',
  '--retries',
  '--run-agents',
  '--shard',
  '--test-list',
  '--test-list-invert',
  '--timeout',
  '--trace',
  '--tsconfig',
  '--ui-host',
  '--ui-port',
  '--update-source-method',
  '--workers',
  '-c',
  '-g',
  '-G',
  '-j',
]);

/** True only when `--list` is Playwright's list flag: before `--`, and not consumed as a value of a preceding option. */
function hasListFlag(testArgs) {
  for (let i = 0; i < testArgs.length; i += 1) {
    const token = testArgs[i];
    if (token === '--') return false;
    if (token === '--list') return true;
    // A bundle of short flags gives the next token to the first letter that takes a value, which must come after only
    // boolean letters (`-x` is the only one): `-xg <pattern>` takes it, `-gx <pattern>` and `-gxg <pattern>` do not.
    if (!token.includes('=') && (VALUE_OPTIONS.has(token) || /^-x*[cgGj]$/.test(token))) i += 1;
  }
  return false;
}

/** Verify before Playwright starts its web server. Inventory and config inspection do not run tests. */
export function guardPlaywrightExecution(argv = process.argv) {
  if (argv[2] !== 'test') return;
  const args = argv.slice(3);
  if (hasListFlag(args) && !args.some((arg) => /^--(?:ui|debug)(?:[=-]|$)/.test(arg))) return;
  verifyE2eMemoryCap();
}
