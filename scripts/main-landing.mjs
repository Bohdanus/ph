#!/usr/bin/env node
/**
 * Own and report the shared main landing operation.
 *
 * A prepared merge occupies main before commit. This wrapper holds a durable owner
 * record across both the merge and reviewed commit, heartbeats while child commands
 * run, and starts a detached watcher for alerts and the exact stale AUTO_MERGE fallback.
 * Other landing state is never taken over based on age alone.
 */

import { hasLandLock } from './lib/ph-lock/land-context.mjs';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { readMergeHeadRefs, resolveWorktree } from './main-worktree-guard.mjs';
import { readOperations, unmergedPaths } from './lib/git-operation-state.mjs';
import { isNativeChatId } from './lib/native-chat-id.mjs';
import { samePath } from './lib/path-identity.mjs';
import { isProcessGroupIdentity, setProcessGroupIdentityTitle } from './lib/ph-lock/group-identity.mjs';
import {
  pidExists,
  processRuntimeScopeToken,
  processStartToken,
  recordedProcessIsAlive,
} from './lib/process-identity.mjs';
import { isProjectMainWorktree } from './merge-takeover-guard.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';
import { cleanupStaleLandingToken, landCas, recordCasShadow, runCasShadow } from './lib/landing/cas.mjs';
import { convergeCheckout, freezeCheckout, freezeStatus, thawCheckout } from './lib/landing/converge.mjs';
import { buildLandingMessage } from './lib/landing/message.mjs';
import {
  BLOCK_KINDS,
  OBSERVATION_KEYS,
  BLOCKED_MARKER_MIN_INTERVAL_MS,
  RECOVERY_WINDOW_MS,
  classifyMergeBlock,
  evaluateRecoveryWindow,
  isAutoMergeRecoveryReady,
  mayPostRecoverableNote,
  isOrderedObservation,
  observeSignature,
  recoveryCommand,
  summarizeFullStatus,
} from './lib/landing/blocked-recovery.mjs';
import { recordLandingBlocker } from './lib/landing/blocker-report.mjs';
import { confirmFencedOutcome, loadLandingAuthority, prepareLandingFence } from './lib/landing/fenced-landing.mjs';
import { acquire as acquirePhLock, DARWIN_GROUP_IDENTITY_REQUIRED } from './lib/ph-lock/index.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { assertNativeWslCheckout, assertNativeWslDesignation, assertNativeWslRoster } from './lib/wsl-task-fleet.mjs';
const OWNER_FILE = 'owner.json';
const LOCK_DIR = 'main-landing-occupancy';
const HEARTBEAT_MS = 30_000;
const WATCH_POLL_MS = 30_000;
const WATCHER_READ_RETRY_MAX = 3;
const WATCHER_READ_RETRY_BASE_MS = 500;
const WATCHER_READY_TIMEOUT_MS = 10_000;
const AUTO_MERGE_RECOVERY_MS = RECOVERY_WINDOW_MS;
const AUTO_MERGE_OBSERVATION_GAP_MS = WATCH_POLL_MS * 3;
const PENDING_RECOVERY_EXIT = 75;
const FAILURE_LOG_MAX_BYTES = 256 * 1024;
const FAILURE_LOG_MAX_LINES = 128;
const FAILURE_LOG_MAX_LINE_CHARS = 512;
const FAILURE_LOG_LOCK_FILE = 'alert-failures.lock';
const FAILURE_LOG_LOCK_MAX_BYTES = 4096;
const FAILURE_LOG_LOCK_RETRY_ATTEMPTS = 100;
const FAILURE_LOG_LOCK_RETRY_MS = 10;
const OWNER_CONTROL_LOCK_BUSY_ERROR = 'main landing owner-control lock is held or its process liveness is unknown';
const INVALID_TIMESTAMP_ALERT = 'invalid-timestamp';
const ALERTS = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 240, label: '4 hours' },
];
const HEX_OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;
const SCRIPT_PATH = fileURLToPath(import.meta.url);

const USAGE = [
  'Usage:',
  '  node scripts/main-landing.mjs land --main-sha SHA --incoming-sha SHA --tree-sha SHA --branch BRANCH --chat ID',
  '  node scripts/main-landing.mjs status [--json]',
  '  node scripts/main-landing.mjs takeover --token ID --branch BRANCH --chat ID --model MODEL [--reasoning LEVEL] --confirm-owner-stopped --confirm-chat-dead --confirm-paid-actor [--confirm-owner-pid-reused] [--confirm-child-pid-reused]',
  '  node scripts/main-landing.mjs release-stale --token ID --confirm-owner-stopped',
  '  node scripts/main-landing.mjs recover-blocked --token ID --chat ID --model MODEL [--reasoning LEVEL] --confirm-owner-stopped --confirm-paid-actor',
  '  node scripts/main-landing.mjs release-incomplete --confirm-holder-stopped --confirm-no-other-recovery',
  '  node scripts/main-landing.mjs clear-control-lock --confirm-control-process-stopped --confirm-no-other-recovery',
  '  node scripts/main-landing.mjs heartbeat --token ID --step TEXT',
  '  node scripts/main-landing.mjs release --token ID',
  'A persistent orphan AUTO_MERGE is retried from a replacement main worktree after 15 continuous minutes.',
  'recover-blocked (paid, confirmed actor only) recovers a clean prepared MERGE_HEAD or orphan AUTO_MERGE the same way.',
  'Exit 75 means the pinned landing is pending that failover, not that it has landed.',
  'Other landing leases are never taken over based on age alone.',
].join('\n');

function gitResult(args, cwd = process.cwd(), env = process.env) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('git ' + args.join(' ') + ': ' + result.error.message);
  return {
    status: result.status ?? 1,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

function gitText(args, cwd = process.cwd(), env = process.env) {
  const result = gitResult(args, cwd, env);
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git command failed').trim());
  }
  return result.stdout.trim();
}

function gitConfigValue(key, cwd) {
  const result = gitResult(['config', '--local', '--get', key], cwd);
  if (result.status === 0) return result.stdout.trim();
  if (result.status === 1) return null;
  throw new Error((result.stderr || result.stdout || 'could not read Git config').trim());
}

function exactStatInteger(value) {
  if (typeof value === 'bigint') return value;
  return Number.isSafeInteger(value) ? BigInt(value) : null;
}

function sameStatIdentity(left, right) {
  const leftDevice = exactStatInteger(left.dev);
  const rightDevice = exactStatInteger(right.dev);
  const leftInode = exactStatInteger(left.ino);
  const rightInode = exactStatInteger(right.ino);
  return (
    leftDevice !== null &&
    rightDevice !== null &&
    leftInode !== null &&
    rightInode !== null &&
    leftDevice === rightDevice &&
    leftInode === rightInode
  );
}

function resolvePath(value, base) {
  if (!value) return null;
  return resolve(isAbsolute(value) ? value : join(base, value));
}

function sameDirectory(left, right) {
  if (samePath(left, right)) return true;
  try {
    const leftStats = statSync(left, { bigint: true });
    const rightStats = statSync(right, { bigint: true });
    return (
      leftStats.isDirectory() &&
      rightStats.isDirectory() &&
      leftStats.dev !== 0n &&
      rightStats.dev !== 0n &&
      leftStats.ino !== 0n &&
      rightStats.ino !== 0n &&
      leftStats.dev === rightStats.dev &&
      leftStats.ino === rightStats.ino
    );
  } catch {
    return false;
  }
}

export function resolvePaths(cwd = process.cwd()) {
  assertNativeWslCheckout(cwd, { roster: false });
  const registeredGitDir = gitConfigValue('ph.mainWorktreeGitDir', cwd);
  const registeredPath = gitConfigValue('ph.mainWorktreePath', cwd);
  if (!registeredGitDir || !registeredPath) {
    throw new Error('the designated main worktree is not registered; run the repository hook installer from main');
  }
  const windowsPath = /^[a-z]:[\\/]/i.test(registeredPath) || /^\\\\/.test(registeredPath);
  const posixPath = /^\/(?!\/)/.test(registeredPath);
  if ((windowsPath && process.platform !== 'win32') || (posixPath && process.platform === 'win32')) {
    throw new Error(
      'the Node runtime does not match the registered main path; use the Git and Node runtime that owns this checkout'
    );
  }
  if (!isAbsolute(registeredGitDir) || !isAbsolute(registeredPath)) {
    throw new Error('registered main worktree paths must be absolute; reinstall hooks from the matching main checkout');
  }
  assertNativeWslDesignation(registeredPath, registeredGitDir);
  const current = resolveWorktree(cwd);
  if (!current?.commonDir) throw new Error('cannot identify this checkout common Git directory');
  const commonRaw = gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  const commonDir = resolvePath(commonRaw, cwd);
  const mainGitDir = resolvePath(registeredGitDir, cwd);
  const mainPath = resolvePath(registeredPath, cwd);
  let registeredCommonDir;
  let actualMainGitDir;
  let actualMainPath;
  try {
    registeredCommonDir = resolvePath(
      gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], mainPath),
      mainPath
    );
    actualMainGitDir = resolvePath(gitText(['rev-parse', '--absolute-git-dir'], mainPath), mainPath);
    actualMainPath = resolvePath(gitText(['rev-parse', '--show-toplevel'], mainPath), mainPath);
  } catch {
    throw new Error(
      'registered main worktree cannot be verified against this repository; preserve state and repair the shared main-worktree registration'
    );
  }
  if (
    !sameDirectory(registeredCommonDir, commonDir) ||
    !sameDirectory(actualMainGitDir, mainGitDir) ||
    !sameDirectory(actualMainPath, mainPath)
  ) {
    throw new Error(
      'registered main worktree does not belong to this repository; preserve state and repair the shared main-worktree registration'
    );
  }
  const registeredIdentity = gitConfigValue('ph.mainWorktreeIdentity', cwd);
  let currentMainIdentity = null;
  try {
    currentMainIdentity = readFileSync(join(mainGitDir, 'kilo-main-worktree-identity'), 'utf8').trim() || null;
  } catch {
    // A missing or unreadable identity marker cannot establish this worktree's registration.
  }
  if (!registeredIdentity || currentMainIdentity !== registeredIdentity) {
    throw new Error(
      'registered main worktree identity does not match its private git directory; preserve state and reinstall hooks from main'
    );
  }
  return {
    cwd,
    commonDir,
    mainGitDir,
    mainPath,
    mainIdentity: registeredIdentity,
    lockDir: join(commonDir, LOCK_DIR),
    archiveDir: join(commonDir, 'main-landing-archive'),
  };
}

function ownerPath(paths) {
  return join(paths.lockDir, OWNER_FILE);
}

function readOwner(paths) {
  const file = ownerPath(paths);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('the main landing owner record is unreadable: ' + (error?.message ?? String(error)));
  }
}

const sleepFor = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

async function readOwnerForWatcher(paths, { sleep = sleepFor, readOwnerImpl = readOwner } = {}) {
  const logFailure = (message) => {
    try {
      appendFailureLog(paths, message);
    } catch {
      // Failure-log contention or I/O must not skip the owner-read retry sequence.
    }
  };

  for (let attempt = 1; attempt <= WATCHER_READ_RETRY_MAX; attempt += 1) {
    try {
      return { ok: true, owner: readOwnerImpl(paths) };
    } catch (error) {
      logFailure(
        'watcher readOwner failed (attempt ' +
          attempt +
          '/' +
          WATCHER_READ_RETRY_MAX +
          '): ' +
          (error?.message ?? String(error))
      );
      if (attempt === WATCHER_READ_RETRY_MAX) {
        logFailure('watcher: readOwner failed ' + WATCHER_READ_RETRY_MAX + ' consecutive times; exiting');
        return { ok: false, error };
      }
      await sleep(WATCHER_READ_RETRY_BASE_MS * attempt);
    }
  }
  return { ok: false, error: new Error('watcher readOwner retry loop exited unexpectedly') };
}

function readControlLock(paths) {
  const file = join(paths.lockDir, 'owner-control.lock');
  if (!existsSync(file)) return null;
  try {
    const lock = JSON.parse(readFileSync(file, 'utf8'));
    return { ...lock, processState: processState(lock) };
  } catch {
    return { unreadable: true };
  }
}

function writeAtomic(file, value) {
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temporary, file);
}

function writeOwner(paths, owner) {
  if (!existsSync(paths.lockDir)) throw new Error('main landing lease directory disappeared');
  writeAtomic(ownerPath(paths), owner);
}

function ageMs(owner, now = Date.now()) {
  const started = Date.parse(owner.occupiedSince ?? owner.startedAt ?? '');
  return Number.isFinite(started) ? Math.max(0, now - started) : Number.NaN;
}

function formatAge(milliseconds) {
  if (!Number.isFinite(milliseconds)) return 'unknown age';
  const totalMinutes = Math.floor(milliseconds / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? hours + 'h ' + minutes + 'm' : totalMinutes + 'm';
}

function safeText(value, max = 160) {
  return String(value ?? 'unknown')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, max);
}

function alertText(value, max = 120) {
  return safeText(value, max).replace(/[^\x20-\x7e]/g, '?');
}

function sameRuntime(owner, { host = hostname(), platform = process.platform, runtimeScopeToken } = {}) {
  if (String(owner?.host ?? '').toLowerCase() !== host.toLowerCase() || owner?.platform !== platform) return false;
  if (platform !== 'linux') return true;
  const currentScopeToken = runtimeScopeToken === undefined ? processRuntimeScopeToken() : runtimeScopeToken;
  return typeof owner?.runtimeScopeToken === 'string' && owner.runtimeScopeToken === currentScopeToken;
}

export function recordedPidStates(
  owner,
  { exists = pidExists, startToken = processStartToken, host, platform, runtimeScopeToken } = {}
) {
  if (!sameRuntime(owner, { host, platform, runtimeScopeToken })) return { owner: null, child: null };
  return {
    owner:
      Number.isSafeInteger(owner?.pid) && owner.pid > 0
        ? recordedProcessIsAlive(owner.pid, owner.pidStartToken, { exists, startToken })
        : null,
    child:
      Number.isSafeInteger(owner?.childPid) && owner.childPid > 0
        ? recordedProcessIsAlive(owner.childPid, owner.childStartToken, { exists, startToken })
        : null,
  };
}

/** True when the recorded lander, or the child it started, is a running process (not merely unknown). */
function landerIsRunning(lease) {
  const pids = recordedPidStates(lease?.owner);
  return pids.owner === true || pids.child === true;
}

function processState(owner) {
  const pids = recordedPidStates(owner);
  if (!sameRuntime(owner)) return 'unknown: different host or runtime';
  const states = [pids.owner, pids.child].filter((state) => state !== null);
  if (states.length === 0) return 'unknown: chat owner has no local process id';
  if (states.includes(true)) return 'alive';
  if (states.every((state) => state === false)) return 'recorded PIDs are not running; check descendants';
  return 'unknown';
}

/** How many porcelain entries a blocked-state report keeps for display; classification never uses the cap. */
const STATUS_DISPLAY_CAP = 100;

function mainGitState(paths) {
  // Read-only on purpose: neither probe may refresh and rewrite the designated
  // checkout's index. `status` honours `--no-optional-locks`; `git diff` does not, so
  // the unmerged paths come from `ls-files --unmerged` via `unmergedPaths`.
  const status = gitResult([
    '-C',
    paths.mainPath,
    '--no-optional-locks',
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
  ]);
  if (status.status !== 0) throw new Error((status.stderr || status.stdout || 'main status failed').trim());
  let unmerged;
  try {
    unmerged = unmergedPaths(paths.mainPath);
  } catch (error) {
    throw new Error(String(error?.stderr || error?.message || 'unmerged-path check failed').trim());
  }
  // Every line of the successful response is classified BEFORE the display cap, so a clean prepared
  // merge with more than STATUS_DISPLAY_CAP staged paths is judged on all of its paths and not on the
  // first hundred (PEWORK-1405). The porcelain v1 contract keeps one entry per line: a path with a
  // space, tab or newline is quoted onto its own line and a rename is a single `R  old -> new` line.
  const statusLines = status.stdout.split('\n').filter(Boolean);
  return {
    branch: gitText(['-C', paths.mainPath, 'symbolic-ref', '--short', 'HEAD']),
    operations: readOperations(paths.mainGitDir),
    dirty: status.stdout.trim().length > 0,
    statusEntries: statusLines.slice(0, STATUS_DISPLAY_CAP),
    statusEntryCount: statusLines.length,
    statusSummary: summarizeFullStatus(statusLines),
    unmerged,
  };
}

export function isOrphanAutoMergeState(state) {
  return (
    state?.branch === 'main' &&
    Array.isArray(state.operations) &&
    state.operations.length === 1 &&
    state.operations[0]?.operation === null &&
    state.operations[0]?.marker === 'AUTO_MERGE'
  );
}

export function formatOperationSummary(operations) {
  return (
    operations
      .map((entry) =>
        typeof entry?.operation === 'string'
          ? `${entry.operation}:${entry.marker}`
          : `${entry?.marker ?? 'Unknown'} marker without a primary operation marker`
      )
      .join(', ') || 'none'
  );
}

function orphanAutoMergeSignature(paths, state) {
  if (!isOrphanAutoMergeState(state)) return null;
  let marker;
  try {
    marker = readFileSync(join(paths.mainGitDir, 'AUTO_MERGE'), 'utf8').trim();
  } catch {
    return null;
  }
  if (!HEX_OBJECT_ID.test(marker)) return null;
  const head = gitResult(['-C', paths.mainPath, 'rev-parse', 'HEAD^{commit}']);
  if (head.status !== 0) return null;
  const tree = gitResult(['-C', paths.mainPath, 'cat-file', '-e', marker + '^{tree}']);
  if (tree.status !== 0) return null;
  return head.stdout.trim() + ':' + marker;
}

export function observeOrphanAutoMerge(owner, state, signature, now = Date.now()) {
  return observeSignature(
    owner,
    OBSERVATION_KEYS[BLOCK_KINDS.ORPHAN_AUTO_MERGE],
    isOrphanAutoMergeState(state) ? signature : null,
    now,
    AUTO_MERGE_OBSERVATION_GAP_MS
  );
}

export function resetOrphanAutoMergeFailover(owner, state, signature, now = Date.now()) {
  const next = {
    ...owner,
    owner: { ...(owner.previousOwner ?? owner.owner), childPid: null, childStartToken: null },
    autoMergeFailoverAttempted: false,
    step: 'replacement creation failed before a new worktree existed; restarting the AUTO_MERGE observation window',
    heartbeatAt: new Date(now).toISOString(),
  };
  delete next.previousOwner;
  delete next.autoMergeFailoverStartedAt;
  delete next.autoMergeRecoveryPath;
  delete next.autoMergeObservedSince;
  delete next.autoMergeLastObservedAt;
  delete next.autoMergeSignature;
  return observeOrphanAutoMerge(next, state, signature, now);
}

/**
 * Whether this lease must be left alone because its landing already happened, or may have: `blockedRecoveryLandedSha`
 * records the landed commit, `landingUnverified` records a landing whose result could not be read back from Git.
 * Nothing automatic recovers, retries or releases such a lease; only the owner-confirmed `release-stale` ends it.
 */
function holdsLanding(owner) {
  return Boolean(owner?.blockedRecoveryLandedSha) || owner?.landingUnverified === true;
}

/**
 * What a lease records about a landing, in one sentence, or '' for a lease that records none. The owner-confirmed
 * actions and the board alerts quote it, so whoever ends or takes over such a lease is told what it holds.
 */
function landingRecordText(owner) {
  if (owner?.blockedRecoveryLandedSha) {
    return (
      'The lease records that the pinned landing commit LANDED as ' + safeText(owner.blockedRecoveryLandedSha) + '.'
    );
  }
  if (owner?.landingUnverified === true) {
    return 'The lease records a landing that Git could not confirm, so main may have moved.';
  }
  return '';
}

/** What to do once a lease that recorded a landing (see `landingRecordText`) has been ended by an owner-confirmed action. */
function afterEndingLandingText(owner) {
  if (owner.landingUnverified === true && !owner.blockedRecoveryLandedSha) {
    return (
      ' Before any new landing, check that refs/heads/main is still ' +
      safeText(owner.mainSha ?? 'the reviewed main tip', 80) +
      ' (nothing landed) or that its parents and tree read "' +
      pinnedLandingValues(owner) +
      '" (it landed), then run `npm run main:freeze`.'
    );
  }
  return ' Run `npm run main:freeze` next; do not repeat the landing.';
}

/** The parents and tree that the pinned landing commit has once it is on main, as `git show --format="%P %T"` prints them. */
function pinnedLandingValues(pins) {
  return [pins?.mainSha, pins?.incomingSha, pins?.treeSha].map((value) => safeText(value ?? '?', 80)).join(' ');
}

/** The owner-confirmed action that ends a lease: release-stale for a landing lease, release once it was taken over. */
function endLeaseCommand(leaseId, { recovery = false } = {}) {
  return recovery
    ? '`npm run main:landing -- release --token ' +
        leaseId +
        '` (the lease was taken over, so release-stale no longer applies)'
    : '`npm run main:landing -- release-stale --token ' + leaseId + ' --confirm-owner-stopped`';
}

export function canRecoverOrphanAutoMerge(owner, now = Date.now(), pids = recordedPidStates(owner?.owner)) {
  const since = Date.parse(owner?.autoMergeObservedSince ?? '');
  const last = Date.parse(owner?.autoMergeLastObservedAt ?? '');
  const childStopped = owner?.owner?.childPid == null ? true : pids.child === false;
  const recoveryReady = isAutoMergeRecoveryReady(owner);
  return (
    owner?.mode === 'landing' &&
    recoveryReady &&
    !owner.autoMergeFailoverAttempted &&
    !holdsLanding(owner) &&
    HEX_OBJECT_ID.test(owner.mainSha ?? '') &&
    HEX_OBJECT_ID.test(owner.incomingSha ?? '') &&
    HEX_OBJECT_ID.test(owner.treeSha ?? '') &&
    typeof owner.autoMergeSignature === 'string' &&
    typeof owner.owner?.branch === 'string' &&
    owner.owner.branch.length > 0 &&
    typeof owner.owner?.chatId === 'string' &&
    owner.owner.chatId.length > 0 &&
    isOrderedObservation(since, last, now) &&
    now - since >= AUTO_MERGE_RECOVERY_MS &&
    now - last <= AUTO_MERGE_OBSERVATION_GAP_MS &&
    pids.owner === false &&
    childStopped
  );
}

function alertMarker(paths, key) {
  const label =
    typeof key === 'number' && ALERTS.some((alert) => alert.minutes === key)
      ? key + 'm'
      : key === INVALID_TIMESTAMP_ALERT
        ? key
        : null;
  if (!label) throw new Error('unsupported main landing alert key');
  return join(paths.lockDir, 'alert-' + label + '.json');
}

function isValidAlertMarker(alert) {
  if (!alert || typeof alert !== 'object' || Array.isArray(alert)) return false;
  const hasLeaseId = typeof alert.leaseId === 'string' && alert.leaseId.trim().length > 0;
  if (!hasLeaseId) return false;

  if (alert.status === 'pending') {
    return (
      typeof alert.host === 'string' &&
      alert.host.trim().length > 0 &&
      typeof alert.platform === 'string' &&
      alert.platform.length > 0 &&
      Number.isSafeInteger(alert.pid) &&
      alert.pid > 0 &&
      typeof alert.startedAt === 'string' &&
      Number.isFinite(Date.parse(alert.startedAt))
    );
  }

  if (alert.status === 'sent') {
    return (
      typeof alert.sentAt === 'string' &&
      Number.isFinite(Date.parse(alert.sentAt)) &&
      typeof alert.message === 'string' &&
      alert.message.length > 0
    );
  }

  return false;
}

function readAlert(paths, key) {
  const file = alertMarker(paths, key);
  if (!existsSync(file)) return null;
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch {
    return { status: 'unreadable' };
  }
  let alert;
  try {
    alert = JSON.parse(contents);
  } catch {
    return { status: 'corrupt' };
  }
  return isValidAlertMarker(alert) ? alert : { status: 'corrupt' };
}

export function claimAlert(paths, owner, key) {
  if (typeof owner?.leaseId !== 'string' || !owner.leaseId.trim()) return false;
  let controlLock;
  try {
    controlLock = acquireRecoveryControl(paths, owner);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('main landing owner-control lock')) return false;
    throw error;
  }
  try {
    const file = alertMarker(paths, key);
    const existing = readAlert(paths, key);
    if (existing?.status === 'sent') return false;
    if (existing?.status === 'pending') {
      const reporter = {
        host: existing.host,
        platform: existing.platform,
        runtimeScopeToken: existing.runtimeScopeToken,
        pid: existing.pid,
        pidStartToken: existing.pidStartToken,
      };
      if (sameRuntime(reporter)) {
        if (recordedProcessIsAlive(reporter.pid, reporter.pidStartToken, { exists: pidExists }) !== false) return false;
      } else {
        const pendingSince = Date.parse(existing.startedAt ?? '');
        if (!Number.isFinite(pendingSince) || Date.now() - pendingSince < 60_000) return false;
      }
      try {
        rmSync(file, { force: true });
      } catch {
        return false;
      }
    } else if (existing?.status === 'corrupt') {
      try {
        rmSync(file, { force: true });
      } catch {
        return false;
      }
    }
    try {
      writeFileSync(
        file,
        JSON.stringify({
          status: 'pending',
          leaseId: owner.leaseId,
          host: hostname(),
          platform: process.platform,
          runtimeScopeToken: processRuntimeScopeToken(),
          pid: process.pid,
          pidStartToken: processStartToken(process.pid),
          startedAt: new Date().toISOString(),
        }),
        { flag: 'wx', mode: 0o600 }
      );
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    rmSync(controlLock, { force: true });
  }
}

function boardNote(paths, message) {
  const boardScript = join(dirname(paths.commonDir), 'scripts', 'agent-board.mjs');
  const result = spawnSync(process.execPath, [boardScript, 'note', message], {
    cwd: dirname(paths.commonDir),
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return !result.error && result.status === 0;
}

function alertMessage(owner, minutes) {
  const state = processState(owner);
  const line =
    'Main landing occupied for at least ' +
    (minutes === 15 ? '15 minutes' : '4 hours') +
    ': branch=' +
    alertText(owner.owner?.branch) +
    ', chat=' +
    alertText(owner.owner?.chatId) +
    ', script=' +
    alertText(owner.owner?.script) +
    ', scriptPath=' +
    alertText(owner.owner?.scriptPath) +
    ', pid=' +
    alertText(owner.owner?.pid) +
    ', childPid=' +
    alertText(owner.owner?.childPid) +
    ', step=' +
    alertText(owner.step) +
    ', process=' +
    alertText(state) +
    ', lease=' +
    alertText(owner.leaseId);
  const record = landingRecordText(owner);
  if (minutes === 15) {
    return (
      line +
      '. ' +
      (record ? record + ' ' : '') +
      'Other agents should report the blocker in their chat and continue unrelated work; do not wait or take over.'
    ).replace(/--/g, '- -');
  }
  if (record) {
    // The commit may already be on main, so the paid recovery path (which retries a landing) is not what this lease needs.
    const ending =
      owner.landingUnverified === true && !owner.blockedRecoveryLandedSha
        ? ' Do not run recover-blocked, and do not repeat the landing before refs/heads/main has been checked. End the lease with the owner-confirmed release-stale action (the release action once it was taken over) and then main:freeze only after refs/heads/main reads back as the pinned tip or as the landing commit; if it cannot be read, tell the coordinator and leave the lease.'
        : ' Do not run recover-blocked or the landing again. End the lease with the owner-confirmed release-stale action (the release action once it was taken over) and then main:freeze.';
    return (
      line +
      '. ' +
      record +
      ending +
      ' Check structured host session liveness without opening transcripts first; the main:landing status action prints the exact check of refs/heads/main and the next step once the owner/child process tree is confirmed stopped. A takeover is needed only when a recorded PID was reused by an unrelated process. Age alone grants no takeover.'
    ).replace(/--/g, '- -');
  }
  return (
    line +
    '. Check structured host session liveness without opening transcripts. If the owning chat is dead and the owner/child process tree is confirmed stopped, launch a paid recovery agent (a free agent only observes and reports). Preserve the worktree state before changing it; age alone grants no takeover.'
  ).replace(/--/g, '- -');
}

function invalidTimestampMessage(owner) {
  return (
    'Main landing lease timestamp is invalid or missing: branch=' +
    alertText(owner.owner?.branch) +
    ', chat=' +
    alertText(owner.owner?.chatId) +
    ', lease=' +
    alertText(owner.leaseId) +
    '. Lease age and recovery thresholds are unknown. Preserve the lease and main state while checking owner-session liveness and its process tree.'
  ).replace(/--/g, '- -');
}

export function readFailureLogLock(
  file,
  {
    lstatImpl = (candidate) => lstatSync(candidate, { bigint: true }),
    openImpl = openSync,
    fstatImpl = (descriptor) => fstatSync(descriptor, { bigint: true }),
    readImpl = readSync,
    closeImpl = closeSync,
  } = {}
) {
  let pathStat;
  try {
    pathStat = lstatImpl(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    throw error;
  }
  const pathLinks = exactStatInteger(pathStat.nlink);
  if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathLinks !== 1n) {
    throw new Error('main landing failure log lock is not a single-link regular file');
  }

  let descriptor;
  try {
    descriptor = openImpl(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatImpl(descriptor);
    const descriptorLinks = exactStatInteger(stat.nlink);
    if (!stat.isFile() || descriptorLinks === null || descriptorLinks > 1n) {
      throw new Error('main landing failure log lock is not a single-link regular file');
    }
    if (descriptorLinks === 0n || !sameStatIdentity(stat, pathStat)) {
      return { status: 'changing' };
    }
    const pathInode = exactStatInteger(pathStat.ino);
    if (pathInode === null || pathInode <= 0n || descriptorLinks !== 1n) {
      throw new Error('main landing failure log lock changed during inspection');
    }
    const size = exactStatInteger(stat.size);
    if (size === null || size <= 0n || size > BigInt(FAILURE_LOG_LOCK_MAX_BYTES)) {
      return { status: 'unreadable' };
    }

    const buffer = Buffer.alloc(Number(size));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readImpl(descriptor, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (count === 0) return { status: 'unreadable' };
      bytesRead += count;
    }
    let record;
    try {
      record = JSON.parse(buffer.toString('utf8'));
    } catch {
      return { status: 'unreadable' };
    }
    const valid =
      record &&
      typeof record === 'object' &&
      typeof record.token === 'string' &&
      /^[a-f0-9-]{36}$/i.test(record.token) &&
      Number.isInteger(record.pid) &&
      record.pid > 0 &&
      typeof record.host === 'string' &&
      record.host.length > 0 &&
      typeof record.platform === 'string' &&
      record.platform.length > 0 &&
      Number.isFinite(Date.parse(record.startedAt ?? ''));
    return valid ? { status: 'record', record } : { status: 'unreadable' };
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    throw error;
  } finally {
    if (descriptor !== undefined) closeImpl(descriptor);
  }
}

function waitForFailureLogLock(waitCell) {
  Atomics.wait(waitCell, 0, 0, FAILURE_LOG_LOCK_RETRY_MS);
}

function acquireOwnerControlForFailureLog(paths, waitCell) {
  for (let attempt = 0; attempt < FAILURE_LOG_LOCK_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return acquireRecoveryControl(paths, { leaseId: null });
    } catch (error) {
      if (error?.message !== OWNER_CONTROL_LOCK_BUSY_ERROR || attempt === FAILURE_LOG_LOCK_RETRY_ATTEMPTS - 1) {
        throw error;
      }
      waitForFailureLogLock(waitCell);
    }
  }
  throw new Error(OWNER_CONTROL_LOCK_BUSY_ERROR);
}

function acquireFailureLogLock(paths) {
  const file = join(paths.lockDir, FAILURE_LOG_LOCK_FILE);
  const waitCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const pidStartToken = processStartToken(process.pid);
  const runtimeScopeToken = processRuntimeScopeToken();
  if (!pidStartToken || (process.platform === 'linux' && !runtimeScopeToken)) {
    throw new Error('main landing failure log lock cannot identify its process; refusing the log write');
  }
  let lastObservedLockState = 'contended';
  const processStatesByToken = new Map();
  const failureLogProcessState = (record, refresh = false) => {
    if (!sameRuntime(record)) return null;
    const exists = pidExists(record.pid);
    if (exists === false) return false;
    if (exists !== true) return null;
    if (!refresh && processStatesByToken.has(record.token)) return processStatesByToken.get(record.token);
    const startToken = processStartToken(record.pid);
    const state = recordedProcessIsAlive(record.pid, record.pidStartToken, {
      exists: () => true,
      startToken: () => startToken,
    });
    processStatesByToken.set(record.token, state);
    return state;
  };

  for (let attempt = 0; attempt < FAILURE_LOG_LOCK_RETRY_ATTEMPTS; attempt += 1) {
    const record = {
      token: randomUUID(),
      pid: process.pid,
      pidStartToken,
      runtimeScopeToken,
      host: hostname(),
      platform: process.platform,
      startedAt: new Date().toISOString(),
    };
    try {
      writeFileSync(file, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
      return record;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    const inspected = readFailureLogLock(file);
    if (inspected.status === 'missing') {
      lastObservedLockState = 'changing';
      continue;
    }
    if (inspected.status === 'changing') {
      lastObservedLockState = 'changing';
      if (attempt < FAILURE_LOG_LOCK_RETRY_ATTEMPTS - 1) waitForFailureLogLock(waitCell);
      continue;
    }
    if (inspected.status === 'unreadable') {
      lastObservedLockState = 'unreadable';
      if (attempt < FAILURE_LOG_LOCK_RETRY_ATTEMPTS - 1) waitForFailureLogLock(waitCell);
      continue;
    }

    const existing = inspected.record;
    if (failureLogProcessState(existing) === false) {
      const controlLock = acquireOwnerControlForFailureLog(paths, waitCell);
      try {
        const current = readFailureLogLock(file);
        if (
          current.status === 'record' &&
          current.record.token === existing.token &&
          failureLogProcessState(current.record, true) === false
        ) {
          try {
            unlinkSync(file);
            lastObservedLockState = 'changing';
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            lastObservedLockState = 'changing';
          }
        } else if (current.status === 'unreadable') {
          lastObservedLockState = 'unreadable';
        } else if (current.status === 'record') {
          lastObservedLockState = failureLogProcessState(current.record, true) === false ? 'changing' : 'contended';
        } else {
          lastObservedLockState = 'changing';
        }
      } finally {
        rmSync(controlLock, { force: true });
      }
      continue;
    }

    lastObservedLockState = 'contended';
    if (attempt < FAILURE_LOG_LOCK_RETRY_ATTEMPTS - 1) waitForFailureLogLock(waitCell);
  }

  throw new Error(
    lastObservedLockState === 'unreadable'
      ? 'main landing failure log lock is unreadable; manual inspection required'
      : lastObservedLockState === 'changing'
        ? 'main landing failure log lock changed repeatedly; manual inspection required'
        : 'main landing failure log lock is held or its process liveness is unknown'
  );
}

function releaseFailureLogLock(paths, token) {
  const file = join(paths.lockDir, FAILURE_LOG_LOCK_FILE);
  const current = readFailureLogLock(file);
  if (current.status !== 'record' || current.record.token !== token) {
    throw new Error('main landing failure log lock changed; refusing to release it');
  }
  unlinkSync(file);
}

function appendFailureLog(paths, message) {
  const lock = acquireFailureLogLock(paths);
  try {
    appendFailureLogWhileLocked(paths, message);
  } finally {
    releaseFailureLogLock(paths, lock.token);
  }
}

function appendFailureLogWhileLocked(paths, message) {
  const file = join(paths.lockDir, 'alert-failures.log');
  const line = (new Date().toISOString() + ' ' + String(message).replace(/[\r\n]+/g, ' ')).slice(
    0,
    FAILURE_LOG_MAX_LINE_CHARS
  );
  const entry = Buffer.from(line + '\n', 'utf8');
  if (entry.length > FAILURE_LOG_MAX_BYTES) throw new Error('main landing failure log entry exceeds byte limit');
  const previousLimit = Math.max(0, FAILURE_LOG_MAX_BYTES - entry.length);
  let previous = Buffer.alloc(0);
  let descriptor;
  try {
    let pathStat;
    try {
      pathStat = lstatSync(file, { bigint: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (pathStat && !pathStat.isSymbolicLink()) {
      if (!pathStat.isFile()) throw new Error('main landing failure log is not a regular file');
      descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(descriptor, { bigint: true });
      if (!stat.isFile()) throw new Error('main landing failure log is not a regular file');
      const pathInode = exactStatInteger(pathStat.ino);
      const sameSingleLinkFile =
        pathInode !== null &&
        pathInode > 0n &&
        exactStatInteger(pathStat.nlink) === 1n &&
        exactStatInteger(stat.nlink) === 1n &&
        sameStatIdentity(stat, pathStat);
      const size = exactStatInteger(stat.size);
      const length =
        sameSingleLinkFile && size !== null && size <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Math.min(Number(size), previousLimit)
          : 0;
      if (length > 0) {
        const buffer = Buffer.alloc(length);
        const offset = Number(size) - length;
        let bytesRead = 0;
        while (bytesRead < length) {
          const count = readSync(descriptor, buffer, bytesRead, length - bytesRead, offset + bytesRead);
          if (count === 0) break;
          bytesRead += count;
        }
        const tail = buffer.subarray(0, bytesRead);
        if (offset === 0) {
          previous = tail;
        } else {
          const firstLineEnd = tail.indexOf(0x0a);
          if (firstLineEnd >= 0) previous = tail.subarray(firstLineEnd + 1);
        }
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ELOOP') throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }

  const lines = previous
    .toString('utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((previousLine) => previousLine.slice(0, FAILURE_LOG_MAX_LINE_CHARS))
    .slice(-(FAILURE_LOG_MAX_LINES - 1));
  lines.push(line);
  while (
    lines.length > FAILURE_LOG_MAX_LINES ||
    Buffer.byteLength(lines.join('\n') + '\n', 'utf8') > FAILURE_LOG_MAX_BYTES
  ) {
    lines.shift();
  }
  const contents = Buffer.from(lines.join('\n') + '\n', 'utf8');
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function deliverClaimedAlert(paths, owner, key, message, postNote) {
  const file = alertMarker(paths, key);
  if (postNote(paths, message)) {
    writeAtomic(file, {
      status: 'sent',
      leaseId: owner.leaseId,
      sentAt: new Date().toISOString(),
      message,
    });
  } else {
    try {
      appendFailureLog(paths, message);
    } finally {
      rmSync(file, { force: true });
    }
  }
}

export function notifyIfDue(paths, owner, now = Date.now(), postNote = boardNote) {
  const elapsed = ageMs(owner, now);
  if (!Number.isFinite(elapsed)) {
    if (!claimAlert(paths, owner, INVALID_TIMESTAMP_ALERT)) return;
    deliverClaimedAlert(paths, owner, INVALID_TIMESTAMP_ALERT, invalidTimestampMessage(owner), postNote);
    return;
  }
  for (const alert of ALERTS) {
    if (elapsed < alert.minutes * 60_000 || !claimAlert(paths, owner, alert.minutes)) continue;
    deliverClaimedAlert(paths, owner, alert.minutes, alertMessage(owner, alert.minutes), postNote);
  }
}

function cleanMain(paths) {
  const state = mainGitState(paths);
  return state.branch === 'main' && state.operations.length === 0 && !state.dirty && state.unmerged.length === 0;
}

/**
 * Release the landing lease. With `keepActiveLanding`, a lease that records a landing (or an unverified one) or whose
 * lander is still running is left in place and the call returns false: the check happens here, under the owner-control
 * lock, against the lease as it is now, because the caller's own reading of it may be older than a landing that was
 * recorded after it, and a lander that is still running may be about to record one (a clean checkout with no
 * AUTO_MERGE marker is what a landing that just committed looks like too). The automatic releases pass it; the
 * owner-confirmed ones do not.
 */
function releaseLock(paths, leaseId, { keepActiveLanding = false } = {}) {
  const controlLock = acquireRecoveryControl(paths, { leaseId });
  try {
    const current = readOwner(paths);
    if (!current || current.leaseId !== leaseId)
      throw new Error('main landing lease token changed; refusing to release it');
    if (keepActiveLanding && (holdsLanding(current) || landerIsRunning(current))) return false;
    if (!cleanMain(paths))
      throw new Error('main still has Git operation markers or dirty files; preserving the owner record');
    rmSync(paths.lockDir, { recursive: true, force: false });
    return true;
  } finally {
    if (existsSync(paths.lockDir)) rmSync(controlLock, { force: true });
  }
}

function acquireRecoveryControl(paths, owner, { selfProcessStartTokenImpl = processStartToken } = {}) {
  const lock = join(paths.lockDir, 'owner-control.lock');
  const pidStartToken = selfProcessStartTokenImpl(process.pid);
  const runtimeScopeToken = processRuntimeScopeToken();
  if (!pidStartToken) {
    throw new Error('main landing owner-control lock cannot identify its process; refusing the recovery operation');
  }
  if (process.platform === 'linux' && !runtimeScopeToken) {
    throw new Error(
      'main landing owner-control lock cannot identify its Linux process scope; refusing the recovery operation'
    );
  }
  const record = {
    leaseId: owner.leaseId,
    pid: process.pid,
    pidStartToken,
    runtimeScopeToken,
    host: hostname(),
    platform: process.platform,
    startedAt: new Date().toISOString(),
  };
  const create = () => writeFileSync(lock, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    create();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let existing;
    try {
      existing = JSON.parse(readFileSync(lock, 'utf8'));
    } catch {
      throw new Error('main landing owner-control lock is unreadable; manual inspection required');
    }
    const state = sameRuntime(existing)
      ? recordedProcessIsAlive(existing.pid, existing.pidStartToken, { exists: pidExists })
      : null;
    if (state === false) {
      throw new Error(
        'main landing owner-control lock belongs to a stopped process; inspect it before removing the lock'
      );
    }
    throw new Error('main landing owner-control lock is held or its process liveness is unknown');
  }
  return lock;
}

function ownerSummary(owner, paths) {
  const state = processState(owner.owner ?? {});
  const elapsed = ageMs(owner);
  const ageKnown = Number.isFinite(elapsed);
  const leaseIdKnown = typeof owner.leaseId === 'string' && owner.leaseId.trim().length > 0;
  return {
    occupied: true,
    mainPath: paths.mainPath,
    gitState: mainGitState(paths),
    ownerControl: readControlLock(paths),
    leaseId: owner.leaseId,
    leaseIdKnown,
    occupiedSince: owner.occupiedSince,
    age: formatAge(elapsed),
    ageKnown,
    timestampIntegrityAlert: readAlert(paths, INVALID_TIMESTAMP_ALERT)?.status ?? 'not sent',
    heartbeatAt: owner.heartbeatAt,
    step: owner.step,
    owner: owner.owner,
    processState: state,
    landedCommit: owner.blockedRecoveryLandedSha ?? null,
    landingUnverified: owner.landingUnverified === true,
    autoMergeRecovery:
      owner.autoMergeRecoveryReady || owner.autoMergeObservedSince || owner.autoMergeFailoverAttempted
        ? {
            observedSince: owner.autoMergeObservedSince ?? null,
            readyAt: owner.autoMergeRecoveryReadyAt ?? null,
            recoveryAfter: Math.round(AUTO_MERGE_RECOVERY_MS / 60_000) + ' continuous minutes',
            failoverAttempted: owner.autoMergeFailoverAttempted === true,
            originalPath: owner.originalMainPath ?? null,
            replacementPath: owner.autoMergeRecoveryPath ?? null,
          }
        : null,
    alerts: ALERTS.map((alert) => ({
      threshold: alert.label,
      status: readAlert(paths, alert.minutes)?.status ?? 'not sent',
    })),
  };
}

function landingMode() {
  const mode = process.env.PH_LANDING_MODE ?? 'legacy';
  if (!['legacy', 'cas'].includes(mode)) throw new Error('PH_LANDING_MODE must be legacy or cas');
  return mode;
}

function mainCheckoutStatus(paths, convergeError = null) {
  const headResult = gitResult(['rev-parse', '--verify', 'HEAD^{commit}'], paths.mainPath);
  const refResult = gitResult(['rev-parse', '--verify', 'refs/heads/main^{commit}'], paths.mainPath);
  const head = headResult.status === 0 ? headResult.stdout.trim() : null;
  const ref = refResult.status === 0 ? refResult.stdout.trim() : null;
  const freezeState = freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  return {
    behind: head !== null && ref !== null ? head !== ref : null,
    frozen: freezeState === 'frozen',
    freezeState,
    head,
    ref,
    ...(convergeError ? { convergeError } : {}),
  };
}

async function selfHealMainMirror(paths) {
  const operations = readOperations(paths.mainGitDir);
  const indexLockPath = join(paths.mainGitDir, 'index.lock');
  const headResult = gitResult(['rev-parse', '--verify', 'HEAD^{commit}'], paths.mainPath);
  const refResult = gitResult(['rev-parse', '--verify', 'refs/heads/main^{commit}'], paths.mainPath);
  // A registered but unborn repository is valid during initialization and in
  // diagnostic fixtures. It has no mirror commit to converge yet.
  if (headResult.status !== 0 || refResult.status !== 0) return null;
  const initialHead = headResult.stdout.trim();
  const initialRef = refResult.stdout.trim();
  const initialFreeze = freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  const needsConverge =
    initialHead !== initialRef || initialFreeze !== 'frozen' || operations.length > 0 || existsSync(indexLockPath);

  if (!needsConverge) {
    const state = mainGitState(paths);
    if (!state.dirty && state.unmerged.length === 0) return null;
  }
  if (readOwner(paths) || existsSync(paths.lockDir)) return 'landing lane is occupied; mirror update is deferred';

  const lock = hasLandLock
    ? null
    : await acquirePhLock('land', {
        cwd: paths.mainPath,
        command: 'main:landing status mirror maintenance',
        log: (line) => process.stderr.write(line + '\n'),
      });
  if (lock && !lock.protected) {
    await lock.release();
    return 'land lock is unavailable; mirror update is deferred';
  }
  try {
    if (readOwner(paths) || existsSync(paths.lockDir)) return 'landing lane became occupied; mirror update is deferred';
    const oldSha = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], paths.mainPath);
    const newSha = gitText(['rev-parse', '--verify', 'refs/heads/main^{commit}'], paths.mainPath);
    // With HEAD attached, advancing refs/heads/main also advances HEAD, even
    // when the index and worktree still represent the prior tree. Let converge
    // derive target^1 in that case; the index-tree check prevents overwriting
    // edits that do not match that expected parent.
    const checkoutBase = oldSha === newSha ? null : oldSha;
    const converged = convergeCheckout({
      cwd: paths.mainPath,
      gitDir: paths.mainGitDir,
      commonDir: paths.commonDir,
      oldSha: checkoutBase,
      newSha,
    });
    if (!converged.ok) return converged.reason ?? 'main converge did not complete';
    cleanupStaleLandingToken(paths.commonDir, newSha);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await lock?.release?.();
  }
}
async function showStatus(paths, json = false) {
  const mode = landingMode();
  await superviseWatcher(paths).catch(() => {});
  const owner = readOwner(paths);
  if (owner) {
    notifyIfDue(paths, owner);
    const blockedRecovery = safeBlockedRecoveryReport(paths, owner);
    const summary = { ...ownerSummary(owner, paths), mode, mainCheckout: mainCheckoutStatus(paths), blockedRecovery };
    if (json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    else {
      process.stdout.write(
        'main landing occupied for ' +
          summary.age +
          [
            summary.leaseIdKnown ? null : 'missing lease ID',
            summary.ageKnown ? null : 'invalid or missing lease timestamp',
          ]
            .filter(Boolean)
            .map((warning) => ' (' + warning + ')')
            .join('') +
          ' by ' +
          safeText(owner.owner?.script) +
          ' on ' +
          safeText(owner.owner?.branch) +
          ' at ' +
          safeText(paths.mainPath) +
          ' (chat ' +
          safeText(owner.owner?.chatId) +
          ', path ' +
          safeText(owner.owner?.scriptPath) +
          ', pid ' +
          safeText(owner.owner?.pid) +
          ', child ' +
          safeText(owner.owner?.childPid) +
          ', step ' +
          safeText(owner.step) +
          (summary.autoMergeRecovery
            ? ', AUTO_MERGE observed since ' +
              safeText(summary.autoMergeRecovery.observedSince ?? 'unknown') +
              ', replacement ' +
              safeText(summary.autoMergeRecovery.replacementPath ?? 'not created')
            : '') +
          ', process ' +
          safeText(summary.processState) +
          ', git ' +
          safeText(summary.gitState.branch) +
          '/' +
          (summary.gitState.operations.map((entry) => entry.marker).join(',') || 'no operation') +
          (summary.gitState.dirty ? ', dirty' : ', clean') +
          ', unmerged ' +
          summary.gitState.unmerged.length +
          ', owner-control ' +
          (summary.ownerControl
            ? summary.ownerControl.unreadable
              ? 'unreadable'
              : safeText(summary.ownerControl.processState) + ' pid ' + safeText(summary.ownerControl.pid)
            : 'free') +
          '). Lease ' +
          owner.leaseId +
          '.\n'
      );
      if (summary.landedCommit) {
        process.stdout.write(
          'the pinned landing commit already LANDED as ' +
            safeText(summary.landedCommit) +
            '. ' +
            landedNextAction(owner.leaseId, {
              ordinary: owner.landedByOrdinaryLanding === true,
              recovery: owner.mode === 'recovery',
            }) +
            '\n'
        );
      }
      if (summary.landingUnverified) {
        process.stdout.write(
          'a landing may have happened and Git could not confirm what main holds, so main may have moved. ' +
            unverifiedNextAction(owner.leaseId, owner, {
              ordinary: !owner.autoMergeRecoveryPath,
              recovery: owner.mode === 'recovery',
            }) +
            '\n'
        );
      }
      if (blockedRecovery) process.stdout.write(formatBlockedRecovery(blockedRecovery) + '\n');
    }
    return 0;
  }

  const initialLeaseDirectory = existsSync(paths.lockDir);
  const convergeError = mode === 'cas' ? await selfHealMainMirror(paths) : null;
  const state = mainGitState(paths);
  const leaseDirectory = initialLeaseDirectory || existsSync(paths.lockDir);
  const controlLock = readControlLock(paths);
  const occupied = leaseDirectory || state.operations.length > 0 || state.dirty || state.unmerged.length > 0;
  const summary = {
    occupied,
    mode,
    mainCheckout: mainCheckoutStatus(paths, convergeError),
    mainPath: paths.mainPath,
    owner: null,
    leaseDirectory,
    ownerControl: controlLock,
    branch: state.branch,
    operations: state.operations,
    dirty: state.dirty,
    unmerged: state.unmerged,
  };
  if (json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  else if (leaseDirectory) {
    process.stdout.write(
      'main landing at ' +
        safeText(paths.mainPath) +
        ' has an owner lease directory but no readable owner record; owner-control=' +
        (controlLock
          ? controlLock.unreadable
            ? 'unreadable'
            : safeText(controlLock.processState) + ' pid ' + safeText(controlLock.pid)
          : 'not present') +
        '. After confirming the holder process tree has stopped, use release-incomplete only if the directory contains expected owner-record temporary files and main is clean; otherwise preserve it for recovery.\n'
    );
  } else if (occupied) {
    process.stdout.write(
      'main landing at ' +
        safeText(paths.mainPath) +
        ' has unowned Git state; owner is unknown. branch=' +
        state.branch +
        ', operations=' +
        formatOperationSummary(state.operations) +
        ', dirty=' +
        state.dirty +
        ', unmerged=' +
        state.unmerged.length +
        '. Preserve and inspect it; do not start another landing.\n'
    );
  } else {
    process.stdout.write(
      'main landing at ' + safeText(paths.mainPath) + ' is free; no owner record or Git operation is present.\n'
    );
  }
  return 0;
}

function parseOptions(args) {
  const options = { flags: new Set() };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) throw new Error('unexpected argument: ' + arg);
    const name = arg.slice(2);
    if (
      [
        'confirm-owner-stopped',
        'confirm-chat-dead',
        'confirm-owner-pid-reused',
        'confirm-child-pid-reused',
        'confirm-holder-stopped',
        'confirm-control-process-stopped',
        'confirm-no-other-recovery',
        'confirm-paid-actor',
        'json',
      ].includes(name)
    ) {
      options.flags.add(name);
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(arg + ' requires a value');
    if (options[name] !== undefined) throw new Error(arg + ' may be supplied only once');
    options[name] = value;
    index += 1;
  }
  return options;
}

function requireNonEmpty(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || value.trim() === '' || /[\r\n]/.test(value)) {
    throw new Error('--' + name + ' must be a non-empty single-line value');
  }
  return value.trim();
}

/** What the lease owner record calls the paid agent that holds a takeover. */
const RECOVERY_AGENT = 'paid recovery agent';

/**
 * The agent behind a paid recovery command: a native chat ID, the model it runs on and, when its provider has one, a
 * reasoning level. These are assertions, not host authentication, and any paid model may do the recovery. What keeps a
 * free agent out is the explicit `--confirm-paid-actor` each command also requires, which only a paid, confirmed
 * launcher can give truthfully.
 */
function recoveryActor(options) {
  return {
    chatId: requireNativeChatId(options),
    model: requireNonEmpty(options, 'model'),
    reasoning: options.reasoning === undefined ? null : requireNonEmpty(options, 'reasoning'),
  };
}

const actorModelText = ({ model, reasoning }) => safeText(model) + (reasoning ? ' ' + safeText(reasoning) : '');

function requireNativeChatId(options) {
  const value = options.chat;
  if (typeof value !== 'string' || !isNativeChatId(value)) {
    throw new Error('--chat must be a native Kilo session ID, Codex UUID, or Copilot session URI');
  }
  return value;
}

function validateLandingOptions(options) {
  const mainSha = requireNonEmpty(options, 'main-sha');
  const incomingSha = requireNonEmpty(options, 'incoming-sha');
  const treeSha = requireNonEmpty(options, 'tree-sha');
  const branch = requireNonEmpty(options, 'branch');
  const chatId = requireNativeChatId(options);
  for (const [name, value] of [
    ['main-sha', mainSha],
    ['incoming-sha', incomingSha],
    ['tree-sha', treeSha],
  ]) {
    if (!HEX_OBJECT_ID.test(value)) throw new Error('--' + name + ' must be a full Git object ID');
  }
  return { mainSha, incomingSha, treeSha, branch, chatId };
}

function assertMainLandingCheckout(paths, cwd) {
  const worktree = resolveWorktree(cwd);
  if (!isProjectMainWorktree(cwd) || !worktree?.isMainWorktree || !samePath(worktree.gitDir, paths.mainGitDir)) {
    throw new Error('run land from the designated main worktree with refs/heads/main checked out');
  }
}

function assertReviewedPins(paths, pins) {
  const head = gitText(['rev-parse', 'HEAD^{commit}'], paths.mainPath);
  if (head !== pins.mainSha) throw new Error('main moved since the candidate was reviewed');
  gitText(['check-ref-format', '--branch', pins.branch], paths.mainPath);
  const tip = gitText(['rev-parse', '--verify', 'refs/heads/' + pins.branch + '^{commit}'], paths.mainPath);
  if (tip !== pins.incomingSha) throw new Error('source branch no longer points to the reviewed candidate');
  const ancestor = gitResult(['merge-base', '--is-ancestor', pins.mainSha, pins.incomingSha], paths.mainPath);
  if (ancestor.status !== 0) throw new Error('reviewed candidate is not based on the pinned main commit');
  // A sync merge can carry this ancestor as a non-first parent; keep the reviewed base explicit.
  const mergeTree = gitResult(
    ['merge-tree', '--write-tree', '--merge-base=' + pins.mainSha, pins.mainSha, pins.incomingSha],
    paths.mainPath
  );
  if (mergeTree.status !== 0)
    throw new Error('candidate conflicts with main; resolve and review it in the candidate worktree');
  const computedTree = mergeTree.stdout.trim().split(/\s+/)[0];
  if (computedTree !== pins.treeSha) throw new Error('reviewed merge tree does not match the candidate record');
  const mainTree = gitText(['rev-parse', pins.mainSha + '^{tree}'], paths.mainPath);
  if (computedTree === mainTree) throw new Error('candidate merge has no tree changes');
}

function captureBlockedMain(paths, state, owner) {
  const head = gitResult(['rev-parse', '--verify', 'HEAD^{commit}'], paths.mainPath);
  try {
    return recordLandingBlocker({
      commonDir: paths.commonDir,
      mainPath: paths.mainPath,
      state: { ...state, head: head.status === 0 ? head.stdout.trim() : null },
      owner,
    });
  } catch (error) {
    process.stderr.write('[main-landing] blocker report unavailable: ' + safeText(error.message) + '\n');
    return null;
  }
}

function refuseBlockedMain(paths, state) {
  const leaseOwner = readOwner(paths);
  noteLandingBlocked(paths, leaseOwner);
  const report = captureBlockedMain(paths, state, leaseOwner);
  throw new Error(
    'designated main is blocked; preserve its state and run npm run main:landing -- status' +
      (report
        ? '; escalation report: ' + report.file + '; ' + report.action
        : '; escalate to the designated-main owner')
  );
}

function assertCleanPreflight(paths, pins) {
  const state = mainGitState(paths);
  if (state.branch !== 'main') throw new Error('designated main checkout is not on the main branch');
  if (state.operations.length > 0 || state.dirty || state.unmerged.length > 0) {
    refuseBlockedMain(paths, state);
  }
  assertReviewedPins(paths, pins);
}

function assertMainAvailable(paths) {
  const state = mainGitState(paths);
  if (state.branch !== 'main') throw new Error('designated main checkout is not on the main branch');
  if (state.operations.length > 0 || state.dirty || state.unmerged.length > 0) {
    refuseBlockedMain(paths, state);
  }
}

function assertMainMirrorReady(paths) {
  assertMainAvailable(paths);
  const checkout = mainCheckoutStatus(paths);
  if (!checkout.head || !checkout.ref || checkout.head !== checkout.ref) {
    throw new Error('designated main checkout is not converged to refs/heads/main');
  }
  if (checkout.freezeState !== 'frozen') {
    throw new Error('designated main checkout is not frozen after converge');
  }
}

export function newOwner(pins, mode = 'landing', mainPath = null, { startToken = processStartToken } = {}) {
  const now = new Date().toISOString();
  if (!isNativeChatId(pins.chatId)) {
    throw new Error('main landing owner requires a native Kilo session ID, Codex UUID, or Copilot session URI');
  }
  const pid = mode === 'landing' ? process.pid : null;
  const pidStartToken = pid === null ? null : startToken(pid);
  const runtimeScopeToken = processRuntimeScopeToken();
  if (pid !== null && (typeof pidStartToken !== 'string' || pidStartToken.length === 0)) {
    throw new Error('main landing cannot identify its owner process; refusing to create an unprotected landing lease');
  }
  if (pid !== null && process.platform === 'linux' && !runtimeScopeToken) {
    throw new Error(
      'main landing cannot identify its Linux process scope; refusing to create an unprotected landing lease'
    );
  }
  return {
    version: 1,
    leaseId: randomUUID(),
    mode,
    occupiedSince: now,
    ownerSince: now,
    startedAt: now,
    heartbeatAt: now,
    // Written only by the owner's own heartbeat. The detached watcher also refreshes heartbeatAt,
    // so only this field can show that the owner process stopped renewing the lease.
    ownerHeartbeatAt: now,
    step: mode === 'landing' ? 'preflight complete' : 'recovery takeover',
    mainSha: pins.mainSha ?? null,
    incomingSha: pins.incomingSha ?? null,
    treeSha: pins.treeSha ?? null,
    originalMainPath: mainPath,
    owner: {
      branch: pins.branch,
      chatId: pins.chatId,
      pid,
      pidStartToken,
      runtimeScopeToken,
      childPid: null,
      childStartToken: null,
      host: hostname(),
      platform: process.platform,
      script: mode === 'landing' ? 'scripts/main-landing.mjs' : RECOVERY_AGENT,
      scriptPath: mode === 'landing' ? SCRIPT_PATH : null,
    },
  };
}

function acquire(paths, owner) {
  try {
    mkdirSync(paths.lockDir, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const existing = readOwner(paths);
    if (!existing)
      throw new Error(
        'main landing lease directory exists without a readable owner record; manual inspection required'
      );
    notifyIfDue(paths, existing);
    noteLandingBlocked(paths, existing);
    const report = captureBlockedMain(paths, mainGitState(paths), existing);
    if (report) process.stderr.write('[main-landing] escalation report: ' + report.file + '\n');
    throw new Error(
      'main landing is held by branch ' +
        safeText(existing.owner?.branch) +
        ', chat ' +
        safeText(existing.owner?.chatId) +
        ', script ' +
        safeText(existing.owner?.script) +
        ', pid ' +
        safeText(existing.owner?.pid) +
        ', step ' +
        safeText(existing.step) +
        ', since ' +
        safeText(existing.occupiedSince) +
        '. Report this in your chat and continue unrelated work; do not wait or modify main.'
    );
  }
  try {
    writeOwner(paths, owner);
  } catch (error) {
    rmSync(paths.lockDir, { recursive: true, force: true });
    throw error;
  }
}

export function startWatcher(paths, leaseId, { spawnProcess = spawn, readyTimeoutMs = WATCHER_READY_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    let settled = false;
    let output = '';
    let stderrOutput = '';
    let timer;
    const readyToken = 'KILO_MAIN_LANDING_WATCHER_READY:' + leaseId + '\n';
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill();
      } catch {
        // The child may already have exited.
      }
      rejectPromise(error);
    };

    try {
      child = spawnProcess(process.execPath, [SCRIPT_PATH, 'watch', leaseId], {
        cwd: paths.cwd,
        env: { ...process.env, PH_LAND_WATCHER_DETACHED: '1' },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      fail(new Error('could not start the detached alert watcher: ' + error.message, { cause: error }));
      return;
    }

    timer = setTimeout(() => {
      const details = stderrOutput.trim();
      fail(
        new Error(
          'detached alert watcher did not become ready within ' +
            readyTimeoutMs +
            'ms' +
            (details ? ': ' + safeText(details, 2_000) : '')
        )
      );
    }, readyTimeoutMs);
    child.stdout.on('data', (chunk) => {
      output = (output + String(chunk)).slice(-readyToken.length);
      if (!output.includes(readyToken) || settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolvePromise(child.pid);
    });
    child.stderr.on('data', (chunk) => {
      stderrOutput = (stderrOutput + String(chunk)).slice(-2_000);
    });
    child.once('error', (error) =>
      fail(new Error('could not start the detached alert watcher: ' + error.message, { cause: error }))
    );
    child.once('close', (code, signal) => {
      if (settled) return;
      const details = stderrOutput.trim();
      fail(
        new Error(
          'detached alert watcher exited before readiness (code ' +
            code +
            ', signal ' +
            signal +
            ')' +
            (details ? ': ' + safeText(details, 2_000) : '')
        )
      );
    });
  });
}

function runChild(command, args, { cwd, env, onPid }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    let settled = false;
    const reportPid = (pid) => {
      try {
        onPid(pid);
      } catch (error) {
        if (!settled) {
          settled = true;
          child.kill();
          rejectPromise(error);
        }
      }
    };
    child.once('spawn', () => reportPid(child.pid ?? null));
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      try {
        onPid(null);
      } catch (error) {
        settled = true;
        rejectPromise(error);
        return;
      }
      settled = true;
      resolvePromise({ code: code ?? 1, signal });
    });
  });
}

const sleepSyncMs = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
const CONTROL_LOCK_RETRY = { attempts: 5, delayMs: 20, sleep: sleepSyncMs };

/**
 * A non-owner observer (status, a refused landing, the watcher) can hold the non-blocking owner-control
 * lock for a few milliseconds. The live owner's heartbeat must not die on that collision, so retry the
 * busy case briefly. Any other failure, and a lock that stays busy, still throws exactly as before.
 */
function acquireRecoveryControlBounded(paths, owner, options = {}, retry = CONTROL_LOCK_RETRY) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return acquireRecoveryControl(paths, owner, options);
    } catch (error) {
      if (attempt >= retry.attempts || error?.message !== OWNER_CONTROL_LOCK_BUSY_ERROR) throw error;
      retry.sleep(retry.delayMs);
    }
  }
}

export function heartbeat(
  paths,
  owner,
  step = owner.step,
  childPid = owner.owner.childPid,
  { retry = CONTROL_LOCK_RETRY } = {}
) {
  const controlLock = acquireRecoveryControlBounded(paths, owner, {}, retry);
  try {
    const current = readOwner(paths);
    if (!current || current.leaseId !== owner.leaseId)
      throw new Error('main landing lease was replaced; stopping before another Git command');
    // Supervision (another process) rewrites these; this process's copy must not erase them.
    for (const key of [
      'watcher',
      'watcherRestarts',
      'watcherGaveUpNoted',
      'landingBlockedAt',
      'recoverableNote',
      'mergeHeadSignature',
      'mergeHeadObservedSince',
      'mergeHeadLastObservedAt',
    ]) {
      if (current[key] === undefined) delete owner[key];
      else owner[key] = current[key];
    }
    owner.heartbeatAt = new Date().toISOString();
    owner.ownerHeartbeatAt = owner.heartbeatAt;
    owner.step = step;
    owner.owner.childPid = childPid ?? null;
    owner.owner.childStartToken = childPid == null ? null : processStartToken(childPid);
    writeOwner(paths, owner);
  } finally {
    rmSync(controlLock, { force: true });
  }
}

function updateOwnedRecord(
  paths,
  leaseId,
  update,
  { selfProcessStartTokenImpl = processStartToken, retry = CONTROL_LOCK_RETRY } = {}
) {
  const controlLock = acquireRecoveryControlBounded(paths, { leaseId }, { selfProcessStartTokenImpl }, retry);
  try {
    const current = readOwner(paths);
    if (!current || current.leaseId !== leaseId) {
      throw new Error('main landing lease was replaced; refusing to update its recovery record');
    }
    const next = update(current);
    writeOwner(paths, next);
    return next;
  } finally {
    rmSync(controlLock, { force: true });
  }
}

function beginHeartbeat(paths, owner) {
  const timer = setInterval(() => {
    try {
      heartbeat(paths, owner);
    } catch (error) {
      process.stderr.write('main-landing: heartbeat failed: ' + error.message + '\n');
    }
  }, HEARTBEAT_MS);
  timer.unref?.();
  return timer;
}

function operationIsClean(paths) {
  try {
    return cleanMain(paths);
  } catch {
    return false;
  }
}

export async function runMergeReleaseAfterLanding(
  paths,
  owner,
  { run = runChild, reportError = (message) => process.stderr.write(message + '\n'), transition = null } = {}
) {
  const report = (message) => {
    try {
      reportError(message);
    } catch {
      // Diagnostics are non-blocking too: the merge and its commit already succeeded.
    }
  };
  try {
    // A CAS landing runs no merge in main, so ORIG_HEAD cannot prove which tip it
    // replaced. The landing knows both tips exactly and passes them instead.
    const transitionArgs =
      transition?.previousBase && transition?.newBase
        ? ['--previous-base', transition.previousBase, '--new-base', transition.newBase]
        : [];
    const release = await run(process.execPath, [join(dirname(SCRIPT_PATH), 'merge-release.mjs'), ...transitionArgs], {
      cwd: paths.mainPath,
      env: process.env,
      onPid: (pid) => {
        if (owner) heartbeat(paths, owner, 'releasing claims for completed landing', pid);
      },
    });
    if (release.code === 0) return true;
    report('main-landing: merge claim cleanup exited nonzero; inspect swarm state.');
    return false;
  } catch (error) {
    report(
      'main-landing: merge claim cleanup could not run; inspect swarm state: ' +
        safeText(error instanceof Error ? error.message : error, 240)
    );
    return false;
  }
}

async function runPinnedLanding(paths, owner, pins, { run = runChild } = {}) {
  assertCleanPreflight(paths, pins);
  heartbeat(paths, owner, 'preparing reviewed merge', null);
  const merge = await run('git', ['merge', '--no-commit', '--no-ff', '--no-edit', pins.incomingSha], {
    cwd: paths.mainPath,
    env: process.env,
    onPid: (pid) => heartbeat(paths, owner, 'git merge --no-commit --no-ff', pid),
  });
  if (merge.code !== 0) {
    throw new Error(
      'git merge exited ' +
        merge.code +
        (merge.signal ? ' after ' + merge.signal : '') +
        '; leaving state and owner record for recovery'
    );
  }

  const hooks = await run(process.execPath, [join(paths.mainPath, 'scripts/install-git-hooks.js')], {
    cwd: paths.mainPath,
    env: { ...process.env, KILO_MAIN_LANDING_HOOK_REFRESH: '1' },
    onPid: (pid) => heartbeat(paths, owner, 'refreshing shared Git hook dispatchers', pid),
  });
  if (hooks.code !== 0)
    throw new Error('Git hook installation exited ' + hooks.code + '; preserving prepared merge for recovery');

  const mergeHeads = readMergeHeadRefs(paths.mainPath);
  if (mergeHeads.length !== 1 || mergeHeads[0] !== pins.incomingSha) {
    throw new Error('prepared merge markers do not match the reviewed incoming commit; preserving state');
  }
  const unmergedResult = gitResult(['diff', '--name-only', '--diff-filter=U', '-z'], paths.mainPath);
  if (unmergedResult.status !== 0) {
    throw new Error((unmergedResult.stderr || unmergedResult.stdout || 'unmerged-path check failed').trim());
  }
  const unmerged = unmergedResult.stdout.split('\0').filter(Boolean);
  if (unmerged.length > 0) throw new Error('prepared merge has unmerged paths; preserving state for recovery');
  const resultTree = gitText(['write-tree'], paths.mainPath);
  if (resultTree !== pins.treeSha)
    throw new Error('prepared merge tree differs from the reviewed tree; preserving state');

  heartbeat(paths, owner, 'committing reviewed landing', null);
  const message = buildLandingMessage(pins.branch, pins.chatId);
  const commitEnv = {
    ...process.env,
    KILO_EXPECTED_MAIN_SHA: pins.mainSha,
    KILO_EXPECTED_INCOMING_SHA: pins.incomingSha,
    KILO_EXPECTED_TREE_SHA: pins.treeSha,
    KILO_EXPECTED_BRANCH: pins.branch,
    KILO_EXPECTED_CHAT_ID: pins.chatId,
    KILO_MAIN_LANDING_LEASE_ID: owner.leaseId,
    // Legacy landing still commits on the main mirror. The reference-transaction
    // hook records this narrowly scoped, post-pin override; CAS never uses it.
    ALLOW_MAIN_COMMIT: '1',
  };
  const commit = await run(
    process.execPath,
    [join(dirname(SCRIPT_PATH), 'commit-reviewed-landing.mjs'), '-m', message],
    {
      cwd: paths.mainPath,
      env: commitEnv,
      onPid: (pid) => heartbeat(paths, owner, 'commit-reviewed-landing and hooks', pid),
    }
  );
  if (commit.code !== 0)
    throw new Error('reviewed landing commit exited ' + commit.code + '; preserving state for recovery');
  if (!cleanMain(paths)) throw new Error('landing commit returned, but main is not clean; preserving owner record');

  // The pinned flow prepares the merge with --no-commit and records it through the
  // reviewed-commit helper, so Git does not invoke post-merge. Run the same non-blocking
  // claim release explicitly after the committed result has passed its clean check.
  await runMergeReleaseAfterLanding(paths, owner, { run });
}

export async function createReplacementMainWorktree(
  paths,
  owner,
  { run = runChild, onStep = () => {}, verifyOldState = null } = {}
) {
  const oldState = mainGitState(paths);
  if (verifyOldState) verifyOldState(oldState);
  else if (orphanAutoMergeSignature(paths, oldState) !== owner.autoMergeSignature) {
    throw new Error('orphan AUTO_MERGE changed before replacement creation; preserving the old main checkout');
  }
  const mainParent = dirname(paths.mainPath);
  const worktreesPath =
    basename(mainParent) === 'worktrees' && basename(dirname(mainParent)) === '.kilo'
      ? mainParent
      : join(paths.mainPath, '.kilo', 'worktrees');
  if (!existsSync(worktreesPath))
    throw new Error('the managed worktrees directory is missing; preserving the old main checkout');
  const recoveryPath = join(
    worktreesPath,
    'main-landing-recovery-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid + '-' + randomUUID()
  );
  if (existsSync(recoveryPath)) throw new Error('the replacement main landing path already exists');
  // `worktree add` walks every sibling, so on WSL they must all be safe first.
  assertNativeWslRoster(paths.commonDir);
  owner.autoMergeRecoveryPath = recoveryPath;
  owner.originalMainPath ??= paths.mainPath;
  const gitWorktree = await run('git', ['-C', paths.mainPath, 'worktree', 'add', '--force', recoveryPath, 'main'], {
    cwd: paths.mainPath,
    env: process.env,
    onPid: (pid) => onStep('creating replacement main landing worktree', pid, recoveryPath),
  });
  if (gitWorktree.code !== 0) throw new Error('replacement main worktree creation failed; preserving the old checkout');

  // The replacement contains the old main snapshot, so install with the reviewed candidate's identity rules.
  const hooks = await run(process.execPath, [join(dirname(SCRIPT_PATH), 'install-git-hooks.js')], {
    cwd: recoveryPath,
    env: { ...process.env, KILO_MAIN_LANDING_RECOVERY_PATH: recoveryPath },
    onPid: (pid) => onStep('installing hooks in replacement main worktree', pid, recoveryPath),
  });
  if (hooks.code !== 0) throw new Error('replacement main hook installation failed; preserving both worktrees');

  const replacement = resolvePaths(paths.cwd);
  if (!samePath(replacement.mainPath, recoveryPath) || !samePath(replacement.commonDir, paths.commonDir)) {
    throw new Error('replacement main worktree was not registered in the expected repository');
  }
  assertMainLandingCheckout(replacement, recoveryPath);
  assertCleanPreflight(replacement, {
    mainSha: owner.mainSha,
    incomingSha: owner.incomingSha,
    treeSha: owner.treeSha,
    branch: owner.owner.branch,
  });
  return replacement;
}

const WATCHER_MAX_RESTARTS = 5;

function pickWatcherFields(record) {
  return { watcher: record.watcher, watcherRestarts: record.watcherRestarts };
}

/**
 * The detached watcher is the only thing that posts the 15-minute / 4-hour alerts and runs the orphan AUTO_MERGE failover, and it
 * is started once with no supervisor: if it crashes, the lane blocks silently. This is the supervisor. It reads the lease, checks the
 * watcher the lease recorded (pid plus process start token, so a reused pid does not look alive), and restarts a dead one, bounded,
 * leaving a board note either way. Called on every landing attempt and on `status`, i.e. exactly when somebody looks at the lane.
 * It never throws: supervision must not break a landing or a status read.
 */
export async function superviseWatcher(
  paths,
  {
    watcherStarter = startWatcher,
    readOwnerImpl = readOwner,
    aliveImpl = recordedProcessIsAlive,
    tokenOf = processStartToken,
    postNote = boardNote,
    now = Date.now,
    killImpl = (pid) => process.kill(pid, 'SIGTERM'),
    selfProcessStartTokenImpl = processStartToken,
    runtimeOverride = {},
  } = {}
) {
  let owner;
  try {
    owner = readOwnerImpl(paths);
  } catch {
    return { state: 'unreadable' };
  }
  if (!owner || owner.mode !== 'landing' || !owner.leaseId) return { state: 'none' };
  const recorded = owner.watcher;
  if (!recorded || !Number.isSafeInteger(recorded.pid)) return { state: 'unrecorded' };
  // A watcher recorded by another host or PID namespace cannot be judged from here: never restart it.
  if (!sameRuntime(recorded, runtimeOverride)) return { state: 'unknown' };
  const alive = aliveImpl(recorded.pid, recorded.startToken ?? null);
  if (alive === true) return { state: 'alive' };
  if (alive === null) return { state: 'unknown' };
  const restarts = Number.isSafeInteger(owner.watcherRestarts) ? owner.watcherRestarts : 0;
  const lease = String(owner.leaseId).slice(0, 8);
  if (restarts >= WATCHER_MAX_RESTARTS) {
    if (!owner.watcherGaveUpNoted) {
      try {
        const posted = postNote(
          paths,
          'The landing watcher for lease ' +
            lease +
            ' died ' +
            (restarts + 1) +
            ' times; supervision stopped restarting it. No alerts or AUTO_MERGE failover run for this lease: inspect main:landing status.'
        );
        if (posted !== false) {
          updateOwnedRecord(paths, owner.leaseId, (current) => ({ ...current, watcherGaveUpNoted: true }), {
            selfProcessStartTokenImpl,
          });
        }
      } catch {
        // The note is best effort.
      }
    }
    return { state: 'gave-up' };
  }
  let newPid;
  try {
    newPid = await watcherStarter(paths, owner.leaseId);
  } catch (error) {
    let leaseStillOurs = true;
    try {
      leaseStillOurs = readOwnerImpl(paths)?.leaseId === owner.leaseId;
    } catch {
      // Unknown: keep the note.
    }
    if (!leaseStillOurs) return { state: 'none' };
    try {
      postNote(
        paths,
        'The landing watcher for lease ' +
          lease +
          ' is dead (pid ' +
          recorded.pid +
          ') and could not be restarted: ' +
          safeText(error?.message ?? String(error), 300)
      );
    } catch {
      // Best effort.
    }
    return { state: 'failed' };
  }
  if (!Number.isSafeInteger(newPid)) return { state: 'failed' };
  try {
    let lostRace = false;
    updateOwnedRecord(
      paths,
      owner.leaseId,
      (current) => {
        // Another supervisor may have restarted it first: keep theirs, stop ours.
        if (current.watcher?.pid !== recorded.pid) {
          lostRace = true;
          return current;
        }
        return {
          ...current,
          watcher: {
            pid: newPid,
            startToken: tokenOf(newPid) ?? null,
            startedAt: new Date(now()).toISOString(),
            host: hostname(),
            platform: process.platform,
            runtimeScopeToken: processRuntimeScopeToken(),
          },
          watcherRestarts: restarts + 1,
        };
      },
      { selfProcessStartTokenImpl }
    );
    if (lostRace) {
      try {
        killImpl(newPid);
      } catch {
        // It may already have exited.
      }
      return { state: 'raced' };
    }
  } catch {
    try {
      killImpl(newPid);
    } catch {
      // It may already have exited.
    }
    return { state: 'failed' };
  }
  try {
    postNote(
      paths,
      'The landing watcher for lease ' +
        lease +
        ' had died (pid ' +
        recorded.pid +
        '); supervision restarted it as pid ' +
        newPid +
        ' (restart ' +
        (restarts + 1) +
        '/' +
        WATCHER_MAX_RESTARTS +
        '). Alerts and the AUTO_MERGE failover are running again.'
    );
  } catch {
    // Best effort.
  }
  return { state: 'restarted', pid: newPid };
}

export async function land(
  paths,
  options,
  cwd,
  {
    watcherStarter = startWatcher,
    acquireLock = acquirePhLock,
    runLanding = runPinnedLanding,
    readLanded = landedState,
  } = {}
) {
  const mode = process.env.PH_LANDING_MODE ?? 'legacy';
  if (!['legacy', 'cas'].includes(mode)) throw new Error('PH_LANDING_MODE must be legacy or cas');
  // Validate all review pins before touching paths or acquiring the shared land
  // lease. Invalid owner attribution must fail before inspecting main.
  const pins = validateLandingOptions(options);
  if (options.ticket !== undefined) {
    if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(options.ticket)) throw new Error('--ticket must be a work item code');
    pins.ticket = options.ticket;
    // The ticket path uses CAS because its final guard is immediately before update-ref.
    if (mode !== 'cas') throw new Error('ticketed landings require PH_LANDING_MODE=cas');
  } else if (process.env.PH_LANDING_REQUIRE_FENCE === '1') {
    throw new Error('this runtime requires --ticket and an approved landing authority');
  }
  await superviseWatcher(paths, { watcherStarter }).catch(() => {});
  if (hasLandLock) return landWithPhLock(paths, pins, cwd, { watcherStarter, mode, runLanding, readLanded });
  const landLock = await acquireLock('land', {
    cwd: paths.mainPath,
    command: 'main:landing land',
    log: (line) => process.stderr.write(line + '\n'),
    onWait: ({ waitedMs, holders }) => {
      const owner = holders.map((holder) => holder.cmd ?? holder.id).join(', ') || 'another lander';
      process.stderr.write(
        '[main-landing] waiting ' + Math.round(waitedMs / 1000) + 's for land slot (held by ' + owner + ')\n'
      );
    },
  });
  if (!landLock.protected) {
    await landLock.release();
    throw new Error('land lock is unavailable; refusing to mutate the main mirror');
  }
  try {
    return await landWithPhLock(paths, pins, cwd, { watcherStarter, mode, runLanding, readLanded });
  } finally {
    await landLock.release();
  }
}

/** The wrapped action succeeded; only putting the main checkout back to read-only failed. */
export class MainRefreezeError extends Error {
  constructor(cause) {
    super('refreezing the main checkout failed: ' + (cause?.message ?? cause), { cause });
    this.name = 'MainRefreezeError';
  }
}

export async function withWritableMainMirror(
  paths,
  action,
  {
    isClean = () => {
      const state = mainGitState(paths);
      return !state.dirty && state.operations.length === 0 && state.unmerged.length === 0;
    },
  } = {}
) {
  const state = freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  if (state === 'partial') throw new Error('designated main mirror is partially frozen; inspect it before landing');
  let completed = false;
  let result;
  try {
    if (state === 'frozen') thawCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
    result = await action();
    completed = true;
  } finally {
    // A failed legacy merge may leave MERGE_HEAD, unmerged paths, or dirty files
    // that Git needs to abort or resolve. Leave that checkout writable for the
    // owner-tracked recovery path; freeze it again only after it is clean.
    if (!completed && isClean()) freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  }
  try {
    if (isClean()) freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  } catch (error) {
    throw new MainRefreezeError(error);
  }
  return result;
}

async function landWithPhLock(
  paths,
  pins,
  cwd,
  { watcherStarter, mode, runLanding = runPinnedLanding, readLanded = landedState }
) {
  if (mode === 'cas') {
    assertMainLandingCheckout(paths, cwd);
    // A lander that died after the ref update leaves the mirror behind main.
    // Converge it here, under the land lock this landing already holds, instead
    // of refusing the next landing until somebody runs main:landing status. A
    // mirror that cannot be converged stays dirty, and the check below refuses.
    const convergeError = await selfHealMainMirror(paths);
    if (convergeError) throw new Error('main mirror recovery failed: ' + convergeError);
    assertMainMirrorReady(paths);
    if (existsSync(paths.lockDir)) {
      noteLandingBlocked(paths);
      throw new Error('legacy main landing state exists; inspect main:landing status before CAS');
    }
    let fence = null;
    if (pins.ticket) {
      const authority = await loadLandingAuthority(process.env.PH_LANDING_FENCE_ADAPTER, {
        ticket: pins.ticket,
        chatId: pins.chatId,
        branch: pins.branch,
      });
      fence = await prepareLandingFence({ authority, pins, cwd: paths.mainPath, chatId: pins.chatId });
      // The runtime must bind its original claim to the exact ticket being landed.
      const originalHook = fence.beforeCompareAndSwap;
      if (originalHook.claim.ticket !== pins.ticket) throw new Error('landing authority returned a different ticket');
    }
    const result = await landCas({
      cwd: paths.mainPath,
      ...(fence ? { beforeCompareAndSwap: fence.beforeCompareAndSwap } : {}),
      commonDir: paths.commonDir,
      mainGitDir: paths.mainGitDir,
      pins,
      converge: ({ oldSha, newSha }) =>
        convergeCheckout({
          cwd: paths.mainPath,
          gitDir: paths.mainGitDir,
          commonDir: paths.commonDir,
          oldSha,
          newSha,
        }),
      releaseClaims: (transition) => runMergeReleaseAfterLanding(paths, null, { transition }),
    });
    const outcome = await confirmFencedOutcome(result, fence);
    if (outcome.confirmation) {
      const currentMain = gitText(['rev-parse', '--verify', 'refs/heads/main^{commit}'], paths.mainPath);
      process.stdout.write('[main-landing:fence] ' + JSON.stringify({ ...outcome.confirmation, currentMain }) + '\n');
      if (outcome.exitCode !== 0) {
        process.stderr.write(
          'Landing may have occurred. Preserve the commit and escalate to the coordination owner.\n'
        );
      }
    }
    return outcome.exitCode;
  }

  assertMainLandingCheckout(paths, cwd);
  const initialState = mainGitState(paths);
  const initialAutoMergeSignature = orphanAutoMergeSignature(paths, initialState);
  const waitingForAutoMerge = isOrphanAutoMergeState(initialState) && Boolean(initialAutoMergeSignature);
  if (waitingForAutoMerge) assertReviewedPins(paths, pins);
  else assertMainAvailable(paths);
  let owner = newOwner(pins, 'landing', paths.mainPath);
  if (waitingForAutoMerge) {
    owner.step = 'waiting for persistent orphan AUTO_MERGE';
    owner.autoMergeRecoveryReady = true;
    owner.autoMergeRecoveryReadyAt = new Date().toISOString();
    Object.assign(owner, observeOrphanAutoMerge(owner, initialState, initialAutoMergeSignature));
  }
  acquire(paths, owner);
  const timer = beginHeartbeat(paths, owner);
  // Set once the landing action itself has returned: from then on a failure of any later step leaves a commit that may
  // be on main, exactly as a failed refreeze does.
  let actionReturned = false;
  try {
    const watcherPid = await watcherStarter(paths, owner.leaseId);
    if (Number.isSafeInteger(watcherPid)) {
      // Recorded so a later landing attempt or `status` can tell a dead watcher from a live one and restart it.
      // Mutate the SAME object: the heartbeat timer holds a reference to it.
      // Best effort: supervision must never fail a landing.
      try {
        Object.assign(
          owner,
          pickWatcherFields(
            updateOwnedRecord(paths, owner.leaseId, (current) => ({
              ...current,
              watcher: {
                pid: watcherPid,
                startToken: processStartToken(watcherPid) ?? null,
                startedAt: new Date().toISOString(),
                host: hostname(),
                platform: process.platform,
                runtimeScopeToken: processRuntimeScopeToken(),
              },
              watcherRestarts: 0,
            }))
          )
        );
      } catch (error) {
        process.stderr.write(
          'main-landing: could not record the watcher for supervision: ' +
            safeText(error?.message ?? String(error), 200) +
            '\n'
        );
      }
    }
    if (waitingForAutoMerge) {
      process.stdout.write(
        'landing pending (exit 75): orphan AUTO_MERGE blocks main; the detached watcher will preserve this checkout and retry the pinned landing from a replacement after 15 continuous minutes.\n'
      );
      return PENDING_RECOVERY_EXIT;
    }

    await withWritableMainMirror(paths, () => runLanding(paths, owner, pins));
    actionReturned = true;
    if (mode === 'legacy') {
      const commit = gitText(['rev-parse', 'HEAD^{commit}'], paths.mainPath);
      const shadow = recordCasShadow(
        paths.commonDir,
        runCasShadow({ cwd: paths.mainPath, pins, actualCommit: commit })
      );
      process.stdout.write('[main-landing:shadow] ' + JSON.stringify(shadow) + '\n');
    }
    clearInterval(timer);
    releaseLock(paths, owner.leaseId);
    process.stdout.write('main landing committed and owner lease released.\n');
    return 0;
  } catch (error) {
    clearInterval(timer);
    // A MainRefreezeError is thrown only after the landing action itself returned, so the commit may be on
    // refs/heads/main and only putting the checkout back to read-only failed; any later step that fails after the
    // action returned (recording the shadow outcome, for example) leaves the same possibility. Read what happened from Git, not from
    // how the call ended: a landing that is there is reported and kept; one that is provably not there is released as
    // before; and one that cannot be read back is kept too, because a checkout that just landed is clean, so the
    // clean-checkout release below would drop the lease while main may have moved.
    let landing = { state: 'not-landed' };
    if (error instanceof MainRefreezeError || actionReturned) {
      try {
        const answer = readLanded(paths, pins);
        landing =
          answer?.state === 'not-landed' || (answer?.state === 'landed' && HEX_OBJECT_ID.test(answer.sha ?? ''))
            ? answer
            : { state: 'unknown' };
      } catch {
        landing = { state: 'unknown' };
      }
    }
    const landedSha = landing.state === 'landed' ? landing.sha : null;
    if (landing.state === 'unknown') {
      const recorded = recordUnverifiedLanding(paths, owner.leaseId);
      process.stderr.write(
        'main-landing: ' +
          unverifiedReport(owner.leaseId, error, pins, { actionReturned: true }) +
          (recorded ? '' : ' (the lease could not be updated to say so, so status will not show it)') +
          '\n'
      );
      return 1;
    }
    if (landedSha) {
      const recorded = recordLandedLease(paths, owner.leaseId, landedSha, { ordinary: true });
      process.stderr.write(
        'main-landing: ' +
          landedReport(owner.leaseId, landedSha, error, { ordinary: true }) +
          (recorded ? '' : ' (the lease could not be updated to say so, so status will not show the commit)') +
          '\n'
      );
      return 1;
    }
    try {
      if (operationIsClean(paths)) {
        releaseLock(paths, owner.leaseId);
        process.stderr.write('main-landing: operation ended without Git state; owner lease released.\n');
      } else {
        const current = readOwner(paths);
        if (current?.leaseId === owner.leaseId) {
          const state = mainGitState(paths);
          const isAutoMergeFailure = isOrphanAutoMergeState(state) && Boolean(orphanAutoMergeSignature(paths, state));
          owner = updateOwnedRecord(paths, owner.leaseId, (latest) => ({
            ...latest,
            owner: { ...latest.owner, childPid: null, childStartToken: null },
            step: 'recovery required: ' + safeText(error.message, 240),
            heartbeatAt: new Date().toISOString(),
            ...(isAutoMergeFailure
              ? {
                  autoMergeRecoveryReady: true,
                  autoMergeRecoveryReadyAt: latest.autoMergeRecoveryReadyAt ?? new Date().toISOString(),
                }
              : {}),
          }));
        }
        process.stderr.write(
          'main-landing: Git state preserved. Run npm run main:landing -- status and follow the recovery procedure.\n'
        );
      }
    } catch (releaseError) {
      process.stderr.write('main-landing: lease cleanup failed: ' + releaseError.message + '\n');
    }
    process.stderr.write('main-landing: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    clearInterval(timer);
  }
}

function takeover(paths, options) {
  const token = requireNonEmpty(options, 'token');
  const branch = requireNonEmpty(options, 'branch');
  const actor = recoveryActor(options);
  const { chatId, model, reasoning } = actor;
  if (!options.flags.has('confirm-paid-actor')) {
    throw new Error(
      'takeover requires --confirm-paid-actor (a paid, confirmed agent runs this; free agents only observe and report)'
    );
  }
  if (!options.flags.has('confirm-owner-stopped') || !options.flags.has('confirm-chat-dead')) {
    throw new Error(
      'takeover requires both --confirm-owner-stopped and --confirm-chat-dead after checking host liveness without reading transcripts'
    );
  }
  const current = readOwner(paths);
  if (!current || current.leaseId !== token)
    throw new Error('lease token does not match the current main landing owner');
  if (current.mode !== 'landing')
    throw new Error('the current lease is already recovery-owned; a second takeover is refused');
  const occupiedFor = ageMs(current);
  if (!Number.isFinite(occupiedFor) || occupiedFor < 4 * 60 * 60_000) {
    throw new Error('four hours of occupied time cannot be proven; takeover is not eligible');
  }
  const pidStates = recordedPidStates(current.owner);
  if (pidStates.owner === true && !options.flags.has('confirm-owner-pid-reused')) {
    throw new Error('the recorded owner PID still exists; takeover requires confirming it is an unrelated PID reuse');
  }
  if (pidStates.child === true && !options.flags.has('confirm-child-pid-reused')) {
    throw new Error('the recorded child PID still exists; takeover requires confirming it is an unrelated PID reuse');
  }
  const takeoverLock = acquireRecoveryControl(paths, current);
  let archived;
  let replacement;
  try {
    const latest = readOwner(paths);
    if (!latest || latest.leaseId !== token)
      throw new Error('main landing lease changed while recovery takeover was starting');
    mkdirSync(paths.archiveDir, { recursive: true });
    archived = join(paths.archiveDir, latest.leaseId + '.json');
    copyFileSync(ownerPath(paths), archived);
    replacement = {
      ...latest,
      leaseId: randomUUID(),
      mode: 'recovery',
      ownerSince: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      step: 'A paid recovery agent owns recovery; Git state unchanged',
      previousOwner: latest.owner,
      owner: {
        branch,
        chatId,
        pid: null,
        pidStartToken: null,
        runtimeScopeToken: processRuntimeScopeToken(),
        childPid: null,
        childStartToken: null,
        host: hostname(),
        platform: process.platform,
        script: RECOVERY_AGENT,
        scriptPath: null,
        model,
        reasoning,
      },
    };
    writeOwner(paths, replacement);
  } finally {
    rmSync(takeoverLock, { force: true });
  }
  // The replacement keeps the record, so whoever now holds the recovery lease is told what it holds.
  const heldRecord = landingRecordText(replacement);
  const heldText = heldRecord
    ? ' ' +
      heldRecord +
      (replacement.blockedRecoveryLandedSha
        ? ' Do not repeat the landing; end the recovery lease with the release action and run `npm run main:freeze`.'
        : ' Do not repeat the landing before refs/heads/main has been checked against the pinned values (main:landing status prints them); then end the recovery lease with the release action and run `npm run main:freeze`.')
    : '';
  boardNote(
    paths,
    'Main landing recovery ownership transferred to a paid recovery agent (' +
      actorModelText(actor) +
      '). Previous lease ' +
      current.leaseId +
      ' is archived at ' +
      archived +
      '. Git state was not changed; inspect and preserve it before recovery.' +
      heldText
  );
  process.stdout.write(
    'recovery ownership recorded as lease ' +
      replacement.leaseId +
      '. Git state is unchanged; preserve the old worktree and refs before any reset, abort, detach, or replacement.' +
      heldText +
      '\n'
  );
  return 0;
}

function releaseStale(paths, options) {
  const token = requireNonEmpty(options, 'token');
  if (!options.flags.has('confirm-owner-stopped')) {
    throw new Error('release-stale requires --confirm-owner-stopped after checking the full process tree');
  }
  const current = readOwner(paths);
  if (!current || current.leaseId !== token || current.mode !== 'landing') {
    throw new Error('token does not match a landing lease eligible for stale release');
  }
  if (processState(current.owner) === 'alive') {
    throw new Error('a recorded owner or child PID is alive; only release after the holder process tree has stopped');
  }
  const controlLock = acquireRecoveryControl(paths, current);
  let archived;
  let leaseRemoved = false;
  let released;
  try {
    const latest = readOwner(paths);
    if (!latest || latest.leaseId !== token || latest.mode !== 'landing') {
      throw new Error('landing lease changed while stale release was starting');
    }
    released = latest;
    if (!cleanMain(paths)) {
      throw new Error('main has dirty files or Git operation markers; stale release is only for a clean main worktree');
    }
    mkdirSync(paths.archiveDir, { recursive: true });
    archived = join(paths.archiveDir, latest.leaseId + '.json');
    copyFileSync(ownerPath(paths), archived);
    rmSync(paths.lockDir, { recursive: true, force: false });
    leaseRemoved = true;
  } finally {
    if (!leaseRemoved) rmSync(controlLock, { force: true });
  }
  // The archived record keeps what the lease said about a landing; say it here too, with what to do next.
  const releasedRecord = landingRecordText(released);
  const releasedText = releasedRecord ? ' ' + releasedRecord + afterEndingLandingText(released) : '';
  boardNote(
    paths,
    'Released stale main landing lease ' +
      token +
      ' after owner-stop confirmation. Main was clean; archived record: ' +
      archived +
      (releasedText ? '.' : '') +
      releasedText
  );
  process.stdout.write(
    'stale landing lease released; main was clean and the owner record was archived.' + releasedText + '\n'
  );
  return 0;
}

function clearControlLock(paths, options) {
  if (!options.flags.has('confirm-control-process-stopped') || !options.flags.has('confirm-no-other-recovery')) {
    throw new Error(
      'clear-control-lock requires confirmation that its process stopped and no other recovery command is running'
    );
  }
  const file = join(paths.lockDir, 'owner-control.lock');
  if (!existsSync(file)) {
    process.stdout.write('no owner-control lock is present.\n');
    return 0;
  }
  let expected;
  try {
    expected = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('owner-control lock is unreadable; preserve the owner directory for manual inspection');
  }
  if (
    sameRuntime(expected) &&
    recordedProcessIsAlive(expected.pid, expected.pidStartToken, { exists: pidExists }) === true
  ) {
    throw new Error('the owner-control process is still alive; do not clear its lock');
  }
  const latest = JSON.parse(readFileSync(file, 'utf8'));
  if (
    latest.leaseId !== expected.leaseId ||
    latest.pid !== expected.pid ||
    latest.pidStartToken !== expected.pidStartToken ||
    latest.runtimeScopeToken !== expected.runtimeScopeToken ||
    latest.host !== expected.host ||
    latest.platform !== expected.platform ||
    latest.startedAt !== expected.startedAt
  ) {
    throw new Error('owner-control lock changed during inspection; retry status before recovery');
  }
  rmSync(file);
  process.stdout.write('stale owner-control lock cleared; no Git state was changed.\n');
  return 0;
}

function releaseIncomplete(paths, options) {
  if (!options.flags.has('confirm-holder-stopped') || !options.flags.has('confirm-no-other-recovery')) {
    throw new Error(
      'release-incomplete requires confirmation that the holder stopped and no other recovery command is running'
    );
  }
  if (!existsSync(paths.lockDir)) {
    process.stdout.write('no incomplete landing lease directory is present.\n');
    return 0;
  }
  if (existsSync(ownerPath(paths))) {
    throw new Error('an owner record exists; use the normal stale-release or recovery path');
  }
  const controlLock = acquireRecoveryControl(paths, { leaseId: null });
  let archived;
  let directoryMoved = false;
  try {
    if (existsSync(ownerPath(paths))) {
      throw new Error(
        'an owner record appeared during incomplete-lease inspection; preserve it and use the normal recovery path'
      );
    }
    const entries = readdirSync(paths.lockDir, { withFileTypes: true });
    const unexpected = entries.filter((entry) => {
      if (!entry.isFile()) return true;
      if (entry.name === 'owner-control.lock') return false;
      return !/^owner\.json\.\d+\.[0-9a-f-]{36}\.tmp$/i.test(entry.name);
    });
    if (unexpected.length > 0) {
      throw new Error(
        'incomplete lease directory contains unexpected entries: ' +
          unexpected.map((entry) => safeText(entry.name, 120)).join(', ')
      );
    }
    if (!cleanMain(paths)) {
      throw new Error('main has dirty files or Git operation markers; preserving the incomplete lease directory');
    }
    mkdirSync(paths.archiveDir, { recursive: true });
    archived = join(paths.archiveDir, 'incomplete-' + Date.now() + '-' + randomUUID());
    renameSync(paths.lockDir, archived);
    directoryMoved = true;
  } finally {
    if (!directoryMoved && existsSync(controlLock)) rmSync(controlLock, { force: true });
  }
  boardNote(paths, 'Archived an incomplete main landing lease directory after holder-stop confirmation: ' + archived);
  process.stdout.write('incomplete landing lease directory archived; main was clean and Git state was unchanged.\n');
  return 0;
}

function updateRecoveryHeartbeat(paths, options) {
  const token = requireNonEmpty(options, 'token');
  const step = requireNonEmpty(options, 'step');
  const controlLock = acquireRecoveryControl(paths, { leaseId: token });
  try {
    const owner = readOwner(paths);
    if (!owner || owner.leaseId !== token || owner.mode !== 'recovery') {
      throw new Error('recovery lease token does not match the current owner');
    }
    owner.heartbeatAt = new Date().toISOString();
    owner.step = safeText(step, 240);
    writeOwner(paths, owner);
  } finally {
    rmSync(controlLock, { force: true });
  }
  process.stdout.write('recovery lease heartbeat recorded.\n');
  return 0;
}

function releaseRecovery(paths, options) {
  const token = requireNonEmpty(options, 'token');
  const owner = readOwner(paths);
  if (!owner || owner.leaseId !== token || owner.mode !== 'recovery') {
    throw new Error('recovery lease token does not match the current owner');
  }
  releaseLock(paths, token);
  const releasedRecord = landingRecordText(owner);
  process.stdout.write(
    'recovery lease released; main is clean and has no operation markers.' +
      (releasedRecord ? ' ' + releasedRecord + afterEndingLandingText(owner) : '') +
      '\n'
  );
  return 0;
}

// ---- PEWORK-942: recovering a landing that a dead owner left blocked ----
//
// Detection is read-only and safe for any agent: a clean prepared MERGE_HEAD whose recorded pins
// match the lease is recognised with the same continuity rule as the orphan AUTO_MERGE (signature
// plus last-observed gap). Conflicted or dirty merges are reported with their exact state and are
// never recovered. Free agents and the detached watcher only observe and report; recovery is the
// separate, confirmed `recover-blocked` command below.

function probeMergeFacts(paths, owner) {
  const head = gitResult(['-C', paths.mainPath, 'rev-parse', 'HEAD^{commit}']);
  const mergeHeads = readMergeHeadRefs(paths.mainPath);
  let indexMatchesTree = false;
  if (HEX_OBJECT_ID.test(owner?.treeSha ?? '')) {
    // Compares the index with the reviewed tree without refreshing or writing the index.
    indexMatchesTree =
      gitResult(['-C', paths.mainPath, '--no-optional-locks', 'diff-index', '--cached', '--quiet', owner.treeSha])
        .status === 0;
  }
  return { head: head.status === 0 ? head.stdout.trim() : null, mergeHeads, indexMatchesTree };
}

export function inspectMainBlock(paths, state, owner) {
  if (isOrphanAutoMergeState(state)) {
    const signature = orphanAutoMergeSignature(paths, state);
    return signature
      ? { kind: BLOCK_KINDS.ORPHAN_AUTO_MERGE, recoverable: true, detail: 'orphan AUTO_MERGE', signature }
      : {
          kind: BLOCK_KINDS.OTHER,
          recoverable: false,
          detail: 'orphan AUTO_MERGE with an invalid marker',
          signature: null,
        };
  }
  if (state.operations.length === 1 && state.operations[0]?.marker === 'MERGE_HEAD') {
    return classifyMergeBlock(state, probeMergeFacts(paths, owner), {
      mainSha: owner?.mainSha,
      incomingSha: owner?.incomingSha,
      treeSha: owner?.treeSha,
    });
  }
  return {
    kind: BLOCK_KINDS.OTHER,
    recoverable: false,
    detail:
      'operations ' +
      formatOperationSummary(state.operations) +
      ', ' +
      (state.dirty ? 'dirty' : 'clean') +
      ', unmerged ' +
      state.unmerged.length,
    signature: null,
  };
}

function blockedRecoveryTiming() {
  return { heartbeatMs: HEARTBEAT_MS, observationGapMs: AUTO_MERGE_OBSERVATION_GAP_MS };
}

function observeMergeHeadOnRecord(record, block, now) {
  return observeSignature(
    record,
    OBSERVATION_KEYS[BLOCK_KINDS.CLEAN_MERGE_HEAD],
    block.kind === BLOCK_KINDS.CLEAN_MERGE_HEAD ? block.signature : null,
    now,
    AUTO_MERGE_OBSERVATION_GAP_MS
  );
}

function observeBlockedRecord(record, block, now) {
  if (block.kind === BLOCK_KINDS.ORPHAN_AUTO_MERGE) {
    return observeSignature(
      record,
      OBSERVATION_KEYS[BLOCK_KINDS.ORPHAN_AUTO_MERGE],
      block.signature,
      now,
      AUTO_MERGE_OBSERVATION_GAP_MS
    );
  }
  return observeMergeHeadOnRecord(record, block, now);
}

function describeBlockedReport(report) {
  const parts = [report.kind + ': ' + report.detail];
  if (report.recoverable) {
    parts.push(
      report.eligible
        ? 'recovery window satisfied (' + (report.fast ? 'fast ' : '') + Math.round(report.windowMs / 60_000) + ' min)'
        : 'recovery not yet allowed: ' + report.reason
    );
  } else {
    parts.push('report only, never auto-recovered');
  }
  return parts.join('; ');
}

export function formatBlockedRecovery(report) {
  let text = 'blocked landing: ' + describeBlockedReport(report) + '.';
  if (report.recoverable && report.eligible) {
    text += ' Paid confirmed agent, after checking the owner process tree stopped: ' + report.command;
  } else if (!report.recoverable) {
    text += report.landingRecord
      ? ' Preserve the checkout; recover-blocked refuses this lease, which records a landing.'
      : ' Preserve the checkout; use the documented four-hour takeover path.';
  }
  return text;
}

function recoverableNoteText(report, leaseId) {
  if (report.recoverable) {
    // Like the four-hour alert, no copy-paste flags: the arguments are in docs/ORCHESTRATION.md.
    return (
      'LANDING BLOCKED BUT RECOVERABLE: lease ' +
      leaseId +
      ' left a ' +
      report.kind +
      ' (' +
      (report.fast ? 'fast ' : '') +
      Math.round(report.windowMs / 60_000) +
      '-minute window satisfied, owner process proven stopped). Only a paid, confirmed agent may run the recover-blocked action of main:landing for this lease; its arguments are in docs/ORCHESTRATION.md, section Blocked landing left by a dead owner. Free agents: observe and report only; do not run it and do not touch main.'
    ).replace(/--/g, '- -');
  }
  return (
    'LANDING BLOCKED, REPORT ONLY: lease ' +
    String(leaseId).slice(0, 8) +
    ' owner is stopped and main holds ' +
    safeText(report.kind + ': ' + report.detail, 200) +
    (report.landingRecord
      ? '. ' +
        report.landingRecord +
        ' This state is never auto-recovered and recover-blocked refuses it; preserve the checkout and tell the coordinator.'
      : '. This state is never auto-recovered; preserve it and use the four-hour takeover path.')
  );
}

/**
 * Read-only report of a blocked landing, plus one rate-limited board note when a stopped owner
 * left a recoverable (or report-only) state. Records only the merge-head observation and the note
 * time on the lease record; it never recovers anything.
 */
export function reportBlockedRecovery(
  paths,
  {
    owner: given = null,
    state: givenState = null,
    now = Date.now,
    post = boardNote,
    selfProcessStartTokenImpl = processStartToken,
  } = {}
) {
  // Read at each use: a time taken before the Git probes can be older than another observer's write,
  // which would look like a clock rollback and restart the window.
  const clock = typeof now === 'function' ? now : () => now;
  let owner = given ?? readOwner(paths);
  if (!owner || owner.mode !== 'landing' || typeof owner.leaseId !== 'string' || owner.leaseId === '') return null;
  const state = givenState ?? mainGitState(paths);
  // Observe-only writes by a non-owner happen ONLY when the owner pid is proven dead. While the owner is
  // alive or unknown this is a pure read: it must never contend for the owner's lease lock.
  const pids = recordedPidStates(owner.owner);
  const mayWrite = pids.owner === false;
  if (state.operations.length === 0 && !state.dirty && state.unmerged.length === 0) {
    if (owner.mergeHeadSignature && mayWrite) {
      try {
        updateOwnedRecord(
          paths,
          owner.leaseId,
          (current) => observeMergeHeadOnRecord(current, { kind: BLOCK_KINDS.OTHER, signature: null }, clock()),
          { selfProcessStartTokenImpl }
        );
      } catch {
        // Best effort: a stale observation cannot satisfy a window for a different state anyway.
      }
    }
    return null;
  }
  const block = inspectMainBlock(paths, state, owner);
  if (mayWrite && (block.kind === BLOCK_KINDS.CLEAN_MERGE_HEAD || owner.mergeHeadSignature)) {
    try {
      owner = updateOwnedRecord(paths, owner.leaseId, (current) => observeMergeHeadOnRecord(current, block, clock()), {
        selfProcessStartTokenImpl,
      });
    } catch {
      // The owner-control lock is busy: report from what is already recorded.
    }
  }
  const judgedAt = clock();
  // recover-blocked refuses a lease that records a landing, so it is never reported as recoverable either.
  const recoverable = block.recoverable && !holdsLanding(owner);
  const report = {
    leaseId: owner.leaseId,
    kind: block.kind,
    detail: block.detail,
    landingRecord: landingRecordText(owner),
    recoverable,
    signature: block.signature,
    ownerProcess: pids.owner === false ? 'stopped' : pids.owner === true ? 'alive' : 'unknown',
    eligible: false,
    reason: null,
    windowMs: RECOVERY_WINDOW_MS,
    fast: false,
    remainingMs: null,
    command: recoverable ? recoveryCommand(owner.leaseId) : null,
  };
  if (recoverable) {
    const evaluation = evaluateRecoveryWindow(owner, block.kind, judgedAt, pids, {
      ...blockedRecoveryTiming(),
      currentSignature: block.signature,
    });
    Object.assign(report, {
      eligible: evaluation.eligible,
      reason: evaluation.reason,
      windowMs: evaluation.windowMs,
      fast: evaluation.fast,
      remainingMs: evaluation.remainingMs,
    });
  }
  const ownerStopped = pids.owner === false && (owner.owner?.childPid == null || pids.child === false);
  const noteWanted = recoverable ? report.eligible : ownerStopped;
  const noteKey = block.signature ?? 'report:' + block.kind + ':' + block.detail;
  if (mayWrite && noteWanted && mayPostRecoverableNote(owner, noteKey, judgedAt)) {
    if (post(paths, recoverableNoteText(report, owner.leaseId)) !== false) {
      try {
        updateOwnedRecord(
          paths,
          owner.leaseId,
          (current) => ({
            ...current,
            recoverableNote: { signature: noteKey, at: new Date(judgedAt).toISOString() },
          }),
          { selfProcessStartTokenImpl }
        );
      } catch {
        // The note was posted; failing to remember it only risks one duplicate.
      }
    }
  }
  return report;
}

function safeBlockedRecoveryReport(paths, owner, options = {}) {
  try {
    return reportBlockedRecovery(paths, { owner, ...options });
  } catch (error) {
    try {
      appendFailureLog(paths, 'blocked-recovery report: ' + safeText(error?.message ?? error, 200));
    } catch {
      // Reporting is best effort and must never fail a landing or a status read.
    }
    return null;
  }
}

/** A landing attempt was refused because of this lease: record it (fresh evidence for the fast window) and report. */
function noteLandingBlocked(paths, owner = null) {
  try {
    const current = owner ?? readOwner(paths);
    if (!current || current.mode !== 'landing' || typeof current.leaseId !== 'string' || current.leaseId === '') return;
    const now = Date.now();
    let latest = current;
    // Never write while the owner is alive or unknown, and at most once per interval.
    const previous = Date.parse(current.landingBlockedAt ?? '');
    const recentlyMarked =
      Number.isFinite(previous) && now - previous < BLOCKED_MARKER_MIN_INTERVAL_MS && now >= previous;
    if (recordedPidStates(current.owner).owner === false && !recentlyMarked) {
      try {
        latest = updateOwnedRecord(paths, current.leaseId, (record) =>
          record.mode === 'landing' ? { ...record, landingBlockedAt: new Date(now).toISOString() } : record
        );
      } catch {
        // Lock contention: no fresh marker, so no fast window; the report below still runs.
      }
    }
    safeBlockedRecoveryReport(paths, latest);
  } catch {
    // Never let reporting change why the landing was refused.
  }
}

function blockedRecoveryReceipt(lines) {
  return ['recover-blocked receipt', ...lines].join('\n') + '\n';
}

/**
 * Paid, confirmed recovery of a landing a dead owner left blocked. Runs under the land lock (the
 * CLI entry point wraps every command in it). Recovers only a clean prepared MERGE_HEAD or the
 * exact orphan AUTO_MERGE, only after the observation window (15 minutes, or the fast window when
 * every dead-owner signal and a fresh blocked attempt hold) for the SAME signature, into a
 * replacement main worktree. The damaged checkout is never modified.
 */
export async function recoverBlocked(
  paths,
  options,
  {
    now = Date.now,
    run = runChild,
    runLanding = runPinnedLanding,
    startHeartbeat = beginHeartbeat,
    note = boardNote,
    pidStates = recordedPidStates,
    resolvePathsImpl = resolvePaths,
  } = {}
) {
  if (!options.flags.has('confirm-owner-stopped') || !options.flags.has('confirm-paid-actor')) {
    throw new Error(
      'recover-blocked requires --confirm-owner-stopped (the full owner process tree was checked and has stopped) and --confirm-paid-actor (a paid, confirmed agent runs this; free agents only observe and report)'
    );
  }
  // Same attestation as the four-hour takeover. These are assertions, not host authentication.
  const actor = recoveryActor(options);
  const { chatId: actorChatId, model: actorModel, reasoning: actorReasoning } = actor;
  const token = requireNonEmpty(options, 'token');
  const current = readOwner(paths);
  if (!current) {
    process.stdout.write('no landing lease is present; nothing to recover (already recovered or released).\n');
    return 0;
  }
  if (current.leaseId !== token) throw new Error('lease token does not match the current main landing owner');
  if (current.mode !== 'landing') throw new Error('the current lease is recovery-owned; recover-blocked refuses it');
  if (current.blockedRecoveryLandedSha) {
    throw new Error(
      'nothing to recover: the pinned landing commit already LANDED as ' +
        safeText(current.blockedRecoveryLandedSha) +
        ' on refs/heads/main. ' +
        landedNextAction(current.leaseId, { ordinary: current.landedByOrdinaryLanding === true })
    );
  }
  if (current.landingUnverified === true) {
    throw new Error(
      'nothing to recover: a landing may have happened and Git could not confirm what main holds, so main may have moved. ' +
        unverifiedNextAction(current.leaseId, current, { ordinary: !current.autoMergeRecoveryPath })
    );
  }
  if (current.autoMergeFailoverAttempted === true || current.blockedRecoveryStartedAt) {
    throw new Error(
      'a recovery for this lease was already started (replacement ' +
        safeText(current.autoMergeRecoveryPath ?? 'not created') +
        '); no second replacement is created, inspect main:landing status'
    );
  }
  const state = mainGitState(paths);
  const block = inspectMainBlock(paths, state, current);
  if (!block.recoverable) {
    throw new Error(
      'main is blocked by a state this command never recovers (report only): ' + block.kind + ': ' + block.detail
    );
  }
  assertReviewedPins(paths, pinsFromOwner(current));
  const observed = updateOwnedRecord(paths, token, (latest) => observeBlockedRecord(latest, block, now()));
  const evaluation = evaluateRecoveryWindow(observed, block.kind, now(), pidStates(observed.owner), {
    ...blockedRecoveryTiming(),
    currentSignature: block.signature,
  });
  if (!evaluation.eligible) {
    throw new Error(
      'recovery is not allowed yet: ' +
        evaluation.reason +
        (evaluation.fast
          ? ' (fast window)'
          : ' (default window; the fast window needs every dead-owner signal and a fresh blocked landing attempt)') +
        '. Nothing was changed; the watcher keeps observing, retry after ' +
        Math.ceil(evaluation.remainingMs / 1000) +
        's'
    );
  }

  let activeOwner;
  let archived;
  activeOwner = updateOwnedRecord(paths, token, (latest) => {
    const currentPaths = resolvePathsImpl(paths.cwd);
    const latestBlock = inspectMainBlock(currentPaths, mainGitState(currentPaths), latest);
    if (!latestBlock.recoverable || latestBlock.kind !== block.kind || latestBlock.signature !== block.signature) {
      throw new Error('the blocked state changed at the recovery boundary; nothing was changed');
    }
    const again = evaluateRecoveryWindow(latest, latestBlock.kind, now(), pidStates(latest.owner), {
      ...blockedRecoveryTiming(),
      currentSignature: latestBlock.signature,
    });
    if (!again.eligible) throw new Error('recovery is no longer allowed: ' + again.reason);
    assertReviewedPins(currentPaths, pinsFromOwner(latest));
    const pidStartToken = processStartToken(process.pid);
    const runtimeScopeToken = processRuntimeScopeToken();
    if (!pidStartToken) throw new Error('recover-blocked cannot identify its own process; preserving the lease');
    if (process.platform === 'linux' && !runtimeScopeToken) {
      throw new Error('recover-blocked cannot identify its Linux process scope; preserving the lease');
    }
    mkdirSync(paths.archiveDir, { recursive: true });
    archived = join(paths.archiveDir, latest.leaseId + '.recover-blocked.json');
    copyFileSync(ownerPath(paths), archived);
    const stamp = new Date(now()).toISOString();
    return {
      ...latest,
      previousOwner: latest.owner,
      autoMergeFailoverAttempted: true,
      blockedRecoveryStartedAt: stamp,
      blockedRecoveryKind: latestBlock.kind,
      blockedRecoveryActor: { chatId: actorChatId, model: actorModel, reasoning: actorReasoning },
      blockedRecoveryPreviousHeartbeat: latest.ownerHeartbeatAt ?? null,
      owner: {
        ...latest.owner,
        pid: process.pid,
        pidStartToken,
        runtimeScopeToken,
        childPid: null,
        childStartToken: null,
        host: hostname(),
        platform: process.platform,
        script: 'recover-blocked (paid, confirmed actor)',
        scriptPath: SCRIPT_PATH,
      },
      step: 'creating replacement main worktree for a blocked landing',
      heartbeatAt: stamp,
      ownerHeartbeatAt: stamp,
    };
  });

  const timer = startHeartbeat(paths, activeOwner);
  let replacement;
  try {
    replacement = await createReplacementMainWorktree(paths, activeOwner, {
      run,
      verifyOldState: (oldState) => {
        const check = inspectMainBlock(paths, oldState, activeOwner);
        if (check.signature !== block.signature) {
          throw new Error('the blocked state changed before replacement creation; preserving the old main checkout');
        }
      },
      onStep: (step, childPid, recoveryPath) => {
        if (recoveryPath) activeOwner.autoMergeRecoveryPath = recoveryPath;
        heartbeat(paths, activeOwner, step, childPid);
      },
    });
    await withWritableMainMirror(replacement, () =>
      runLanding(replacement, activeOwner, pinsFromOwner(activeOwner), { run })
    );
    clearInterval(timer);
    releaseLock(replacement, token);
    try {
      note(
        replacement,
        'recover-blocked: a paid confirmed agent recovered a ' +
          block.kind +
          ' into ' +
          replacement.mainPath +
          '; the damaged checkout was left untouched at ' +
          activeOwner.originalMainPath +
          '.'
      );
    } catch {
      // The landing and lease release succeeded; a note failure cannot undo either.
    }
    process.stdout.write(
      blockedRecoveryReceipt([
        'actor: chat ' + actorChatId + ', model ' + actorModelText(actor) + ' (self-attested)',
        'found: ' + block.kind + ' (' + block.detail + ') signature ' + block.signature,
        'window: ' +
          (evaluation.fast ? 'fast ' : 'default ') +
          Math.round(evaluation.windowMs / 60_000) +
          ' min, observed ' +
          Math.floor(evaluation.observedMs / 1000) +
          's',
        'created: replacement main worktree ' +
          replacement.mainPath +
          ' (pinned landing completed there, lease released)',
        'untouched: damaged checkout ' + activeOwner.originalMainPath + ' (state preserved, nothing reset or aborted)',
        'archived: previous owner record ' + archived,
        'roll back: the landing advanced refs/heads/main from the replacement; undo only with a new reviewed revert, never a reset. Remove the replacement later with git worktree remove after the normal sweep.',
      ])
    );
    return 0;
  } catch (error) {
    clearInterval(timer);
    const message = safeText(error instanceof Error ? error.message : error, 240);
    const replacementExists = Boolean(
      activeOwner.autoMergeRecoveryPath && existsSync(activeOwner.autoMergeRecoveryPath)
    );
    if (!replacementExists) {
      updateOwnedRecord(paths, token, (latest) => {
        const restored = { ...latest, owner: latest.previousOwner ?? latest.owner };
        restored.owner = { ...restored.owner, childPid: null, childStartToken: null };
        restored.autoMergeFailoverAttempted = false;
        delete restored.previousOwner;
        delete restored.blockedRecoveryStartedAt;
        delete restored.blockedRecoveryKind;
        delete restored.blockedRecoveryActor;
        // Roll the owner heartbeat back: this attempt must not look like a sign of life from the dead owner.
        if (restored.blockedRecoveryPreviousHeartbeat == null) delete restored.ownerHeartbeatAt;
        else restored.ownerHeartbeatAt = restored.blockedRecoveryPreviousHeartbeat;
        delete restored.blockedRecoveryPreviousHeartbeat;
        delete restored.autoMergeRecoveryPath;
        restored.step = 'recover-blocked stopped before a replacement existed: ' + message;
        return restored;
      });
      throw new Error(
        'recover-blocked stopped before any replacement existed; the old checkout and lease are unchanged: ' + message
      );
    }
    const landing = replacement ? landedState(replacement, pinsFromOwner(activeOwner)) : { state: 'not-landed' };
    if (landing.state === 'landed') {
      recordLandedLease(paths, token, landing.sha);
      throw new Error('recover-blocked: ' + landedReport(token, landing.sha, error));
    }
    if (landing.state === 'unknown') {
      // Git could not say whether the replacement landed: keep the lease and say so, never "failed, retry".
      const recorded = recordUnverifiedLanding(paths, token);
      throw new Error(
        'recover-blocked: ' +
          unverifiedReport(token, error, pinsFromOwner(activeOwner), { actionReturned: false, ordinary: false }) +
          (recorded ? '' : ' (the lease could not be updated to say so, so status will not show it)')
      );
    }
    try {
      updateOwnedRecord(paths, token, (latest) => {
        const restored = { ...latest, owner: latest.previousOwner ?? latest.owner };
        restored.owner = { ...restored.owner, childPid: null, childStartToken: null };
        delete restored.previousOwner;
        restored.step = 'recover-blocked failed after creating a replacement: ' + message;
        restored.heartbeatAt = new Date().toISOString();
        return restored;
      });
    } catch (updateError) {
      appendFailureLog(paths, 'recover-blocked: ' + updateError.message);
    }
    throw new Error(
      'recover-blocked failed after creating replacement ' +
        safeText(activeOwner.autoMergeRecoveryPath) +
        '; both it and the damaged checkout ' +
        safeText(activeOwner.originalMainPath) +
        ' are preserved and the lease is retained for the four-hour recovery path: ' +
        message
    );
  } finally {
    clearInterval(timer);
  }
}

/**
 * Three answers, because "not landed" and "could not tell" need opposite handling: `landed` (with the sha) when
 * refs/heads/main holds exactly the reviewed landing commit, `not-landed` only when it is still at the reviewed tip,
 * and `unknown` for everything else: a tip or commit that could not be read (a failing or throwing Git), or a tip that
 * is neither of those (for example the landing commit with something after it). Never throws.
 */
export function landedState(paths, pins) {
  try {
    const tip = gitResult(['rev-parse', '--verify', 'refs/heads/main^{commit}'], paths.mainPath);
    if (tip.status !== 0) return { state: 'unknown' };
    const sha = tip.stdout.trim();
    // Main is still where the review found it: the landing never happened.
    if (sha === pins.mainSha) return { state: 'not-landed' };
    const commit = gitResult(['show', '-s', '--format=%P %T', sha], paths.mainPath);
    if (commit.status !== 0) return { state: 'unknown' };
    const expected = [pins.mainSha, pins.incomingSha, pins.treeSha].join(' ');
    // Any other tip, readable or not, is not something this can call a landing or the absence of one.
    return commit.stdout.trim() === expected ? { state: 'landed', sha } : { state: 'unknown' };
  } catch {
    return { state: 'unknown' };
  }
}

/**
 * What an operator does after a landing landed the commit but did not finish. `ordinary` is the normal land
 * path (the designated main checkout itself), otherwise a recover-blocked replacement checkout.
 */
function landedNextAction(leaseId, { ordinary = false, recovery = false } = {}) {
  return (
    (ordinary
      ? 'Do not run the landing again. Fix the cause, then from the designated main checkout run '
      : 'Do not run recover-blocked or the landing again. Fix the cause, then from the replacement checkout run ') +
    endLeaseCommand(leaseId, { recovery }) +
    ' and then `npm run main:freeze`.'
  );
}

/**
 * What an operator does when a landing may have happened but Git could not confirm what main holds: compare main with
 * the pinned values, then release the lease the same way either answer, and never repeat the landing blind. A
 * recovery-created lease is released from the replacement checkout, as for a landed one.
 */
function unverifiedNextAction(leaseId, pins, { ordinary = true, recovery = false } = {}) {
  const mainSha = safeText(pins?.mainSha ?? 'the reviewed main tip', 80);
  const landedAs = pinnedLandingValues(pins);
  return (
    (ordinary ? 'Do not run the landing again.' : 'Do not run recover-blocked or the landing again.') +
    ' Run `git show -s --format="%P %T" refs/heads/main`: if it prints "' +
    landedAs +
    '" the commit landed, so from ' +
    (ordinary ? 'the designated main checkout' : 'the replacement checkout') +
    ' run ' +
    endLeaseCommand(leaseId, { recovery }) +
    ' and then `npm run main:freeze`; if refs/heads/main is still ' +
    mainSha +
    ' nothing landed, so release the lease the same way and retry the same pinned landing; if it cannot be read or ' +
    'prints anything else, tell the coordinator and leave the lease in place.'
  );
}

function unverifiedReport(leaseId, error, pins, { actionReturned = true, ordinary = true } = {}) {
  const cause = safeText(error?.cause?.message ?? error?.cause ?? error?.message ?? error, 240);
  const what =
    error instanceof MainRefreezeError
      ? ordinary
        ? 'the landing action finished but refreezing the main checkout failed'
        : 'the landing action finished but refreezing the replacement main checkout failed'
      : actionReturned
        ? 'the landing action finished but a later step failed'
        : 'the landing stopped with an error';
  return (
    what +
    ' (' +
    cause +
    ') and Git could not confirm what refs/heads/main holds, so main may have moved. The landing lease is retained. ' +
    unverifiedNextAction(leaseId, pins, { ordinary })
  );
}

function landedReport(leaseId, sha, error, { ordinary = false } = {}) {
  // The ordinary path words the failure itself ("only refreezing the main checkout failed: <cause>"), so it takes the
  // underlying cause and not the error's own "refreezing ... failed: " prefix; the recover-blocked text is unchanged.
  const detail =
    ordinary && error instanceof MainRefreezeError ? (error.cause?.message ?? error.cause ?? error) : error;
  const cause = safeText(detail instanceof Error ? detail.message : detail, 240);
  return (
    'the pinned landing commit LANDED as ' +
    sha +
    ' on refs/heads/main; ' +
    (error instanceof MainRefreezeError
      ? ordinary
        ? 'only refreezing the main checkout failed: '
        : 'only refreezing the replacement main checkout failed: '
      : 'a later step failed: ') +
    cause +
    '. The landing lease is retained. ' +
    landedNextAction(leaseId, { ordinary })
  );
}

/**
 * Keep custody of a landed lease: the dead owner is restored and the commit recorded. After a recovery the one-shot
 * recovery flags are already set; an ordinary landing has none, and the watcher's orphan AUTO_MERGE branch and
 * canRecoverOrphanAutoMerge stay off for any lease that records `blockedRecoveryLandedSha`. Returns whether the
 * lease could be updated.
 */
function recordLandedLease(paths, leaseId, sha, { ordinary = false } = {}) {
  try {
    updateOwnedRecord(paths, leaseId, (latest) => {
      const restored = { ...latest, owner: latest.previousOwner ?? latest.owner };
      restored.owner = { ...restored.owner, childPid: null, childStartToken: null };
      delete restored.previousOwner;
      restored.blockedRecoveryLandedSha = sha;
      if (ordinary) restored.landedByOrdinaryLanding = true;
      restored.step =
        'LANDED as ' + sha + '; ' + (ordinary ? 'landing' : 'recovery') + ' could not finish, do not repeat it';
      restored.heartbeatAt = new Date().toISOString();
      return restored;
    });
    return true;
  } catch (updateError) {
    try {
      appendFailureLog(paths, 'landed recovery record: ' + updateError.message);
    } catch {
      // The failure log is best effort: the caller still reports the landing.
    }
    return false;
  }
}

/**
 * Keep custody of a landing whose result could not be read back: the landing action returned, so main may have moved,
 * and nothing may retry or release it until the owner has looked. Same restoration of the dead owner as a recorded
 * landing, but with no commit to name. Returns whether the lease could be updated.
 */
function recordUnverifiedLanding(paths, leaseId) {
  try {
    updateOwnedRecord(paths, leaseId, (latest) => {
      const restored = { ...latest, owner: latest.previousOwner ?? latest.owner };
      restored.owner = { ...restored.owner, childPid: null, childStartToken: null };
      delete restored.previousOwner;
      restored.landingUnverified = true;
      restored.step = 'LANDING UNVERIFIED: main may have moved and could not be confirmed, do not repeat it';
      restored.heartbeatAt = new Date().toISOString();
      return restored;
    });
    return true;
  } catch (updateError) {
    try {
      appendFailureLog(paths, 'unverified landing record: ' + updateError.message);
    } catch {
      // The failure log is best effort: the caller still reports the landing.
    }
    return false;
  }
}

function pinsFromOwner(owner) {
  return {
    mainSha: owner.mainSha,
    incomingSha: owner.incomingSha,
    treeSha: owner.treeSha,
    branch: owner.owner.branch,
    chatId: owner.owner.chatId,
  };
}

async function recoverPersistentOrphanAutoMerge(
  paths,
  owner,
  {
    acquireLandLock = acquirePhLock,
    isDetachedWatcher = () => process.env.PH_LAND_WATCHER_DETACHED === '1',
    ...lockedOptions
  } = {}
) {
  const landSlot = await acquireLandLock('land', {
    cwd: paths.mainPath,
    command: 'main:landing watcher orphan recovery',
    log: (line) => process.stderr.write(line + '\n'),
  });
  if (!landSlot.protected) {
    await landSlot.release();
    throw new Error('land lock is unavailable; watcher recovery is deferred');
  }
  const groupIdentityToken = process.platform === 'darwin' ? owner.leaseId : null;
  try {
    if (isDetachedWatcher() !== true) throw new Error('watcher recovery requires a detached process');
    if (groupIdentityToken && !isProcessGroupIdentity(groupIdentityToken)) {
      const error = new Error('watcher recovery requires a UUID process-group identity');
      error.code = DARWIN_GROUP_IDENTITY_REQUIRED;
      throw error;
    }
    if ((await landSlot.registerGroup(process.pid, groupIdentityToken)) !== true) {
      throw new Error('watcher recovery requires a registered detached process group');
    }
  } catch (error) {
    try {
      await landSlot.release();
    } catch (releaseError) {
      const combined = new AggregateError(
        [error, releaseError],
        `${error instanceof Error ? error.message : String(error)}; also failed to release the watcher land lock`,
        { cause: error }
      );
      if (error?.code) combined.code = error.code;
      throw combined;
    }
    throw error;
  }
  try {
    return await recoverPersistentOrphanAutoMergeLocked(paths, owner, lockedOptions);
  } finally {
    await landSlot.release();
  }
}

async function recoverPersistentOrphanAutoMergeLocked(
  paths,
  owner,
  {
    now = Date.now,
    run = runChild,
    runLanding = runPinnedLanding,
    startHeartbeat = beginHeartbeat,
    note = boardNote,
  } = {}
) {
  const leaseId = owner.leaseId;
  let activeOwner;
  try {
    activeOwner = updateOwnedRecord(paths, leaseId, (current) => {
      const currentPaths = resolvePaths(paths.cwd);
      const state = mainGitState(currentPaths);
      const signature = orphanAutoMergeSignature(currentPaths, state);
      if (!isOrphanAutoMergeState(state) || signature !== current.autoMergeSignature) {
        throw new Error('orphan AUTO_MERGE changed at the recovery boundary; restarting the observation window');
      }
      if (!canRecoverOrphanAutoMerge(current, now())) {
        throw new Error('the pinned landing owner process tree is still live or cannot be proven stopped');
      }
      assertReviewedPins(currentPaths, pinsFromOwner(current));
      const pidStartToken = processStartToken(process.pid);
      const runtimeScopeToken = processRuntimeScopeToken();
      if (!pidStartToken) {
        throw new Error('automatic AUTO_MERGE recovery cannot identify its owner process; preserving the lease');
      }
      if (process.platform === 'linux' && !runtimeScopeToken) {
        throw new Error('automatic AUTO_MERGE recovery cannot identify its Linux process scope; preserving the lease');
      }
      return {
        ...current,
        previousOwner: current.owner,
        autoMergeFailoverAttempted: true,
        autoMergeFailoverStartedAt: new Date(now()).toISOString(),
        owner: {
          ...current.owner,
          pid: process.pid,
          pidStartToken,
          runtimeScopeToken,
          childPid: null,
          childStartToken: null,
          host: hostname(),
          platform: process.platform,
          script: 'automatic stale AUTO_MERGE failover',
          scriptPath: SCRIPT_PATH,
        },
        step: 'creating replacement main worktree after the orphan AUTO_MERGE observation window',
        heartbeatAt: new Date(now()).toISOString(),
      };
    });
  } catch (error) {
    const message = safeText(error instanceof Error ? error.message : error, 240);
    if (
      /main moved since|candidate branch moved since|candidate merge tree changed since|reviewed merge tree does not match/.test(
        message
      )
    ) {
      try {
        updateOwnedRecord(paths, leaseId, (current) => ({
          ...current,
          autoMergeFailoverAttempted: true,
          autoMergeFailoverStartedAt: new Date().toISOString(),
          step: 'automatic AUTO_MERGE failover stopped because reviewed pins changed: ' + message,
        }));
      } catch {
        return false;
      }
      note(
        paths,
        'The orphan AUTO_MERGE fallback did not run because the reviewed landing pins changed. Preserve the damaged checkout and obtain a fresh review before retrying.'
      );
      return false;
    }
    throw error;
  }

  const timer = startHeartbeat(paths, activeOwner);
  let replacement;
  try {
    replacement = await createReplacementMainWorktree(paths, activeOwner, {
      run,
      onStep: (step, childPid, recoveryPath) => {
        if (recoveryPath) activeOwner.autoMergeRecoveryPath = recoveryPath;
        heartbeat(paths, activeOwner, step, childPid);
      },
    });
    await withWritableMainMirror(replacement, () =>
      runLanding(replacement, activeOwner, pinsFromOwner(activeOwner), { run })
    );
    releaseLock(replacement, leaseId);
    try {
      note(
        replacement,
        'Persistent orphan AUTO_MERGE blocked the old landing checkout for 15 continuous minutes. The old checkout was left untouched at ' +
          activeOwner.originalMainPath +
          '; the pinned landing completed in ' +
          replacement.mainPath +
          '.'
      );
    } catch {
      // The landing and lease release succeeded; a notification failure cannot undo either.
    }
    return true;
  } catch (error) {
    const message = safeText(error instanceof Error ? error.message : error, 240);
    const landing = replacement ? landedState(replacement, pinsFromOwner(activeOwner)) : { state: 'not-landed' };
    if (landing.state === 'landed') {
      recordLandedLease(paths, leaseId, landing.sha);
      note(replacement, 'Automatic stale AUTO_MERGE recovery: ' + landedReport(leaseId, landing.sha, error));
      return false;
    }
    if (landing.state === 'unknown') {
      // Git could not say whether the replacement landed: keep the lease, mark it, and say main may have moved.
      const recorded = recordUnverifiedLanding(paths, leaseId);
      note(
        replacement,
        'Automatic stale AUTO_MERGE recovery: ' +
          unverifiedReport(leaseId, error, pinsFromOwner(activeOwner), { actionReturned: false, ordinary: false }) +
          (recorded ? '' : ' (the lease could not be updated to say so, so status will not show it)')
      );
      return false;
    }
    const recoveryPathExists = activeOwner.autoMergeRecoveryPath && existsSync(activeOwner.autoMergeRecoveryPath);
    if (!recoveryPathExists) {
      const state = mainGitState(paths);
      const signature = orphanAutoMergeSignature(paths, state);
      if (!isOrphanAutoMergeState(state) && cleanMain(paths)) {
        clearInterval(timer);
        releaseLock(paths, leaseId);
        try {
          note(
            paths,
            'The orphan AUTO_MERGE state cleared before replacement creation. The landing lease was released; retry the same pinned landing from the clean main checkout.'
          );
        } catch {
          // The clean main checkout and lease release are authoritative.
        }
        return true;
      }
      if (signature) {
        updateOwnedRecord(paths, leaseId, (current) => resetOrphanAutoMergeFailover(current, state, signature, now()));
        note(
          paths,
          'Automatic stale AUTO_MERGE replacement creation failed before a new worktree existed: ' +
            message +
            '. The old checkout is preserved and a fresh 15-minute observation will run before retry.'
        );
        return false;
      }
    }
    try {
      updateOwnedRecord(paths, leaseId, (current) => {
        current.owner = current.previousOwner ?? current.owner;
        current.owner.childPid = null;
        current.owner.childStartToken = null;
        delete current.previousOwner;
        current.step = 'automatic stale AUTO_MERGE failover failed: ' + message;
        current.heartbeatAt = new Date().toISOString();
        return current;
      });
    } catch (updateError) {
      appendFailureLog(paths, 'AUTO_MERGE failover: ' + updateError.message);
    }
    note(
      paths,
      'Automatic stale AUTO_MERGE landing failover failed: ' +
        message +
        '. The damaged checkout was preserved; inspect main:landing status and continue with the pinned recovery path.'
    );
    return false;
  } finally {
    clearInterval(timer);
  }
}

export async function watch(
  paths,
  leaseId,
  {
    sleep = sleepFor,
    now = Date.now,
    recoveryOptions = {},
    readOwnerImpl = readOwner,
    resolvePathsImpl = resolvePaths,
    mainGitStateImpl = mainGitState,
    orphanAutoMergeSignatureImpl = orphanAutoMergeSignature,
    canRecoverOrphanAutoMergeImpl = canRecoverOrphanAutoMerge,
    cleanMainImpl = cleanMain,
    notifyIfDueImpl = notifyIfDue,
    selfProcessStartTokenImpl = processStartToken,
  } = {}
) {
  for (;;) {
    await sleep(WATCH_POLL_MS);
    const ownerResult = await readOwnerForWatcher(paths, { sleep, readOwnerImpl });
    if (!ownerResult.ok) return 1;
    let owner = ownerResult.owner;
    if (!owner || owner.leaseId !== leaseId) return 0;
    const updateOwner = (update) => updateOwnedRecord(paths, leaseId, update, { selfProcessStartTokenImpl });
    try {
      if (owner.mode === 'landing') {
        owner = updateOwner((current) =>
          current.mode === 'landing' ? { ...current, heartbeatAt: new Date(now()).toISOString() } : current
        );
      }
      if (
        owner.mode === 'landing' &&
        !owner.autoMergeFailoverAttempted &&
        !holdsLanding(owner) &&
        owner.incomingSha &&
        owner.treeSha
      ) {
        const currentPaths = resolvePathsImpl(paths.cwd);
        if (owner.originalMainPath && !samePath(currentPaths.mainPath, owner.originalMainPath)) {
          owner = updateOwner((current) => ({
            ...current,
            autoMergeFailoverAttempted: true,
            step: 'automatic AUTO_MERGE failover stopped because the designated main path changed outside this lease',
          }));
          boardNote(
            currentPaths,
            'The designated main path changed outside the active landing lease. Automatic stale AUTO_MERGE failover stopped; preserve the old checkout and review the current main:landing status.'
          );
        } else {
          const state = mainGitStateImpl(currentPaths);
          const signature = orphanAutoMergeSignatureImpl(currentPaths, state);
          const wasObserving = Boolean(owner.autoMergeObservedSince);
          // This poll clears the observation when the orphan is gone; a release declined for a running lander must put
          // it back, or the next poll would not look again and the lease would outlive that lander.
          const observationKeys = OBSERVATION_KEYS[BLOCK_KINDS.ORPHAN_AUTO_MERGE];
          const observed = Object.fromEntries(
            [observationKeys.signature, observationKeys.since, observationKeys.last]
              .filter((key) => owner[key] !== undefined)
              .map((key) => [key, owner[key]])
          );
          if (signature || wasObserving) {
            owner = updateOwner((current) => observeOrphanAutoMerge(current, state, signature, now()));
          }
          if (state?.operations?.some?.((entry) => entry?.marker === 'MERGE_HEAD') || owner.mergeHeadObservedSince) {
            // Observe and report only: a clean MERGE_HEAD is never recovered unattended.
            safeBlockedRecoveryReport(currentPaths, owner, { state, now });
          }
          if (!isOrphanAutoMergeState(state) && wasObserving && cleanMainImpl(currentPaths)) {
            // The release re-reads the lease under the owner-control lock: a landing recorded while this poll was
            // reading Git, or a lander that is still running and may be about to record one, must not be released
            // as "an orphan that cleared", nor announced as a retry.
            if (releaseLock(currentPaths, leaseId, { keepActiveLanding: true })) {
              boardNote(
                currentPaths,
                'The orphan AUTO_MERGE state cleared before the 15-minute failover threshold. The landing lease was released; retry the same pinned landing from the clean main checkout.'
              );
              return 0;
            }
            owner = readOwnerImpl(paths);
            if (!owner || owner.leaseId !== leaseId) return 0;
            if (!holdsLanding(owner)) {
              owner = updateOwner((current) => (holdsLanding(current) ? current : { ...current, ...observed }));
            }
          }
          if (signature && canRecoverOrphanAutoMergeImpl(owner, now())) {
            if (await recoverPersistentOrphanAutoMerge(currentPaths, owner, { ...recoveryOptions, now })) return 0;
            owner = readOwner(paths);
            if (!owner || owner.leaseId !== leaseId) return 0;
          }
        }
      }
      notifyIfDueImpl(paths, owner);
    } catch (error) {
      try {
        appendFailureLog(paths, 'watcher: ' + error.message);
      } catch {
        return 1;
      }
    }
  }
}

// The parent closes the readiness pipes once the detached watcher is ready.
// Later diagnostic writes can therefore encounter EPIPE.
export function protectDetachedWatcherStderr(stream = process.stderr) {
  stream.on('error', (error) => {
    if (error?.code !== 'EPIPE') throw error;
  });
}

export async function main(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), watcherStarter = startWatcher, sleep = sleepFor, readOwnerImpl = readOwner } = {}
) {
  assertSupportedPlatform();
  const [action, ...rest] = argv;
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  if (action === 'watch') {
    if (process.env.PH_LAND_WATCHER_DETACHED === '1') protectDetachedWatcherStderr();
    const paths = resolvePaths(cwd);
    const leaseId = rest[0];
    if (!leaseId || rest.length !== 1) throw new Error('watch requires one lease ID');
    const ownerResult = await readOwnerForWatcher(paths, { sleep, readOwnerImpl });
    if (!ownerResult.ok) return 1;
    const owner = ownerResult.owner;
    if (!owner || owner.leaseId !== leaseId || owner.mode !== 'landing') return 0;
    if (process.platform === 'darwin' && isProcessGroupIdentity(leaseId)) setProcessGroupIdentityTitle(leaseId);
    process.stdout.write('KILO_MAIN_LANDING_WATCHER_READY:' + leaseId + '\n');
    return watch(paths, leaseId, { sleep, readOwnerImpl });
  }
  const options = parseOptions(rest);
  const paths = resolvePaths(cwd);
  if (action === 'status') return await showStatus(paths, options.flags.has('json'));
  if (action === 'land') return land(paths, options, cwd, { watcherStarter });
  if (action === 'takeover') return takeover(paths, options);
  if (action === 'release-stale') return releaseStale(paths, options);
  if (action === 'recover-blocked') {
    await superviseWatcher(paths).catch(() => {});
    return recoverBlocked(paths, options);
  }
  if (action === 'release-incomplete') return releaseIncomplete(paths, options);
  if (action === 'clear-control-lock') return clearControlLock(paths, options);
  if (action === 'heartbeat') return updateRecoveryHeartbeat(paths, options);
  if (action === 'release') return releaseRecovery(paths, options);
  throw new Error('unknown action: ' + action + '\n' + USAGE);
}

export function assertLandingLease(cwd, leaseId, expected) {
  if (!leaseId) throw new Error('main landing commit has no owner lease token');
  const paths = resolvePaths(cwd);
  const owner = readOwner(paths);
  if (!owner || owner.leaseId !== leaseId || owner.mode !== 'landing') {
    throw new Error('main landing owner lease is missing or changed');
  }
  if (
    owner.owner?.branch !== expected.branch ||
    owner.owner?.chatId !== expected.chatId ||
    owner.mainSha !== expected.mainSha ||
    owner.incomingSha !== expected.incomingSha ||
    owner.treeSha !== expected.treeSha
  ) {
    throw new Error('main landing owner lease does not match the reviewed landing pins');
  }
}

function runUnderLandLock(command) {
  const supervisor = join(dirname(SCRIPT_PATH), 'ph-land-command.mjs');
  const result = spawnSync(process.execPath, [supervisor, '--', ...command], {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: 'inherit',
  });
  if (result.error) {
    process.stderr.write('main-landing: could not start land supervisor: ' + result.error.message + '\n');
    return 1;
  }
  return result.status ?? 1;
}

function runCommand() {
  // Before the land lock's own `git rev-parse`, which on WSL can hang on a checkout on a Windows mount.
  assertNativeWslCheckout(process.cwd(), { roster: false });
  return hasLandLock || process.argv[2] === 'watch'
    ? main()
    : runUnderLandLock([process.execPath, SCRIPT_PATH, ...process.argv.slice(2)]);
}

if (isEntryPoint(import.meta.url)) {
  const command = new Promise((settle) => settle(runCommand()));
  command.then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write('main-landing: ' + (error instanceof Error ? error.message : String(error)) + '\n');
      process.exitCode = 1;
    }
  );
}
