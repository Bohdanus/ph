/**
 * Whole-suite exclusion: at most ONE full unit-test run or e2e run per machine at a time.
 *
 * The `heavy` class is a pool (one slot per 6 GB of RAM: 3 slots on an 18 GB Mac), so a full `npm test` and an
 * e2e run could both hold a heavy slot and run together. The `suite` class has capacity 1 and is taken by every
 * whole-suite entrypoint (`e2e-run`, and `ph-heavy` for the labels in SUITE_LABELS). Small focused runs take none.
 *
 * The queue alone is not enough, because `npx vitest run` and `npx playwright test` never touch it. So the tools
 * themselves refuse (vitest `globalSetup`, Playwright `globalSetup`) unless a live `suite` holder is an ANCESTOR
 * process of the tool. An environment variable cannot satisfy that check, so `PH_HEAVY_HELD=1` or a copied command
 * line does not help; going through `npm test` / `npm run test:e2e` does, and is what the refusal message says.
 *
 * CI, and platforms without the lock facility (Windows), are exempt: a CI job owns its machine.
 */
import { spawnSync } from 'node:child_process';

import { isCi } from '../ci-flag.mjs';
import { processStartToken } from '../process-identity.mjs';
import { listHolders } from './index.mjs';

export const SUITE_CLASS = 'suite';

/** A vitest run over more spec files than this is a "wide" run and needs the suite slot. */
export const WIDE_RUN_FILE_LIMIT = 24;

/**
 * `ph-heavy` labels whose command runs a whole test suite (they take `suite` as well as `heavy`). `gate:push` is not
 * one: a push must not wait behind a full run (see ph-heavy.mjs).
 */
export const SUITE_LABELS = new Set(['test', 'test:e2e:unit', 'test:e2e:unit:coverage']);

export function suiteExclusionRequired(env = process.env, platform = process.platform) {
  if (isCi(env)) return false;
  return platform === 'linux' || platform === 'darwin';
}

export function parentPid(
  pid,
  { platform = process.platform, run = spawnSync, systemRoot = process.env.SystemRoot } = {}
) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return null;
  const windows = platform === 'win32';
  const executable = windows
    ? systemRoot
      ? `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
      : 'powershell.exe'
    : 'ps';
  // The PID is validated above. Query only the parent ID, and fail closed if the process has exited.
  const command = `$ErrorActionPreference='Stop'; $p=Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -eq $p) { exit 1 }; [Console]::WriteLine($p.ParentProcessId)`;
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
    : ['-o', 'ppid=', '-p', String(pid)];
  const result = run(executable, args, { encoding: 'utf8', timeout: windows ? 30_000 : 5_000, windowsHide: true });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  const output = result.stdout.trim();
  if (!/^[0-9]+$/.test(output)) return null;
  const parent = Number(output);
  return Number.isSafeInteger(parent) && parent > 0 && parent <= 0xffffffff ? parent : null;
}

/** The process's ancestors, nearest first, ending at init or after `limit` hops. */
export function ancestorPids(pid = process.pid, { parentOf = parentPid, limit = 64 } = {}) {
  const chain = [];
  let current = pid;
  for (let hop = 0; hop < limit; hop += 1) {
    const parent = parentOf(current);
    if (!parent || parent <= 1 || parent === pid || chain.includes(parent)) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/**
 * Is one of this process's ancestors a live holder of the `suite` class (or of `className`)? A holder counts only
 * if its process start token still matches, so a recycled pid does not.
 */
export function suiteHeldByAncestor({
  className = SUITE_CLASS,
  env = process.env,
  cwd = process.cwd(),
  pid = process.pid,
  holdersOf = listHolders,
  ancestorsOf = ancestorPids,
  tokenOf = processStartToken,
} = {}) {
  let holders;
  try {
    holders = holdersOf({ className, cwd, env });
  } catch (error) {
    return {
      held: false,
      reason: `the lock directory could not be read (${error instanceof Error ? error.message : error})`,
    };
  }
  if (holders.length === 0) return { held: false, reason: `no process holds the ${className} slot` };
  const ancestors = new Set([pid, ...ancestorsOf(pid)]);
  const holder = holders.find(
    (candidate) =>
      ancestors.has(candidate.pid) && (candidate.startToken == null || tokenOf(candidate.pid) === candidate.startToken)
  );
  if (holder) return { held: true, holder };
  const owners = holders.map((candidate) => candidate.cmd ?? candidate.id).join(', ');
  return { held: false, reason: `the ${className} slot is held by someone else (${owners})` };
}

export class SuiteExclusionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SuiteExclusionError';
  }
}

/**
 * Throw unless this process may run `what`. Returns `{ exempt: true }` where the exclusion does not apply.
 * @param {{ what: string, use: string, small?: string, env?: object, platform?: string, cwd?: string, check?: Function }} options
 */
export function assertSuiteSlotHeld({
  what,
  use,
  small = `Small focused runs (up to ${WIDE_RUN_FILE_LIMIT} spec files) need no slot: name the files.`,
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  check = suiteHeldByAncestor,
}) {
  if (!suiteExclusionRequired(env, platform)) return { exempt: true };
  const result = check({ env, cwd });
  if (result.held) return { exempt: false, holder: result.holder };
  throw new SuiteExclusionError(
    [
      `REFUSED: ${what} must not run outside the suite queue (${result.reason}).`,
      'A full unit-test run and an e2e run must never overlap on this machine: the Mac has 18 GB and both want most of it.',
      `Use ${use}. It waits its turn and holds the one \`suite\` slot while it runs.`,
      `There is no environment-variable or flag bypass for this on purpose. ${small}`,
    ].join('\n')
  );
}
