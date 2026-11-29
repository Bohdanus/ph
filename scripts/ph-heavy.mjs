import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import path from 'node:path';

import { acquire } from './lib/ph-lock/index.mjs';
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
      lock.onLost?.((reason) =>
        console.warn(PREFIX + ' ' + label + ': heavy slot lost (' + reason + '); command continues')
      );
    } else {
      console.log(PREFIX + ' ' + label + ': reusing the caller’s heavy slot');
    }

    const childEnv = {
      ...process.env,
      PH_HEAVY_HELD: inheritedSlot || lock?.protected ? '1' : '0',
    };
    const detached = !inheritedSlot && Boolean(lock?.protected);
    let startProtected = inheritedSlot || Boolean(lock?.protected);
    const child = spawn(process.execPath, [GATED_CHILD, '--', ...command], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ['pipe', 'inherit', 'inherit'],
      detached,
      windowsHide: true,
    });
    child.stdin?.on('error', () => {});

    let signalCount = 0;
    let terminationRequested = false;
    const forward = (signal) => () => {
      signalCount += 1;
      terminationRequested = true;
      signalProcessTree(child, signalCount === 1 ? signal : 'SIGKILL');
    };
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    const cleanup = () => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    };
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);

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

    if (child.pid && lock?.protected) {
      faultPoint('before-group-register');
      let registered = false;
      try {
        registered = (await lock.registerGroup(child.pid)) === true;
      } catch (error) {
        console.warn(PREFIX + ' ' + label + ': process group registration failed (' + error.message + ')');
      }
      if (!registered) {
        console.warn(PREFIX + ' UNPROTECTED: process group registration failed; command continues without the queue');
        await lock.release();
        startProtected = false;
      }
    }

    child.stdin.end(startProtected ? 'START\n' : 'START UNPROTECTED\n');
    process.exitCode = await completion;
  } catch (error) {
    console.error(PREFIX + ' ' + label + ': ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally {
    await lock?.release?.();
  }
}
