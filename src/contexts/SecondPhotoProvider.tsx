import { documentRequestCount } from '../hooks/document-requests.ts';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { OPEN_DOCUMENT_ACTION } from '../util/constants.ts';
import { leftSurfacesUnfreed, prepareDocumentSurfaces } from '../util/document-surfaces.ts';
import { createHistoryItem } from './history-utils.ts';
import { documentFrameFromSize } from './document-frame.ts';
import { createLayerSource } from './layer-utils.ts';
import { retryDisplayBacking } from './display-backing.ts';
import { getAssetRegistry } from './asset-registry.ts';
import { loadDocumentFile } from './image-load-save-utils.ts';
import { useStore } from './StoreContext.tsx';
import { useOptionalFile } from './useFile.tsx';
import type { OpenReservation } from './open-decode-lane.ts';
import { useEditorWorkspace } from './WorkspaceContext.tsx';
import { createOpenTicket } from './open-ticket.ts';
import {
  hasSecondPhotoOpenAdmission,
  isSecondPhotoOpenFeatureEnabled,
  reserveSecondPhotoOpen,
} from './second-photo-open-admission.ts';
import { currentDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { documentImportRevision, overtakeDocumentImports } from '../hooks/useApp.ts';
import type { ScratchHold } from '../engine/memory/workspace-holder-lease.ts';
import {
  SECOND_PHOTO_UNAVAILABLE_REASON,
  SecondPhotoOpenContext,
  type SecondPhotoOpenContextValue,
} from './second-photo-open-context.ts';
import type { BitmapSource, Size } from './general-types.ts';
import type { Action } from './StoreContext.tsx';

function makeDocumentPayload(
  fileName: string,
  documentId: string,
  bitmap: ImageBitmap,
  size: Size,
  resolution?: number
) {
  const frame = documentFrameFromSize(size);
  const layer = createLayerSource({
    layers: {},
    source: { kind: 'image', bitmap: bitmap as BitmapSource, name: fileName, isBedrock: true, size },
  });
  const layers = { [layer.id]: layer };
  const history = [
    createHistoryItem({
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: layer.id,
      documentSource: { layers, size, frame },
    }),
  ];
  const payload: Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] = {
    documentId,
    history,
    updates: {
      fileName,
      totalSize: size,
      documentFrame: frame,
      documentResolution: resolution ?? null,
      layers,
      activeLayerId: layer.id,
      deletedLayers: {},
      hasImage: true,
      hasUnsavedChanges: false,
      toolName: 'reposition',
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      selectionCleared: null,
      // `selectionClipboard` is left out: it belongs to the workspace, so what was copied can be pasted into this photo.
    },
  };
  return payload;
}

const STATUS_LIFETIME_MS = 8_000;
const OUTDATED_REASON = 'Adding a photo became unavailable while it was loading. Try again.';

export function SecondPhotoProvider({ children }: { children: ReactNode }) {
  const [store] = useStore();
  const owner = useEditorWorkspace();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const operationRef = useRef(0);
  const busyRef = useRef(false);
  // PEWORK-1672: Add Photo and Open share one custody (the Open lane's), so two large images are never decoded at once whichever
  // command asked first. It is taken synchronously in `openPicker`, before the chooser, and ends when the photo is published or
  // refused, or when the picker is dismissed. Without a FileProvider above there is nothing to share and nothing is held.
  const fileApi = useOptionalFile();
  const reserveOpen = fileApi?.reserveOpen;
  const beginOpen = fileApi?.beginOpen;
  const holdRef = useRef<OpenReservation | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const enabled = isSecondPhotoOpenFeatureEnabled();
  const available = hasSecondPhotoOpenAdmission();

  /** Gives back the hold the picker took. Safe to call from every exit and twice: a stale hold ends nothing of a newer one. */
  const giveBackHold = useCallback(() => {
    const held = holdRef.current;
    holdRef.current = null;
    held?.release();
  }, []);

  const finish = useCallback((operation: number, message = '') => {
    if (operation !== operationRef.current) return;
    busyRef.current = false;
    setBusy(false);
    setStatus(message);
  }, []);

  const addSelectedFile = useCallback(
    async (file: File, operation: number) => {
      let ticket: ReturnType<typeof createOpenTicket> | undefined;
      let bitmap: ImageBitmap | null = null;
      let image: HTMLImageElement | undefined;
      let documentId: string | undefined;
      let stagedSurfaces: ReturnType<typeof prepareDocumentSurfaces> | undefined;
      let ticketAttached = false;
      let scratch: ScratchHold | undefined;
      let surfacesUnfreed = false;
      let published = false;
      // Published, but the store could not take ownership of it: nothing else will close it.
      let untracked: ImageBitmap | null = null;

      const startedAtRevision = documentImportRevision();
      // An Open, New, drop or recovery asked for from here on was chosen after this photo, so it wins.
      const requestsAtPick = documentRequestCount();
      const initial = owner.workspace.getSnapshot();
      const initialActiveId = initial.activeId;
      const initialActivationEpoch = initial.activationEpoch;
      const initialLive = store.getCurrentState();
      if (
        !initialActiveId ||
        !initialLive.hasImage ||
        initial.sessions.find((session) => session.id === initialActiveId)?.data.documentId !== initialLive.documentId
      ) {
        finish(operation, 'Open one photo before adding another.');
        return;
      }

      try {
        const admission = await reserveSecondPhotoOpen(file);
        if (!admission.ok) throw new Error(admission.message);
        scratch = admission.scratch;
        ticket = createOpenTicket(admission.pending, {
          // The document's departure returns the charge. An untracked bitmap is closed first; if it will not close,
          // the throw keeps the charge and the registry records it.
          attachDocumentRelease: (id, release, generation) =>
            getAssetRegistry().attachDocumentRelease(
              id,
              () => {
                untracked?.close();
                release();
              },
              generation
            ),
        });

        if (operation !== operationRef.current || !admission.isCurrent()) throw new Error(OUTDATED_REASON);

        // This loader performs the full static-PNG chunk validation after the reservation and before native image decode.
        // Other formats and APNG are rejected before `createImageBitmap` can materialize another retained raster.
        // The importer also picks a decoder by name and type, and memory was granted for a PNG: neither may send these
        // bytes to another one.
        const decoded = await loadDocumentFile(new File([file], 'photo.png', { type: 'image/png' }));
        if ('document' in decoded) throw new Error('Only static PNG photos can be added to the open workspace.');
        image = decoded.image;
        if (operation !== operationRef.current || !admission.isCurrent()) throw new Error(OUTDATED_REASON);

        if (typeof globalThis.createImageBitmap !== 'function') {
          throw new Error('This browser cannot create a stable photo bitmap.');
        }
        bitmap = await globalThis.createImageBitmap(image);
        image.removeAttribute('src');

        if (operation !== operationRef.current || !admission.isCurrent()) throw new Error(OUTDATED_REASON);

        const size = { width: bitmap.width, height: bitmap.height };
        // An EXIF orientation may turn the decoded raster a quarter turn from the header; the bytes are the same.
        const upright = size.width === admission.width && size.height === admission.height;
        const turned = size.width === admission.height && size.height === admission.width;
        if (!upright && !turned) {
          throw new Error('The decoded photo size did not match its PNG header.');
        }
        // Only the header's axes were qualified, and the envelope limits width and height separately.
        if (!upright && !admission.qualifiesDecoded(size.width, size.height)) {
          throw new Error('The photo is turned by its orientation to a size the reviewed profile does not cover.');
        }

        const askedSince = documentRequestCount() !== requestsAtPick;
        const latest = owner.workspace.getSnapshot();
        const latestLive = store.getCurrentState();
        if (
          latest.activeId !== initialActiveId ||
          latest.activationEpoch !== initialActivationEpoch ||
          latestLive.documentId !== initialLive.documentId ||
          documentImportRevision() !== startedAtRevision ||
          askedSince
        ) {
          throw new Error(
            askedSince
              ? 'Another open or new image was started while this one was loading. Select it again to add the photo.'
              : 'The active photo changed while the new image was loading. Select it again to add the photo.'
          );
        }

        documentId = uuidv4();
        stagedSurfaces = prepareDocumentSurfaces(
          [store.canvasRef, store.toolOverlayRef, store.rectOverlayRef, store.selectionAntsOverlayRef],
          documentId,
          size.width,
          size.height,
          currentDevicePixelRatio(),
          { freeReplaced: true }
        );

        const registry = getAssetRegistry();
        const adopted = ticket.adopt(
          documentId,
          bitmap,
          size.width,
          size.height,
          registry.getDocumentGeneration(documentId)
        );
        if (!adopted.ok) throw new Error(adopted.message);
        ticketAttached = true;
        // `ok` with `released` means the charge is already gone: publishing would retain an uncharged bitmap.
        if (ticket.state !== 'adopted') throw new Error('The photo could not be kept in memory. Try again.');

        try {
          const outcome = owner.addPhoto({
            label: file.name,
            payload: makeDocumentPayload(file.name, documentId, bitmap, size, decoded.resolution),
          });
          if (!outcome.ok) {
            throw new Error(
              outcome.reason === 'busy'
                ? 'Finish the current edit before adding another photo.'
                : 'The editor could not add this photo. The current photo was kept.'
            );
          }
        } catch (error) {
          // A dispatch may throw after the new document became live. Preserve it and its lease rather than claiming rollback.
          if (store.getCurrentState().documentId === documentId) {
            published = true;
            overtakeDocumentImports();
            try {
              store.adoptLayerBitmaps([bitmap]);
            } catch {
              untracked = bitmap;
              finish(operation, 'The photo opened, but its presentation cache could not be registered yet.');
              bitmap = null;
              return;
            }
            bitmap = null;
            finish(operation, 'The photo opened, but workspace cleanup reported an error.');
            return;
          }
          throw error;
        }

        published = true;
        // Whatever is still decoding was asked for before the pick; applied now it would replace the photo just added.
        overtakeDocumentImports();
        try {
          // Called after REPLACE_DOCUMENT so the presentation scope owns this bitmap under the new document id.
          store.adoptLayerBitmaps([bitmap]);
        } catch {
          untracked = bitmap;
          finish(operation, 'The photo opened, but its presentation cache could not be registered yet.');
          bitmap = null;
          return;
        }
        bitmap = null;
        finish(operation);
      } catch (error) {
        surfacesUnfreed = leftSurfacesUnfreed(error);
        const faults: unknown[] = [];
        // Each step is its own attempt: one that throws must not skip another, or leave the picker busy.
        const attempt = (step: () => void): boolean => {
          try {
            step();
            return true;
          } catch (fault) {
            faults.push(fault);
            return false;
          }
        };
        if (!published) {
          const registry = getAssetRegistry();
          const chargedId = ticketAttached ? documentId : undefined;
          // The charge goes back only once the document, its surfaces and its bitmap are all gone.
          if (chargedId) registry.holdDocumentReleases(chargedId);
          const disposed = !chargedId || attempt(() => registry.disposeDocument(chargedId));
          const cancelled = attempt(() => stagedSurfaces?.cancel());
          const closed = attempt(() => bitmap?.close());
          if (chargedId && disposed && cancelled && closed) registry.settleDocumentReleases(chargedId);
          // Likewise a reservation not yet adopted stays charged if its bitmap would not close.
          if (closed) {
            attempt(() => {
              if (ticket?.state === 'pending') ticket.fail();
              if (ticket?.state === 'cancelled') ticket.decodeSettled();
            });
          }
        }
        if (faults.length)
          console.error('Add Photo cleanup failed; memory not confirmed freed stays charged', ...faults);
        finish(
          operation,
          error instanceof Error ? error.message : 'The photo could not be added. The current photo was kept.'
        );
      } finally {
        // Every decode step has settled and the source buffers are unreferenced. JavaScript cannot observe more than
        // that; the reviewed profile's retained-workspace phase is what measures that nothing else stays.
        image?.removeAttribute('src');
        const drain = () => {
          try {
            scratch?.drained();
            retryDisplayBacking();
          } catch (error) {
            console.error('Decoder scratch stays charged: its release failed', error);
          }
        };
        // The scratch also covers the staged canvases, which a layout effect puts on screen after the photo is published.
        // It stays charged while any of them, or a canvas they replaced, is not known to be freed.
        if (stagedSurfaces) stagedSurfaces.whenSettled(drain);
        else if (surfacesUnfreed) console.error('Scratch stays charged: a staged canvas could not be freed');
        else drain();
      }
    },
    [finish, owner, store]
  );

  const openSelectedFile = useCallback(
    async (file: File) => {
      // The custody is settled BEFORE this file can supersede anything: a file refused for want of it is not a request, so it
      // neither ends the add that holds the custody nor touches the busy flag, and the lane has already told the user why.
      const fromPicker = holdRef.current;
      holdRef.current = null;
      let settled: (() => void) | null = null;
      if (reserveOpen) {
        // The hold the picker took, or one taken now for a file that did not come through it.
        const hold = fromPicker ?? reserveOpen();
        settled = hold && beginOpen ? beginOpen(hold, file.name) : null;
        if (!settled) {
          hold?.release();
          // The picker's own hold was no longer the custody (its provider went away meanwhile): no add is running, so it ends here.
          if (fromPicker) finish(++operationRef.current, OUTDATED_REASON);
          return;
        }
      }
      const operation = ++operationRef.current;
      try {
        await addSelectedFile(file, operation);
      } finally {
        // Every decode step has settled, or none began: only now is the custody given back, never at a logical cancel.
        settled?.();
      }
    },
    [addSelectedFile, beginOpen, finish, reserveOpen]
  );

  const openPicker = useCallback(() => {
    if (busyRef.current) return;
    setStatus('');
    if (!hasSecondPhotoOpenAdmission()) {
      setStatus(SECOND_PHOTO_UNAVAILABLE_REASON);
      return;
    }
    const snapshot = owner.workspace.getSnapshot();
    if (!store.getCurrentState().hasImage || snapshot.activeId === null) {
      setStatus('Open one photo before adding another.');
      return;
    }
    const input = inputRef.current;
    if (!input) {
      setStatus('The photo picker is unavailable. Try again.');
      return;
    }
    // Before the busy flag, the chooser or any notice but the refusal: a taken custody refuses with nothing else changed.
    // A taken custody refuses here, and the lane has told the user who holds it.
    const hold = reserveOpen ? reserveOpen() : null;
    if (reserveOpen && !hold) return;
    holdRef.current = hold;
    busyRef.current = true;
    setBusy(true);
    try {
      input.value = '';
      input.click();
    } catch (error) {
      console.error('The photo picker could not be opened', error);
      busyRef.current = false;
      setBusy(false);
      giveBackHold();
      setStatus('The photo picker is unavailable. Try again.');
    }
  }, [giveBackHold, owner, reserveOpen, store]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const file = input.files?.[0] ?? null;
      input.value = '';
      if (!file) {
        busyRef.current = false;
        giveBackHold();
        setBusy(false);
        setStatus('');
        return;
      }
      void openSelectedFile(file);
    },
    [giveBackHold, openSelectedFile]
  );

  const handleCancel = useCallback(() => {
    busyRef.current = false;
    operationRef.current += 1;
    giveBackHold();
    setBusy(false);
    setStatus('');
  }, [giveBackHold]);

  useEffect(() => {
    const input = inputRef.current;
    input?.addEventListener('cancel', handleCancel);
    return () => input?.removeEventListener('cancel', handleCancel);
  }, [handleCancel]);

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), STATUS_LIFETIME_MS);
    return () => clearTimeout(timer);
  }, [status]);

  useEffect(
    () => () => {
      operationRef.current += 1;
      busyRef.current = false;
      // A picker that never produced a file: its hold goes with the provider. A photo being decoded has taken its hold into
      // `openSelectedFile`, which gives it back only when that decode has settled.
      giveBackHold();
    },
    [giveBackHold]
  );

  const value = useMemo<SecondPhotoOpenContextValue>(
    () => ({ enabled, available, busy, unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON, openPicker }),
    [enabled, available, busy, openPicker]
  );

  return (
    <SecondPhotoOpenContext.Provider value={value}>
      {children}
      {/* After the app, so the app stays its container's first element. */}
      <input
        ref={inputRef}
        hidden
        type="file"
        accept="image/png,.png"
        aria-label="Add another photo"
        data-testid="second-photo-file-input"
        onChange={handleChange}
      />
      {status && (
        // At the top, clear of the footer's photo carousel.
        <div className="fixed top-14 left-1/2 z-[100] flex max-w-[min(90vw,32rem)] -translate-x-1/2 items-start gap-3 rounded bg-gray-900 px-4 py-2 text-sm text-white shadow-lg">
          <span role="status" aria-live="polite">
            {status}
          </span>
          <button type="button" aria-label="Dismiss message" className="font-semibold" onClick={() => setStatus('')}>
            ×
          </button>
        </div>
      )}
    </SecondPhotoOpenContext.Provider>
  );
}
