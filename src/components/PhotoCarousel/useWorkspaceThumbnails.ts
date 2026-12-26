/**
 * PEWORK-1453: where the carousel's thumbnails come from. Only the live photo is drawn anywhere, so while it is, a small
 * copy (at most `THUMBNAIL_MAX_EDGE` px) of the document canvas is taken, and `ThumbnailCache` encodes that copy. No file
 * is read again, no full-size copy is made, and a parked photo keeps the copy taken while it was live.
 *
 * WHY THE COPY IS SAFE. It is taken in one synchronous step, and only when the active session, the live store and the
 * canvas's own paint mark (see `painted-document.ts`) all name the same document. The cache never holds the document
 * canvas, so a render that is queued behind a switch still draws the photo it was asked for. The key carries the session
 * and document ids, so a closed or replaced photo's thumbnail cannot pass to another.
 *
 * A COPY THAT FAILS IS NOT AN ERROR OF THE EDITOR. It is taken in an effect of a component that no ErrorBoundary covers,
 * so nothing may escape: the tile keeps its last thumbnail, and that paint is not tried again, only the next one.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useEditorWorkspace } from '../../contexts/WorkspaceContext.tsx';
import { paintedDocument } from '../../contexts/painted-document.ts';
import { isSecondPhotoOpenFeatureEnabled } from '../../contexts/second-photo-open-admission.ts';
import { releaseCanvas, thumbnailSize, usePhotoThumbnails, type ThumbnailRequest } from './photoThumbnail.ts';

type Session = Readonly<{ id: string; data: Readonly<{ documentId: string }> }>;

export const thumbnailKey = (session: Session): string => `${session.id}/${session.data.documentId}`;

/** The small copies, one per open photo that has been on screen. Exported for tests. */
export class Derivatives {
  private copies: ReadonlyMap<string, ThumbnailRequest> = new Map();
  /** By photo, the paint that could not be copied: trying it on every commit would allocate again each time. */
  private failedPaints = new Map<string, number>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ReadonlyMap<string, ThumbnailRequest> => this.copies;

  /** Drops the copies of photos that are gone, and takes a new one of `active` if `canvas` shows a paint not yet seen. */
  update(
    sessions: readonly Session[],
    active: Session | undefined,
    canvas: HTMLCanvasElement | null,
    liveId: string
  ): void {
    const open = new Set(sessions.map(thumbnailKey));
    const next = new Map([...this.copies].filter(([key]) => open.has(key)));
    let changed = next.size !== this.copies.size;
    for (const key of this.failedPaints.keys()) if (!open.has(key)) this.failedPaints.delete(key);
    const painted = canvas && paintedDocument(canvas);
    if (active && canvas && painted && painted.documentId === liveId && active.data.documentId === liveId) {
      const key = thumbnailKey(active);
      const tried = next.get(key)?.version === painted.paint || this.failedPaints.get(key) === painted.paint;
      const copy = tried ? null : shrink(canvas);
      if (!tried && !copy) this.failedPaints.set(key, painted.paint);
      if (copy) {
        next.set(key, {
          id: key,
          source: copy,
          width: copy.width,
          height: copy.height,
          version: painted.paint,
        });
        changed = true;
      }
    }
    if (!changed) return;
    this.copies = next;
    for (const listener of this.listeners) listener();
  }
}

/** A small copy of `canvas`, or null if none can be made. Does not throw. */
function shrink(canvas: HTMLCanvasElement): HTMLCanvasElement | null {
  const size = thumbnailSize(canvas.width, canvas.height);
  if (!size) return null;
  let copy: HTMLCanvasElement | null = null;
  let drawn = false;
  try {
    copy = document.createElement('canvas');
    copy.width = size.width;
    copy.height = size.height;
    const context = copy.getContext('2d');
    if (!context) return null;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(canvas, 0, 0, size.width, size.height);
    drawn = true;
    return copy;
  } catch (error) {
    console.error('Unable to copy the photo for its thumbnail', error);
    return null;
  } finally {
    if (copy && !drawn) releaseCanvas(copy);
  }
}

/**
 * Thumbnail URLs by `thumbnailKey`. While `paused` no copy is taken and no encode is started. Nothing is copied until a
 * second photo can exist, so the editor does no extra work with the feature off.
 */
export function useWorkspaceThumbnails(sessions: readonly Session[], paused: boolean): ReadonlyMap<string, string> {
  const owner = useEditorWorkspace();
  const [store] = useStore();
  const [derivatives] = useState(() => new Derivatives());
  const enabled = isSecondPhotoOpenFeatureEnabled() || sessions.length > 1;
  // After every commit: the canvas area paints in a layout effect, which has run by now, and the store, which this reads,
  // re-renders the caller for every change that repaints.
  useEffect(() => {
    if (!enabled) return;
    const { sessions: open, activeId } = owner.workspace.getSnapshot();
    derivatives.update(
      open,
      paused ? undefined : open.find((session) => session.id === activeId),
      store.canvasRef.current,
      store.getCurrentState().documentId
    );
  });
  const copies = useSyncExternalStore(derivatives.subscribe, derivatives.getSnapshot);
  // Filtered by the sessions of this render, so a closed photo's URL is revoked at once.
  const requests = useMemo(
    () => sessions.flatMap((session) => copies.get(thumbnailKey(session)) ?? []),
    [sessions, copies]
  );
  return usePhotoThumbnails(requests, { paused });
}
