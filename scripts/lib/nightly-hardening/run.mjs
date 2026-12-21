/**
 * PEWORK-288: the EXECUTOR of a nightly hardening plan. Everything that touches the world is injected so the
 * tests drive timeouts, cancellation, an unavailable host and a crashed command without any of them being real:
 * `runCommand`, `hostAvailable`, `fs`, `now`. This module never calls git, never pushes, never edits source and
 * never repairs anything: it executes only commands {@link isAllowedCommand} accepts and writes receipts.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile, open } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { listHolders } from '../ph-lock/index.mjs';
import { RECEIPT_SCHEMA, isAllowedCommand } from './plan.mjs';

export const STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  NOT_RUN: 'NOT-RUN',
});

/** `scripts/ph-heavy.mjs` exits 75 (EX_TEMPFAIL) with "DEFERRED: ..." when protection cannot be held; nothing was started. */
export const DEFERRED_EXIT_CODE = 75;
export const MIN_TIMEOUT_MINUTES = 1;
export const MAX_TIMEOUT_MINUTES = 240;
export const MAX_TIMEOUT_MS = MAX_TIMEOUT_MINUTES * 60 * 1000;
/** An operator-cleared marker: present means a timed-out command could not be proven to have exited. */
export const QUARANTINE_FILE = 'quarantine.json';

/**
 * A timeout in minutes from the command line or anywhere else: plain decimal digits only, finite, from
 * {@link MIN_TIMEOUT_MINUTES} to {@link MAX_TIMEOUT_MINUTES}. `abc`, `0`, `-5`, `Infinity`, `1e3`, `0x10` and
 * 100000 are refused, because a bare `Number()` turns the first into a 1 ms timer that times out every item.
 */
export function parseTimeoutMinutes(value) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new RangeError(`timeout must be a number of minutes from ${MIN_TIMEOUT_MINUTES} to ${MAX_TIMEOUT_MINUTES}`);
  }
  const minutes = Number(text);
  if (!Number.isFinite(minutes) || minutes < MIN_TIMEOUT_MINUTES || minutes > MAX_TIMEOUT_MINUTES) {
    throw new RangeError(`timeout must be a number of minutes from ${MIN_TIMEOUT_MINUTES} to ${MAX_TIMEOUT_MINUTES}`);
  }
  return minutes;
}

function assertBoundedMs(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`${name} must be a finite number of milliseconds from 1 to ${MAX_TIMEOUT_MS}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, ms, pollMs) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= end) return false;
    await sleep(pollMs);
  }
  return true;
}

/** True while any process is left in group `pgid`; a group with no live member answers ESRCH to signal 0. */
function defaultGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/** The heavy-slot holder records that belong to this wrapper process (they carry the guarded command's pgid). */
function defaultHolders({ cwd, env, pid }) {
  return listHolders({ className: 'heavy', cwd, env, strict: true }).filter((holder) => holder?.pid === pid);
}

/**
 * Run one allowed command through the existing heavy-slot wrapper (one exclusive heavy slot per machine, PEDEC-29),
 * with a hard timeout and an AbortSignal. Resolves; never rejects.
 *
 * - The wrapper is started with `PH_HEAVY_REQUIRE_PROTECTION=1`, whatever the caller's environment says: if the slot
 *   cannot be held the wrapper exits 75 ("DEFERRED", nothing started) instead of running the command unprotected.
 * - Nothing is started when the signal is already aborted or the timeout is not a bounded positive number.
 * - A timeout or abort is NOT the end: the wrapper is told to stop, and this resolves only after the wrapper has
 *   actually exited AND the guarded command's registered process group has no live member AND the wrapper's heavy-slot
 *   holder record is gone (protection released). `drained: true` means all of that was observed; `drained: false`
 *   (with `drainReason`) means it could not be, and the caller must keep the slot's protection and run nothing else.
 *   A descendant that deliberately leaves the process group cannot be observed this way (documented limit).
 */
export function runThroughHeavySlot(label, command, options = {}) {
  const {
    cwd,
    timeoutMs,
    signal,
    env = process.env,
    termGraceMs = 20_000,
    killGraceMs = 5_000,
    drainGraceMs = 10_000,
    pollMs = 50,
    wrapper = [process.execPath, 'scripts/ph-heavy.mjs'],
    spawnFn = spawn,
    holders = defaultHolders,
    groupAlive = defaultGroupAlive,
    platform = process.platform,
  } = options;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const done = (result) => resolve({ durationMs: Date.now() - startedAt, tail: '', ...result });
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      return done({ exitCode: null, spawnError: 'invalid timeout; nothing was started', drained: true });
    }
    if (signal?.aborted) return done({ exitCode: null, cancelled: true, drained: true });

    let child;
    try {
      const watchCaller = platform !== 'win32';
      child = spawnFn(wrapper[0], [...wrapper.slice(1), label, '--', ...command], {
        cwd,
        env: { ...env, PH_HEAVY_REQUIRE_PROTECTION: '1', ...(watchCaller ? { PH_CALLER_LIFETIME_FD: '3' } : {}) },
        // The extra pipe closes even if this process is killed without running cleanup.
        stdio: watchCaller ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
        // Its own process group, so the wrapper and whatever it leaves can be signalled and probed as one unit.
        detached: platform !== 'win32',
      });
    } catch (error) {
      return done({ exitCode: null, spawnError: String(error?.message ?? error), drained: true });
    }
    let output = '';
    const keep = (chunk) => {
      output = (output + chunk.toString()).slice(-20_000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.stdio?.[3]?.on('error', () => {});

    let closed = false;
    let exitCode = null;
    let spawnError = null;
    let stopping = null;
    const tail = () => output.slice(-2000);
    const timer = setTimeout(() => void stop('timedOut'), timeoutMs);
    const onAbort = () => void stop('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    const exited = () => {
      closed = true;
      if (stopping) return; // stop() resolves once the drain has been judged
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      done({ exitCode, ...(spawnError ? { spawnError } : {}), drained: true, tail: tail() });
    };
    child.once('error', (error) => {
      spawnError = String(error?.message ?? error);
      exited();
    });
    child.once('close', (code, signalName) => {
      exitCode = code;
      if (!stopping && !spawnError && (signalName || code !== 0) && platform !== 'win32') {
        // A killed wrapper cannot attest to drainage. Its keeper may still be cleaning up.
        void verifyAbnormalExit();
        return;
      }
      exited();
    });

    const verifyAbnormalExit = async () => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      let drained = false;
      try {
        drained = await waitFor(() => holders({ cwd, env, pid: child.pid }).length === 0, drainGraceMs, pollMs);
      } catch {
        // Unreadable holder state cannot prove drainage.
      }
      done({
        exitCode: exitCode ?? 1,
        drained,
        ...(drained ? {} : { drainReason: 'abnormal wrapper exit; holder drainage unproven' }),
        tail: tail(),
      });
    };

    const stop = async (kind) => {
      if (stopping || closed) return;
      stopping = kind;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const groups = new Set();
      let unreadable = null;
      const note = () => {
        try {
          for (const holder of holders({ cwd, env, pid: child.pid })) {
            if (Number.isInteger(holder?.pgid) && holder.pgid > 1) groups.add(holder.pgid);
          }
        } catch (error) {
          unreadable = String(error?.message ?? error);
        }
      };
      const hit = (sig) => {
        // The wrapper owns its verified group. Never signal a stored numeric group after it may have exited.
        if (!closed && child.exitCode == null && child.signalCode == null) child.kill(sig);
      };
      note();
      hit('SIGTERM');
      if (!(await waitFor(() => closed, termGraceMs, pollMs))) {
        note();
        hit('SIGKILL');
        await waitFor(() => closed, killGraceMs, pollMs);
      }
      let drained = false;
      let drainReason = null;
      if (!closed) drainReason = 'the heavy-slot wrapper did not exit after SIGKILL';
      else if (platform === 'win32') drainReason = 'process-tree exit cannot be verified on win32';
      else {
        note(); // a record that outlived the wrapper still names the guarded command's group
        if (unreadable) drainReason = `heavy-slot holder state unreadable: ${unreadable}`;
        else {
          const deadline = Date.now() + drainGraceMs;
          for (;;) {
            const alive = [...new Set([child.pid, ...groups])].filter((pgid) => groupAlive(pgid));
            let held = [];
            try {
              held = holders({ cwd, env, pid: child.pid });
            } catch (error) {
              unreadable = String(error?.message ?? error);
            }
            if (unreadable) {
              drainReason = `heavy-slot holder state unreadable: ${unreadable}`;
              break;
            }
            if (alive.length === 0 && held.length === 0) {
              drained = true;
              break;
            }
            // Observe remaining groups only. A numeric PGID may have been reused after the wrapper exited.
            // The keeper performs identity-checked escalation; an unproven group keeps this run quarantined.
            if (Date.now() >= deadline) {
              drainReason = [
                alive.length ? `process group(s) still alive: ${alive.join(', ')}` : null,
                held.length ? 'the heavy-slot holder record is still present (protection not released)' : null,
              ]
                .filter(Boolean)
                .join('; ');
              break;
            }
            await sleep(pollMs);
          }
        }
      }
      done({ exitCode: null, [kind]: true, drained, ...(drainReason ? { drainReason } : {}), tail: tail() });
    };
  });
}

/** True when `pid` names a live process (EPERM means it exists but is not ours). */
export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * A lock that refuses a second run.
 *
 * - Exclusive create (`wx`); the body carries a random owner token.
 * - An empty or unparsable lock is a holder that has not finished writing yet, so it counts
 *   as held until its file is older than `graceMs`; only then is it junk.
 * - A lock is stale only when it is older than `maxAgeMs` AND its process is gone. A live
 *   holder is never displaced, however long it has run.
 * - `release()` removes the file only while it still carries this run's token, so a run that
 *   was wrongly displaced cannot delete its successor's lock.
 * - Breaking a stale lock is serialized by a second exclusive-create file, `run.lock.break`
 *   (the break mutex). Whoever holds it re-reads the lock, removes it only if it is still
 *   byte-identical to what was judged stale, and creates its own lock before letting go. A
 *   breaker that was paused after judging therefore finds the successor's lock on resuming
 *   and backs off instead of deleting it. If the break mutex is held, or left behind by a
 *   crashed breaker, the run is refused (fail closed, `reason` says why); a leftover mutex is
 *   never broken automatically, because that is the same race one level down. Remove
 *   `run.lock.break` by hand after checking that no run is starting.
 * - `hooks.afterJudgedStale` is a test seam: it runs between judging the lock stale and
 *   taking the break mutex, which is where a real process can be paused.
 */
export async function acquireRunLock(
  dir,
  {
    now = () => Date.now(),
    maxAgeMs = 3 * 60 * 60 * 1000,
    graceMs = 10_000,
    breakStaleMs = 60_000,
    isAlive = processIsAlive,
    pid = process.pid,
    hooks = {},
  } = {}
) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'run.lock');
  const breakFile = path.join(dir, 'run.lock.break');
  const token = randomBytes(12).toString('hex');
  const body = JSON.stringify({ pid, at: now(), token });
  const release = async () => {
    try {
      const current = JSON.parse(await readFile(file, 'utf8'));
      if (current?.token !== token) return;
    } catch {
      return;
    }
    await rm(file, { force: true });
  };
  const create = async () => {
    const handle = await open(file, 'wx');
    try {
      await handle.writeFile(body);
    } finally {
      await handle.close();
    }
  };
  /** Take the break mutex or say why not; never breaks an existing one. */
  const takeBreakMutex = async () => {
    const breakToken = randomBytes(12).toString('hex');
    try {
      const handle = await open(breakFile, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid, at: now(), token: breakToken }));
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let holder = null;
      try {
        holder = JSON.parse(await readFile(breakFile, 'utf8'));
      } catch {
        /* being written, or junk */
      }
      const stale =
        holder && typeof holder.at === 'number' && now() - holder.at >= breakStaleMs && !isAlive(holder.pid);
      return {
        ok: false,
        reason: stale
          ? 'a crashed run left run.lock.break behind; remove it by hand after checking that no run is starting'
          : 'another run is breaking a stale lock right now',
      };
    }
    return {
      ok: true,
      release: async () => {
        try {
          const current = JSON.parse(await readFile(breakFile, 'utf8'));
          if (current?.token !== breakToken) return;
        } catch {
          return;
        }
        await rm(breakFile, { force: true });
      },
    };
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await create();
      return { ok: true, release };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const raw = await readFile(file, 'utf8').catch(() => null);
    if (raw === null) continue; // vanished between the two calls: try again
    let holder = null;
    try {
      holder = JSON.parse(raw);
    } catch {
      /* empty or half-written */
    }
    if (!holder || typeof holder.at !== 'number') {
      const modified = await stat(file).then(
        (info) => info.mtimeMs,
        () => null
      );
      if (modified === null) continue;
      if (now() - modified < graceMs) return { ok: false, holder: null };
    } else {
      const old = now() - holder.at >= maxAgeMs;
      if (!old || isAlive(holder.pid)) return { ok: false, holder };
    }
    // Judged stale (or junk). Another process may be judging the same lock: only one may break it.
    await hooks.afterJudgedStale?.();
    const mutex = await takeBreakMutex();
    if (!mutex.ok) return { ok: false, holder: null, reason: mutex.reason };
    try {
      const again = await readFile(file, 'utf8').catch(() => null);
      if (again !== raw) continue; // replaced or removed while we waited: judge what is there now
      await rm(file, { force: true });
      try {
        await create(); // under the mutex, so no other breaker runs between our removal and this; a plain acquirer can, and `wx` arbitrates it
        return { ok: true, release };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error; // a fresh run took it; judge it on the next pass
      }
    } finally {
      await mutex.release();
    }
  }
  return { ok: false, holder: null };
}

export async function readReceipts(dir) {
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const receipts = [];
  for (const name of names.filter((n) => n.endsWith('.json') && n.startsWith('receipt-')).sort()) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
      if (parsed?.schema === RECEIPT_SCHEMA) receipts.push(parsed);
    } catch {
      /* a corrupt receipt is not evidence; ignore it rather than crash the next night */
    }
  }
  return receipts;
}

/**
 * The quarantine marker, or null when there is none. Fails closed: only "no such file" means absent. A marker that
 * cannot be read (permissions, I/O error, a directory in its place) or is not a JSON object (empty, `null`, `0`,
 * `false`, an array, junk) still refuses the night, because the file is the only thing holding it.
 */
async function readQuarantine(root) {
  let raw;
  try {
    raw = await readFile(path.join(root, QUARANTINE_FILE), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return { reason: `the quarantine marker could not be read (${error?.code ?? 'error'})` };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* falls through */
  }
  return { reason: 'unreadable quarantine marker' };
}

/**
 * Execute `plan`. Returns the receipt (also written under `<receiptRoot>/<sha>/`). Statuses per item; the overall
 * outcome is `unavailable` when the host, the lock, the heavy-slot protection or a quarantine refuses the night,
 * `cancelled` when aborted, else `complete` (every planned item has a status) with `failed` counting FAIL/TIMEOUT.
 *
 * Bounds: `perItemTimeoutMs` and `runDeadlineMs` (default: the plan's budget) must be finite and within 1 ms to 240
 * minutes or nothing is started. The deadline is on a monotonic clock for the whole run: an item gets at most the time
 * that is left, and once it is spent every remaining item is NOT-RUN debt.
 *
 * A timed-out or cancelled command must report `drained: true` (it, its process group and its heavy-slot record are
 * gone). Anything else, including a runner that says nothing, quarantines the night: no further heavy task, explicit
 * debt, and `quarantine.json` blocks every later run until an operator removes it after looking.
 */
export async function executePlan(plan, deps) {
  const {
    runCommand,
    hostAvailable = async () => ({ ok: true }),
    receiptRoot,
    cwd,
    now = () => new Date(),
    signal,
    perItemTimeoutMs = 30 * 60 * 1000,
    host = 'local',
    monotonic = () => performance.now(),
  } = deps;
  const runDeadlineMs =
    deps.runDeadlineMs ??
    (Number.isFinite(plan.budgetMinutes) && plan.budgetMinutes > 0
      ? Math.min(plan.budgetMinutes * 60 * 1000, MAX_TIMEOUT_MS)
      : perItemTimeoutMs);
  assertBoundedMs('perItemTimeoutMs', perItemTimeoutMs);
  assertBoundedMs('runDeadlineMs', runDeadlineMs);
  const startedMono = monotonic();
  const startedAt = now().toISOString();
  const base = {
    schema: RECEIPT_SCHEMA,
    sha: plan.sha,
    night: plan.night,
    itemKey: plan.itemKey,
    targetKey: plan.targetKey,
    theme: plan.theme,
    host,
    startedAt,
    budgetMinutes: plan.budgetMinutes,
    debt: plan.debt,
    refused: plan.refused,
    mutatedSource: false,
    pushed: false,
  };
  const dir = path.join(receiptRoot, plan.sha);
  const write = async (receipt) => {
    await mkdir(dir, { recursive: true });
    const name = `receipt-${receipt.startedAt.replace(/[:.]/g, '-')}.json`;
    await writeFile(path.join(dir, name), JSON.stringify(receipt, null, 2) + '\n');
    return receipt;
  };
  const refuseAll = (reason) =>
    write({
      ...base,
      outcome: 'unavailable',
      reason,
      results: plan.items.map((i) => ({ id: i.id, status: STATUS.NOT_RUN, reason })),
      debt: [...plan.debt, ...plan.items.map((i) => ({ id: i.id, kind: i.kind, reason }))],
    });

  if (plan.duplicate) return { ...base, outcome: 'duplicate', results: [], written: false };

  const refuseQuarantined = (quarantine) =>
    refuseAll(
      `quarantined: ${quarantine.reason ?? 'an earlier command could not be proven to have exited'}; remove ${QUARANTINE_FILE} after checking the machine`
    );
  const early = await readQuarantine(receiptRoot);
  if (early) return refuseQuarantined(early);
  await deps.afterQuarantineCheck?.(); // test seam: the gap in which another run can write the marker

  const lock = await acquireRunLock(receiptRoot);
  if (!lock.ok) {
    // The night's planned work is debt, like every other refusal: never absent from the receipt.
    return refuseAll(lock.reason ?? 'another nightly run holds the lock');
  }
  try {
    // Another run writes the marker while it holds this lock, so a look taken now cannot be stale.
    const underLock = await readQuarantine(receiptRoot);
    if (underLock) return await refuseQuarantined(underLock);
    const host_ = await hostAvailable();
    if (!host_.ok) {
      return await write({
        ...base,
        outcome: 'unavailable',
        reason: host_.reason ?? 'host unavailable',
        results: plan.items.map((i) => ({ id: i.id, status: STATUS.NOT_RUN, reason: 'host unavailable' })),
        debt: [...plan.debt, ...plan.items.map((i) => ({ id: i.id, kind: i.kind, reason: 'host unavailable' }))],
      });
    }
    const results = [];
    let cancelled = false;
    let halted = null; // { reason }: nothing heavy may start after this
    let haltOutcomeReason = null;
    for (const item of plan.items) {
      if (halted) {
        results.push({ id: item.id, status: STATUS.NOT_RUN, reason: halted.reason });
        continue;
      }
      if (cancelled || signal?.aborted) {
        cancelled = true;
        results.push({ id: item.id, status: STATUS.NOT_RUN, reason: 'cancelled before start' });
        continue;
      }
      const remainingMs = runDeadlineMs - (monotonic() - startedMono);
      if (remainingMs <= 0) {
        results.push({ id: item.id, status: STATUS.NOT_RUN, reason: 'run deadline exhausted; not started' });
        continue;
      }
      if (!isAllowedCommand(item.command)) {
        results.push({ id: item.id, status: STATUS.NOT_RUN, reason: 'command not allowed' });
        continue;
      }
      let run;
      try {
        run = await runCommand(`nightly:${item.id}`, item.command, {
          cwd,
          timeoutMs: Math.min(perItemTimeoutMs, remainingMs),
          signal,
        });
      } catch (error) {
        run = { exitCode: null, spawnError: String(error?.message ?? error) };
      }
      const stoppedEarly = Boolean(run.timedOut || run.cancelled);
      const drainUnproven = run.drained === false || (stoppedEarly && run.drained !== true);
      const deferred = !drainUnproven && run.exitCode === DEFERRED_EXIT_CODE && /DEFERRED:/.test(run.tail ?? '');
      const status = deferred
        ? STATUS.NOT_RUN
        : run.cancelled
          ? STATUS.CANCELLED
          : run.timedOut
            ? STATUS.TIMEOUT
            : run.exitCode === 0 && !drainUnproven
              ? STATUS.PASS
              : STATUS.FAIL;
      if (status === STATUS.CANCELLED) cancelled = true;
      results.push({
        id: item.id,
        kind: item.kind,
        status,
        command: item.command.join(' '),
        durationMs: run.durationMs ?? null,
        ...(run.exitCode !== undefined && run.exitCode !== null ? { exitCode: run.exitCode } : {}),
        ...(deferred ? { reason: 'heavy-slot protection unavailable (deferred, exit 75); nothing was started' } : {}),
        ...(stoppedEarly || drainUnproven ? { drained: run.drained === true } : {}),
        ...(drainUnproven
          ? { drainReason: run.drainReason ?? 'the runner did not report that the process tree exited' }
          : {}),
        ...(status === STATUS.PASS ? {} : { tail: run.tail ?? run.spawnError ?? null }),
      });
      if (deferred) {
        halted = { reason: 'heavy-slot protection was unavailable earlier in this run; nothing further started' };
        haltOutcomeReason = 'heavy-slot protection unavailable (the wrapper deferred; nothing was started)';
      } else if (drainUnproven) {
        const why = run.drainReason ?? 'the runner did not report that the process tree exited';
        halted = { reason: 'drain unproven: protection retained, no further heavy task' };
        haltOutcomeReason = `quarantined: ${item.id} process exit could not be proven (${why})`;
        await mkdir(receiptRoot, { recursive: true });
        await writeFile(
          path.join(receiptRoot, QUARANTINE_FILE),
          JSON.stringify(
            {
              schema: 'ph-nightly-quarantine/1',
              at: now().toISOString(),
              sha: plan.sha,
              item: item.id,
              reason: why,
              host,
            },
            null,
            2
          ) + '\n'
        );
      }
    }
    const notRun = results.filter((r) => r.status === STATUS.NOT_RUN || r.status === STATUS.CANCELLED);
    return await write({
      ...base,
      outcome: haltOutcomeReason ? 'unavailable' : cancelled ? 'cancelled' : 'complete',
      ...(haltOutcomeReason ? { reason: haltOutcomeReason } : {}),
      failed: results.filter((r) => r.status === STATUS.FAIL || r.status === STATUS.TIMEOUT).length,
      results,
      debt: [...plan.debt, ...notRun.map((r) => ({ id: r.id, reason: r.reason ?? 'cancelled' }))],
      finishedAt: now().toISOString(),
    });
  } finally {
    await lock.release();
  }
}
