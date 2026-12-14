#!/usr/bin/env node

// `.husky/pre-push` asks this before it starts the full push gate:
//
//   node scripts/push-gate-stamp.mjs check <pushed sha>...
//
// Exit 0 means every pushed commit's tree already passed the push gate on this machine (see
// `scripts/lib/push-gate-stamp.mjs`), so the hook ends without re-running the suite. Exit 1 means run the
// gate as before. Any error is exit 1: this check can only ever skip work it can prove was done.

import { PUSH_GATE_COMMANDS } from './gate-push.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { checkPush, gateDefinitionHash } from './lib/push-gate-stamp.mjs';

export function runCheck(shas, { cwd = process.cwd(), write = (line) => process.stderr.write(`${line}\n`) } = {}) {
  let verdict;
  try {
    verdict = checkPush({ cwd, shas, gateHash: gateDefinitionHash(PUSH_GATE_COMMANDS) });
  } catch (error) {
    verdict = { reuse: false, reason: `the stamp check failed: ${error.message}` };
  }
  if (verdict.reuse) {
    const minutes = Math.round(verdict.oldestAgeMs / 60_000);
    const trees = verdict.trees.map((tree) => tree.slice(0, 9)).join(', ');
    write(
      `pre-push: the push gate already passed on tree ${trees} on this machine ${minutes} min ago; not re-running it. ` +
        'Set PH_PUSH_GATE_FORCE=1 to run it anyway.'
    );
    return 0;
  }
  write(`pre-push: no reusable gate pass (${verdict.reason}); running the push gate.`);
  return 1;
}

if (isEntryPoint(import.meta.url)) {
  const [command, ...shas] = process.argv.slice(2);
  if (command !== 'check') {
    process.stderr.write('usage: node scripts/push-gate-stamp.mjs check <pushed sha>...\n');
    process.exitCode = 1;
  } else {
    process.exitCode = runCheck(shas);
  }
}
