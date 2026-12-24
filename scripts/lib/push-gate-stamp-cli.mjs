import { gateCommandsFor } from '../gate-push.mjs';
import { checkPush, gateDefinitionHash } from './push-gate-stamp.mjs';

/**
 * The body of `node scripts/push-gate-stamp.mjs check <pushed sha>...`: 0 when every pushed commit's tree
 * already passed the push gate on this machine, 1 otherwise. Any error is 1: this can only ever skip work it
 * can prove was done. `check` is injectable so the error path can be tested.
 */
export function runCheck(
  shas,
  {
    cwd = process.cwd(),
    env = process.env,
    write = (line) => process.stderr.write(`${line}\n`),
    check = checkPush,
  } = {}
) {
  let verdict;
  try {
    verdict = check({ cwd, shas, gateHash: gateDefinitionHash(gateCommandsFor(env)) });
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

/** Runs the command line; returns the exit status. */
export function runCli(argv, options) {
  const [command, ...shas] = argv;
  if (command !== 'check') {
    (options?.write ?? ((line) => process.stderr.write(`${line}\n`)))(
      'usage: node scripts/push-gate-stamp.mjs check <pushed sha>...'
    );
    return 1;
  }
  return runCheck(shas, options);
}
