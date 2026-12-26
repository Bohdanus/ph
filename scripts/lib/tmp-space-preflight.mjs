/**
 * Publish preflight: refuse early when the temporary directories are nearly full.
 *
 * A gate run and big history copies write under the temp directory; running out of space mid-gate wastes
 * a 20-minute run and can leave partial files. The publisher asks before the lease and again right before a gate
 * would run (a candidate that is already delivered, or whose proof still holds, never runs one).
 */
import { statfsSync } from 'node:fs';
import os from 'node:os';

/** Free space below this many bytes on any checked directory refuses the publication (1 GiB). */
export const TMP_SPACE_FLOOR_BYTES = 1024 ** 3;

/**
 * The only override: an explicit environment variable holding the floor in bytes (a non-negative
 * integer). It exists for hosts that knowingly run with a smaller temp area; unset means the floor above.
 */
export const TMP_SPACE_FLOOR_ENV = 'PH_PUBLISH_TMP_FLOOR_BYTES';

/** Exit code of a refusal (sysexits EX_CANTCREAT): distinct from 0, 1 and 75 (EX_TEMPFAIL). */
export const TMP_SPACE_EXIT_CODE = 73;

export function resolveFloor(env = process.env) {
  const raw = env[TMP_SPACE_FLOOR_ENV];
  if (raw === undefined || raw === '') return TMP_SPACE_FLOOR_BYTES;
  const floor = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(floor) || floor < 0)
    throw new Error(
      `${TMP_SPACE_FLOOR_ENV} must be a non-negative integer number of bytes within the safe integer range`
    );
  return floor;
}

/**
 * The directories a gate run writes into: `os.tmpdir()` (which follows TMPDIR) and the TMPDIR variable itself. `/tmp`
 * is added only when TMPDIR is unset or empty, so the remedy "set TMPDIR to a real disk" works even on a host whose
 * `/tmp` is small; a hard-coded `/tmp` user is the caller's to keep off a small `/tmp`.
 */
function checkedDirs(tmpdir, env) {
  const tmpdirVariable = typeof env.TMPDIR === 'string' && env.TMPDIR !== '' ? env.TMPDIR : null;
  return [...new Set(tmpdirVariable === null ? [tmpdir(), '/tmp'] : [tmpdir(), tmpdirVariable])];
}

// Node may return numbers or bigints. Reject coercion and imprecise numbers before multiplying.
function blockCount(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

/**
 * Two kinds of "cannot tell", handled differently on purpose:
 *   - `statfs` throws (a directory that does not exist, such as /tmp on Windows, a permission error, a platform
 *     without the call): nothing is known and nothing is claimed, so it never blocks; a host that cannot answer must
 *     still be able to publish.
 *   - `statfs` answers but without usable block counts (missing, not a number, negative): the check ran and its
 *     answer is garbage, so it fails CLOSED with its own reason rather than reading "NaN is not below the floor" as
 *     healthy. A healthy host always returns finite non-negative counts, so this cannot block one.
 * @param {{ statfs?: (dir: string) => { bavail: number | bigint; bsize: number | bigint }; tmpdir?: () => string; env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: true } | { ok: false; reason: string }}
 */
export function checkTmpSpace({ statfs = statfsSync, tmpdir = os.tmpdir, env = process.env } = {}) {
  const floor = resolveFloor(env);
  for (const dir of checkedDirs(tmpdir, env)) {
    let stats;
    try {
      stats = statfs(dir);
    } catch {
      continue;
    }
    const available = blockCount(stats?.bavail);
    const blockSize = blockCount(stats?.bsize);
    if (available === null || blockSize === null || blockSize === 0n) {
      return {
        ok: false,
        reason: `free space on ${dir} could not be determined (statfs returned no usable block counts); fix the temp directory or set TMPDIR to a real disk`,
      };
    }
    const free = available * blockSize;
    if (free < BigInt(floor)) {
      return {
        ok: false,
        reason: `${dir} has ${free / 1024n ** 2n} MiB free, below the ${Math.floor(floor / 1024 ** 2)} MiB floor; free space or set TMPDIR to a real disk`,
      };
    }
  }
  return { ok: true };
}
