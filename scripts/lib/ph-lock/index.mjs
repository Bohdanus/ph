import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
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
import { isProcessGroupIdentity, processTitleMatchesGroupIdentity } from './group-identity.mjs';

const KEEPER = path.join(import.meta.dirname, 'keeper.pl');
const PREFIX = '[ph-lock]';
const DEFAULT_MAX_HOLD_MS = 60 * 60_000;
export const AMBIGUOUS_DARWIN_PROCESS_GROUP = 'PH_LOCK_AMBIGUOUS_PROCESS_GROUP';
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

function classCapacity(className, env) {
  if (className === 'e2e' || className === 'land' || className === 'suite') return 1;
  if (className === 'heavy') return heavySlotCount(env);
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
const machineRootVerdicts = new Map();

function machineRootUsable(root) {
  if (machineRootVerdicts.has(root)) return machineRootVerdicts.get(root);
  let verdict = false;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeProbe(root);
    verdict = true;
  } catch {
    verdict = false;
  }
  machineRootVerdicts.set(root, verdict);
  return verdict;
}

function lockRoot(cwd, env, className) {
  if (env.PH_LOCK_DIR) return path.resolve(env.PH_LOCK_DIR);
  if (MACHINE_SCOPED_CLASSES.has(className) && env.PH_LOCK_SCOPE !== 'clone') {
    const root = machineLockRoot(env);
    // A sandbox may forbid writing outside the clone. Falling back keeps the lock working (per clone) rather than running unprotected.
    if (machineRootUsable(root)) return root;
  }
  return cloneLockRoot(cwd, env);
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

function readHolderFiles(root, className) {
  const directory = path.join(root, 'holders', className);
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    if (!name.endsWith('.json')) return [];
    try {
      return [JSON.parse(readFileSync(path.join(directory, name), 'utf8'))];
    } catch {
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

function processGroupIdentityMatches(pgid, identity, timeoutMs = 5_000) {
  if (!isProcessGroupIdentity(identity)) return false;
  let result;
  try {
    result = spawnSync('ps', ['-ww', '-p', String(pgid), '-o', 'pid=,pgid=,command='], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
  } catch {
    return false;
  }
  return result?.status === 0 && !result.error && processTitleMatchesGroupIdentity(result.stdout, pgid, pgid, identity);
}

function darwinGroupIdentityRequiredError(
  message = 'Darwin process-group registration requires its title identity UUID'
) {
  const error = new Error(message);
  error.code = DARWIN_GROUP_IDENTITY_REQUIRED;
  return error;
}

/**
 * A stale holder whose process group still exists (or cannot be inspected) but whose identity cannot be proven is never signalled,
 * and used to refuse every later acquire forever. The keeper's max-hold watchdog kills the group at 60 minutes, so a record older
 * than that plus a grace period belongs to a group that is either gone or to a REUSED pid. Past that age the record alone is
 * dropped: still no signal to a process we cannot prove is ours. Younger records keep refusing.
 */
export function ambiguousRecordMaxAgeMs(env = process.env) {
  const parsed = env.PH_LOCK_AMBIGUOUS_MAX_AGE ? parseLockDuration(env.PH_LOCK_AMBIGUOUS_MAX_AGE) : null;
  if (parsed !== null && parsed >= 0) return parsed;
  return DEFAULT_MAX_HOLD_MS + 10 * 60_000;
}

export function ambiguousRecordExpired(record, now = Date.now(), env = process.env) {
  const started = Date.parse(record?.startedAt ?? '');
  if (!Number.isFinite(started)) return false;
  return now - started >= ambiguousRecordMaxAgeMs(env);
}

async function abandonExpiredAmbiguous(record, recordPath, probe, probeClosed, pgid) {
  probe.stdin.end();
  await probeClosed;
  if (!ambiguousRecordExpired(record)) throw ambiguousDarwinProcessGroupError(pgid);
  try {
    unlinkSync(recordPath);
  } catch {}
  console.error(
    `${PREFIX} dropped stale holder record ${path.basename(recordPath)}: process group ${pgid} could not be proven ours and is past the max-hold window; it was not signalled`
  );
}

function ambiguousDarwinProcessGroupError(pgid) {
  const error = new Error(
    `Darwin stale process group ${pgid} still exists or could not be inspected; refusing to signal it or release its stale holder record. Retry after the group exits.`
  );
  error.code = AMBIGUOUS_DARWIN_PROCESS_GROUP;
  return error;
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
    const result = await new Promise((resolve) => {
      const finish = (status) => {
        clearTimeout(probeTimer);
        resolve(status);
      };
      probe.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (output.includes('STALE\n') || output.includes('LIVE\n'))
          finish(output.includes('STALE\n') ? 'stale' : 'live');
      });
      probe.once('error', () => finish('unknown'));
      probe.once('close', () =>
        finish(output.includes('STALE\n') ? 'stale' : output.includes('LIVE\n') ? 'live' : 'unknown')
      );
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
    const pgid = Number(record.pgid);
    let darwinIdentityProven = false;
    if (process.platform === 'darwin') {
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
        await abandonExpiredAmbiguous(record, recordPath, probe, probeClosed, record.pgid ?? 'unknown');
        continue;
      }
    }

    if (!darwinIdentityProven) {
      const recordedGroupToken = record.groupStartToken;
      const currentGroupToken = processStartToken(pgid);
      if (recordedGroupToken && currentGroupToken && recordedGroupToken !== currentGroupToken) {
        probe.stdin.end();
        await probeClosed;
        try {
          unlinkSync(recordPath);
        } catch {}
        continue;
      }
    }
    if (process.platform === 'darwin') {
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
          await abandonExpiredAmbiguous(record, recordPath, probe, probeClosed, pgid);
          continue;
        }
      }
      if (!(await waitForProcessGroupExit(pgid, 5_000))) {
        // The gated leader handles TERM while it waits for remaining group
        // members, keeping this marker available for the escalation check.
        if (!processGroupIdentityMatches(pgid, record.groupIdentityToken)) {
          probe.stdin.end();
          await probeClosed;
          throw ambiguousDarwinProcessGroupError(pgid);
        }
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch (error) {
          if (error?.code !== 'ESRCH' && !(error?.code === 'EPERM' && (await waitForProcessGroupExit(pgid, 0)))) {
            probe.stdin.end();
            await probeClosed;
            throw ambiguousDarwinProcessGroupError(pgid);
          }
        }
        if (!(await waitForProcessGroupExit(pgid, 1_000))) {
          probe.stdin.end();
          await probeClosed;
          throw ambiguousDarwinProcessGroupError(pgid);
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

export async function acquire(className, options = {}) {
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
    capacity = classCapacity(className, env);
    root = lockRoot(cwd, env, className);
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

  try {
    await reapStale(root, className, perlPath, waitDeadline);
  } catch (error) {
    if (error?.code === AMBIGUOUS_DARWIN_PROCESS_GROUP || error?.code === DARWIN_GROUP_IDENTITY_REQUIRED) throw error;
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
    release: async () => {
      if (!acquired || released || closed) return;
      released = true;
      try {
        child.stdin.write('RELEASE\n');
      } catch {
        return;
      }
      await Promise.race([
        new Promise((resolve) => child.once('close', resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (!closed) child.kill('SIGTERM');
    },
    registerGroup: async (pgid, groupIdentityToken = null) => {
      if (!handle.protected || !Number.isInteger(pgid) || pgid <= 1) return false;
      if (process.platform === 'darwin') {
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
            'Darwin process-group registration requires a live detached group leader with the matching title identity'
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
          onWait({ className, waitedMs: Date.now() - startedAt, holders: readHolderFiles(root, className) });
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
      onWait({ className, waitedMs: Date.now() - startedAt, holders });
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

export async function acquireMany(classes, options = {}) {
  const handles = [];
  const acquireLock = options.acquireLock ?? acquire;
  for (const className of classes) {
    let handle;
    try {
      handle = await acquireLock(className, options);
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
  let released = false;
  return {
    handles,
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
    release: async () => {
      if (released) return;
      released = true;
      for (const handle of [...handles].reverse()) await handle.release();
    },
  };
}

export function listHolders({ className, cwd = process.cwd(), env = process.env } = {}) {
  if (className) return readHolderFiles(lockRoot(cwd, env, className), className);
  return ['e2e', 'heavy', 'land', 'suite'].flatMap((name) => readHolderFiles(lockRoot(cwd, env, name), name));
}
