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
 * WHEN THE PAGE IS BUSY (PEWORK-2228) no copy is taken and the paint is not marked as failed: once the page lets go, the
 * caller renders again and the paint then on the canvas is copied.
 *
 * WHO FREES THE COPY. This module makes each copy, so it frees it: once the copy is replaced, its photo is closed or the
 * carousel goes, and the last encode reading it has given it back (`ThumbnailRequest.borrow`). The document canvas and
 * any other source are never touched. A reset that does not take, here or on a copy that failed, stays owed to the page
 * (PEWORK-2380): no further copy is taken until a retry confirms it.
 *
 * A COPY THAT FAILS IS NOT AN ERROR OF THE EDITOR. It is taken in an effect of a component that no ErrorBoundary covers,
 * so nothing may escape: the tile keeps its last thumbnail, and that paint is not tried again, only the next one.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useEditorWorkspace } from '../../contexts/WorkspaceContext.tsx';
import { paintedDocument } from '../../contexts/painted-document.ts';
import { isSecondPhotoOpenFeatureEnabled } from '../../contexts/second-photo-open-admission.ts';
import { retireScratch } from '../../contexts/retire-scratch.ts';
import { pageStart, thumbnailSize, usePhotoThumbnails, type ThumbnailRequest } from './photoThumbnail.ts';

type Session = Readonly<{ id: string; data: Readonly<{ documentId: string }> }>;

export const thumbnailKey = (session: Session): string => `${session.id}/${session.data.documentId}`;

/** A copy's request, and how this module takes the copy back. */
type Copy = ThumbnailRequest & Readonly<{ retire: () => void }>;

/** Lends `canvas` to its readers, and frees it once it is retired and every reader has given it back. */
function lend(canvas: HTMLCanvasElement): Pick<Copy, 'borrow' | 'retire'> {
  let readers = 0;
  let retired = false;
  return {
    borrow: () => {
      if (retired) return null;
      readers += 1;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        readers -= 1;
        if (retired && readers === 0) retireScratch(canvas);
      };
    },
    retire: () => {
      if (retired) return;
      retired = true;
      if (readers === 0) retireScratch(canvas);
    },
  };
}

/** The small copies, one per open photo that has been on screen. Exported for tests. */
export class Derivatives {
  private copies: ReadonlyMap<string, Copy> = new Map();
  private holders = 0;
  /** By photo, the paint that could not be copied: trying it on every commit would allocate again each time. */
  private failedPaints = new Map<string, number>();
  private listeners = new Set<() => void>();
  private readonly page: ReturnType<typeof pageStart>;

  /** `onPageFree` is called after a copy was refused by a busy page and the page may be free: `update` is due again. */
  constructor(onPageFree: () => void = () => {}) {
    this.page = pageStart(onPageFree);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ReadonlyMap<string, ThumbnailRequest> => this.copies;

  /**
   * Held by the component that shows the copies. When the last holder lets go and none takes them up again at once, as a
   * development double mount does, they are freed.
   */
  hold = (): (() => void) => {
    this.holders += 1;
    return () => {
      this.holders -= 1;
      queueMicrotask(() => {
        if (this.holders > 0) return;
        this.failedPaints.clear();
        this.page.cancel();
        this.replace(new Map());
      });
    };
  };

  /** Installs `next`, then retires every copy it leaves out. */
  private replace(next: ReadonlyMap<string, Copy>): void {
    const dropped = [...this.copies].filter(([key, copy]) => next.get(key) !== copy);
    this.copies = next;
    try {
      for (const listener of this.listeners) listener();
    } finally {
      for (const [, copy] of dropped) copy.retire();
    }
  }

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
      const release = tried ? null : this.page.claim();
      let copy: HTMLCanvasElement | null = null;
      if (release) {
        try {
          copy = shrink(canvas);
        } finally {
          release();
        }
        if (!copy) this.failedPaints.set(key, painted.paint);
      }
      if (copy) {
        next.set(key, {
          id: key,
          source: copy,
          width: copy.width,
          height: copy.height,
          version: painted.paint,
          ...lend(copy),
        });
        changed = true;
      }
    }
    if (changed) this.replace(next);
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
    // A size that did not take would publish other bounds than the request states.
    if (copy.width !== size.width || copy.height !== size.height) return null;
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
    if (copy && !drawn) retireScratch(copy);
  }
}

/**
 * Thumbnail URLs by `thumbnailKey`. While `paused` no copy is taken and no encode is started. Nothing is copied until a
 * second photo can exist, so the editor does no extra work with the feature off.
 */
export function useWorkspaceThumbnails(sessions: readonly Session[], paused: boolean): ReadonlyMap<string, string> {
  const owner = useEditorWorkspace();
  const [store] = useStore();
  const [, setPageFreed] = useState(0);
  const [derivatives] = useState(() => new Derivatives(() => setPageFreed((count) => count + 1)));
  const enabled = isSecondPhotoOpenFeatureEnabled() || sessions.length > 1;
  useEffect(() => derivatives.hold(), [derivatives]);
  // After every commit: the canvas area paints in a layout effect, which has run by now, and the store, which this reads,
  // re-renders the caller for every change that repaints.
  useEffect(() => {
    // Off, nothing is copied; a copy still held, of a photo since closed, is still dropped.
    if (!enabled && derivatives.getSnapshot().size === 0) return;
    const { sessions: open, activeId } = owner.workspace.getSnapshot();
    derivatives.update(
      open,
      paused || !enabled ? undefined : open.find((session) => session.id === activeId),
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
