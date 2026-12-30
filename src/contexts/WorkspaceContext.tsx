import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useStore } from './StoreContext.tsx';
import type { EditorAuthority } from './editor-authority.ts';
export { WorkspaceProvider } from './StoreContext.tsx';
import { createStoreWorkspace, livePhotoSlot, type ObservedPhotoSlot } from './store-workspace.ts';
import type { SessionRegistry } from '../engine/workspace/session-registry.ts';
import { isDocumentGestureOpen } from '../hooks/document-gesture.ts';
import { hasFilterGalleryDraftOwners } from '../hooks/filter-gallery-draft.ts';
import { hasLayerWork } from '../hooks/layer-work.ts';
import { currentDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { captureColorSamplers, restoreColorSamplers } from '../tools/color-sampler-store.ts';
import { captureRulerMeasurement, restoreRulerMeasurement } from '../tools/ruler-measurement-store.ts';
import { readClientViewportRect } from '../util/client-viewport.ts';
import { containFit } from '../util/contain-fit.ts';
import { prepareDocumentSurfaces } from '../util/document-surfaces.ts';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../util/raster-limits.ts';
import { hasPendingText } from '../util/typeGuards.ts';
import { finishDisposals } from './disposal-errors.ts';
import { foregroundAdmits } from './foreground-authority.ts';
import { documentFrameSize } from './document-frame.ts';
import {
  preserveViewScaleCompensationAcrossDisplayScaleChange,
  viewStateForDocument,
  viewStateRef,
  viewTransformOf,
} from './view-state.ts';

type WorkspaceBinding = ReturnType<typeof createStoreWorkspace>;
type PhotoObservation = Readonly<ObservedPhotoSlot & { live: boolean }>;

/** The mounted editor exposes only semantic operations and value observations. The live binding and its registry writers
 * remain in the provider closure. No parked slice, History record, canvas or bitmap crosses this read boundary. */
function createEditorFacade(binding: WorkspaceBinding) {
  type InternalSnapshot = ReturnType<WorkspaceBinding['workspace']['getSnapshot']>;
  type Observation = Readonly<Pick<SessionRegistry<PhotoObservation>, 'sessions' | 'activeId' | 'activationEpoch'>>;
  // A read cache must not become a second persistent holder of a closed or superseded parked slice.
  const snapshots = new WeakMap<InternalSnapshot, Observation>();
  const records = new WeakMap<InternalSnapshot['sessions'][number], Observation['sessions'][number]>();
  const getSnapshot = (): Observation => {
    const current = binding.workspace.getSnapshot();
    const cached = snapshots.get(current);
    if (cached) return cached;
    const sessions = current.sessions.map((record) => {
      const { id, label, revision, branchRevision, data } = record;
      const live = id === current.activeId;
      const previous = records.get(record);
      if (previous?.data.live === live) return previous;
      const observed = Object.freeze({
        id,
        label,
        revision,
        branchRevision,
        data: Object.freeze({
          documentId: data.documentId,
          hasImage: data.hasImage,
          hasUnsavedChanges: data.hasUnsavedChanges,
          live,
        }),
      });
      records.set(record, observed);
      return observed;
    });
    const observed = Object.freeze({
      activeId: current.activeId,
      activationEpoch: current.activationEpoch,
      sessions: Object.freeze(sessions),
    });
    snapshots.set(current, observed);
    return observed;
  };
  return {
    workspace: {
      getSnapshot,
      subscribe: binding.workspace.subscribe,
      switchTo: binding.workspace.switchTo,
    },
    addPhoto: binding.addPhoto,
    closePhoto: binding.closePhoto,
    closeActiveWithoutNeighbor: binding.closeActiveWithoutNeighbor,
    closeNeighbor: binding.closeNeighbor,
    releaseFailed: binding.releaseFailed,
    activateFromShell: binding.activateFromShell,
    observeLive: binding.observeLive,
    captureLivePresentationToken: binding.captureLivePresentationToken,
    checkLivePresentationToken: binding.checkLivePresentationToken,
  } as const;
}

export type EditorWorkspace = ReturnType<typeof createEditorFacade>;
const WorkspaceContext = createContext<EditorWorkspace | null>(null);

/** A presentation mount can go away while its Store and registry survive. Reads share the canonical snapshot,
 * but a detached facade cannot start a new semantic command, even if a stale caller retained it. */
function createConsumerFacade(core: EditorWorkspace) {
  let attached = false;
  const busy = Object.freeze({ ok: false as const, reason: 'busy' as const });
  const facade: EditorWorkspace = Object.freeze({
    ...core,
    workspace: Object.freeze({
      ...core.workspace,
      switchTo: (id: unknown) => (attached ? core.workspace.switchTo(id) : Promise.resolve(busy)),
    }),
    addPhoto: (request: Parameters<EditorWorkspace['addPhoto']>[0]) => (attached ? core.addPhoto(request) : busy),
    closePhoto: (...args: Parameters<EditorWorkspace['closePhoto']>) =>
      attached ? core.closePhoto(...args) : Promise.resolve(busy),
    closeActiveWithoutNeighbor: (id: string) => (attached ? core.closeActiveWithoutNeighbor(id) : busy),
    activateFromShell: (id: string) => (attached ? core.activateFromShell(id) : Promise.resolve(busy)),
    captureLivePresentationToken: () => (attached ? core.captureLivePresentationToken() : null),
  });
  return {
    facade,
    attach: () => {
      attached = true;
      return () => {
        attached = false;
      };
    },
  };
}

type StoreHost = { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };

/** Resolves once the browser has painted what is in the page now. A hidden page paints nothing, so it only yields. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (document.visibilityState === 'hidden') {
      setTimeout(resolve, 0);
      return;
    }
    const done = () => {
      document.removeEventListener('visibilitychange', hidden);
      setTimeout(resolve, 0);
    };
    // A page hidden while it waits is given no frame.
    const hidden = () => {
      if (document.visibilityState === 'hidden') done();
    };
    document.addEventListener('visibilitychange', hidden);
    // The frame's callbacks run before its paint; a task queued from one runs after it.
    requestAnimationFrame(done);
  });
}

/** How the live photo is fitted into the canvas area now. Null while that area has no size. */
function displayScale(store: StoreHost['store']): Readonly<{ fit: number; ratio: number }> | null {
  const container = store.containerRef.current;
  if (!container) return null;
  const { width, height } = readClientViewportRect(container);
  if (width <= 0 || height <= 0) return null;
  const frame = documentFrameSize(store.getCurrentState().documentFrame);
  return { fit: containFit({ width, height }, frame).scale, ratio: currentDevicePixelRatio() };
}

/** The view and the measurements of the live photo. The view preferences are the workspace's and are not included. */
function capturePhotoView(host: () => StoreHost): () => void {
  const transform = viewTransformOf(viewStateRef.current);
  const before = displayScale(host().store);
  const samplers = captureColorSamplers();
  const ruler = captureRulerMeasurement();
  const restoreTransform = () => {
    const now = displayScale(host().store);
    // The canvas area may have changed size while the photo was away (the row of photos appears with the second one). As for a
    // photo that stayed, one that is not fitted to the screen keeps its magnification.
    const fitScaleCompensation =
      transform.fitToScreen || !before || !now
        ? transform.fitScaleCompensation
        : preserveViewScaleCompensationAcrossDisplayScaleChange(
            transform.zoom,
            transform.fitScaleCompensation,
            before.fit,
            now.fit,
            before.ratio,
            now.ratio
          );
    viewStateRef.current = viewStateForDocument(viewStateRef.current, { ...transform, fitScaleCompensation });
  };
  // Each is attempted whatever the others do, so that none is left showing the other photo's.
  return () =>
    finishDisposals([restoreTransform, () => restoreColorSamplers(samplers), () => restoreRulerMeasurement(ruler)]);
}

function resetPhotoView(): void {
  finishDisposals([
    () => {
      viewStateRef.current = viewStateForDocument(viewStateRef.current, undefined);
    },
    () => restoreColorSamplers(),
    () => restoreRulerMeasurement(),
  ]);
}

function makeOwner(initial: StoreHost, authority: EditorAuthority) {
  let current = initial;
  let composing = false;
  let attachments = 0;
  /** The document React last committed. Null once the provider is gone. */
  let committedId: string | null = null;
  /** Photos published since that commit. The next one draws whichever is live by then, so it ends every wait. */
  let awaitingCommit: (() => void)[] = [];
  const controller = {
    /** The canvas area has drawn the document React just committed: this provider's layout effects run after its children's. */
    committed(documentId: string | null) {
      committedId = documentId;
      const waiting = awaitingCommit;
      awaitingCommit = [];
      for (const resolve of waiting) resolve();
    },
    setComposing(value: boolean) {
      composing = value;
    },
    update(next: StoreHost) {
      current = next;
    },
    workspace: createStoreWorkspace({
      authority,
      canTransition: () => {
        const live = current.store.getCurrentState();
        return (
          !composing &&
          !isDocumentGestureOpen() &&
          // A foreground decode holds the page: no photo is switched, added or closed (and none asked about) beside it, unless it is
          // that decode's own publication (PEWORK-1751).
          foregroundAdmits() &&
          !hasFilterGalleryDraftOwners() &&
          !hasLayerWork(live.documentId) &&
          // The provider's own refs, which tools write. getCurrentState() holds the reducer's placeholders.
          !hasPendingText(current.store.currentArgs.current) &&
          Object.keys(current.store.previewLayers.current).length === 0 &&
          live.selectionDraft.status === 'idle'
        );
      },
      hasPendingHistory: () => {
        const live = current.store.getCurrentState();
        // The provider's own observation. getCurrentState() holds the reducer's placeholder, which always says no.
        return current.store.hasPendingHistoryReplayPresentation(live.documentId, live.documentRevision);
      },
      getCurrentState: () => current.store.getCurrentState(),
      dispatch: (action) => current.dispatch(action),
      stageSurfaces: ({ documentId, totalSize: { width, height } }) => {
        const ratio = currentDevicePixelRatio();
        // Such a photo can be opened and shown, but is too large to stage. It must not be stranded, so its canvases are
        // resized in place after the switch, as an ordinary switch does. They take the same memory.
        if (Math.round(width * ratio) * Math.round(height * ratio) > MAX_CREATABLE_DOCUMENT_PIXELS)
          return { cancel: () => undefined };
        const { canvasRef, toolOverlayRef, rectOverlayRef } = current.store;
        return prepareDocumentSurfaces([canvasRef, toolOverlayRef, rectOverlayRef], documentId, width, height, ratio);
      },
      capturePhotoView: () => capturePhotoView(() => current),
      resetPhotoView,
      afterPaint: (documentId) =>
        new Promise<void>((resolve) => {
          if (committedId === null || committedId === documentId) resolve();
          else awaitingCommit.push(resolve);
        }).then(nextPaint),
    }),
  };
  const start = () => controller.setComposing(true);
  const end = () => controller.setComposing(false);
  return {
    ...controller,
    facade: createEditorFacade(controller.workspace),
    attach() {
      if (++attachments === 1) {
        document.addEventListener('compositionstart', start, true);
        document.addEventListener('compositionend', end, true);
      }
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        if (--attachments !== 0) return;
        document.removeEventListener('compositionstart', start, true);
        document.removeEventListener('compositionend', end, true);
        controller.setComposing(false);
        controller.workspace.cancelPendingOperations();
        controller.committed(null);
      };
    },
  };
}

/** A single workspace binding for the lifetime of the enclosing StoreProvider. */
export function WorkspaceProviderWithAuthority({
  children,
  authority,
}: {
  children: ReactNode;
  authority: EditorAuthority;
}) {
  const [store, dispatch] = useStore();
  const [owner] = useState(() => authority.workspace(() => makeOwner({ store, dispatch }, authority)));
  const [consumer] = useState(() => createConsumerFacade(owner.facade));
  const { workspace } = owner;
  useLayoutEffect(() => {
    owner.update({ store, dispatch });
    owner.committed(store.documentId);
    const live = store.getCurrentState();
    if (!live.hasImage || live.documentId === 'uninitialized') return;

    const snapshot = workspace.workspace.getSnapshot();
    if (snapshot.activeId === null) {
      // The first real document may be restored or opened before the carousel is ever used. Register it before
      // paint so the workspace and the editor never expose a document without its owning session.
      if (snapshot.sessions.length === 0) workspace.adoptLive(live.fileName || 'Untitled');
      return;
    }

    const active = snapshot.sessions.find((session) => session.id === snapshot.activeId);
    if (active && active.data.documentId !== live.documentId) {
      // Legacy File > Open / New routes replace just the live document. Keep their longstanding one-photo semantics,
      // but refresh the active slot before the next browser event can switch or close using its old document id.
      workspace.workspace.update(active.id, {
        label: live.fileName || 'Untitled',
        data: livePhotoSlot(live),
      });
    } else if (active && live.fileName && active.label !== live.fileName) {
      // An accepted save or a decoded import names the live photo without replacing its document. Its session follows; the
      // slot is kept as it is, and a photo that has no name of its own keeps the title it was opened under.
      workspace.workspace.update(active.id, { label: live.fileName, data: active.data });
    }
  }, [owner, store, dispatch, workspace]);
  useLayoutEffect(() => {
    const detachOwner = owner.attach();
    const detachConsumer = consumer.attach();
    return () => {
      detachConsumer();
      detachOwner();
    };
  }, [owner, consumer]);
  return <WorkspaceContext.Provider value={consumer.facade}>{children}</WorkspaceContext.Provider>;
}

/** The workspace, or null outside a WorkspaceProvider, for state that is kept per open photo. */
export function useOptionalWorkspace(): EditorWorkspace | null {
  return useContext(WorkspaceContext);
}

export function useEditorWorkspace(): EditorWorkspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('useEditorWorkspace must be used within WorkspaceProvider');
  return workspace;
}

const subscribeNothing = () => () => {};

/**
 * True while photos are open and none is active (PEWORK-1421). There is then no document to replace: the store refuses one, so
 * New, Open and drop must say so instead of offering it. False outside a WorkspaceProvider.
 */
export function useParkedShell(): boolean {
  const owner = useContext(WorkspaceContext);
  const read = () => {
    if (!owner) return false;
    const { activeId, sessions } = owner.workspace.getSnapshot();
    return activeId === null && sessions.length > 0;
  };
  return useSyncExternalStore(owner?.workspace.subscribe ?? subscribeNothing, read, read);
}
