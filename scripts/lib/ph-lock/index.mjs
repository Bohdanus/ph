import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { processStartToken } from '../process-identity.mjs';
import { faultPoint } from '../fault-injection.mjs';
import { isProcessGroupIdentity, processGroupIdentityMatches } from './group-identity.mjs';
import { createTicket, parseTicketStaleMs, queuePosition, removeTicket, touchTicket, waitForTurn } from './queue.mjs';

const KEEPER = path.join(import.meta.dirname, 'keeper.pl');
const PREFIX = '[ph-lock]';
const DEFAULT_MAX_HOLD_MS = 60 * 60_000;
export const AMBIGUOUS_DARWIN_PROCESS_GROUP = 'PH_LOCK_AMBIGUOUS_PROCESS_GROUP';
export const AMBIGUOUS_PROCESS_GROUP = 'PH_LOCK_AMBIGUOUS_PROCESS_GROUP';
export const DARWIN_GROUP_IDENTITY_REQUIRED = 'PH_LOCK_DARWIN_GROUP_IDENTITY_REQUIRED';
const SUPPORTED_FS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'tmpfs', 'overlay', 'zfs', 'apfs']);
const DENIED_FS = new Set(['9p', 'v9fs', 'drvfs', 'nfs', 'nfs4', 'cifs', 'smb3', 'vboxsf', 'virtiofs']);

export function parseLockDuration(input) {
  const match = String(input ?? '')
    .trim()
    .match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i);
  if (!match) return null;
  const scales = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Math.round(Number(match[1]) * scales[(match[2] ?? 'm').toLowerCase()]);
}

export function heavySlotCount(env = process.env, totalMemory = os.totalmem()) {
  const explicit = Number(env.PH_HEAVY_SLOTS);
  if (env.PH_HEAVY_SLOTS && Number.isInteger(explicit) && explicit > 0) return Math.min(explicit, 32);
  return Math.max(1, Math.min(4, Math.floor(totalMemory / 1024 ** 3 / 6)));
}

function gitCommonDir(cwd, env) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error('cannot resolve this clone’s Git common directory');
  const value = result.stdout.trim();
  return path.resolve(cwd, value);
}

function linuxFilesystem(pathname) {
  const realPath = realpathSync(pathname);
  const lines = readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  let best = null;
  for (const line of lines) {
    if (!line) continue;
    const parts = line.split(' ');
    const separator = parts.indexOf('-');
    if (separator < 0) continue;
    const mount = parts[4].replace(/\\(\d{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
    if (
      (realPath === mount || realPath.startsWith(mount.endsWith('/') ? mount : `${mount}/`)) &&
      (!best || mount.length > best.mount.length)
    ) {
      best = { mount, type: parts[separator + 1] };
    }
  }
  if (!best) throw new Error('cannot identify the lock directory filesystem');
  if (DENIED_FS.has(best.type) || !SUPPORTED_FS.has(best.type))
    throw new Error(`filesystem ${best.type} is not a supported local POSIX filesystem`);
}

function macFilesystem(pathname) {
  const result = spawnSync('mount', [], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  if (result.error) throw new Error(`cannot inspect local mounts: ${result.error.message}`);
  if (result.status !== 0) {
    const details = result.stderr.trim().slice(0, 300);
    throw new Error(`cannot inspect local mounts (exit ${result.status}${details ? `: ${details}` : ''})`);
  }
  const realPath = realpathSync(pathname);
  const matches = result.stdout
    .split('\n')
    .flatMap((line) => {
      const marker = line.lastIndexOf(' on ');
      const open = line.lastIndexOf(' (');
      if (marker < 0 || open < marker) return [];
      const mount = line.slice(marker + 4, open);
      const details = line.slice(open + 2);
      if (realPath !== mount && !realPath.startsWith(mount.endsWith('/') ? mount : `${mount}/`)) return [];
      return [{ mount, local: /(?:^|,\s*)local(?:,|\))/i.test(details) }];
    })
    .sort((left, right) => right.mount.length - left.mount.length);
  if (!matches[0]?.local) throw new Error('lock directory is not on a local macOS filesystem');
}

export function inspectLockFilesystem(pathname, platform = process.platform) {
  if (platform === 'linux') return linuxFilesystem(pathname);
  if (platform === 'darwin') return macFilesystem(pathname);
  throw new Error(`unsupported platform ${platform}`);
}

function classCapacity(className, env, machineRoot = false) {
  if (className === 'e2e' || className === 'land' || className === 'suite') return 1;
  // The machine-wide pool is bounded by the RAM-derived count, whatever one actor's PH_HEAVY_SLOTS says: the pool is shared, so one
  // actor asking for 32 must not widen it for everybody.
  if (className === 'heavy')
    return machineRoot ? Math.min(heavySlotCount(env), heavySlotCount({})) : heavySlotCount(env);
  throw new Error(`unknown lock class ${JSON.stringify(className)}`);
}

function cloneLockRoot(cwd, env) {
  return path.join(gitCommonDir(cwd, env), 'ph-locks');
}

/** Per-user directory shared by every clone on this machine. Not derived from TMPDIR, which sandboxes change. */
export function machineLockRoot(env = process.env) {
  if (env.PH_MACHINE_LOCK_DIR) return path.resolve(env.PH_MACHINE_LOCK_DIR);
  return path.join(os.homedir(), '.ph-locks');
}

// Classes whose limit protects a MACHINE resource (CPU, RAM, ports, the browser). `land` guards one repository's `main`, so it
// stays with the clone: a landing in another repository must not queue behind this one.
const MACHINE_SCOPED_CLASSES = new Set(['suite', 'e2e', 'heavy']);
const machineRootUsableVerdicts = new Set();

/** Why the machine directory cannot be trusted, or null. Only a positive verdict is remembered, so a transient failure heals. */
function inspectMachineRoot(root, created = false) {
  let info;
  try {
    info = lstatSync(root);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return 'not a real directory';
  if (typeof process.getuid === 'function' && info.uid !== process.getuid() && !created) return 'owned by another user';
  if ((info.mode & 0o022) !== 0) return 'writable by group or others';
  return null;
}

function machineRootProblem(root) {
  if (machineRootUsableVerdicts.has(root)) return null;
  try {
    let created = false;
    try {
      mkdirSync(root, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        // A missing parent chain: create it.
        mkdirSync(root, { recursive: true, mode: 0o700 });
        created = true;
      }
    }
    const problem = inspectMachineRoot(root, created);
    if (problem) return problem;
    writeProbe(root);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  machineRootUsableVerdicts.add(root);
  return null;
}

/**
 * The roots a class is taken in, in ACQUISITION ORDER. Machine-scoped classes take the clone slot FIRST and the machine slot second:
 * code that predates the machine root, or a sandboxed actor that cannot write it, only ever takes the clone slot, so every actor of
 * one clone still meets on the clone slot, while the machine slot adds exclusion against other clones. The order is the same for
 * everyone, so it cannot deadlock.
 */
function lockRoots(cwd, env, className, { probe = true, onProblem = () => {} } = {}) {
  if (env.PH_LOCK_DIR) return [{ root: path.resolve(env.PH_LOCK_DIR), machine: false }];
  const clone = { root: cloneLockRoot(cwd, env), machine: false };
  if (!MACHINE_SCOPED_CLASSES.has(className) || env.PH_LOCK_SCOPE === 'clone') return [clone];
  const machineRoot = machineLockRoot(env);
  if (probe) {
    const problem = machineRootProblem(machineRoot);
    if (problem) {
      onProblem(machineRoot, problem);
      return [clone];
    }
  }
  return [clone, { root: machineRoot, machine: true }];
}

function writeProbe(root) {
  const probe = path.join(root, `.probe-${process.pid}-${randomUUID()}`);
  const fd = openSync(probe, 'wx', 0o600);
  try {
    writeSync(fd, 'ok');
  } finally {
    closeSync(fd);
    unlinkSync(probe);
  }
}

function readHolderFiles(root, className, strict = false) {
  const directory = path.join(root, 'holders', className);
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (strict && error?.code !== 'ENOENT') throw error;
    return [];
  }
  return names.flatMap((name) => {
    if (!name.endsWith('.json')) return [];
    try {
      return [JSON.parse(readFileSync(path.join(directory, name), 'utf8'))];
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  });
}

function killProcessGroup(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    return false;
  }
  return true;
}

function processGroupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    // EPERM normally proves that the group exists; on Darwin, ps can confirm
    // that the only remaining members are inert zombies which cannot be killed.
    if (error?.code === 'EPERM') {
      if (process.platform === 'darwin') {
        const result = spawnSync('ps', ['-axo', 'pid=,pgid=,stat='], {
          encoding: 'utf8',
          timeout: 5_000,
          windowsHide: true,
          env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        });
        if (!result.error && result.status === 0) {
          const states = result.stdout
            .split(/\r?\n/)
            .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/))
            .filter((match) => match && Number(match[2]) === pgid)
            .map((match) => match[3]);
          if (states.length === 0 || states.every((state) => /^[ZX]/i.test(state))) return false;
        }
      }
      return true;
    }
    return null;
  }
}

async function waitForProcessGroupExit(pgid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const exists = processGroupExists(pgid);
    if (exists !== true) return exists === false;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function darwinGroupIdentityRequiredError(message = 'Process-group registration requires its title identity UUID') {
  const error = new Error(message);
  error.code = DARWIN_GROUP_IDENTITY_REQUIRED;
  return error;
}

/** Pids that are members of a process group, or null when `ps` cannot be read. */
function darwinGroupMemberPids(pgid) {
  const result = spawnSync('ps', ['-axo', 'pid=,pgid='], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)$/))
    .filter((match) => match && Number(match[2]) === pgid)
    .map((match) => Number(match[1]));
}

/**
 * A stale holder whose group still exists, or cannot be inspected, and whose identity cannot be proven is never dropped and never
 * signalled: the keeper and its max-hold watchdog are dead, so a surviving orphan can run forever and the record is what keeps the
 * next e2e off it. A different start token on a live group is refused too (an explicit, tested rule). What this adds is the way out:
 * the error names the blocking record and the live member pids, so a human or agent can stop the orphan or remove the record.
 */
async function refuseUnprovableGroup(recordPath, probe, probeClosed, pgid) {
  probe.stdin.end();
  await probeClosed;
  const members = Number.isSafeInteger(pgid) ? darwinGroupMemberPids(pgid) : null;
  const detail = members?.length ? ` Live members: ${members.join(', ')}.` : '';
  throw ambiguousProtectedProcessGroupError(
    pgid,
    `${path.basename(recordPath)} in ${path.dirname(path.dirname(recordPath))}.${detail}`
  );
}

function ambiguousDarwinProcessGroupError(pgid, detail = '') {
  const error = new Error(
    `Darwin stale process group ${pgid} still exists or could not be inspected; refusing to signal it or release its stale holder record. Retry after the group exits.${detail ? ` Blocking record: ${detail}` : ''}`
  );
  error.code = AMBIGUOUS_DARWIN_PROCESS_GROUP;
  return error;
}

function ambiguousProcessGroupError(pgid, detail = '') {
  const error = new Error(
    `Stale process group ${pgid} still exists or could not be inspected; refusing to signal it or release its holder record.${detail ? ` Blocking record: ${detail}` : ''}`
  );
  error.code = AMBIGUOUS_PROCESS_GROUP;
  return error;
}

function ambiguousProtectedProcessGroupError(pgid, detail = '') {
  return process.platform === 'darwin'
    ? ambiguousDarwinProcessGroupError(pgid, detail)
    : ambiguousProcessGroupError(pgid, detail);
}

async function reapStaleUnlocked(root, className, perlPath = 'perl') {
  const directory = path.join(root, 'holders', className);
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const recordPath = path.join(directory, name);
    let record;
    try {
      record = JSON.parse(readFileSync(recordPath, 'utf8'));
    } catch {
      continue;
    }
    const probe = spawn(perlPath, [KEEPER, '--probe', recordPath], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const probeClosed = new Promise((resolve) => probe.once('close', resolve));
    let output = '';
    let probeTimer;
    const staleRecordLine = () => output.match(/(?:^|\r?\n)STALE ([^\r\n]+)\r?\n/);
    const result = await new Promise((resolve) => {
      const finish = (status) => {
        clearTimeout(probeTimer);
        resolve(status);
      };
      probe.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (staleRecordLine() || output.includes('LIVE\n')) finish(staleRecordLine() ? 'stale' : 'live');
      });
      probe.once('error', () => finish('unknown'));
      probe.once('close', () => finish(staleRecordLine() ? 'stale' : output.includes('LIVE\n') ? 'live' : 'unknown'));
      probeTimer = setTimeout(() => finish('unknown'), 2_000);
      probeTimer.unref?.();
    });
    if (result === 'live') {
      probe.stdin.end();
      await probeClosed;
      continue;
    }
    if (result !== 'stale') {
      probe.stdin.end();
      if (probe.exitCode === null && probe.signalCode === null) probe.kill('SIGTERM');
      await probeClosed;
      if (result === 'unknown') {
        try {
          const currentRecord = JSON.parse(readFileSync(recordPath, 'utf8'));
          if (currentRecord.id !== record.id || currentRecord.keeperPid !== record.keeperPid) continue;
        } catch (error) {
          // A healthy keeper can remove its record after the directory scan but
          // before the Perl probe opens it. Missing or mid-update records are
          // revalidated by the post-acquisition scan under the kernel lock.
          if (error?.code === 'ENOENT' || error instanceof SyntaxError) continue;
          throw new Error(
            'could not revalidate holder record ' +
              name +
              ': ' +
              (error instanceof Error ? error.message : String(error))
          );
        }
      }
      throw new Error('could not determine holder-record liveness for ' + name);
    }
    // The pre-probe JSON snapshot can be older than the keeper's final group
    // registration. The probe now returns JSON read from its exclusively
    // flocked descriptor; using that copy closes the pgid:null unlink race.
    const staleLine = staleRecordLine();
    if (!staleLine) {
      probe.stdin.end();
      await probeClosed;
      throw new Error('stale holder probe did not return its locked record for ' + name);
    }
    try {
      const currentRecord = JSON.parse(staleLine[1]);
      if (currentRecord.id !== record.id || currentRecord.keeperPid !== record.keeperPid) {
        probe.stdin.end();
        await probeClosed;
        continue;
      }
      record = currentRecord;
    } catch (error) {
      probe.stdin.end();
      await probeClosed;
      throw new Error(
        'could not decode stale holder probe record ' +
          name +
          ': ' +
          (error instanceof Error ? error.message : String(error))
      );
    }
    const pgid = Number(record.pgid);
    let darwinIdentityProven = false;
    const identityProtected = process.platform === 'darwin' || isProcessGroupIdentity(record.groupIdentityToken);
    if (identityProtected) {
      // Darwin's `ps lstart` token has only one-second resolution. A random
      // title assigned to our gated group leader gives the reaper a separate,
      // non-secret identity marker that is not inherited by the target command.
      // If that leader exited, a PID was reused, or the record predates this
      // marker, only an absent numeric group is safe to clean automatically.
      const hasNoRegisteredGroup = record.pgid === null || record.pgid === undefined;
      if (hasNoRegisteredGroup) {
        probe.stdin.end();
        await probeClosed;
        try {
          unlinkSync(recordPath);
        } catch {}
        continue;
      }

      if (
        Number.isSafeInteger(pgid) &&
        pgid > 1 &&
        isProcessGroupIdentity(record.groupIdentityToken) &&
        processGroupIdentityMatches(pgid, record.groupIdentityToken)
      ) {
        darwinIdentityProven = true;
      } else {
        const exists = Number.isSafeInteger(pgid) && pgid > 1 ? processGroupExists(pgid) : null;
        probe.stdin.end();
        await probeClosed;
        if (exists === false) {
          try {
            unlinkSync(recordPath);
          } catch {}
          continue;
        }
        await refuseUnprovableGroup(recordPath, probe, probeClosed, pgid);
      }
    }

    if (!identityProtected && Number.isSafeInteger(pgid) && pgid > 1) {
      // Old records without a UUID title cannot be signalled safely: their
      // numeric group id may have been reused after the leader exited. Retain
      // the record until the group is actually absent.
      const exists = processGroupExists(pgid);
      probe.stdin.end();
      await probeClosed;
      if (exists === false) {
        try {
          unlinkSync(recordPath);
        } catch {}
        continue;
      }
      throw ambiguousProcessGroupError(pgid, path.basename(recordPath));
    }
    if (identityProtected) {
      try {
        process.kill(-pgid, 'SIGTERM');
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          if (error?.code === 'EPERM' && (await waitForProcessGroupExit(pgid, 0))) {
            probe.stdin.end();
            await probeClosed;
            try {
              unlinkSync(recordPath);
            } catch {}
            continue;
          }
          probe.stdin.end();
          await probeClosed;
          throw ambiguousProtectedProcessGroupError(pgid);
        }
      }
      if (!(await waitForProcessGroupExit(pgid, 5_000))) {
        // The gated leader handles TERM while it waits for remaining group
        // members, keeping this marker available for the escalation check.
        if (!processGroupIdentityMatches(pgid, record.groupIdentityToken)) {
          const exists = processGroupExists(pgid);
          probe.stdin.end();
          await probeClosed;
          if (exists === false) {
            try {
              unlinkSync(recordPath);
            } catch {}
            continue;
          }
          throw ambiguousProtectedProcessGroupError(pgid);
        }
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch (error) {
          if (error?.code !== 'ESRCH' && !(error?.code === 'EPERM' && (await waitForProcessGroupExit(pgid, 0)))) {
            probe.stdin.end();
            await probeClosed;
            throw ambiguousProtectedProcessGroupError(pgid);
          }
        }
        if (!(await waitForProcessGroupExit(pgid, 1_000))) {
          probe.stdin.end();
          await probeClosed;
          throw ambiguousProtectedProcessGroupError(pgid);
        }
      }
    } else {
      killProcessGroup(pgid);
      if (record.pgid) {
        const until = Date.now() + 5_000;
        while (Date.now() < until) {
          try {
            process.kill(-pgid, 0);
            await new Promise((resolve) => setTimeout(resolve, 100));
          } catch (error) {
            if (error?.code === 'ESRCH') break;
            break;
          }
        }
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // The original process group exited while the reaper was waiting.
        }
      }
    }
    probe.stdin.end();
    await probeClosed;
    try {
      unlinkSync(recordPath);
    } catch {
      // Another successful reaper may already have removed the stale record.
    }
  }
}

async function acquireReaperMutex(root, perlPath, deadline = null) {
  const child = spawn(perlPath, [KEEPER, '--reap-mutex', path.join(root, 'reap.lock')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    // Keep the kernel-lock owner outside the caller's process group. A caller
    // killed with kill(-pgid, SIGKILL) must still close its pipe so the keeper
    // can terminate the guarded group before releasing the lock.
    detached: true,
    windowsHide: true,
  });
  const childClosed = new Promise((resolve) => child.once('close', resolve));
  child.stderr.resume();
  let output = '';
  let lineBuffer = '';
  let settled = false;
  let startupTimer;
  let waitTimer;
  const acquired = await new Promise((resolve) => {
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      clearTimeout(waitTimer);
      resolve(result);
    };
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      output += text;
      lineBuffer += text;
      let newline;
      while ((newline = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, newline).trim();
        lineBuffer = lineBuffer.slice(newline + 1);
        if (line === 'WAITING') {
          clearTimeout(startupTimer);
          if (deadline !== null && waitTimer === undefined) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) finish('max-wait');
            else waitTimer = setTimeout(() => finish('max-wait'), remaining);
          }
        } else if (line === 'REAPER_LOCKED') {
          finish(deadline !== null && Date.now() >= deadline ? 'max-wait' : true);
        } else if (line.startsWith('UNAVAILABLE:')) finish(false);
      }
    });
    child.once('error', () => finish(false));
    child.once('close', () => finish(false));
    startupTimer = setTimeout(() => finish(false), 10_000);
    startupTimer.unref?.();
  });

  if (acquired !== true) {
    child.stdin.end();
    child.kill('SIGTERM');
    await childClosed;
    if (acquired === 'max-wait') {
      const error = new Error('PH_LOCK_MAX_WAIT elapsed while waiting for stale-holder recovery');
      error.code = 'PH_LOCK_MAX_WAIT';
      throw error;
    }
    throw new Error(output.includes('UNAVAILABLE:') ? output.trim() : 'reaper mutex did not become ready within 10s');
  }

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      child.stdin.end();
      await Promise.race([childClosed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    },
  };
}

async function reapStale(root, className, perlPath = 'perl', deadline = null) {
  const mutex = await acquireReaperMutex(root, perlPath, deadline);
  try {
    faultPoint('after-reaper-lock');
    await reapStaleUnlocked(root, className, perlPath);
  } finally {
    await mutex.release();
  }
}

function unavailableHandle(reason, options) {
  const line = `${PREFIX} UNPROTECTED: ${reason}; running without the queue`;
  (options.log ?? console.warn)(line);
  return {
    protected: false,
    status: 'unprotected',
    reason,
    release: async () => {},
    registerGroup: async () => {},
    onLost: () => {},
    arm: () => {},
  };
}

function parseWait(env, log) {
  if (!env.PH_LOCK_MAX_WAIT) return null;
  const value = parseLockDuration(env.PH_LOCK_MAX_WAIT);
  if (value === null || value < 0) {
    log(`${PREFIX} ignoring invalid PH_LOCK_MAX_WAIT=${JSON.stringify(env.PH_LOCK_MAX_WAIT)}; waiting without a limit`);
    return null;
  }
  return value;
}

function parseHold(env, log) {
  if (!env.PH_LOCK_MAX_HOLD) return DEFAULT_MAX_HOLD_MS;
  const value = parseLockDuration(env.PH_LOCK_MAX_HOLD);
  if (value === null || value <= 0) {
    log(`${PREFIX} ignoring invalid PH_LOCK_MAX_HOLD=${JSON.stringify(env.PH_LOCK_MAX_HOLD)}; using 60m`);
    return DEFAULT_MAX_HOLD_MS;
  }
  return value;
}

/**
 * One acquisition in one root, behind a FIFO ticket (see queue.mjs). The ticket is removed as soon as the acquisition returns (slot held), and in every
 * other exit (unavailable, max-wait, a throw, process exit); a killed owner's ticket is skipped by the next waiter's liveness proof.
 */
async function acquireAt(className, options, rootOverride) {
  const queue = { ref: { ticket: null }, root: null, exitHook: null };
  queue.drop = () => {
    if (queue.exitHook) process.removeListener('exit', queue.exitHook);
    queue.exitHook = null;
    clearInterval(queue.heartbeat);
    queue.heartbeat = null;
    const ticket = queue.ref.ticket;
    queue.ref.ticket = null;
    const removal = removeTicket(ticket, { owner: true });
    if (removal.state === 'unresolved') {
      (options.log ?? console.log)(
        `${PREFIX} ticket queue: could not confirm removal of ${JSON.stringify(ticket.id)} in ${JSON.stringify(queue.root)} ` +
          `(${removal.code ?? 'identity unreadable'}); normal stale-ticket recovery still applies`
      );
    }
  };
  queue.info = () =>
    queue.ref.ticket
      ? queuePosition(queue.root, queue.className, queue.ref.ticket, {
          staleMs: queue.staleMs,
          observed: queue.observed,
        })
      : null;
  try {
    return await acquireAtQueued(className, options, rootOverride, queue);
  } finally {
    queue.drop();
  }
}

async function acquireAtQueued(className, options, rootOverride, queue) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const perlPath = options.perlPath ?? 'perl';
  const log = options.log ?? console.log;
  const onWait = options.onWait ?? (() => {});
  const startedAt = Date.now();
  const maxWait = parseWait(env, log);
  const waitDeadline = maxWait === null ? null : startedAt + maxWait;
  let root;
  let capacity;
  try {
    capacity = classCapacity(className, env, rootOverride.machine);
    root = rootOverride.root;
    mkdirSync(path.join(root, 'holders', className), { recursive: true, mode: 0o700 });
    writeProbe(root);
    inspectLockFilesystem(root);
    const perl = spawnSync(perlPath, ['-MFcntl', '-e', 'exit 0'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    if (perl.error || perl.status !== 0) throw new Error('Perl Fcntl is unavailable');
  } catch (error) {
    return unavailableHandle(error instanceof Error ? error.message : String(error), { log });
  }

  // Take a ticket on arrival and wait for the head of the line before touching the slot (fail open when no ticket can be made).
  queue.root = root;
  queue.className = className;
  const command = options.command ?? process.argv.join(' ');
  const ticketStartToken = processStartToken(process.pid);
  queue.staleMs = options.ticketStaleMs ?? parseTicketStaleMs(env);
  queue.observed = new Map();
  queue.ref.ticket = createTicket(root, className, { cmd: command, startToken: ticketStartToken });
  if (!queue.ref.ticket) {
    log(`${PREFIX} ticket queue: cannot create a ticket; continuing without queue ordering`);
  }
  if (queue.ref.ticket) {
    queue.exitHook = () => queue.drop();
    process.once('exit', queue.exitHook);
    // The heartbeat runs from now until the ticket is dropped: also while this waiter's keeper is queued on the slot.
    queue.heartbeat = setInterval(
      () => touchTicket(queue.ref.ticket),
      options.ticketHeartbeatMs ?? Math.min(15_000, Math.max(1_000, Math.floor(queue.staleMs / 4)))
    );
    queue.heartbeat.unref?.();
    const turn = await waitForTurn(root, className, queue.ref, {
      deadline: waitDeadline,
      pollMs: options.queuePollMs ?? 250,
      tickMs: options.queueTickMs ?? 30_000,
      cmd: command,
      startToken: ticketStartToken,
      staleMs: queue.staleMs,
      observed: queue.observed,
      log: (line) => log(`${PREFIX} ${line}`),
      onRecreate: options.onTicketRecreate,
      onTick: ({ position, queueLength }) =>
        onWait({
          className,
          waitedMs: Date.now() - startedAt,
          holders: readHolderFiles(root, className),
          position,
          queueLength,
        }),
    });
    if (turn === 'max-wait') return unavailableHandle('max-wait', { log });
    // Do not retain a queue position once ordering has been abandoned.
    if (turn === 'unordered') queue.drop();
  }

  try {
    await reapStale(root, className, perlPath, waitDeadline);
  } catch (error) {
    if (
      error?.code === AMBIGUOUS_DARWIN_PROCESS_GROUP ||
      error?.code === AMBIGUOUS_PROCESS_GROUP ||
      error?.code === DARWIN_GROUP_IDENTITY_REQUIRED
    )
      throw error;
    if (error?.code === 'PH_LOCK_MAX_WAIT') return unavailableHandle('max-wait', { log });
    return unavailableHandle(`stale-holder scan failed (${error instanceof Error ? error.message : String(error)})`, {
      log,
    });
  }
  if (waitDeadline !== null && Date.now() >= waitDeadline) return unavailableHandle('max-wait', { log });

  const slots = Array.from({ length: capacity }, (_, index) => path.join(root, `${className}-${index}.lock`));
  const id = `${process.pid}-${Date.now()}-${randomUUID()}`;
  const recordPath = path.join(root, 'holders', className, `${id}.json`);
  const branchResult = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  const metadata = {
    id,
    class: className,
    pid: process.pid,
    startToken: processStartToken(process.pid) ?? `${process.pid}-${startedAt}`,
    cmd: options.command ?? process.argv.join(' '),
    cwd,
    branch: branchResult.status === 0 ? branchResult.stdout.trim() : 'unknown',
    startedAt: new Date(startedAt).toISOString(),
    pgid: null,
  };
  const child = spawn(
    perlPath,
    [
      KEEPER,
      JSON.stringify(slots),
      recordPath,
      JSON.stringify(metadata),
      String(parseHold(env, log)),
      capacity > 1 ? path.join(root, `${className}.admission.lock`) : '',
      options.deferArm ? 'defer' : '',
    ],
    {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    }
  );
  let waitTimer = null;
  let heartbeat = null;
  let lineBuffer = '';
  let acquired = false;
  let keeperReady = false;
  let startupTimer = null;
  let closed = false;
  let lost = false;
  let released = false;
  let releaseResult = null;
  let keeperExit = null;
  let lostReason = null;
  const callbacks = new Set();
  const groupWaiters = [];

  const notifyLost = (reason) => {
    if (lost || released) return;
    lost = true;
    lostReason = reason;
    for (const callback of callbacks) callback(reason);
  };

  const handle = {
    get protected() {
      return acquired && !lost;
    },
    get status() {
      return lost ? 'lost' : acquired ? 'locked' : 'unprotected';
    },
    get reason() {
      return lostReason;
    },
    // Closing without RELEASE asks the keeper to drain the registered group. The optional release drain mode
    // does the same for an owned wrapper after normal completion; ambiguous groups retain their records.
    abandon: async () => {
      if (!acquired || released || closed) return;
      released = true;
      child.stdin.end();
      await Promise.race([
        new Promise((resolve) => child.once('close', resolve)),
        new Promise((resolve) => setTimeout(resolve, 7_000)),
      ]);
    },
    release: async ({ drainGroup = false } = {}) => {
      if (!acquired) return undefined;
      if (released) return releaseResult;
      if (closed) return false;
      released = true;
      try {
        child.stdin.write(drainGroup ? 'RELEASE DRAIN\n' : 'RELEASE\n');
      } catch {
        releaseResult = false;
        return releaseResult;
      }
      let timeout;
      const outcome = await Promise.race([
        new Promise((resolve) => {
          if (keeperExit) resolve(keeperExit);
          else child.once('close', (code, signal) => resolve({ code, signal }));
        }),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(null), 8_000);
        }),
      ]);
      clearTimeout(timeout);
      if (!outcome) {
        child.kill('SIGTERM');
        releaseResult = false;
      } else {
        // RELEASE is verified by the keeper before it unlinks the holder. A
        // retained record means the process group was ambiguous or undrained.
        releaseResult = outcome.code === 0 && !existsSync(recordPath);
      }
      return releaseResult;
    },
    registerGroup: async (pgid, groupIdentityToken = null) => {
      if (!handle.protected || !Number.isInteger(pgid) || pgid <= 1) return false;
      if (process.platform !== 'win32' || groupIdentityToken !== null) {
        if (!isProcessGroupIdentity(groupIdentityToken)) throw darwinGroupIdentityRequiredError();
        const identityDeadline = Date.now() + 2_000;
        let identityReady = false;
        while (Date.now() < identityDeadline) {
          if (processGroupIdentityMatches(pgid, groupIdentityToken, 500)) {
            identityReady = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!identityReady) {
          throw darwinGroupIdentityRequiredError(
            process.platform === 'darwin'
              ? 'Darwin process-group registration requires a live detached group leader with the matching title identity'
              : 'Process-group registration requires a live detached group leader with the matching title identity'
          );
        }
      }
      return new Promise((resolve) => {
        const timeout = setTimeout(() => resolve(false), 2_000);
        groupWaiters.push(() => {
          clearTimeout(timeout);
          resolve(true);
        });
        const startToken = processStartToken(pgid);
        child.stdin.write(
          `PGID ${pgid}${startToken ? ` ${startToken}` : ''}${groupIdentityToken ? ` PHGROUP=${groupIdentityToken}` : ''}\n`
        );
      });
    },
    onLost: (callback) => {
      if (lost) callback(lostReason);
      else callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    holders: () => readHolderFiles(root, className),
    arm: () => {
      try {
        child.stdin.write('ARM\n');
      } catch {}
    },
  };

  const ready = new Promise((resolve) => {
    const finish = (result) => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(waitTimer);
      clearTimeout(startupTimer);
      child.stdin.end();
      resolve(result);
    };
    child.stdout.on('data', (chunk) => {
      lineBuffer += chunk.toString();
      let newline;
      while ((newline = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, newline).trim();
        lineBuffer = lineBuffer.slice(newline + 1);
        if (line === 'ACQUIRED') {
          acquired = true;
          keeperReady = true;
          clearTimeout(startupTimer);
          clearTimeout(waitTimer);
          clearInterval(heartbeat);
          faultPoint('after-acquire');
          resolve(handle);
        } else if (line === 'WAITING') {
          keeperReady = true;
          clearTimeout(startupTimer);
        } else if (line === 'QUEUED') {
          onWait({
            className,
            waitedMs: Date.now() - startedAt,
            holders: readHolderFiles(root, className),
            ...queue.info(),
          });
        } else if (line.startsWith('UNAVAILABLE:')) {
          notifyLost(line.slice('UNAVAILABLE:'.length).trim());
          finish(unavailableHandle(line.slice('UNAVAILABLE:'.length).trim(), { log }));
        } else if (line === 'EXPIRED') {
          notifyLost('max-hold');
        } else if (line === 'GROUPED') {
          groupWaiters.shift()?.();
        }
      }
    });
    child.stderr.on('data', (chunk) => log(`${PREFIX} keeper: ${chunk.toString().trim()}`));
    child.once('error', (error) => finish(unavailableHandle(error.message, { log })));
    child.once('close', (code, signal) => {
      keeperExit = { code, signal };
      const wasAcquired = acquired;
      if (wasAcquired && !released) notifyLost(`keeper-exit-${signal ?? code ?? 'unknown'}`);
      if (!wasAcquired && !closed)
        finish(unavailableHandle(`keeper exited before acquiring (${signal ?? code ?? 'unknown'})`, { log }));
      else closed = true;
    });
    startupTimer = setTimeout(() => {
      if (!keeperReady && !acquired && !closed) {
        child.stdin.end();
        finish(unavailableHandle('keeper did not become ready within 10s', { log }));
      }
    }, 10_000);
    startupTimer.unref?.();
    heartbeat = setInterval(() => {
      const holders = readHolderFiles(root, className);
      onWait({ className, waitedMs: Date.now() - startedAt, holders, ...queue.info() });
    }, 30_000);
    heartbeat.unref?.();
    if (waitDeadline !== null) {
      waitTimer = setTimeout(
        () => {
          if (acquired || closed) return;
          child.kill('SIGTERM');
          child.stdin.end();
          finish(unavailableHandle('max-wait', { log }));
        },
        Math.max(0, waitDeadline - Date.now())
      );
      waitTimer.unref?.();
    }
  });

  return ready.then(async (handle) => {
    if (!handle.protected) return handle;
    try {
      // A keeper can die while this process is already queued on a slot. Its
      // flock is then handed directly to this keeper, so the pre-wait scan
      // could not have seen the now-orphaned process group. Re-scan while we
      // own the slot and before the caller is allowed to start its command.
      await reapStale(root, className, perlPath);
    } catch (error) {
      if (error?.code === AMBIGUOUS_DARWIN_PROCESS_GROUP || error?.code === DARWIN_GROUP_IDENTITY_REQUIRED) {
        try {
          await handle.release();
        } catch (releaseError) {
          const combined = new AggregateError(
            [error, releaseError],
            `${error instanceof Error ? error.message : String(error)}; also failed to release the acquired lock`,
            { cause: error }
          );
          combined.code = error?.code;
          throw combined;
        }
        throw error;
      }
      await handle.release();
      return unavailableHandle(
        `post-acquisition stale-holder scan failed (${error instanceof Error ? error.message : String(error)})`,
        { log }
      );
    }
    if (!handle.protected) {
      return unavailableHandle(
        `lock keeper was lost during post-acquisition validation (${handle.reason ?? 'unknown'})`,
        { log }
      );
    }
    return handle;
  });
}

export async function acquire(className, options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? console.log;
  let roots;
  try {
    roots = lockRoots(cwd, env, className, {
      onProblem: (root, problem) =>
        log(
          `${PREFIX} machine lock directory ${root} is unusable (${problem}); this process is protected against its own clone only`
        ),
    });
  } catch (error) {
    return unavailableHandle(error instanceof Error ? error.message : String(error), { log });
  }
  if (roots.length === 1) return acquireAt(className, options, roots[0]);

  // Clone slot first, machine slot second (see lockRoots). One wait budget covers both.
  const startedAt = Date.now();
  const maxWait = parseWait(env, () => {});
  const partOptions = { ...options, deferArm: true };
  const first = await acquireAt(className, partOptions, roots[0]);
  if (!first.protected) return first;
  let secondOptions = partOptions;
  if (maxWait !== null) {
    // Floor: a nearly spent budget must not fail a FREE slot on the fixed cost of starting its keeper.
    const remaining = Math.max(2_000, maxWait - (Date.now() - startedAt));
    secondOptions = { ...partOptions, env: { ...env, PH_LOCK_MAX_WAIT: `${remaining}ms` } };
  }
  let second;
  try {
    second = await acquireAt(className, secondOptions, roots[1]);
  } catch (error) {
    await first.release();
    throw error;
  }
  if (!second.protected) {
    await first.release();
    return second;
  }
  const parts = [first, second];
  let released = false;
  let releaseResult;
  const arm = () => parts.forEach((part) => part.arm?.());
  // The hold limit counts from the moment BOTH slots are held, never from the first one while queueing for the second.
  if (!options.deferArm) arm();
  return {
    arm,
    get protected() {
      return parts.every((part) => part.protected);
    },
    get status() {
      return parts.some((part) => part.status === 'lost')
        ? 'lost'
        : parts.every((part) => part.protected)
          ? 'locked'
          : 'unprotected';
    },
    get reason() {
      return parts.find((part) => part.reason)?.reason ?? null;
    },
    release: async (releaseOptions) => {
      if (released) return releaseResult;
      released = true;
      let allReleased = true;
      for (const part of [...parts].reverse()) {
        if ((await part.release(releaseOptions)) === false) allReleased = false;
      }
      releaseResult = allReleased;
      return releaseResult;
    },
    abandon: async () => {
      if (released) return;
      released = true;
      for (const part of [...parts].reverse()) await part.abandon();
    },
    registerGroup: async (pgid, groupIdentityToken = null) => {
      const results = await Promise.all(parts.map((part) => part.registerGroup(pgid, groupIdentityToken)));
      return results.every(Boolean);
    },
    onLost: (callback) => {
      const unsubscribers = parts.map((part) => part.onLost(callback));
      return () => unsubscribers.forEach((unsubscribe) => unsubscribe?.());
    },
    holders: () => parts.flatMap((part) => part.holders()),
  };
}

export async function acquireMany(classes, options = {}) {
  const handles = [];
  const acquireLock = options.acquireLock ?? acquire;
  // Every class is taken with its max-hold watchdog deferred and armed once the LAST one is held, and the wait budget is one budget
  // for all of them, not one per class.
  const env = options.env ?? process.env;
  const startedAt = Date.now();
  const maxWait = parseWait(env, () => {});
  for (const className of classes) {
    let handle;
    try {
      const remaining = maxWait === null ? null : Math.max(2_000, maxWait - (Date.now() - startedAt));
      const classOptions = {
        ...options,
        deferArm: true,
        ...(remaining === null ? {} : { env: { ...env, PH_LOCK_MAX_WAIT: `${remaining}ms` } }),
      };
      handle = await acquireLock(className, classOptions);
    } catch (error) {
      if (error?.code === AMBIGUOUS_DARWIN_PROCESS_GROUP || error?.code === DARWIN_GROUP_IDENTITY_REQUIRED) {
        const releaseErrors = [];
        for (const acquired of [...handles].reverse()) {
          try {
            await acquired.release();
          } catch (releaseError) {
            releaseErrors.push(releaseError);
          }
        }
        if (releaseErrors.length > 0) {
          const combined = new AggregateError(
            [error, ...releaseErrors],
            `${error instanceof Error ? error.message : String(error)}; also failed to release ${releaseErrors.length} earlier lock(s)`,
            { cause: error }
          );
          combined.code = error?.code;
          throw combined;
        }
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      handle = unavailableHandle(`lock acquisition failed (${reason})`, { log: options.log });
    }
    Object.defineProperty(handle, 'className', { value: className, enumerable: true });
    handles.push(handle);
  }
  const arm = () => handles.forEach((handle) => handle.arm?.());
  if (!options.deferArm) arm();
  let released = false;
  let releaseResult;
  return {
    handles,
    arm,
    get protected() {
      return handles.every((handle) => handle.protected);
    },
    get status() {
      return handles.some((handle) => handle.status === 'lost')
        ? 'lost'
        : handles.every((handle) => handle.protected)
          ? 'locked'
          : 'unprotected';
    },
    get reason() {
      return handles.find((handle) => !handle.protected)?.reason ?? null;
    },
    forClass: (className) => handles.find((handle) => handle.className === className) ?? null,
    registerGroup: async (pgid, groupIdentityToken) =>
      Promise.all(handles.map((handle) => handle.registerGroup(pgid, groupIdentityToken))),
    onLost: (callback) => handles.map((handle) => handle.onLost(callback)),
    abandon: async () => {
      if (released) return;
      released = true;
      for (const handle of [...handles].reverse()) await handle.abandon?.();
    },
    release: async (releaseOptions) => {
      if (released) return releaseResult;
      released = true;
      let allReleased = true;
      for (const handle of [...handles].reverse()) {
        if ((await handle.release(releaseOptions)) === false) allReleased = false;
      }
      releaseResult = allReleased;
      return releaseResult;
    },
  };
}

export function listHolders({ className, cwd = process.cwd(), env = process.env, strict = false } = {}) {
  const names = className ? [className] : ['e2e', 'heavy', 'land', 'suite'];
  const seen = new Set();
  const found = [];
  for (const name of names) {
    // Read-only: no directory creation and no probe, because the vitest/Playwright guards call this.
    for (const { root, machine } of lockRoots(cwd, env, name, { probe: false })) {
      // Records from a directory this user does not own exclusively could be forged (suite-exclusion trusts them), so skip it.
      if (machine && inspectMachineRoot(root)) continue;
      for (const holder of readHolderFiles(root, name, strict)) {
        if (seen.has(holder.id)) continue;
        seen.add(holder.id);
        found.push(holder);
      }
    }
  }
  return found;
}
