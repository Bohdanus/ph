import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { spawn } from 'cross-spawn';
import {
  GROUP_IDENTITY_ARGUMENT_PREFIX,
  isProcessGroupIdentity,
  setProcessGroupIdentityTitle,
} from './group-identity.mjs';
import { faultPoint } from '../fault-injection.mjs';

const commandLine = process.argv.slice(2);
let groupIdentityToken = null;
if (commandLine[0]?.startsWith(GROUP_IDENTITY_ARGUMENT_PREFIX)) {
  groupIdentityToken = commandLine.shift().slice(GROUP_IDENTITY_ARGUMENT_PREFIX.length);
  if (!isProcessGroupIdentity(groupIdentityToken)) {
    process.stderr.write('gated-command: invalid process-group identity\n');
    process.exitCode = 2;
  }
}
if (commandLine[0] === '--') commandLine.shift();
const [command, ...args] = commandLine;

if (process.exitCode === 2) {
  // Refuse to start a command when the identity marker cannot be installed.
} else if (!command) {
  process.stderr.write('gated-command: expected a command after --\n');
  process.exitCode = 2;
} else {
  faultPoint('before-group-identity');
  let buffer = '';
  let started = false;
  let groupTerminationRequested = false;
  let groupSignalTimer = null;
  let groupSignalPoll = null;
  let childClosed = false;
  const clearGroupSignalWait = () => {
    clearTimeout(groupSignalTimer);
    clearInterval(groupSignalPoll);
    process.off('SIGTERM', onGroupTerm);
  };
  const onGroupTerm = () => {
    if (!groupIdentityToken) return;
    groupTerminationRequested = true;
    if (!started) {
      process.exitCode = 128 + (constants.signals.SIGTERM ?? 15);
      return;
    }
    // Keep the identity-bearing group leader alive while TERM is handled by
    // descendants. The stale-lock reaper can then verify the same group again
    // before escalating to KILL instead of risking a recycled numeric PGID.
    if (childClosed && !groupSignalPoll) waitForDescendants();
  };
  const groupHasOtherMembers = () => {
    const result = spawnSync('ps', ['-axo', 'pid=,pgid='], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    if (result.error || result.status !== 0) return null;
    return result.stdout.split(/\r?\n/).some((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)$/);
      return match && Number(match[1]) !== process.pid && Number(match[2]) === process.pid;
    });
  };
  const waitForDescendants = () => {
    if (!groupTerminationRequested || process.platform !== 'darwin') return;
    const deadline = Date.now() + 15_000;
    groupSignalPoll = setInterval(() => {
      const hasOthers = groupHasOtherMembers();
      if (hasOthers === false || Date.now() >= deadline) {
        clearGroupSignalWait();
      }
    }, 100);
    groupSignalTimer = setTimeout(clearGroupSignalWait, 15_000);
    groupSignalTimer.unref?.();
  };
  if (groupIdentityToken && process.platform === 'darwin') {
    process.on('SIGTERM', onGroupTerm);
    // Publish the identity only after the leader can safely handle TERM. The
    // reaper treats this title as proof that the group may be signalled.
    setProcessGroupIdentityTitle(groupIdentityToken);
  }
  const start = () => {
    if (started) return;
    if (groupTerminationRequested) {
      process.exitCode = 128 + (constants.signals.SIGTERM ?? 15);
      return;
    }
    started = true;
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    child.once('error', (error) => {
      process.stderr.write('gated-command: ' + error.message + '\n');
      process.exitCode = 127;
    });
    child.once('close', (code, signal) => {
      childClosed = true;
      if (groupTerminationRequested && process.platform === 'darwin') waitForDescendants();
      else clearGroupSignalWait();
      process.exitCode = signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1);
    });
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === 'START') start();
      else if (line === 'START UNPROTECTED') {
        process.env.PH_E2E_LOCK_HELD = '0';
        process.env.PH_HEAVY_HELD = '0';
        start();
      } else if (line) {
        process.stderr.write('gated-command: invalid start token\n');
        process.exitCode = 2;
        process.stdin.destroy();
        return;
      }
    }
  });
  process.stdin.on('end', () => {
    if (!started && !groupTerminationRequested) process.exitCode = 125;
  });
}
