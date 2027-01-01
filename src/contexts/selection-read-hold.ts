/**
 * What a selection tool asks before it reads the canvas (PEWORK-2051, PEWORK-2052): that no release is running, that no
 * memory from an earlier operation is still owed and that no other heavy work has the page. The hold keeps other heavy work
 * out until it is released.
 */
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { holdForegroundMemory } from './foreground-authority.ts';
import { pageView } from './open-physical-scope.ts';

export type SelectionReadHold =
  | Readonly<{ ok: true; release: () => void }>
  | Readonly<{ ok: false; code: RasterCommandRefusal['code']; reason: string }>;

export function holdPageForSelectionRead(label: string, releasingBackings: boolean): SelectionReadHold {
  // The page lets the owner of a release take heavy custody inside it, so a click has to ask about one itself. Asked
  // first: a release runs inside a retirement, whose receipt is not yet owed memory.
  if (releasingBackings || pageView().releaseExecuting()) {
    return { ok: false, code: 'commit-refused', reason: 'the previous edit is still finishing. Try again.' };
  }
  // Retried here because the hold below refuses other work before it looks: memory still owed after a retry will not free
  // itself by waiting.
  if (pageView().retryUnsettledMemory()) {
    return {
      ok: false,
      code: 'over-memory-budget',
      reason:
        'memory from an earlier operation could not be released, so editing and saving may be blocked. If you have to reload the page, unsaved changes may be lost.',
    };
  }
  const release = holdForegroundMemory(label);
  if (!release) {
    return {
      ok: false,
      code: 'commit-refused',
      reason: 'the editor is busy with another operation. Try again once it has finished.',
    };
  }
  return { ok: true, release };
}
