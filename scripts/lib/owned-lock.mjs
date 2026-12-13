import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';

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
 * An exclusive, owner-checked lock file.
 *
 * - Exclusive create (`wx`); the body carries a random owner token and the caller's `meta`.
 * - An empty or unparsable lock is a holder that has not finished writing yet: it counts as held
 *   until its file is older than `graceMs`.
 * - A lock is stale only when it is older than `maxAgeMs` AND its process is gone. A live holder is
 *   never displaced, however long it has run.
 * - `release()` removes the file only while it still carries this holder's token.
 * - Breaking a stale lock re-reads it right before the removal; the remaining window is the gap
 *   between that read and the unlink.
 *
 * @param {string} file
 * @param {{ meta?: Record<string, unknown>; now?: () => number; maxAgeMs?: number; graceMs?: number; isAlive?: (pid: number) => boolean; pid?: number }} [options]
 * @returns {Promise<{ ok: true; token: string; release: () => Promise<void> } | { ok: false; holder: Record<string, unknown> | null }>}
 */
export async function acquireOwnedLock(file, options = {}) {
  const {
    meta = {},
    now = () => Date.now(),
    maxAgeMs = 3 * 60 * 60 * 1000,
    graceMs = 10_000,
    isAlive = processIsAlive,
    pid = process.pid,
  } = options;
  await mkdir(path.dirname(file), { recursive: true });
  const token = randomBytes(12).toString('hex');
  const body = JSON.stringify({ ...meta, pid, at: now(), token });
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
      return { ok: true, token, release };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const raw = await readFile(file, 'utf8').catch(() => null);
      if (raw === null) continue;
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
      if (again !== raw) continue;
      await rm(file, { force: true });
    }
  }
  return { ok: false, holder: null };
}
