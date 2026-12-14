#!/usr/bin/env node

// `.husky/pre-push` asks this before it starts the full push gate:
//
//   node scripts/push-gate-stamp.mjs check <pushed sha>...
//
// Exit 0 means every pushed commit's tree already passed the push gate on this machine (see
// `scripts/lib/push-gate-stamp.mjs`), so the hook ends without re-running the suite. Exit 1 means run the
// gate as before. For a gate, "does nothing" must not read as "passed", so the exit status starts as 1 before
// anything is imported and only a positive answer clears it; there is no entry-point test that could be
// fooled into doing nothing. The logic is in `scripts/lib/push-gate-stamp-cli.mjs`.
process.exitCode = 1;
const { runCli } = await import('./lib/push-gate-stamp-cli.mjs');
process.exitCode = runCli(process.argv.slice(2));
