#!/usr/bin/env node

import { isEntryPoint } from './lib/entrypoint.mjs';
import { gateDefinitionHash, recordPass, snapshotWorktree, verifyGateCheckout } from './lib/push-gate-stamp.mjs';
import { pushGateEnvironment } from './lib/vitest-worker-policy.mjs';
import { runQuiet } from './quiet-command.mjs';

export const PUSH_GATE_COMMANDS = [
  // Fail fast: the registration and census guards take seconds and caused most publish failures, so they run
  // before the 20-minute suite. They run again inside it; nothing is removed from the gate.
  ['npm', ['run', '--silent', 'test:meta']],
  ['npm', ['run', '--silent', 'test', '--', '--silent']],
  ['npm', ['run', '--silent', 'test:performance']],
];

/**
 * Runs every gate command in order and stops at the first failure. Returns 0 when all passed, else the
 * failing command's exit status (1 when it has no usable one).
 *
 * After a full pass it records a pass stamp for the tree, so a later push of the same tree reuses the pass
 * (see scripts/lib/push-gate-stamp.mjs). Recording is best effort and never changes the result.
 */
export async function runPushGate({
  commands = PUSH_GATE_COMMANDS,
  env = pushGateEnvironment(),
  cwd = process.cwd(),
  run = runQuiet,
  write = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  // The state the gate starts from: a pass is stamped only if the checkout was clean here and is at the end.
  const before = snapshotWorktree(cwd);
  // The hook supplies Git's pushed object IDs. A direct, on-demand gate has no push to verify.
  const pushed = env.PH_PUSHED_SHAS === undefined ? null : env.PH_PUSHED_SHAS.trim().split(/\s+/).filter(Boolean);
  if (pushed !== null) {
    const verdict = verifyGateCheckout(cwd, pushed, before);
    if (!verdict.ok) {
      write(`push gate refused: ${verdict.reason}. Check out the exact pushed tree in a clean task worktree.`);
      return 1;
    }
  }
  for (const [command, args] of commands) {
    const status = await run(command, args, { env, cwd });
    if (status !== 0) return Number.isInteger(status) && status > 0 && status <= 255 ? status : 1;
  }
  if (pushed !== null) {
    const after = snapshotWorktree(cwd);
    const verdict = verifyGateCheckout(cwd, pushed, after);
    if (!verdict.ok || after.commitSha !== before.commitSha) {
      write(`push gate refused: ${verdict.reason ?? 'HEAD moved while the gate ran'}.`);
      return 1;
    }
  }
  const stamp = recordPass({ cwd, before, gateHash: gateDefinitionHash(commands) });
  write(
    stamp.recorded
      ? `push gate: pass recorded for tree ${stamp.treeSha.slice(0, 9)}; a push of the same tree reuses it for two hours.`
      : `push gate: pass not recorded (${stamp.reason}).`
  );
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  const status = await runPushGate();
  if (status !== 0) process.exitCode = status;
}
