import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import path from 'node:path';

import { acquire, DARWIN_GROUP_IDENTITY_REQUIRED } from './lib/ph-lock/index.mjs';
import { createProcessGroupIdentity, processGroupIdentityArgument } from './lib/ph-lock/group-identity.mjs';
import { signalProcessTree } from './e2e-run/process-tree.mjs';
import { faultPoint } from './lib/fault-injection.mjs';

const PREFIX = '[ph-heavy]';
const GATED_CHILD = path.join(import.meta.dirname, 'lib/ph-lock/gated-command.mjs');
const args = process.argv.slice(2);
const separator = args.indexOf('--');
if (separator < 1 || separator === args.length - 1) {
  console.error('Usage: node scripts/ph-heavy.mjs <label> -- <command> [args...]');
  process.exitCode = 2;
} else {
  const label = args[0];
  const command = args.slice(separator + 1);
  const inheritedSlot = process.env.PH_HEAVY_HELD === '1';
  let lock = null;
  try {
    if (!inheritedSlot) {
      lock = await acquire('heavy', {
        env: process.env,
        cwd: process.cwd(),
        command: label,
        log: console.log,
        onWait: ({ waitedMs, holders }) => {
          const owner = holders.map((holder) => holder.cmd ?? holder.id).join(', ') || 'another process';
          console.log(PREFIX + ' waiting ' + Math.round(waitedMs / 1000) + 's for heavy slot (held by ' + owner + ')');
        },
      });
      if (lock.protected) console.log(PREFIX + ' ' + label + ': heavy slot held');
      else
        console.warn(PREFIX + ' ' + label + ': continuing unprotected (' + (lock.reason ?? 'lock unavailable') + ')');
    } else {
      console.log(PREFIX + ' ' + label + ': reusing the caller’s heavy slot');
    }

    const childEnv = {
      ...process.env,
      PH_HEAVY_HELD: inheritedSlot || lock?.protected ? '1' : '0',
    };
    const detached = !inheritedSlot && Boolean(lock?.protected);
    const groupIdentityToken = detached && process.platform === 'darwin' ? createProcessGroupIdentity() : null;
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
        env: childEnv,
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
    const forward = (signal) => () => {
      signalCount += 1;
      terminationRequested = true;
      if (signalCount === 1) {
        terminationSignal = signal;
        signalProcessTree(child, signal);
        killTimer = setTimeout(() => signalProcessTree(child, 'SIGKILL'), 5_000);
        killTimer.unref?.();
      } else {
        clearTimeout(killTimer);
        signalProcessTree(child, 'SIGKILL');
      }
    };
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    const cleanup = () => {
      clearTimeout(killTimer);
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    };
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);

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
      child.once('exit', () => {
        if (terminationRequested && process.platform !== 'win32') signalProcessTree(child, 'SIGKILL');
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
        registered = (await lock.registerGroup(child.pid, groupIdentityToken)) === true;
      } catch (error) {
        console.warn(PREFIX + ' ' + label + ': process group registration failed (' + error.message + ')');
        if (error?.code === DARWIN_GROUP_IDENTITY_REQUIRED && !terminationRequested) {
          child.stdin.end();
          await completion;
          throw error;
        }
      }
      if (!registered && terminationRequested) registrationCanceledBySignal = true;
      if (!registered && !registrationCanceledBySignal) {
        console.warn(PREFIX + ' UNPROTECTED: process group registration failed; command continues without the queue');
        await lock.release();
        startProtected = false;
      }
    }

    if (terminationRequested) child.stdin.end();
    else child.stdin.end(startProtected ? 'START\n' : 'START UNPROTECTED\n');
    const status = await completion;
    process.exitCode = lockLost ? 1 : terminationRequested ? 128 + (constants.signals[terminationSignal] ?? 1) : status;
  } catch (error) {
    console.error(PREFIX + ' ' + label + ': ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally {
    await lock?.release?.();
  }
}
