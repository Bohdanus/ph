import { workspaceMemoryHasAllocation } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { pageView } from './open-physical-scope.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { documentRequestCount, noteDocumentRequest } from '../hooks/document-requests.ts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { OPEN_DOCUMENT_ACTION } from '../util/constants.ts';
import {
  leftSurfacesUnfreed,
  prepareDocumentSurfaces,
  whenFailedDocumentSurfacesSettled,
} from '../util/document-surfaces.ts';
import { assertWithinDocumentPixelBudget } from './raster-utils.ts';
import { blankDocument, drawBlankLayer } from './new-document.ts';
import { FreshBacking } from './physical-backing-custody.ts';
import type { NewDocumentBlankParams } from './tool-types.ts';
import { createHistoryItem } from './history-utils.ts';
import { documentFrameFromSize } from './document-frame.ts';
import { createLayerSource } from './layer-utils.ts';
import { retryDisplayBacking } from './display-backing.ts';
import { getAssetRegistry } from './asset-registry.ts';
import { loadDocumentFile } from './image-load-save-utils.ts';
import { useStore } from './StoreContext.tsx';
import { useOptionalFile } from './useFile.tsx';
import type { OpenCustody, OpenReservation } from './open-decode-lane.ts';
import { useEditorWorkspace } from './WorkspaceContext.tsx';
import { createOpenTicket } from './open-ticket.ts';
import {
  hasSecondPhotoOpenAdmission,
  isSecondPhotoOpenFeatureEnabled,
  newPhotoSubmitRefusal,
  reserveBlankPhoto,
  reserveSecondPhotoOpen,
  type OutgoingPhotoHold,
} from './second-photo-open-admission.ts';
import type { OutgoingPhoto } from './outgoing-photo-admission.ts';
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

/** What a tab is made from: a picked file, or the answers of the New dialog. */
type Incoming = Readonly<{ kind: 'file'; file: File }> | Readonly<{ kind: 'blank'; params: NewDocumentBlankParams }>;

/** The tab of a New image, as the first photo of a session without a file name is titled. */
const UNTITLED = 'Untitled';

const incomingName = (incoming: Incoming) => (incoming.kind === 'file' ? incoming.file.name : UNTITLED);

const STATUS_LIFETIME_MS = 8_000;
const OUTDATED_REASON = 'Adding a photo became unavailable while it was loading. Try again.';
const MEMORY_UNCONFIRMED_REASON =
  'Memory used for this photo could not be confirmed freed. Saving and opening may be refused until you reload the page, and reloading can lose unsaved changes.';
/**
 * An accepted photo's screen is not charged, or a canvas staged for it is not freed, so its decoder scratch and custody are still
 * held.
 */
const DISPLAY_OWED_REASON =
  'The photo was added, but the memory used to show it is not settled yet. Editing, saving and opening or switching photos wait until it is.';
const STILL_OWED_REASON =
  'It is still not settled. If it keeps failing, reloading the page is the way out, and reloading can lose unsaved changes.';

/** Frees `backing`, throwing only while it is not known to be freed: a reset can report an error after it took effect. */
function releaseBacking(backing: FreshBacking | undefined): void {
  try {
    backing?.release();
  } catch (error) {
    if (!backing?.settled) throw error;
    console.error('A canvas was freed, but its reset reported an error', error);
  }
}

/**
 * `grant.scratch.drained()` refused for want of a display charge, so it returned nothing (`DisplayNotChargedError`). Read by name:
 * the class need not be the one this module would import.
 */
const isDisplayRefusal = (error: unknown) => error instanceof Error && error.name === 'DisplayNotChargedError';

/** A log sink that throws must not change what a retirement receipt answers. */
function logFault(...message: unknown[]): void {
  try {
    console.error(...message);
  } catch {
    // There is nowhere left to report it.
  }
}

/**
 * Hands an accepted photo's decoder scratch back under a page receipt registered before the first attempt (PEWORK-2026). Call it
 * only once every producer of the photo has ended. A refused display charge credits nothing and leaves the scratch charged, so the
 * receipt stays and the page can retry that exact release, which allocates and reads nothing; `onRetried` is told when a retry ends
 * it. A release that fails any other way has an unknown effect and is never tried again. On the first attempt there is then
 * nothing for a receipt to do; on a later one the receipt stays unsettled.
 */
function handBackScratch(
  scratch: ScratchHold,
  onRetried: (outcome: 'returned' | 'unknown') => void
): 'returned' | 'owed' | 'unknown' {
  let unknown = false;
  let registering = true;
  /** The receipt's answer never depends on who is told: a throw there would leave a returned scratch unsettled. */
  const tell = (outcome: 'returned' | 'unknown') => {
    try {
      onRetried(outcome);
    } catch (error) {
      logFault('Add Photo could not report a retried scratch release', error);
    }
  };
  const attempt = (): boolean => {
    if (unknown) return false;
    try {
      scratch.drained();
    } catch (error) {
      unknown = !isDisplayRefusal(error);
      // A refusal that is only repeated says nothing new in the log.
      if (registering || unknown) logFault('Decoder scratch stays charged: its release failed', error);
      if (!registering && unknown) tell('unknown');
      return registering && unknown;
    }
    if (!registering) tell('returned');
    return true;
  };
  const dropped = pageView().retire(attempt, attempt);
  registering = false;
  if (unknown) return 'unknown';
  return dropped ? 'returned' : 'owed';
}

/** Whether an add got as far as asking for a producer's memory: from then on a failure can never be taken for "nothing started". */
interface AddProgress {
  began: boolean;
}

/** One chooser: its own element, and the custody hold taken before it was asked for. Events of any other element do nothing. */
interface PendingPicker {
  input: HTMLInputElement;
  hold: OpenReservation | null;
  stop: () => void;
}

function createAddPhotoInput(document: Document): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,.png';
  input.setAttribute('aria-label', 'Add another photo');
  input.dataset.testid = 'second-photo-file-input';
  return input;
}

export function SecondPhotoProvider({ children }: { children: ReactNode }) {
  const [store] = useStore();
  const owner = useEditorWorkspace();
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const pickerRef = useRef<PendingPicker | null>(null);
  // The listeners are made when the chooser is opened; they call what the latest render made, as a handler would have.
  const latestPickerEvents = useRef<{
    change: (picker: PendingPicker) => void;
    cancel: (picker: PendingPicker) => void;
  }>({
    change: () => undefined,
    cancel: () => undefined,
  });
  const operationRef = useRef(0);
  const busyRef = useRef(false);
  // PEWORK-1672: Add Photo and Open share one custody (the Open lane's), so two large images are never decoded at once whichever
  // command asked first. It is taken synchronously in `openPicker`, before the chooser, and ends when the picker is dismissed or
  // when the photo's work has settled: published or refused, and its staged canvases and decoder scratch confirmed freed. Without
  // a FileProvider above there is nothing to share and nothing is held.
  const fileApi = useOptionalFile();
  const reserveOpen = fileApi?.reserveOpen;
  const beginOpen = fileApi?.beginOpen;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const enabled = isSecondPhotoOpenFeatureEnabled();
  const available = hasSecondPhotoOpenAdmission();

  /** Said after whatever the add already said (its own refusal stays readable). */
  const appendStatus = useCallback((reason: string) => {
    setStatus((current) => (current.includes(reason) ? current : current ? `${current} ${reason}` : reason));
  }, []);
  /** The user must not start another large image yet. */
  const reportMemoryUnconfirmed = useCallback(() => appendStatus(MEMORY_UNCONFIRMED_REASON), [appendStatus]);
  /** Set once an add keeps memory that nothing left can give back: only a reload ends that, so the warning stays up. */
  const [terminalCustodyUnknown, setTerminalCustodyUnknown] = useState(false);
  /** For an exit with no release or retry left. Any other unconfirmed memory is reported as a passing message. */
  const reportTerminalCustody = useCallback(() => {
    setTerminalCustodyUnknown(true);
    reportMemoryUnconfirmed();
  }, [reportMemoryUnconfirmed]);
  /** Set while an accepted photo's custody waits for its memory to settle. It outlives the status: it carries the retry. */
  const [displayOwed, setDisplayOwed] = useState(false);
  const displayOwedRef = useRef(false);
  const markDisplayOwed = useCallback((owed: boolean) => {
    displayOwedRef.current = owed;
    setDisplayOwed(owed);
    if (!owed) setStatus((current) => current.replace(STILL_OWED_REASON, '').trim());
  }, []);
  /** The scratch of an accepted photo came back after its add had ended, so the custody kept beside it ends. */
  const endOwedCustody = useCallback(
    (custody: OpenCustody | null) => {
      // Scheduled before anything that can throw, and run after the retirement that is executing is struck off: whatever the
      // custody's end wakes must find no debt.
      queueMicrotask(() => {
        // Each on its own: a custody that cannot end must not keep the display backing from its retry, and neither reports through
        // a sink that can throw.
        try {
          custody?.();
        } catch (error) {
          logFault('The custody of the added photo did not end', error);
        }
        try {
          retryDisplayBacking();
        } catch (error) {
          logFault('Display backing retry failed', error);
        }
      });
      markDisplayOwed(false);
    },
    [markDisplayOwed]
  );
  /** The retry the notice offers: it runs only the releases the page already holds receipts for. */
  const retryOwed = () => {
    pageView().retryUnsettledMemory();
    if (displayOwedRef.current) appendStatus(STILL_OWED_REASON);
  };

  /** Takes `picker` out of service if it is still the waiting one: its element stops listening and leaves the page. A stale one is not. */
  const takePicker = useCallback((picker: PendingPicker) => {
    if (pickerRef.current !== picker) return false;
    pickerRef.current = null;
    picker.stop();
    picker.input.remove();
    return true;
  }, []);

  /** Ends a picker that produced no file, and gives back the hold it took. Only the waiting picker can: a stale one ends nothing. */
  const dismissPicker = useCallback(
    (picker: PendingPicker) => {
      if (!takePicker(picker)) return false;
      picker.hold?.release();
      return true;
    },
    [takePicker]
  );

  const finish = useCallback((operation: number, message = '') => {
    if (operation !== operationRef.current) return;
    busyRef.current = false;
    setBusy(false);
    setStatus(message);
  }, []);

  const addDocument = useCallback(
    async (incoming: Incoming, operation: number, custody: OpenCustody | null, progress: AddProgress) => {
      let ticket: ReturnType<typeof createOpenTicket> | undefined;
      let bitmap: ImageBitmap | null = null;
      let image: HTMLImageElement | undefined;
      let documentId: string | undefined;
      let stagedSurfaces: ReturnType<typeof prepareDocumentSurfaces> | undefined;
      let ticketAttached = false;
      let scratch: ScratchHold | undefined;
      let failedSurfacePreparation: unknown;
      /** The canvas a New image is drawn on, until its pixels have moved to the bitmap and it has been reset. */
      let blankSource: FreshBacking | undefined;
      let published = false;
      let outgoingHold: OutgoingPhotoHold | undefined;
      // If B is live but the outgoing accounting could not be committed, neither A nor decoder scratch can safely be credited.
      let outgoingCommitUncertain = false;
      // Published, but the store could not take ownership of it: nothing else will close it.
      let untracked: ImageBitmap | null = null;
      // Set when a cleanup step failed or a staged canvas could not be freed: memory the ledger still charges is not known to be gone.
      let cleanupUncertain = false;
      /** Returns what a refused New still holds, once a later retry of its canvas's receipt has freed it. */
      let returnOnReset: (() => void) | undefined;

      const startedAtRevision = documentImportRevision();
      // An Open, New, drop or recovery asked for from here on was chosen after this photo, so it wins.
      const requestsAtPick = documentRequestCount();
      const initial = owner.workspace.getSnapshot();
      const initialActiveId = initial.activeId;
      const initialActivationEpoch = initial.activationEpoch;
      const initialLive = store.getCurrentState();

      // The custody's own lifetime and the session this photo was asked for, as one answer that only ever turns false (PEWORK-1672,
      // PEMSG-7460/7473): the lane that gave the custody being torn down or the custody replaced, another active photo, document,
      // activation, import or request. Without a FileProvider there is no custody to lose. Once it has turned false it stays false
      // and keeps the reason it first had, so a read that happens to see the old state again cannot revive a producer that was
      // refused or rename why it was.
      let overtakenFor: string | null = null;
      const stillAsPicked = () => {
        if (overtakenFor) return false;
        const latest = owner.workspace.getSnapshot();
        const latestLive = store.getCurrentState();
        if (custody !== null && !custody.isLive()) overtakenFor = OUTDATED_REASON;
        else if (documentRequestCount() !== requestsAtPick) {
          overtakenFor =
            'Another open or new image was started while this one was loading. Select it again to add the photo.';
        } else if (
          latest.activeId !== initialActiveId ||
          latest.activationEpoch !== initialActivationEpoch ||
          latestLive.documentId !== initialLive.documentId ||
          documentImportRevision() !== startedAtRevision
        ) {
          overtakenFor = 'The active photo changed while the new image was loading. Select it again to add the photo.';
        }
        return !overtakenFor;
      };
      /** Why this photo is no longer wanted, or null while it is: the operation, its admission, its custody and its session. */
      const staleReason = (admission?: { isCurrent: () => boolean }): string | null => {
        if (operation !== operationRef.current || (admission && !admission.isCurrent())) return OUTDATED_REASON;
        return stillAsPicked() ? null : overtakenFor;
      };
      const refuseIfStale = (admission?: { isCurrent: () => boolean }) => {
        const reason = staleReason(admission);
        if (reason) throw new Error(reason);
      };
      const markPublished = (id: string): string | null => {
        // The store is already authoritative here. Never roll A back just because accounting failed afterward.
        published = true;
        if (outgoingHold) {
          try {
            if (outgoingHold.commit(id)) return null;
          } catch (error) {
            console.error('The photo opened, but outgoing memory accounting could not be committed', error);
          }
          outgoingCommitUncertain = true;
          return 'The photo opened, but its memory accounting could not be committed.';
        }
        return null;
      };

      if (
        !initialActiveId ||
        !initialLive.hasImage ||
        initial.sessions.find((session) => session.id === initialActiveId)?.data.documentId !== initialLive.documentId
      ) {
        finish(operation, 'Open one photo before adding another.');
        // Nothing was started, so there is nothing to wait for.
        custody?.();
        return;
      }
      // The custody may already have lapsed (its lane torn down between the chooser's answer and here): no memory has been asked
      // for, so nothing is started and there is nothing to wait for.
      const lapsedAtStart = staleReason();
      if (lapsedAtStart) {
        finish(operation, lapsedAtStart);
        custody?.();
        return;
      }

      try {
        // From here a producer may be started, so an exit that was not planned must not give the custody back.
        progress.began = true;
        const registry = getAssetRegistry();
        const outgoing: OutgoingPhoto = {
          sources: {
            store,
            registry,
            // Count every parked photo as well as the active one; the current census refuses a workspace with more than one.
            openDocumentIds: () => owner.workspace.getSnapshot().sessions.map((session) => session.data.documentId),
          },
          documentId: initialLive.documentId,
          generation: registry.getDocumentGeneration(initialLive.documentId),
          documentRevision: initialLive.documentRevision,
        };
        if (incoming.kind === 'blank') assertWithinDocumentPixelBudget(incoming.params.size, 'Document');
        const admission =
          incoming.kind === 'file'
            ? await reserveSecondPhotoOpen(incoming.file, outgoing)
            : reserveBlankPhoto(incoming.params.size, outgoing);
        if (!admission.ok) throw new Error(admission.message);
        // The reservation is owned from here: the ticket is what the refusal path returns it through, so it is made before
        // anything else in the grant is read or refused.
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
        scratch = admission.scratch;
        outgoingHold = admission.outgoing;
        if (!outgoingHold) throw new Error('The current photo could not be included in the memory reservation.');

        refuseIfStale(admission);

        let size: Size;
        /** The new document, under the id chosen for it. */
        let documentPayload: (id: string) => ReturnType<typeof makeDocumentPayload>;
        if (incoming.kind === 'blank') {
          const unsettled = 'New image refused: physical memory remains unsettled';
          if (pageView().retryUnsettledMemory()) throw new Error(unsettled);
          // The retry runs other commands' settlement callbacks, which can end what this New was asked for or leave new debt.
          refuseIfStale(admission);
          if (pageView().hasUnsettledMemory()) throw new Error(unsettled);
          // Nothing to read or decode: the pixels of its one layer are the whole raster, and they were reserved above. The
          // canvas is held before anything is done to it and the bitmap the moment it exists, so a failure from here on
          // either frees what was made or keeps it charged.
          const { width, height } = incoming.params.size;
          blankSource = new FreshBacking(getWorkspaceLedger(), width, height, 0, { reserve: false });
          const canvas = new OffscreenCanvas(width, height);
          blankSource.bind(canvas);
          const layer = drawBlankLayer(incoming.params, canvas);
          const moved = canvas.transferToImageBitmap();
          // As for a decoded file: a result something else already holds is not this command's to close.
          if (workspaceMemoryHasAllocation(getWorkspaceLedger(), moved)) {
            pageView().noteBacking(moved);
            throw new Error('The new image returned an already-owned bitmap.');
          }
          if (!pageView().claimFreshBacking(moved)) throw new Error('The new image returned a known backing.');
          bitmap = moved;
          // Before any canvas is staged for the document, so the two are never held at once.
          releaseBacking(blankSource);
          const blank = blankDocument(layer, moved, incoming.params);
          size = blank.size;
          documentPayload = (id) => ({
            documentId: id,
            history: blank.history,
            // `selectionClipboard` is left out, as for a file: it belongs to the workspace. The tool is Move, as after
            // Add Photo: the outgoing-photo count accepts only a few tools.
            updates: { ...blank.updates, toolName: 'reposition' },
          });
        } else {
          // This loader performs the full static-PNG chunk validation after the reservation and before native image decode.
          // Other formats and APNG are rejected before `createImageBitmap` can materialize another retained raster.
          // The importer also picks a decoder by name and type, and memory was granted for a PNG: neither may send these
          // bytes to another one.
          // The loader asks before each step that reads, allocates or starts a native decode: a request that is no longer this
          // operation's (superseded, or its admission replaced) stops there instead of running on to the next read.
          const decoded = await loadDocumentFile(new File([incoming.file], 'photo.png', { type: 'image/png' }), {
            isWanted: () => operation === operationRef.current && admission.isCurrent() && stillAsPicked(),
          });
          if ('document' in decoded) throw new Error('Only static PNG photos can be added to the open workspace.');
          image = decoded.image;
          refuseIfStale(admission);

          if (typeof globalThis.createImageBitmap !== 'function') {
            throw new Error('This browser cannot create a stable photo bitmap.');
          }
          if (pageView().retryUnsettledMemory())
            throw new Error('Photo admission refused: physical memory remains unsettled');
          refuseIfStale(admission);
          pageView().noteBacking(image);
          const result = await globalThis.createImageBitmap(image);
          // Do not assign a foreign result to this command's destructive cleanup slot.
          if (workspaceMemoryHasAllocation(getWorkspaceLedger(), result)) {
            pageView().noteBacking(result);
            throw new Error('The photo decoder returned an already-owned bitmap.');
          }
          if (!pageView().claimFreshBacking(result)) throw new Error('The photo decoder returned a known backing.');
          bitmap = result;
          image.removeAttribute('src');

          size = { width: bitmap.width, height: bitmap.height };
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
          const fileName = incoming.file.name;
          const decodedSize = size;
          const resolution = decoded.resolution;
          const decodedBitmap = bitmap;
          documentPayload = (id) => makeDocumentPayload(fileName, id, decodedBitmap, decodedSize, resolution);
        }

        // The last look before any canvas is staged for it: the photo is asked about again with its bitmap in hand.
        refuseIfStale(admission);

        documentId = uuidv4();
        stagedSurfaces = prepareDocumentSurfaces(
          [store.canvasRef, store.toolOverlayRef, store.rectOverlayRef, store.selectionAntsOverlayRef],
          documentId,
          size.width,
          size.height,
          currentDevicePixelRatio(),
          { freeReplaced: true }
        );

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
        // Staging and adopting called out to the document surfaces and the registry: ask once more, last, before the document
        // is replaced. Past here the cleanup of a refused photo is the one above, charge, canvases and bitmap.
        refuseIfStale(admission);

        try {
          const photoId = documentId;
          const payload = documentPayload(photoId);
          const addPhoto = () => owner.addPhoto({ label: incomingName(incoming), payload });
          // The photo is published by the custody that decodes it: the Store's foreground gate admits only that (PEWORK-1749).
          const outcome = custody ? custody.runAsOwner(addPhoto) : addPhoto();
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
            const accountingError = markPublished(documentId);
            overtakeDocumentImports();
            try {
              store.adoptLayerBitmaps([bitmap]);
            } catch {
              untracked = bitmap;
              finish(
                operation,
                accountingError ?? 'The photo opened, but its presentation cache could not be registered yet.'
              );
              bitmap = null;
              return;
            }
            bitmap = null;
            finish(operation, accountingError ?? 'The photo opened, but workspace cleanup reported an error.');
            return;
          }
          throw error;
        }

        const accountingError = markPublished(documentId);
        // Whatever is still decoding was asked for before the pick; applied now it would replace the photo just added.
        overtakeDocumentImports();
        try {
          // Called after REPLACE_DOCUMENT so the presentation scope owns this raster under the new document id.
          store.adoptLayerBitmaps([bitmap]);
        } catch {
          untracked = bitmap;
          finish(
            operation,
            accountingError ?? 'The photo opened, but its presentation cache could not be registered yet.'
          );
          bitmap = null;
          return;
        }
        bitmap = null;
        finish(operation, accountingError ?? '');
      } catch (error) {
        // Cleanup is in doubt until every step below has run: if one of them throws out of here, the exit that follows must not
        // take the memory for freed.
        cleanupUncertain = true;
        if (leftSurfacesUnfreed(error)) failedSurfacePreparation = error;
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
          // The charge goes back only once the document, its surfaces and its bitmap are all gone. If it cannot be held back,
          // the document is not disposed: that would credit it before the rest is known to be gone.
          const held = !chargedId || attempt(() => registry.holdDocumentReleases(chargedId));
          const disposed = !chargedId || (held && attempt(() => registry.disposeDocument(chargedId)));
          const cancelled = attempt(() => stagedSurfaces?.cancel());
          const closed = attempt(() => {
            bitmap?.close();
          });
          const reset = attempt(() => releaseBacking(blankSource));
          if (chargedId && disposed && cancelled && closed && reset)
            attempt(() => registry.settleDocumentReleases(chargedId));
          // Likewise a reservation not yet adopted stays charged if its bitmap would not close or its canvas would not reset.
          const failTicket = () => {
            if (ticket?.state === 'pending') ticket.fail();
            if (ticket?.state === 'cancelled') ticket.decodeSettled();
          };
          if (closed && reset) attempt(failTicket);
          // Only the canvas is left (nothing is staged until it has been reset), so what this New holds can still be returned.
          else if (closed && faults.length === 1 && blankSource?.retirementTracked) {
            returnOnReset = () => {
              failTicket();
              scratch?.drained();
              if (outgoingHold && !outgoingHold.rollback()) {
                console.error('Outgoing photo accounting stayed charged because its rollback was not settled');
              }
            };
          }
        }
        if (faults.length) {
          console.error('Add Photo cleanup failed; memory not confirmed freed stays charged', ...faults);
        }
        finish(
          operation,
          error instanceof Error ? error.message : 'The photo could not be added. The current photo was kept.'
        );
        // Last, so that a throw anywhere above leaves the doubt in place.
        cleanupUncertain = faults.length > 0;
      } finally {
        // Every decode step has settled and the source buffers are unreferenced. JavaScript cannot observe more than
        // that; the reviewed profile's retained-workspace phase is what measures that nothing else stays.
        // Nothing below may throw out of this function: from here on the work has begun, and the caller must never take a
        // failure for "nothing started" and give the custody back. A step that fails is memory not known to be gone instead.
        try {
          image?.removeAttribute('src');
        } catch (fault) {
          cleanupUncertain = true;
          console.error(
            'Add Photo could not detach the decoded image; memory not confirmed freed stays charged',
            fault
          );
        }
        // The custody is what keeps another producer from starting beside memory that is not known to be gone, so once work has begun it ends here and
        // only here, once the scratch is handed back and the staged canvases (and any they replaced) are known to be freed. If
        // something stays charged it is NOT given back: a photo that was accepted stays, and the user is told what to do.
        // Set while `drain` waits for a staged canvas that could not be freed, with the custody kept for it.
        let waitingOnStaged = false;
        const drain = () => {
          // Memory a cleanup step could not confirm gone is not credited: the scratch stays charged with it.
          let drained = !cleanupUncertain && !outgoingCommitUncertain;
          if (drained && published && scratch) {
            const outcome = handBackScratch(scratch, (retried) => {
              if (retried === 'returned') return endOwedCustody(custody);
              // The message first: it is what the user must read, and a failing setter after it changes nothing they need.
              reportTerminalCustody();
              markDisplayOwed(false);
            });
            if (outcome === 'owed') {
              // Every producer of this photo has ended. The custody stays beside the scratch, so nothing starts while the
              // screen is not counted, until the registered retry returns it.
              markDisplayOwed(true);
              return;
            }
            // Run by the stuck canvas's own retry, this is inside a retirement, so the custody ends after it.
            if (outcome === 'returned' && waitingOnStaged) return endOwedCustody(custody);
            drained = outcome === 'returned';
          } else if (drained) {
            try {
              scratch?.drained();
            } catch (error) {
              drained = false;
              console.error('Decoder scratch stays charged: its release failed', error);
            }
          }
          // A refused B returns A's temporary admission only after B's producer, bitmap, surfaces and scratch have drained.
          // If any step is unsettled, retain A's charge and the decoder custody for a later safe recovery.
          if (drained && outgoingHold && !published) {
            try {
              if (!outgoingHold.rollback()) {
                drained = false;
                console.error('Outgoing photo accounting stayed charged because its rollback was not settled');
              }
            } catch (error) {
              drained = false;
              console.error('Outgoing photo accounting stayed charged because rollback failed', error);
            }
          }
          // A display concern: it says nothing about whether the memory is gone, so it never decides the custody.
          if (drained) {
            try {
              retryDisplayBacking();
            } catch (error) {
              console.error('Display backing retry failed', error);
            }
          }
          if (drained) custody?.();
          else {
            reportTerminalCustody();
            markDisplayOwed(false);
          }
        };
        // The scratch also covers the staged canvases, which a layout effect puts on screen after the photo is published.
        // It stays charged while any of them, or a canvas they replaced, is not known to be freed.
        // The shared receipt retains the exact unsettled surfaces. An add that was not published, or has no scratch to hand back, lets
        // its custody end below, so that a later producer retries that receipt; a published photo's scratch is still to be handed
        // back, so its custody stays (the first branch). Other unresolved steps still retain the original custody.
        const reportStagedDebt = () => {
          const retriable = !cleanupUncertain && !outgoingCommitUncertain && pageView().hasUnsettledMemory();
          // A published photo's scratch is still to be handed back, and a refused charge then needs the custody: it stays, and
          // the notice carries the retry, since the held custody keeps every other command from making it.
          if (retriable && published && scratch) {
            waitingOnStaged = true;
            markDisplayOwed(true);
            return;
          }
          if (retriable) custody?.();
          // Once in doubt, the custody never goes back: a run of `drain` still to come keeps it too.
          if (cleanupUncertain || outgoingCommitUncertain) reportTerminalCustody();
          else reportMemoryUnconfirmed();
        };
        if (returnOnReset) {
          // Everything stays charged, and the custody goes back as it does for staged canvases: a later command retries the
          // same receipt, and the charges are returned when that frees the canvas.
          blankSource!.whenSettled(returnOnReset);
          custody?.();
          reportMemoryUnconfirmed();
        } else if (stagedSurfaces) {
          try {
            stagedSurfaces.whenSettled(drain, reportStagedDebt);
          } catch (fault) {
            // It may have taken `drain` before it threw: that run must find the memory in doubt.
            cleanupUncertain = true;
            console.error('Scratch stays charged: waiting for the staged canvases failed', fault);
            reportTerminalCustody();
          }
        } else if (failedSurfacePreparation) {
          if (whenFailedDocumentSurfacesSettled(failedSurfacePreparation, drain)) reportStagedDebt();
          else reportTerminalCustody();
        } else drain();
      }
    },
    [endOwedCustody, finish, markDisplayOwed, owner, reportMemoryUnconfirmed, reportTerminalCustody, store]
  );

  const openIncoming = useCallback(
    async (incoming: Incoming, fromPicker: OpenReservation | null) => {
      // The custody is settled BEFORE this file can supersede anything: a file that cannot continue its picker's hold is not a
      // request, so it neither ends the add that holds the custody nor touches the busy flag it did not set.
      let settled: OpenCustody | null = null;
      if (reserveOpen) {
        settled = fromPicker && beginOpen ? beginOpen(fromPicker, incomingName(incoming)) : null;
        if (!settled) {
          // The hold was no longer the custody (its lane went away meanwhile): no add is running, so it ends here.
          fromPicker?.release();
          finish(++operationRef.current, OUTDATED_REASON);
          return;
        }
      }
      const operation = ++operationRef.current;
      const progress: AddProgress = { began: false };
      try {
        await addDocument(incoming, operation, settled, progress);
      } catch (error) {
        if (progress.began) {
          // Work may have started and something nobody planned for threw: whatever is accepted stays, and the custody is NOT given
          // back, since memory that may still be charged is exactly what it protects.
          console.error('Add Photo failed after its work began; memory not confirmed freed stays charged', error);
          finish(operation);
          reportMemoryUnconfirmed();
          return;
        }
        // Only the reads before any work began: nothing was started, so the slot goes back and the add did not happen.
        console.error('Add Photo failed before its work began', error);
        finish(operation, 'The photo could not be added. The current photo was kept.');
        settled?.();
      }
    },
    [addDocument, beginOpen, finish, reportMemoryUnconfirmed, reserveOpen]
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
    const host = hostRef.current;
    if (!host) {
      setStatus('The photo picker is unavailable. Try again.');
      return;
    }
    // Each request uses a new element, so the event of an old chooser (a late cancel, a repeated change) can reach no other
    // request: it finds its own element already out of service. Made before the hold is taken, so a failure here leaks none.
    const input = createAddPhotoInput(host.ownerDocument);
    // Before the busy flag, the chooser or any notice but the refusal: a taken custody refuses with nothing else changed.
    // A taken custody refuses here, and the lane has told the user who holds it.
    const hold = reserveOpen ? reserveOpen() : null;
    if (reserveOpen && !hold) return;
    const change = () => latestPickerEvents.current.change(picker);
    const cancel = () => latestPickerEvents.current.cancel(picker);
    const picker: PendingPicker = {
      input,
      hold,
      stop: () => {
        input.removeEventListener('change', change);
        input.removeEventListener('cancel', cancel);
      },
    };
    input.addEventListener('change', change);
    input.addEventListener('cancel', cancel);
    pickerRef.current = picker;
    busyRef.current = true;
    setBusy(true);
    try {
      host.replaceChildren(input);
      input.click();
    } catch (error) {
      console.error('The photo picker could not be opened', error);
      busyRef.current = false;
      setBusy(false);
      dismissPicker(picker);
      setStatus('The photo picker is unavailable. Try again.');
    }
  }, [dismissPicker, owner, reserveOpen, store]);

  const openNewImageDialog = fileApi?.openNewImageDialog;
  /**
   * File > New in the multi-photo editor (PEWORK-1774): the dialog's image opens beside the current photo. The custody is
   * taken before the dialog, as File > New takes it, so no other open can be admitted while the user answers.
   */
  const newPhoto = useCallback(() => {
    if (busyRef.current) return;
    setStatus('');
    if (!hasSecondPhotoOpenAdmission() || !openNewImageDialog || !reserveOpen) {
      setStatus(SECOND_PHOTO_UNAVAILABLE_REASON);
      return;
    }
    if (!store.getCurrentState().hasImage || owner.workspace.getSnapshot().activeId === null) return;
    const hold = reserveOpen();
    if (!hold) return;
    noteDocumentRequest();
    busyRef.current = true;
    setBusy(true);
    const asked = operationRef.current;
    void (async () => {
      let params: NewDocumentBlankParams | null = null;
      try {
        params = await openNewImageDialog(newPhotoSubmitRefusal);
      } catch (error) {
        console.error('The New dialog could not be shown', error);
      }
      // Cancelled, or this provider or its custody lane went away while the dialog was open: nothing changes.
      if (!params || asked !== operationRef.current || !hold.isLive()) {
        hold.release();
        finish(asked);
        return;
      }
      await openIncoming({ kind: 'blank', params }, hold);
    })();
  }, [finish, openIncoming, openNewImageDialog, owner, reserveOpen, store]);

  /** The chooser's file, or its empty answer, for the picker that asked: a stale or repeated event of any other finds nothing to do. */
  const handlePickerChange = (picker: PendingPicker) => {
    if (!takePicker(picker)) return;
    const file = picker.input.files?.[0] ?? null;
    if (!file) {
      busyRef.current = false;
      picker.hold?.release();
      setBusy(false);
      setStatus('');
      return;
    }
    void openIncoming({ kind: 'file', file }, picker.hold);
  };

  const handlePickerCancel = (picker: PendingPicker) => {
    if (!dismissPicker(picker)) return;
    busyRef.current = false;
    operationRef.current += 1;
    setBusy(false);
    setStatus('');
  };

  useLayoutEffect(() => {
    latestPickerEvents.current = { change: handlePickerChange, cancel: handlePickerCancel };
  });

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), STATUS_LIFETIME_MS);
    return () => clearTimeout(timer);
  }, [status]);

  useEffect(
    () => () => {
      operationRef.current += 1;
      busyRef.current = false;
      // A picker nobody answered: its hold goes with the provider. A photo being decoded has taken its hold into
      // `openIncoming`, which gives it back only when that photo's work has settled.
      const waiting = pickerRef.current;
      if (waiting) dismissPicker(waiting);
    },
    [dismissPicker]
  );

  // The terminal warning does not lapse with the message, and keeps in front of it whatever the add itself said.
  const notice = terminalCustodyUnknown
    ? status.includes(MEMORY_UNCONFIRMED_REASON)
      ? status
      : `${status} ${MEMORY_UNCONFIRMED_REASON}`.trim()
    : displayOwed
      ? `${DISPLAY_OWED_REASON} ${status}`.trim()
      : status;

  const value = useMemo<SecondPhotoOpenContextValue>(
    () => ({ enabled, available, busy, unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON, openPicker, newPhoto }),
    [enabled, available, busy, openPicker, newPhoto]
  );

  return (
    <SecondPhotoOpenContext.Provider value={value}>
      {children}
      {/* After the app, so the app stays its container's first element. */}
      <span ref={hostRef} hidden />
      {notice && (
        // An ordinary message sits at the top, clear of the footer's photo carousel, until it is dismissed. The two that
        // cannot be dismissed let the pointer through. The reload warning sits above the carousel and footer, where it
        // covers no menu. The retry sits over the middle of the canvas, which refuses edits meanwhile: at the top the file
        // notice of a refused command covers it, and at the bottom it covers the carousel on a narrow screen. It stays under
        // the drawers, menus and dialogs, so a press meant for one of them never starts a retry.
        <div
          className={`fixed ${terminalCustodyUnknown ? 'pointer-events-none z-[100] bottom-36' : displayOwed ? 'pointer-events-none top-1/2 z-[45] w-max -translate-y-1/2' : 'top-14 z-[100]'} left-1/2 flex max-w-[min(90vw,32rem)] -translate-x-1/2 items-start gap-3 rounded bg-gray-900 px-4 py-2 text-sm text-white shadow-lg`}
        >
          <span role="status" aria-live="polite">
            {notice}
          </span>
          {terminalCustodyUnknown ? null : displayOwed ? (
            // No dismiss: the held custody keeps ordinary commands out, and this is the way to the retry. (An Add or a Switch step also
            // retries the page's receipts before it asks for the custody; a retry that succeeds there leaves the custody to end in the
            // next microtask, so that one click is refused.)
            <button
              type="button"
              className="pointer-events-auto font-semibold whitespace-nowrap underline"
              onClick={retryOwed}
            >
              Try again
            </button>
          ) : (
            <button type="button" aria-label="Dismiss message" className="font-semibold" onClick={() => setStatus('')}>
              ×
            </button>
          )}
        </div>
      )}
    </SecondPhotoOpenContext.Provider>
  );
}
