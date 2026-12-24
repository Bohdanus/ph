#!/usr/bin/env node

import { isEntryPoint } from './lib/entrypoint.mjs';
import { gateDefinitionHash, recordPass, snapshotWorktree, verifyGateCheckout } from './lib/push-gate-stamp.mjs';
import { pushGateEnvironment } from './lib/vitest-worker-policy.mjs';
import { runQuiet } from './quiet-command.mjs';

/**
 * Any other push: the registration and census guards, which take seconds and caused most publish failures.
 * The full unit suite and the performance guard run in hosted CI on the published SHA.
 */
export const PUSH_GATE_COMMANDS = [['npm', ['run', '--silent', 'test:meta']]];
/** A push that updates `main`: the guards, then typecheck, build and the named smoke tests. */
export const PUBLISH_GATE_COMMANDS = [
  ...PUSH_GATE_COMMANDS,
  ['npm', ['run', '--silent', 'tsc']],
  ['npm', ['run', '--silent', 'build']],
  ['npm', ['run', '--silent', 'test:smoke']],
];
/** A push that updates `main` runs the publication list; the hook and publish-main set this variable. */
export const gateCommandsFor = (env) =>
  env.PH_HEAVY_REQUIRE_PROTECTION === '1' ? PUBLISH_GATE_COMMANDS : PUSH_GATE_COMMANDS;

/**
 * Runs every gate command in order and stops at the first failure. Returns 0 when all passed, else the
 * failing command's exit status (1 when it has no usable one).
 *
 * After a full pass it records a pass stamp for the tree, so a later push of the same tree reuses the pass
 * (see scripts/lib/push-gate-stamp.mjs). Recording is best effort and never changes the result.
 */
export async function runPushGate({
  commands,
  env = pushGateEnvironment(),
  cwd = process.cwd(),
  run = runQuiet,
  write = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const gate = commands ?? gateCommandsFor(env);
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
  for (const [command, args] of gate) {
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
  const stamp = recordPass({ cwd, before, gateHash: gateDefinitionHash(gate) });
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
