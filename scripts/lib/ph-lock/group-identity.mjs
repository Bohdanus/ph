import { randomUUID } from 'node:crypto';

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
