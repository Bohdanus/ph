import { act } from '@testing-library/react';
import { expect } from 'vitest';
import type { EditorWorkspace } from '../../contexts/WorkspaceContext.tsx';
import type { AddPhotoRequest } from '../../contexts/store-workspace.ts';
import { getExportMemoryPolicy, setExportMemoryPolicy } from '../../contexts/export-memory-gate.ts';
import { getWorkspaceLedger } from '../../contexts/open-admission-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';

/** Reach the parked shell through real semantic commands, preserving every original photo. The sacrificial
 * fixture photo is closed with the supported pressure-close path, never by writing the private registry. */
export function parkAllThroughSemanticClose(owner: EditorWorkspace, request: AddPhotoRequest): void {
  const prior = getExportMemoryPolicy();
  const temporary = !getWorkspaceLedger();
  if (temporary) {
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(1_000_000),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  }
  try {
    let sessionId!: string;
    act(() => {
      const result = owner.addPhoto(request);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      sessionId = result.sessionId;
    });
    act(() => expect(owner.closeActiveWithoutNeighbor(sessionId)).toEqual({ ok: true, closedId: sessionId }));
  } finally {
    if (temporary) setExportMemoryPolicy(prior);
  }
}
