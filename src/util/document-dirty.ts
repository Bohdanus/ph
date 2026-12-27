import type { ToolArgs } from '../contexts/tool-types.ts';
import { hasPendingText } from './typeGuards.ts';

/**
 * Everything the discard guard is allowed to reason about, gathered at the moment the
 * question is asked rather than captured at render.
 */
export interface DocumentDirtiness {
  /** A document exists at all. `false` means there is nothing to discard. */
  hasImage: boolean;
  /** The store's own durable-dirty projection. */
  hasUnsavedChanges: boolean;
  /** The live tool args, for a typed-but-unplaced text box. */
  currentArgs: ToolArgs;
  /**
   * How many layers are in the transient preview transaction. A live tool drag writes
   * there and dispatches nothing, so `hasUnsavedChanges` stays `false` for the whole
   * gesture: a brush stroke mid-drag, or a Levels slider pulled halfway, is work that
   * `clearPreviewLayers()` and `previewLayersRef.current = {}` throw away without a word.
   */
  pendingPreviewCount: number;
}

/**
 * The single definition of "replacing the document would destroy work".
 *
 * Three terms, and the first two are not sufficient on their own:
 *
 * - `hasUnsavedChanges` covers everything already committed to the timeline.
 * - `hasPendingText` covers a text box the user has typed into but not placed, which
 *   lives only in `currentArgs` until the tool commits it.
 * - `pendingPreviewCount` covers an in-flight tool transaction, which is neither
 *   committed nor pending-args.
 *
 * `hasImage` gates all three. The app has no "close document" path, and every
 * replacement surface that can run with no document — the startup blank document and
 * the `Main` empty-state buttons — has nothing to lose, so asking there would be a
 * prompt with no possible answer but "yes".
 */
export function hasDiscardableWork(dirtiness: DocumentDirtiness): boolean {
  if (!dirtiness.hasImage) return false;
  return dirtiness.hasUnsavedChanges || hasPendingText(dirtiness.currentArgs) || dirtiness.pendingPreviewCount > 0;
}

/**
 * The part of a workspace snapshot the unload guard reads. Structural on purpose, so the
 * registry's `SessionRegistry<DocumentSlice>` satisfies it without this module importing the
 * engine: sessions are identified by `id` (never by label), and each carries the document
 * slice it was parked with.
 */
export interface WorkspaceDirtinessSnapshot {
  activeId: string | null;
  sessions: readonly {
    id: string;
    data: { hasImage: boolean; hasUnsavedChanges: boolean; documentId?: string };
  }[];
}

/**
 * Unload-time variant of {@link hasDiscardableWork} that also looks at parked photos.
 *
 * - The live photo is judged by the full single-document rule (`live`), because only it has
 *   a tool transaction and a text box in flight: `currentArgs` and the preview layers are
 *   shared, live-only state. The active session's saved slice is deliberately NOT read, since
 *   it lags the live store.
 * - Every other session is judged by its own slice: `hasImage && hasUnsavedChanges`. A parked
 *   photo cannot hold pending text or a preview, so those terms do not apply to it.
 * - With no active session (the empty shell after a close) every session is parked, so a
 *   dirty one still counts.
 * - With no workspace the result is exactly `hasDiscardableWork(live)`.
 */
export function workspaceHasDiscardableWork(input: {
  live: DocumentDirtiness;
  /** The document id the live reading was taken from, when known. */
  liveDocumentId?: string;
  workspace?: WorkspaceDirtinessSnapshot | null;
}): boolean {
  if (hasDiscardableWork(input.live)) return true;
  const { workspace } = input;
  if (!workspace) return false;
  // The live reading and the registry are read at different moments (the live flags and id come from one store
  // snapshot, the registry from its own). When both name a document and they disagree, a switch is in flight and the live reading belongs
  // to a photo that is no longer the active session, so the active slice is judged too: prompting is the safe error.
  const active = workspace.sessions.find((session) => session.id === workspace.activeId);
  const inTransit =
    input.liveDocumentId !== undefined &&
    active?.data.documentId !== undefined &&
    active.data.documentId !== input.liveDocumentId;
  return workspace.sessions.some(
    (session) =>
      (inTransit || session.id !== workspace.activeId) && session.data.hasImage && session.data.hasUnsavedChanges
  );
}
