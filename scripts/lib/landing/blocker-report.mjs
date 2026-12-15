import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

/**
 * Record a bounded, repeatable escalation when the designated checkout blocks a landing.
 * This only records observations. It never changes Git state or infers that an owner is dead.
 */
export function recordLandingBlocker({ commonDir, mainPath, state, owner = null, now = new Date() }) {
  const snapshot = {
    version: 1,
    mainPath,
    branch: state.branch ?? null,
    head: state.head ?? null,
    operations: (state.operations ?? []).map(({ marker, operation }) => ({ marker, operation })),
    dirty: Boolean(state.dirty),
    statusEntries: (state.statusEntries ?? []).slice(0, 100),
    statusEntryCount: state.statusEntryCount ?? (state.statusEntries ?? []).length,
    unmerged: (state.unmerged ?? []).slice(0, 100),
    unmergedCount: (state.unmerged ?? []).length,
    owner: owner
      ? {
          leaseId: owner.leaseId ?? null,
          branch: owner.owner?.branch ?? null,
          chatId: owner.owner?.chatId ?? null,
          pid: owner.owner?.pid ?? null,
          childPid: owner.owner?.childPid ?? null,
        }
      : null,
    action: owner
      ? 'Inspect main:landing status and contact the recorded owner. Preserve Git state until ownership and process liveness are established.'
      : 'Inspect main:landing status and escalate to the designated-main owner. Preserve the checkout and establish process liveness before recovery.',
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const directory = join(commonDir, 'ph-landing-blockers');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, fingerprint + '.json');
  const report = { ...snapshot, observedAt: now.toISOString(), fingerprint };
  // Publish a complete file exclusively. A concurrent reader never sees a partial report.
  const temporary = join(directory, '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      linkSync(temporary, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = JSON.parse(readFileSync(file, 'utf8'));
      const { observedAt, fingerprint: previousFingerprint, ...previousSnapshot } = previous;
      const actual = createHash('sha256').update(JSON.stringify(previousSnapshot)).digest('hex');
      if (!Number.isFinite(Date.parse(observedAt)) || previousFingerprint !== fingerprint || actual !== fingerprint) {
        throw new Error('landing blocker report identity mismatch');
      }
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { file, fingerprint, action: snapshot.action };
}
