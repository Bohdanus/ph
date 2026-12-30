#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import path from 'node:path';

import { signalProcessTree } from './e2e-run/process-tree.mjs';
import { acquire, DARWIN_GROUP_IDENTITY_REQUIRED } from './lib/ph-lock/index.mjs';
import { createProcessGroupIdentity, processGroupIdentityArgument } from './lib/ph-lock/group-identity.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';

const PREFIX = '[ph-land]';
const GATED_CHILD = path.join(import.meta.dirname, 'lib/ph-lock/gated-command.mjs');
const args = process.argv.slice(2);
const separator = args.indexOf('--');

if (separator !== 0 || separator === args.length - 1) {
  console.error('Usage: node scripts/ph-land-command.mjs -- <command> [args...]');
  process.exitCode = 2;
} else {
  const command = args.slice(separator + 1);
  let lock = null;
  let groupIdentityToken = null;
  let child = null;
  let lockLost = false;
  let killTimer = null;
  let signalCount = 0;
  let terminationRequested = false;
  let terminationSignal = null;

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
  const cleanupSignals = () => {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
  };

  try {
    assertSupportedPlatform('main landing');
    lock = await acquire('land', {
      cwd: process.cwd(),
      command: command.join(' '),
      log: (line) => process.stderr.write(line + '\n'),
      onWait: ({ waitedMs, holders }) => {
        const owner = holders.map((holder) => holder.cmd ?? holder.id).join(', ') || 'another land operation';
        process.stderr.write(
          PREFIX + ' waiting ' + Math.round(waitedMs / 1000) + 's for land slot (held by ' + owner + ')\n'
        );
      },
    });
    if (!lock.protected) throw new Error('land lock is unavailable; refusing to change the main mirror');

    const env = { ...process.env, PH_LAND_HELD: '1' };
    groupIdentityToken = process.platform === 'win32' ? null : createProcessGroupIdentity();
    if (groupIdentityToken) env.PH_DRAIN_GROUP_ON_EXIT = '1';
    child = spawn(
      process.execPath,
      [
        GATED_CHILD,
        ...(groupIdentityToken ? [processGroupIdentityArgument(groupIdentityToken)] : []),
        '--',
        ...command,
      ],
      {
        cwd: process.cwd(),
        env,
        stdio: ['pipe', 'inherit', 'inherit'],
        detached: true,
        windowsHide: true,
      }
    );
    child.stdin?.on('error', () => {});
    const completion = new Promise((resolve) => {
      child.once('error', (error) => {
        process.stderr.write(PREFIX + ' could not start the guarded command: ' + error.message + '\n');
        resolve(1);
      });
      child.once('exit', () => {
        if (terminationRequested) signalProcessTree(child, 'SIGKILL');
      });
      child.once('close', (code, signal) => {
        resolve(signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1));
      });
    });

    lock.onLost((reason) => {
      lockLost = true;
      process.stderr.write(PREFIX + ' land lock lost (' + reason + '); stopping the main operation\n');
      signalProcessTree(child, 'SIGTERM');
      clearTimeout(killTimer);
      killTimer = setTimeout(() => signalProcessTree(child, 'SIGKILL'), 5_000);
      killTimer.unref?.();
    });
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);

    let registrationError = null;
    try {
      if (!child.pid || (await lock.registerGroup(child.pid, groupIdentityToken)) !== true) {
        registrationError = new Error('land process group registration failed; refusing to start the main operation');
      }
    } catch (error) {
      registrationError = error;
    }
    if (registrationError && !terminationRequested) {
      child.stdin.end();
      await completion;
      if (registrationError?.code === DARWIN_GROUP_IDENTITY_REQUIRED) throw registrationError;
      throw new Error('land process group registration failed; refusing to start the main operation', {
        cause: registrationError,
      });
    }
    if (terminationRequested) child.stdin.end();
    else child.stdin.end('START\n');
    const code = await completion;
    process.exitCode = lockLost ? 1 : terminationRequested ? 128 + (constants.signals[terminationSignal] ?? 1) : code;
  } catch (error) {
    process.stderr.write(PREFIX + ' ' + (error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
    child?.stdin?.end();
  } finally {
    clearTimeout(killTimer);
    cleanupSignals();
    const released = await lock?.release?.({ drainGroup: Boolean(groupIdentityToken) });
    if (released === false && !process.exitCode) process.exitCode = 1;
  }
}
