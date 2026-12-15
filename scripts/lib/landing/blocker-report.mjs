import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  try {
    writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Refuse to treat an unrelated or corrupt file as the escalation record.
    const previous = JSON.parse(readFileSync(file, 'utf8'));
    if (previous.fingerprint !== fingerprint) throw new Error('landing blocker report identity mismatch');
  }
  return { file, fingerprint, action: snapshot.action };
}
