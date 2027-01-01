import { beginDocumentImport, documentImportRevision, overtakeDocumentImports } from './document-import-revision.ts';
export { documentImportRevision, overtakeDocumentImports } from './document-import-revision.ts';
import { prepareDocumentSurfaces } from '../util/document-surfaces.ts';
import { documentSinceSaveAtApply, savedReceiptOf } from '../contexts/save-freshness.ts';
import { currentDevicePixelRatio } from './useDevicePixelRatio.ts';
import type { BitmapSource, Size } from '../contexts/general-types.ts';
import { useStore } from '../contexts/StoreContext.tsx';
import type { ReplacementApproval } from '../contexts/UnsavedChangesContext.tsx';
import type { Layer, LayersRecord } from '../contexts/layer-types.ts';
import type { NewDocumentBlankParams, ToolName } from '../contexts/tool-types.ts';
import { useLayers } from '../contexts/useLayer.ts';
import {
  announceForegroundRefusal,
  foregroundAdmits,
  foregroundPageOperationHeld,
  refuseWhilePageOperationHeld,
} from '../contexts/foreground-authority.ts';
import { StaleOwnerError } from '../contexts/foreground-authority.ts';
import { getWorkspaceLedger } from '../contexts/open-admission-gate.ts';
import { workspaceMemoryHasAllocation } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { pageView } from '../contexts/open-physical-scope.ts';
import type { ImageSaveResponse, ImageUploadResponse } from '../contexts/useFile.tsx';
import { v4 as uuidv4 } from 'uuid';
import { OPEN_DOCUMENT_ACTION } from '../util/constants.ts';
import { resizeCanvas } from '../util/canvas.ts';
import { assertWithinDocumentPixelBudget } from '../contexts/raster-utils.ts';
import { setRefValue } from '../util/ref.ts';
import { createHistoryItem } from '../contexts/history-utils.ts';
import { documentFrameFromSize } from '../contexts/document-frame.ts';
import { appendSelectionClear } from '../contexts/useSelectionHistory.ts';
import { isIssuedReceipt, markRefusedBeforePublication, type ResultReceipt } from '../contexts/open-decode-lane.ts';
import { preservesSelectionOnToolSwitch } from '../util/selection-tool-support.ts';
import { isDocumentGestureOpen, refuseWhileOperationHeld } from './document-gesture.ts';
import { discardFilterGalleryDrafts } from './filter-gallery-draft.ts';
import { isToolVisible } from '../tools/tool-visibility.ts';

export interface UseAppType {
  setBlankImage: (data: NewDocumentBlankParams, options?: { hasUnsavedChanges?: boolean }) => void;
  /** Resolves `true` when the document was replaced, `false` when the import was declined or superseded. */
  setImageFromUpload: (data: ImageUploadResponse, options?: DocumentImportOptions) => Promise<boolean>;

  handleImageSave: (data: ImageSaveResponse) => void;

  goToTool: (toolName: ToolName) => boolean;
}

async function immutableRaster(bitmap: BitmapSource): Promise<{ bitmap: BitmapSource; owned: boolean }> {
  if (typeof (bitmap as { close?: unknown }).close === 'function') return { bitmap, owned: false };
  if (!globalThis.createImageBitmap) {
    throw new Error('createImageBitmap is required to import a mutable raster source');
  }
  pageView().noteBacking(bitmap);
  const immutable = await globalThis.createImageBitmap(bitmap as CanvasImageSource);
  if (workspaceMemoryHasAllocation(getWorkspaceLedger(), immutable)) {
    pageView().noteBacking(immutable);
    throw new Error('PSD conversion returned an already-owned ledger allocation');
  }
  if (!pageView().claimFreshBacking(immutable)) throw new Error('PSD conversion returned a known backing');
  return { bitmap: immutable, owned: true };
}

/**
 * Rasters an abandoned import made and could not confirm closed (PEWORK-1672, PEMSG-7437). They are still the import's own, so
 * the physical custody the import held does not end with it: the next import is refused until each of them has closed. Each
 * admission tries the close again, so a refusal that was transient clears itself. A close that keeps refusing keeps every later
 * import out until the page is reloaded: that is deliberate (a custody that is not confirmed is never reported as ended, and
 * `ImageBitmap.close()` does not throw in a browser, so this is a platform fault), and the refusal is silent for the caller
 * beyond the console report, like the first-wins refusal.
 */

/** A report that can never replace the outcome it describes: a failing log sink is left unreported. */
function report(message: string, error: unknown) {
  try {
    console.error(message, error);
  } catch {
    // The sink failed; the failure it was describing stands.
  }
}

/**
 * Releases the rasters an abandoned import created. Each is attempted once even if another refuses to
 * close, and a refusal is reported here so it never replaces the import's own outcome. A raster that would not close stays
 * in the page custody ledger and is tried again before the next producer is admitted.
 */
function closeOwnedRasters(rasters: readonly { bitmap: BitmapSource; owned: boolean }[]) {
  for (const raster of rasters) {
    if (!raster.owned) continue;
    pageView().retire(raster, () => {
      (raster.bitmap as ImageBitmap).close();
      return true;
    });
  }
}

/**
 * PEWORK-1672 (PEMSG-7419): the one import in progress, whichever provider or caller began it. The first admitted import wins:
 * a second one that finds it held is refused before it warns, moves the import revision, asks a question, converts or allocates
 * anything, so the held one is never overtaken from here and no second native conversion can be out beside its own. It is
 * released only when the whole import has ended: every conversion that started has settled, what it made is closed or adopted,
 * and the document is published or refused. A caller whose request was refused asks again once the holder is done.
 */

/** Names the document an import made live. The id is minted for that import, so no other document ever has it. */
export interface DocumentImportReceipt {
  readonly documentId: string;
}

export interface DocumentImportOptions {
  /** Open a layered document as unsaved work instead of a clean file (crash recovery). */
  hasUnsavedChanges?: boolean;
  /**
   * The `documentImportRevision()` observed when the caller decided to import. If any other
   * document replacement has begun since, this import has been overtaken and opens nothing.
   */
  startedAtRevision?: number;
  /** The user's yes to discarding the current document. Content that changed since is asked about again (PEWORK-601). */
  approval?: ReplacementApproval;
  /**
   * The caller's own authority to import, asked before anything else (the import warning, the revision, the first conversion)
   * and again before each further layer conversion and at the commit point. False once it has ended (a recovery whose slot
   * grant was retired): the import then starts nothing more, closes what it made and opens nothing. It is not the import
   * revision, which this import moves itself.
   */
  callerIsLive?: () => boolean;
  /**
   * Called once, synchronously, when the store has accepted the document of a layered (`document`) import, and never for an
   * import that published nothing. By the time the import's promise resolves another document may be live, so a caller
   * that binds something to the imported document uses this and not the live one (PEWORK-1425). A single-image import
   * publishes inside `useLayers` and reports no receipt.
   */
  onPublished?: (receipt: DocumentImportReceipt) => void;
  /**
   * Runs a synchronous publication as the owner of the custody this import was claimed under, so the Store's foreground gate
   * admits the writes it makes while that custody is decoding (PEWORK-1749). From the claim's `runAsOwner` or a custody's; absent
   * for an import with no custody, whose writes the gate then refuses only if some other decode holds the page.
   */
  runAsOwner?: <T>(fn: () => T) => T;
  /**
   * The receipt of the decoded result this import was given with its claim (Open: the picker and a drop). The import refuses a result
   * the receipt does not admit, treats a receipt whose claim ended as an ended caller, and consumes it once at the point where the
   * Store accepts the document. An import without one (Recover, Add, a test) is as it always was.
   */
  receipt?: ResultReceipt;
}

/**
 * Custom hook for accessing and managing application-level state and utilities.

  BASIC UI OPERATIONS

 */
export const useApp = (): UseAppType => {
  const [
    {
      canvasRef,
      getCurrentState,
      currentArgs: currentArgsRef,
      toolOverlayRef,
      rectOverlayRef,
      clearPreviewLayers,
      adoptLayerBitmaps,
      isStoreMounted,
      isWorkspaceShell,
      hasPendingHistoryReplayPresentation,
      isReleasingBackings,
    },
    dispatch,
  ] = useStore();
  const { createBlankLayer, createLayerFromBitmap, commitDirtyTool } = useLayers();

  function handleImageCreate(size: Size) {
    if (canvasRef.current) {
      resizeCanvas(canvasRef.current, size.width, size.height);
    }
  }

  function handleImageSave(response: ImageSaveResponse) {
    const documentSinceSave = documentSinceSaveAtApply(response);
    // The file belongs to a document that is no longer live: neither its name nor its save state applies here.
    if (documentSinceSave === 'replaced') return;
    // Only a Save the writer accepted has a receipt, and it names the document and cursor the file was captured at. A result with
    // none (nothing issued it, or it had no document to export from) is not an accepted Save of any document: nothing is renamed
    // and nothing is marked saved, whatever is live. The Store spends the receipt once and applies it to that document alone; a
    // state newer than the file takes the name but stays unsaved (PEWORK-1429), and that is also decided there (PEWORK-1749).
    const receipt = savedReceiptOf(response);
    if (!receipt) return;
    dispatch({ type: 'APPLY_SAVE_RECEIPT', payload: { receipt, markSaved: documentSinceSave === undefined } });
  }

  function _setFileName(fileName: string) {
    dispatch({ type: 'SET_FILE_NAME', payload: fileName });
  }

  function setBlankImage(
    { resolution, ...params }: NewDocumentBlankParams,
    options: { hasUnsavedChanges?: boolean } = {}
  ) {
    // PEWORK-581: with photos parked and none active the store refuses a new document, so nothing may be resized (that would
    // re-allocate a released backing store) and no import in flight may be overtaken.
    // A torn-down provider's late New does the same: it must not move the import revision under a live provider's import (PEWORK-1428).
    if (!isStoreMounted() || isWorkspaceShell()) return;
    // A History replay whose pixels are not painted yet owns the live canvas: a new document is refused before it overtakes
    // an import, resizes the canvas, clears a preview or allocates, and the accepted document is left as it is (PEWORK-1660).
    const live = getCurrentState();
    if (hasPendingHistoryReplayPresentation(live.documentId, live.documentRevision)) return;
    // While a decode holds the page the Store refuses this replacement; it is refused here first so that nothing is resized, no import
    // is overtaken and no preview is cleared for a document that will not be published (PEWORK-1749).
    if (!foregroundAdmits()) return;
    // The same while the releases of an accepted transition run: the Store refuses the replacement (PEWORK-1664).
    if (isReleasingBackings?.()) return;
    assertWithinDocumentPixelBudget(params.size, 'Document');
    // The canvas is resized and imports are overtaken only for a document the Store accepted: a refused New leaves the one on
    // screen as it is and reports nothing (PEWORK-1660). A fault after acceptance is raised, and the accepted document still gets
    // its canvas.
    const replaced = live.documentId;
    try {
      if (options.hasUnsavedChanges === false || resolution !== undefined) {
        createBlankLayer({ ...params }, true, undefined, {
          ...(options.hasUnsavedChanges === false ? { hasUnsavedChanges: false } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
        });
      } else {
        createBlankLayer({ ...params }, true);
      }
    } finally {
      const accepted = getCurrentState();
      if (accepted.documentId !== replaced) {
        overtakeDocumentImports();
        handleImageCreate(accepted.totalSize);
      }
    }
  }

  async function setImageFromUpload(data: ImageUploadResponse, given: DocumentImportOptions = {}): Promise<boolean> {
    // The result the claim holds, and no other, and only while that claim is live: a receipt that does not admit it opens nothing.
    const receipt = given.receipt;
    // Only a receipt a claim issued, for this very result, still admitting it. Anything else opens nothing.
    if (receipt && (!isIssuedReceipt(receipt) || receipt.data !== data || !receipt.admits())) return false;
    const callerLive = given.callerIsLive;
    // Wanted until the Store accepts the file, only while the receipt still admits it; once the Store accepted it (the receipt says
    // so, nothing here spends it), for as long as the claim lives, so a late failure changes nothing.
    const wanted = () => (receipt ? (receipt.accepted() ? receipt.bound() : receipt.admits()) : true);
    const options: DocumentImportOptions = receipt
      ? { ...given, callerIsLive: () => wanted() && (callerLive === undefined || callerLive()) }
      : given;
    // A torn-down provider opens nothing, and its late call must not overtake a live provider's import.
    // Nor does the workspace shell, where the store refuses the replacement: ask before prompting or materializing anything.
    const mayStart = () =>
      isStoreMounted() &&
      !isWorkspaceShell() &&
      (options.startedAtRevision === undefined || options.startedAtRevision === documentImportRevision()) &&
      (!options.callerIsLive || options.callerIsLive());
    if (!mayStart()) return false;
    // The first admitted import wins; a competing one is refused with nothing changed (PEWORK-1672).
    // Direct import and lane-delegated import use the same physical authority.
    // The delegate is synchronous, but the acquired memory hold survives every await.
    let releaseHeavy: (() => void) | null;
    try {
      releaseHeavy = options.runAsOwner
        ? options.runAsOwner(() => pageView().holdHeavy('document import'))
        : pageView().holdHeavy('document import');
    } catch {
      return false;
    }
    if (!releaseHeavy) return false;
    try {
      // So is one that finds an earlier import's raster still open: that import's physical custody has not ended. The hold is
      // taken first: a close that re-enters is refused by it, so it cannot start an import beside this one (PEMSG-7457).
      if (pageView().retryUnsettledMemory()) return false;
      // Retiring ran code that is not this import's; its caller may have gone or the document been replaced meanwhile.
      if (!mayStart()) return false;
      return await importUpload(data, options, { wanted });
    } finally {
      releaseHeavy();
    }
  }

  async function importUpload(
    data: ImageUploadResponse,
    options: DocumentImportOptions,
    gate: { wanted: () => boolean }
  ): Promise<boolean> {
    // The writes this import makes to the Store: while a decode holds the page, only its own custody may make them (PEWORK-1749).
    const asOwner = <T>(fn: () => T): T => (options.runAsOwner ? options.runAsOwner(fn) : fn());
    const { fileName } = data;
    if ('document' in data) {
      const { size, layers, warnings, resolution } = data.document;
      if (warnings.length && !window.confirm(`PSD import limitations:\n\n${warnings.join('\n')}\n\nOpen anyway?`))
        return false;
      const importRevision = beginDocumentImport();
      // A caller that cannot say whether it is still wanted is not: once it has said no or thrown, it stays no, so the import
      // stops at its next check and closes what it made instead of leaving a raster behind the throw.
      let callerEnded = false;
      const callerIsStillLive = () => {
        if (callerEnded) return false;
        if (options.callerIsLive === undefined) return true;
        try {
          if (options.callerIsLive()) return true;
        } catch (error) {
          report('The caller of a PSD import could not say whether it is still wanted; the import stops', error);
        }
        callerEnded = true;
        return false;
      };
      const isOvertaken = () =>
        !isStoreMounted() || isWorkspaceShell() || importRevision !== documentImportRevision() || !callerIsStillLive();
      const imageLayers = Object.entries(layers).filter(([, layer]) => layer.source?.kind === 'image');
      // PEWORK-1672/1690: at most one native conversion runs at a time. The next layer starts only after the previous one
      // settled and the import is still wanted (not overtaken by a newer replacement, not torn down), and nothing more is
      // started after a refusal; every conversion that did start is awaited, so what it produced is known and closed below.
      // An import that stopped because it was overtaken has fewer results than layers and is still overtaken at the check
      // below (nothing awaits in between), which closes what was made and publishes nothing.
      type LayerRaster = Awaited<ReturnType<typeof immutableRaster>>;
      const rasterResults: Array<PromiseSettledResult<LayerRaster>> = [];
      for (const [, layer] of imageLayers) {
        if (isOvertaken()) break;
        try {
          if (pageView().retryUnsettledMemory()) throw new Error('Unsettled physical custody prevents PSD conversion');
          const raster = await immutableRaster((layer.source as Extract<Layer['source'], { kind: 'image' }>).bitmap);
          rasterResults.push({ status: 'fulfilled', value: raster });
        } catch (reason) {
          rasterResults.push({ status: 'rejected', reason });
          break;
        }
      }
      const createdRasters = rasterResults.flatMap((result) =>
        result.status === 'fulfilled' && result.value.owned ? [result.value] : []
      );
      const failedRaster = rasterResults.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (failedRaster) {
        closeOwnedRasters(createdRasters);
        // Nothing was published: the lane may free the decoded data this import never opened from (PEWORK-1672).
        markRefusedBeforePublication(failedRaster.reason, data);
        throw failedRaster.reason;
      }
      // PEWORK-601: the commit point. Once the approval holds, nothing below awaits before the replacement.
      let declined = false;
      try {
        while (!declined && !isOvertaken() && options.approval && !options.approval.isCurrent()) {
          declined = !(await options.approval.renew());
        }
      } catch (error) {
        // Asking again failed: nothing was published, so the rasters made above still belong to this import alone.
        closeOwnedRasters(createdRasters);
        markRefusedBeforePublication(error, data);
        throw error;
      }
      if (declined || isOvertaken()) {
        closeOwnedRasters(createdRasters);
        return false;
      }
      const immutableRasterById = new Map(
        imageLayers.map(([id], index) => [
          id,
          (rasterResults[index] as PromiseFulfilledResult<Awaited<ReturnType<typeof immutableRaster>>>).value,
        ])
      );
      const immutableLayers = Object.fromEntries(
        Object.entries(layers).map(([id, layer]): [string, Layer] => {
          const raster = immutableRasterById.get(id);
          if (!raster || layer.source?.kind !== 'image') return [id, layer];
          return [
            id,
            {
              ...layer,
              bitmap: raster.bitmap,
              tmpCanvas: null,
              source: { ...layer.source, bitmap: raster.bitmap },
            },
          ];
        })
      ) as LayersRecord;
      const documentId = uuidv4();
      let receiptGiven = false;
      const reportPublished = () => {
        if (receiptGiven) return;
        receiptGiven = true;
        try {
          options.onPublished?.({ documentId });
        } catch (receiptError) {
          console.error('A document import receipt handler failed; the document stays open', receiptError);
        }
      };
      let surfaces: ReturnType<typeof prepareDocumentSurfaces> | undefined;
      try {
        const activeLayerId = Object.values(immutableLayers).sort((a, b) => b.order - a.order)[0]?.id ?? null;
        const baseline = Object.fromEntries(
          Object.values(immutableLayers).map((layer) => [layer.id, { ...layer, pos: { ...layer.pos } }])
        );
        const history = [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: activeLayerId ?? '',
            documentSource: { layers: baseline, size: { ...size }, frame: documentFrameFromSize(size) },
          }),
        ];
        if (isDocumentGestureOpen()) throw new Error('Finish the current gesture before opening a document');
        surfaces = prepareDocumentSurfaces(
          [canvasRef, toolOverlayRef, rectOverlayRef],
          documentId,
          size.width,
          size.height,
          currentDevicePixelRatio()
        );
        asOwner(() => {
          // The receipt is asked at the commit itself: a result another section spent while the file was being prepared is not
          // published, and nothing of the import has been written yet.
          if (options.receipt && !gate.wanted()) throw new Error('This file is no longer the one being opened');
          dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId,
              result: options.receipt,
              history,
              updates: {
                fileName,
                totalSize: size,
                documentFrame: documentFrameFromSize(size),
                documentResolution: resolution ?? null,
                layers: immutableLayers,
                activeLayerId,
                deletedLayers: {},
                hasImage: true,
                hasUnsavedChanges: options.hasUnsavedChanges ?? false,
                toolName: 'reposition',
                selections: [],
                activeSelectionId: null,
                selectionDraft: { status: 'idle' },
                selectionCleared: null,
                selectionClipboard: null,
              },
            },
          });
        });
        if (getCurrentState().documentId !== documentId) throw new Error('Document replacement was refused');
        reportPublished();
        setRefValue(currentArgsRef, {} as typeof currentArgsRef.current);
        clearPreviewLayers?.();
        // Every raster this import produced is adopted into the store's presentation
        // scope, exactly as `useLayers().createLayerFromBitmap` does for a single-image
        // import. Called AFTER `REPLACE_DOCUMENT`: the scope is keyed by the owning
        // document, so a registration published before the replacement would be filed
        // under the outgoing document id and closed by its release.
        adoptLayerBitmaps(
          Object.values(immutableLayers)
            .map((layer) => (layer.source?.kind === 'image' ? layer.source.bitmap : null))
            .filter((bitmap): bitmap is BitmapSource => bitmap !== null)
        );
      } catch (error) {
        // Two different failures share this catch. BEFORE the document is published the rasters belong to nobody else, so they
        // are closed and the import is rejected. AFTER it, the new document references those very bitmaps: closing them would
        // leave a published document with dead layers, and rejecting would report a failed import for a document that is open.
        // The published state is read from the store, not from a flag set around the dispatch, so a dispatch that throws after
        // it committed is classified correctly too. A post-publication failure (the scope adoption) is reported, the rasters
        // stay open under the document, and the import is not claimed to have rolled back.
        if (getCurrentState().documentId !== documentId) {
          closeOwnedRasters(createdRasters);
          try {
            surfaces?.cancel();
          } catch (cancelError) {
            console.error('Unable to discard the surfaces staged for an abandoned PSD import', cancelError);
          }
          markRefusedBeforePublication(error, data);
          throw error;
        }
        reportPublished();
        try {
          setRefValue(currentArgsRef, {} as typeof currentArgsRef.current);
          clearPreviewLayers?.();
        } catch (resetError) {
          console.error('Unable to clear the departing document preview after publication', resetError);
        }
        // Only the presentation scope closes these rasters when the document is released, so unadopted ones would leak for the life
        // of the page. Adoption skips bitmaps it already tracks, so retrying after a partial adoption is safe.
        try {
          adoptLayerBitmaps(
            Object.values(immutableLayers)
              .map((layer) => (layer.source?.kind === 'image' ? layer.source.bitmap : null))
              .filter((bitmap): bitmap is BitmapSource => bitmap !== null)
          );
        } catch (retryError) {
          console.error('Retry of presentation-scope adoption failed; the import rasters stay open', retryError);
        }
        console.error('Document published but its rasters were not adopted by the presentation scope', error);
      }
      return true;
    }
    const importRevision = beginDocumentImport();
    const { image, resolution } = data;
    const size = { width: image.width, height: image.height };
    // The document this import published, read at the moment its raster is accepted and before anything can intervene.
    let publishedDocumentId: string | null = null;
    const created = await createLayerFromBitmap(
      { bitmap: image, name: fileName, size, isBedrock: true },
      true,
      // The raster is materialised after this call: the caller's own authority is part of whether the request is current, so
      // an ended caller starts no renewed question and publishes nothing, while one that ends after acceptance changes nothing.
      () =>
        importRevision === documentImportRevision() && (options.callerIsLive === undefined || options.callerIsLive()),
      undefined,
      options.approval,
      resolution,
      () => {
        publishedDocumentId = getCurrentState().documentId;
      },
      options.runAsOwner,
      options.receipt
    );
    if (!created) return false;
    // The size and the name belong to the document that was published. One that replaced it while the result was on its way
    // keeps its own, and the import, which was accepted, still reports that it opened (PEWORK-1650).
    if (publishedDocumentId !== null && getCurrentState().documentId !== publishedDocumentId) return true;
    handleImageCreate(size);
    try {
      asOwner(() => _setFileName(fileName));
    } catch (error) {
      // The document was published by a step this command held the page for. One that no longer holds it makes no further write: the
      // name it would add is not the page's to take (PEMSG-7819).
      if (!(error instanceof StaleOwnerError)) throw error;
    }
    return true;
  }

  function goToTool(nextToolName: ToolName) {
    if (!isToolVisible(nextToolName)) return false;
    // While a decode holds the page the Store refuses the switch (PEWORK-1749). It is refused here first, and said, so nothing is
    // discarded, cancelled or committed on the way out of a tool that stays. Choosing the tool already active is no switch: it
    // returns at once, before the commit and the write below that the Store would refuse, so a draft the tool holds is kept.
    if (!foregroundAdmits()) {
      if (getCurrentState().toolName === nextToolName) return true;
      announceForegroundRefusal();
      return false;
    }
    // Nor while a semantic command (a History command) holds the page, waiting for an earlier holder or not: the Store refuses the
    // switch, and the draft that the commit below would take (a Text session in progress) must not be committed or discarded for a
    // write that is then refused. Refused here first, and said (PEWORK-1672).
    if (foregroundPageOperationHeld()) {
      if (getCurrentState().toolName === nextToolName) return true;
      refuseWhilePageOperationHeld();
      return false;
    }
    // Nor does the Store take the switch while the releases of an accepted transition run (PEWORK-1664). Asked before a draft is
    // discarded and before a gesture skips the commit, whose answer would otherwise be the only one a caller sees.
    if (isReleasingBackings?.()) return getCurrentState().toolName === nextToolName;
    // A pending asynchronous edit (PH-03) holds the claim after pointer-up. A switch to another tool is refused, and said, before
    // anything is discarded, committed or cancelled: the edit is the one the user already asked for, so it settles (or is cancelled
    // deliberately, with Escape) and the tool is chosen again after. Choosing the tool already active is not a switch (PEWORK-1633).
    if (getCurrentState().toolName !== nextToolName && refuseWhileOperationHeld()) return false;
    // The Filter Gallery's stack is a draft on one layer, not an edit to commit on the way out
    // (`filter-gallery-draft.ts`). Opening the gallery it already shows changes nothing, and the
    // unscoped commit below would publish that draft as a history state. Leaving the gallery
    // discards the draft first (each open gallery removes only the preview it installed), so the
    // commit below finds nothing of it to record.
    if (getCurrentState().toolName === 'filter') {
      if (nextToolName === 'filter') return true;
      discardFilterGalleryDrafts();
    }

    const hasOpenDocumentGesture = isDocumentGestureOpen();
    // An unsupported pixel tool must never become editable while an existing selection
    // still promises a constraint it cannot apply. The outgoing gesture owns its claim,
    // so leave it mounted until it ends or is cancelled. A later switch can then clear
    // the selection through the ordinary undoable append below.
    const switchingState = getCurrentState();
    if (
      hasOpenDocumentGesture &&
      nextToolName !== switchingState.toolName &&
      switchingState.activeSelectionId &&
      !preservesSelectionOnToolSwitch(nextToolName)
    )
      return false;
    // A live document gesture can have only a transient preview: its owner owns
    // whether that preview commits or rolls back. Committing here runs before
    // the outgoing tool unmounts and would turn a partial stroke into history.
    // Let the owner unmount and cancel it; ordinary dirty edits still commit
    // before the switch.
    if (!hasOpenDocumentGesture && commitDirtyTool() === null) return false;

    // `commitDirtyTool` may itself publish a same-turn edit. Resolve the state
    // afterward so the tool switch does not make its selection-clear decision
    // from this hook's render snapshot.
    const currentState = getCurrentState();

    // Keep a pixel selection for operations that read its mask and for non-destructive tools. A
    // pixel tool that does not apply selection coverage clears it before editing so its visible
    // boundary cannot promise a constraint that the operation ignores.
    if (
      !hasOpenDocumentGesture &&
      nextToolName !== currentState.toolName &&
      !preservesSelectionOnToolSwitch(nextToolName) &&
      currentState.activeSelectionId
    ) {
      appendSelectionClear({ getCurrentState, dispatch });
      // A refused append must not leave a selection visible to a tool that ignores it (PEWORK-2160).
      const cleared = getCurrentState();
      if (cleared.documentId !== currentState.documentId || cleared.activeSelectionId || cleared.selections.length) {
        return false;
      }
    }

    dispatch({ type: 'SET_TOOL_NAME', payload: nextToolName });
    // The Store can turn this write down too, after a step above admitted it: the answer is what the tool now is.
    return getCurrentState().toolName === nextToolName;
  }

  return {
    setBlankImage,
    setImageFromUpload,
    handleImageSave,

    goToTool,
  };
};
