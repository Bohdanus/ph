import { spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { constants } from 'node:os';
import path from 'node:path';

import { acquire, acquireMany, DARWIN_GROUP_IDENTITY_REQUIRED } from './lib/ph-lock/index.mjs';
import { formatQueuePlace } from './lib/ph-lock/queue.mjs';
import {
  SUITE_CLASS,
  SUITE_LABELS,
  suiteExclusionRequired,
  suiteHeldByAncestor,
} from './lib/ph-lock/suite-exclusion.mjs';
import {
  createProcessGroupIdentity,
  processGroupIdentityArgument,
  processGroupIdentityMatches,
} from './lib/ph-lock/group-identity.mjs';
import { signalProcessTree } from './e2e-run/process-tree.mjs';
import { faultPoint } from './lib/fault-injection.mjs';
import { protectionFailureAction } from './lib/protection-policy.mjs';
import { slotlessVitestWorkers } from './lib/vitest-worker-policy.mjs';

const PREFIX = '[ph-heavy]';
// PEWORK-268 / PEDEC-30: publishing a main candidate must NEVER run unprotected. `PH_HEAVY_REQUIRE_PROTECTION=1`
// (set by the pre-push hook when a push updates refs/heads/main) turns every "continuing unprotected" path into a
// deterministic DEFERRED outcome: zero starts of the guarded command, exit 75 (EX_TEMPFAIL), no model retry.
export const DEFERRED_EXIT_CODE = 75;
const DEFAULT_PROTECTED_MAX_WAIT = '30m';
const GATED_CHILD = path.join(import.meta.dirname, 'lib/ph-lock/gated-command.mjs');
/** Report DEFERRED once, set the exit code, and unwind to the `finally` that releases the slot. */
function deferNow(label, reason) {
  console.error(PREFIX + ' ' + label + ': DEFERRED: ' + reason + '; nothing was started');
  process.exitCode = DEFERRED_EXIT_CODE;
  throw Object.assign(new Error('deferred'), { phDeferred: true });
}

const args = process.argv.slice(2);
const separator = args.indexOf('--');
if (separator < 1 || separator === args.length - 1) {
  console.error('Usage: node scripts/ph-heavy.mjs <label> -- <command> [args...]');
  process.exitCode = 2;
} else {
  const label = args[0];
  const command = args.slice(separator + 1);
  const requireProtection = process.env.PH_HEAVY_REQUIRE_PROTECTION === '1';
  // A `gate:push` that is not a publication runs `test:meta` alone (`gateCommandsFor` in gate-push.mjs reads the same
  // variable): seconds of guard tests, which take no slot so that a branch push does not wait behind a full suite.
  const branchGate = label === 'gate:push' && !requireProtection;
  // A whole-suite label also takes the one-at-a-time `suite` slot, so a full unit run and an e2e run never overlap.
  // A publication's `gate:push` is not a whole suite: it takes a `heavy` slot only, so it does not wait behind one.
  const suiteRequired = SUITE_LABELS.has(label) && suiteExclusionRequired(process.env);
  // The variable PH_HEAVY_HELD=1 can be exported by anyone, and that was the way to skip the queue. A whole suite and
  // a protected run believe it only when a live holder of the slot is an ancestor process. Protection asks this
  // everywhere: a CI job or a platform that is exempt from the suite rule has not thereby got a slot. A branch gate
  // uses no slot, so it has none to inherit.
  const proofClass = suiteRequired ? SUITE_CLASS : requireProtection ? 'heavy' : null;
  const inheritedSlot =
    !branchGate &&
    process.env.PH_HEAVY_HELD === '1' &&
    (!proofClass || suiteHeldByAncestor({ className: proofClass, cwd: process.cwd() }).held);
  // Unlike `requireProtection` this adds no default wait limit (an e2e run can hold the slot for most of an hour);
  // it only forbids starting the command without the slot.
  const mustProtect = requireProtection || suiteRequired;
  // A bounded wait for the slot is script-owned; the caller may shorten or lengthen it with PH_LOCK_MAX_WAIT.
  const acquireEnv =
    requireProtection && !process.env.PH_LOCK_MAX_WAIT
      ? { ...process.env, PH_LOCK_MAX_WAIT: DEFAULT_PROTECTED_MAX_WAIT }
      : process.env;
  let lock = null;
  let groupIdentityToken = null;
  let deferred = null;
  let abandonProtection = false;
  // An opt-in pipe is held open only by the caller. EOF also works when that caller is killed.
  const watchCaller = process.env.PH_CALLER_LIFETIME_FD === '3' && process.platform !== 'win32';
  let callerGone = false;
  // Before a command starts, exiting closes the keeper pipe and releases any queued/held slot.
  let onCallerGone = () => process.exit(DEFERRED_EXIT_CODE);
  const callerPipe = watchCaller ? new Socket({ fd: 3, readable: true, writable: false }) : null;
  const callerLost = () => {
    if (callerGone) return;
    callerGone = true;
    onCallerGone();
  };
  callerPipe?.on('end', callerLost);
  callerPipe?.on('error', callerLost);
  callerPipe?.resume();
  try {
    if (branchGate) {
      console.log(PREFIX + ' ' + label + ': branch push guards only, not waiting for a slot');
    } else if (!inheritedSlot) {
      const acquireSlots = suiteRequired ? (_, options) => acquireMany(['suite', 'heavy'], options) : acquire;
      lock = await acquireSlots('heavy', {
        env: acquireEnv,
        cwd: process.cwd(),
        command: label,
        log: console.log,
        onWait: ({ waitedMs, holders, position, queueLength }) => {
          const owner = holders.map((holder) => holder.cmd ?? holder.id).join(', ') || 'another process';
          const place = formatQueuePlace({ position, queueLength });
          console.log(
            PREFIX + ' waiting ' + Math.round(waitedMs / 1000) + 's for heavy slot (held by ' + owner + place + ')'
          );
        },
      });
      if (lock.protected) console.log(PREFIX + ' ' + label + ': heavy slot held');
      else if (mustProtect) {
        deferred = 'the heavy slot could not be held (' + (lock.reason ?? 'lock unavailable') + ')';
      } else
        console.warn(PREFIX + ' ' + label + ': continuing unprotected (' + (lock.reason ?? 'lock unavailable') + ')');
    } else {
      console.log(PREFIX + ' ' + label + ': reusing the caller’s heavy slot');
    }

    if (watchCaller && inheritedSlot) deferNow(label, 'caller-lifetime protection requires a separately held slot');
    if (callerGone) deferNow(label, 'caller exited before the command started');
    if (deferred) deferNow(label, deferred);

    const childEnv = {
      ...process.env,
      PH_HEAVY_HELD: inheritedSlot || lock?.protected ? '1' : '0',
    };
    delete childEnv.PH_CALLER_LIFETIME_FD;
    if (branchGate) childEnv.VITEST_MAX_WORKERS = String(slotlessVitestWorkers());
    // A process group of its own, so that a signal sent to this wrapper reaches the whole run.
    const detached = !inheritedSlot && (Boolean(lock?.protected) || (branchGate && process.platform !== 'win32'));
    groupIdentityToken =
      detached &&
      process.platform !== 'win32' &&
      (process.platform === 'darwin' || watchCaller || Boolean(lock?.protected))
        ? createProcessGroupIdentity()
        : null;
    let startProtected = inheritedSlot || Boolean(lock?.protected);
    const child = spawn(
      process.execPath,
      [
        GATED_CHILD,
        ...(groupIdentityToken ? [processGroupIdentityArgument(groupIdentityToken)] : []),
        '--',
        ...command,
      ],
      {
        cwd: process.cwd(),
        // Every identity-bearing isolated group must drain same-group descendants before the
        // wrapper releases its slot, including invocations without a caller-lifetime pipe.
        env: { ...childEnv, ...(groupIdentityToken ? { PH_DRAIN_GROUP_ON_EXIT: '1' } : {}) },
        stdio: ['pipe', 'inherit', 'inherit'],
        detached,
        windowsHide: true,
      }
    );
    child.stdin?.on('error', () => {});

    let signalCount = 0;
    let terminationRequested = false;
    let terminationSignal = null;
    let killTimer = null;
    const signalOwnedGroup = (signal) => {
      if (!watchCaller) return signalProcessTree(child, signal);
      // The leader may have exited or its numeric PID may have been reused. Never signal without its identity.
      if (!processGroupIdentityMatches(child.pid, groupIdentityToken)) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        return false;
      }
    };
    const forward = (signal) => () => {
      signalCount += 1;
      terminationRequested = true;
      if (signalCount === 1) {
        terminationSignal = signal;
        // The identity-bearing leader handles TERM while descendants drain.
        signalOwnedGroup(watchCaller ? 'SIGTERM' : signal);
        killTimer = setTimeout(() => signalOwnedGroup('SIGKILL'), 5_000);
        killTimer.unref?.();
      } else {
        clearTimeout(killTimer);
        signalOwnedGroup('SIGKILL');
      }
    };
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    const cleanup = () => {
      clearTimeout(killTimer);
      callerPipe?.destroy();
      onCallerGone = () => {};
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    };
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    onCallerGone = () => forward('SIGTERM')();
    if (callerGone) onCallerGone();

    let lockLost = false;
    lock?.onLost?.((reason) => {
      lockLost = true;
      console.warn(PREFIX + ' ' + label + ': heavy slot lost (' + reason + '); stopping guarded command');
      forward('SIGTERM')();
    });

    const completion = new Promise((resolve, reject) => {
      child.once('error', (error) => {
        cleanup();
        reject(error);
      });
      child.once('exit', (code, signal) => {
        // A killed leader cannot certify its descendants. Let the keeper inspect the registered group.
        if (watchCaller && (signal || code == null || code !== 0)) abandonProtection = true;
        if (terminationRequested && process.platform !== 'win32') signalOwnedGroup('SIGKILL');
      });
      child.once('close', (status, signal) => {
        cleanup();
        resolve(signal ? 128 + (constants.signals[signal] ?? 1) : (status ?? 1));
      });
    });
    completion.catch(() => {});

    let registrationCanceledBySignal = false;
    if (child.pid && lock?.protected) {
      faultPoint('before-group-register');
      let registered = false;
      try {
        const registration = await lock.registerGroup(child.pid, groupIdentityToken);
        registered = Array.isArray(registration)
          ? registration.every((value) => value === true)
          : registration === true;
      } catch (error) {
        console.warn(PREFIX + ' ' + label + ': process group registration failed (' + error.message + ')');
        if (error?.code === DARWIN_GROUP_IDENTITY_REQUIRED && !terminationRequested) {
          child.stdin.end();
          await completion;
          // A main publication defers (75) rather than fails (1): nothing was started either way.
          if (protectionFailureAction({ requireProtection: mustProtect }) === 'defer')
            deferNow(label, 'process group identity could not be registered');
          throw error;
        }
      }
      if (!registered && terminationRequested) registrationCanceledBySignal = true;
      if (!registered && !registrationCanceledBySignal) {
        if (protectionFailureAction({ requireProtection: mustProtect }) === 'defer') {
          deferred = 'process group registration failed';
        } else {
          console.warn(PREFIX + ' UNPROTECTED: process group registration failed; command continues without the queue');
        }
        const released = await lock.release();
        if (released === false) {
          if (protectionFailureAction({ requireProtection: mustProtect }) === 'defer')
            deferNow(label, 'heavy slot release could not be verified');
          throw new Error('heavy slot release could not be verified; refusing to run without the queue');
        }
        startProtected = false;
      }
    }

    if (deferred) {
      // Never send START: the gated child exits without running the command.
      child.stdin.end();
      await completion;
      deferNow(label, deferred);
    }
    if (terminationRequested) child.stdin.end();
    else child.stdin.end(startProtected ? 'START\n' : 'START UNPROTECTED\n');
    const status = await completion;
    process.exitCode = lockLost ? 1 : terminationRequested ? 128 + (constants.signals[terminationSignal] ?? 1) : status;
  } catch (error) {
    if (!error?.phDeferred) {
      console.error(PREFIX + ' ' + label + ': ' + (error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
  } finally {
    callerPipe?.destroy();
    if (abandonProtection) await lock?.abandon?.();
    else if (
      (await lock?.release?.({ drainGroup: Boolean(groupIdentityToken) })) === false &&
      process.exitCode !== DEFERRED_EXIT_CODE &&
      !process.exitCode
    )
      process.exitCode = 1;
  }
}
