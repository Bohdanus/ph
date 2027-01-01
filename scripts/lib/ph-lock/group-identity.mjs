import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const GROUP_IDENTITY_ARGUMENT_PREFIX = '--ph-lock-group-id=';
export const GROUP_IDENTITY_TITLE_PREFIX = 'ph-lock-group-';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createProcessGroupIdentity() {
  return randomUUID();
}

export function isProcessGroupIdentity(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function processGroupIdentityTitle(value) {
  if (!isProcessGroupIdentity(value)) throw new Error('process-group identity must be a UUID');
  return GROUP_IDENTITY_TITLE_PREFIX + value;
}

export function processGroupIdentityArgument(value) {
  if (!isProcessGroupIdentity(value)) throw new Error('process-group identity must be a UUID');
  return GROUP_IDENTITY_ARGUMENT_PREFIX + value;
}

export function setProcessGroupIdentityTitle(value) {
  if (!isProcessGroupIdentity(value)) throw new Error('process-group identity must be a UUID');
  process.title = processGroupIdentityTitle(value);
}

export function processTitleMatchesGroupIdentity(output, pid, pgid, identity) {
  if (!isProcessGroupIdentity(identity) || !Number.isSafeInteger(pid) || !Number.isSafeInteger(pgid)) return false;
  const lines = String(output ?? '')
    .trim()
    .split(/\r?\n/);
  if (lines.length !== 1) return false;
  const match = lines[0].match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/);
  return Boolean(
    match && Number(match[1]) === pid && Number(match[2]) === pgid && match[3] === processGroupIdentityTitle(identity)
  );
}

/** Prove the detached leader still belongs to this invocation before signalling its group. */
export function processGroupIdentityMatches(pgid, identity, timeoutMs = 5_000) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || !isProcessGroupIdentity(identity)) return false;
  try {
    const result = spawnSync('ps', ['-ww', '-p', String(pgid), '-o', 'pid=,pgid=,command='], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    return (
      result.status === 0 && !result.error && processTitleMatchesGroupIdentity(result.stdout, pgid, pgid, identity)
    );
  } catch {
    return false;
  }
}
