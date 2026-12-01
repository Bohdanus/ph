import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { applyAbandonedPreview } from '../dispose-worktree.mjs';

function preview(candidates) {
  return {
    candidates,
    blocked: [],
    hash: createHash('sha256').update(JSON.stringify(candidates)).digest('hex'),
  };
}

describe('abandoned-worktree preview application', () => {
  it('refuses an absent or stale confirmation before inspecting candidates', () => {
    const inspectCandidate = vi.fn();
    const value = preview([{ worktreePath: '/tmp/a', branch: 'task/a', archiveNeeded: false }]);

    expect(() =>
      applyAbandonedPreview({
        preview: value,
        confirmHash: '0'.repeat(64),
        inspectCandidate,
      })
    ).toThrow(/preview changed or is missing/);
    expect(inspectCandidate).not.toHaveBeenCalled();
  });

  it('returns completed removals when a later candidate changes', () => {
    const candidates = [
      { worktreePath: '/tmp/a', branch: 'task/a', archiveNeeded: false },
      { worktreePath: '/tmp/b', branch: 'task/b', archiveNeeded: false },
    ];
    const value = preview(candidates);
    const removed = [];
    const result = applyAbandonedPreview({
      preview: value,
      confirmHash: value.hash,
      inspectCandidate: (candidate) =>
        candidate.worktreePath === '/tmp/b' ? { ...candidate, head: 'changed-after-preview' } : candidate,
      archiveCandidate: vi.fn(),
      removeCandidate: (candidate) => {
        removed.push(candidate.worktreePath);
        return { worktreeRemoved: true, branchKept: true };
      },
    });

    expect(result).toMatchObject({
      ok: false,
      removed: [{ worktreePath: '/tmp/a', branch: 'task/a', archiveRef: null }],
      stopped: { worktreePath: '/tmp/b', reason: 'preview changed before removal' },
    });
    expect(removed).toEqual(['/tmp/a']);
  });

  it('rechecks the snapshot after archival before calling removal', () => {
    const candidate = { worktreePath: '/tmp/a', branch: 'task/a', archiveNeeded: true };
    const value = preview([candidate]);
    let checks = 0;
    const removeCandidate = vi.fn(() => ({ worktreeRemoved: true, branchKept: true }));
    const result = applyAbandonedPreview({
      preview: value,
      confirmHash: value.hash,
      inspectCandidate: () => (++checks === 1 ? candidate : { ...candidate, tree: 'changed' }),
      archiveCandidate: () => ({ ref: 'refs/archive/20261128/task/a' }),
      removeCandidate,
    });

    expect(result.ok).toBe(false);
    expect(result.stopped.reason).toContain('worktree changed after archival');
    expect(removeCandidate).not.toHaveBeenCalled();
  });
});
