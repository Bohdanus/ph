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

import { RECEIPT_SCHEMA, isAllowedCommand } from './plan.mjs';

export const STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  NOT_RUN: 'NOT-RUN',
});

/**
 * Run one allowed command through the existing heavy-slot wrapper (one exclusive heavy slot per machine, PEDEC-29),
 * with a hard timeout and an AbortSignal. Resolves; never rejects.
 */
export function runThroughHeavySlot(label, command, { cwd, timeoutMs, signal, env = process.env }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, ['scripts/ph-heavy.mjs', label, '--', ...command], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
    let output = '';
    const keep = (chunk) => {
      output = (output + chunk.toString()).slice(-20_000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let ended = false;
    const finish = (result) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ...result, durationMs: Date.now() - startedAt, tail: output.slice(-2000) });
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ exitCode: null, timedOut: true });
    }, timeoutMs);
    const onAbort = () => {
      child.kill('SIGTERM');
      finish({ exitCode: null, cancelled: true });
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => finish({ exitCode: null, spawnError: String(error.message) }));
    child.on('close', (code) => finish({ exitCode: code }));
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
 * - Breaking a stale lock re-reads it right before the removal; the remaining window is the
 *   gap between that read and the unlink, which is acceptable for a manual runner.
 */
export async function acquireRunLock(
  dir,
  {
    now = () => Date.now(),
    maxAgeMs = 3 * 60 * 60 * 1000,
    graceMs = 10_000,
    isAlive = processIsAlive,
    pid = process.pid,
  } = {}
) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'run.lock');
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
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(file, 'wx');
      try {
        await handle.writeFile(body);
      } finally {
        await handle.close();
      }
      return { ok: true, release };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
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
      const again = await readFile(file, 'utf8').catch(() => null);
      if (again !== raw) continue; // changed under us: judge it again
      await rm(file, { force: true });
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
 * Execute `plan`. Returns the receipt (also written under `<receiptRoot>/<sha>/`). Statuses per item; the overall
 * outcome is `unavailable` when the host or lock refuses the whole night, `cancelled` when aborted, else
 * `complete` (every planned item has a status) with `failed` counting FAIL/TIMEOUT.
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
  } = deps;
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

  if (plan.duplicate) return { ...base, outcome: 'duplicate', results: [], written: false };

  const lock = await acquireRunLock(receiptRoot);
  if (!lock.ok) {
    return write({ ...base, outcome: 'unavailable', reason: 'another nightly run holds the lock', results: [] });
  }
  try {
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
    for (const item of plan.items) {
      if (cancelled || signal?.aborted) {
        cancelled = true;
        results.push({ id: item.id, status: STATUS.NOT_RUN, reason: 'cancelled before start' });
        continue;
      }
      if (!isAllowedCommand(item.command)) {
        results.push({ id: item.id, status: STATUS.NOT_RUN, reason: 'command not allowed' });
        continue;
      }
      let run;
      try {
        run = await runCommand(`nightly:${item.id}`, item.command, { cwd, timeoutMs: perItemTimeoutMs, signal });
      } catch (error) {
        run = { exitCode: null, spawnError: String(error?.message ?? error) };
      }
      const status = run.cancelled
        ? STATUS.CANCELLED
        : run.timedOut
          ? STATUS.TIMEOUT
          : run.exitCode === 0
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
        ...(status === STATUS.PASS ? {} : { tail: run.tail ?? run.spawnError ?? null }),
      });
    }
    const notRun = results.filter((r) => r.status === STATUS.NOT_RUN || r.status === STATUS.CANCELLED);
    return await write({
      ...base,
      outcome: cancelled ? 'cancelled' : 'complete',
      failed: results.filter((r) => r.status === STATUS.FAIL || r.status === STATUS.TIMEOUT).length,
      results,
      debt: [...plan.debt, ...notRun.map((r) => ({ id: r.id, reason: r.reason ?? 'cancelled' }))],
      finishedAt: now().toISOString(),
    });
  } finally {
    await lock.release();
  }
}
