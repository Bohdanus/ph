/**
 * Publish preflight: refuse early when the temporary directories are nearly full.
 *
 * A gate run and big history copies write under the temp directory; running out of space mid-gate wastes
 * a 20-minute run and can leave partial files. This check runs before the heavy slot or any gate.
 */
import { statfsSync } from 'node:fs';
import os from 'node:os';

/** Free space below this many bytes on either checked directory refuses the publication (1 GiB). */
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
  if (!/^\d+$/.test(raw)) throw new Error(`${TMP_SPACE_FLOOR_ENV} must be a non-negative integer number of bytes`);
  return Number(raw);
}

/**
 * @param {{ statfs?: (dir: string) => { bavail: number | bigint; bsize: number | bigint }; tmpdir?: () => string; env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: true } | { ok: false; reason: string }}
 */
export function checkTmpSpace({ statfs = statfsSync, tmpdir = os.tmpdir, env = process.env } = {}) {
  const floor = resolveFloor(env);
  const dirs = [...new Set([tmpdir(), '/tmp'])];
  for (const dir of dirs) {
    let free;
    try {
      const stats = statfs(dir);
      free = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      continue; // a directory that does not exist (for example /tmp on Windows) has nothing to fill
    }
    if (free < floor) {
      return {
        ok: false,
        reason: `${dir} has ${Math.floor(free / 1024 ** 2)} MiB free, below the ${Math.floor(floor / 1024 ** 2)} MiB floor; free space or set TMPDIR to a real disk`,
      };
    }
  }
  return { ok: true };
}
