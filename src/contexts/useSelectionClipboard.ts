import { pageView, type HeavyRelease } from './open-physical-scope.ts';
import { useLayoutEffect, useRef } from 'react';
import type { Pos, Selection, SelectionClipboard, Size } from './general-types.ts';
import { isPaintedForOtherDocument } from './painted-document.ts';
import { useStore } from './StoreContext.tsx';
import { refuseWhileDocumentGestureOpen } from '../hooks/document-gesture.ts';
import { useLayers } from './useLayer.ts';
import {
  cloneBitmapToCanvas,
  copySelectionToCanvas,
  getActiveSelection,
  selectionCopySize,
  type SelectionCanvasAllocator,
  type SelectionCanvasSnapshot,
} from '../util/selection.ts';
import {
  allocateOwnedRasterScratch,
  createOwnedRasterScratch,
  OwnedRasterScratchRetirementError,
  type OwnedRasterScratch,
} from './owned-raster-scratch.ts';
import { BackingAdmissionRefusedError, BackingAliasRefusedError } from './physical-backing-custody.ts';
import { admitAppendCopy, probeAppendCopy, type AppendCharge } from './append-admission.ts';
import { getExportMemoryPolicy } from './export-memory-gate.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { reserveSelectionCopy } from './selection-copy-admission.ts';
import { admitPngHeader, PNG_HEADER_BYTES } from '../engine/memory/png-open-preflight.ts';
import { commandStatusScope, reportAppendRefusal, retireAppendRefusal } from '../hooks/command-status-store.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import {
  canvasToDocumentPos,
  documentFrameFromSize,
  documentFrameSize,
  documentToCanvasPos,
  resolveDocumentFrame,
  type DocumentFrame,
} from './document-frame.ts';
import { assertWithinDocumentPixelBudget } from './raster-utils.ts';
import { loadDocumentFile } from './image-load-save-utils.ts';
import { preflightBmpFile } from './bmp-utils.ts';
import { ClipboardImageTurnedAway, readImageFromClipboard } from '../util/clipboard.ts';
import { discardFilterGalleryDraftsBeforeLayerCommand, hasPendingGalleryDraft } from '../hooks/filter-gallery-draft.ts';
import { beginLayerWork } from '../hooks/layer-work.ts';

const SELECTION_LAYER_NAME = 'Selection copy';
type DocumentRequestScope = { documentId: string; documentRevision: number };
const BMP_CLIPBOARD_MIME_TYPES = new Set(['image/bmp', 'image/x-bmp', 'image/x-ms-bmp']);
// Clipboard decoding only accepts formats with bounded file-import preflights.
// AVIF and TIFF stay out until their decoders can enforce this budget before allocating pixels.
const PREFLIGHTED_CLIPBOARD_MIME_TYPES = new Set([
  'image/bmp',
  'image/gif',
  'image/ico',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
  'image/vnd.microsoft.icon',
  'image/x-bmp',
  'image/x-icon',
  'image/x-ms-bmp',
]);

const mimeEssence = (mimeType: string) => mimeType.split(';', 1)[0].trim().toLowerCase();

/** What a paste says when the ledger will not let it hold the clipboard's image while it copies it. */
const CLIPBOARD_PIN_REFUSAL: RasterCommandRefusal = {
  code: 'over-memory-budget',
  message: 'Paste unavailable: the clipboard image could not be kept in memory while it is copied. Try again.',
};

/** What a copy says when memory from a copy that could not be published (an earlier one, or this one's scratch) is still held. */
const STALLED_COPY_REFUSAL: RasterCommandRefusal = {
  code: 'over-memory-budget',
  message: 'Not copied: memory used by a clipboard copy could not be released. Reload the page to continue.',
};

/** What Copy says while the canvas shows a Filter Gallery draft. Not a failure: the shortcut does not log it. */
const GALLERY_DRAFT_COPY_REFUSAL: RasterCommandRefusal = {
  code: 'filter-draft-pending',
  message: 'Apply or cancel the filter before copying.',
};

/** What Layer via Copy says when memory from an earlier snapshot it could not publish is still held. */
const STALLED_LAYER_REFUSAL: RasterCommandRefusal = {
  code: 'over-memory-budget',
  message:
    'Layer not added: memory held by an earlier clipboard image could not be released. Reload the page to continue.',
};

/** What a paste says while the page owes memory, or other work holds it: no other producer starts beside either. */
const STALLED_RETIREMENT_REFUSAL: RasterCommandRefusal = {
  code: 'over-memory-budget',
  message:
    'Paste unavailable while other work or unreleased memory holds the editor. Try again once it has settled. If you have to reload the page, unsaved changes may be lost.',
};

/**
 * The exact cleanup owed for a rejected clipboard bitmap whose `close` threw: its backing may still be held, so its charge stays
 * on the ledger (nothing is credited for an uncertain bitmap) and this closes that same object and only then gives the bytes
 * back. Retried before the next copy, paste or Layer via Copy, each refused until it is confirmed.
 */
const stalledRetirements: (() => void)[] = [];

/** For tests: forgets the cleanups that stalled, so one test's fault cannot refuse another's paste. */
export function resetStalledClipboardRetirementsForTests() {
  stalledRetirements.length = 0;
}

/**
 * With a ledger, a command that is about to allocate retries the cleanups that stalled first and is refused, saying so, while one
 * is still owed: nothing is allocated beside memory that may still be held (PEMSG-7607, PEMSG-7630). True when it was refused.
 */
function refusedWhileRetirementOwed(
  refusal: RasterCommandRefusal,
  scope: ReturnType<typeof commandStatusScope>
): boolean {
  if (!pageView().retryUnsettledMemory() && (!getWorkspaceLedger() || drainStalledRetirements())) return false;
  reportAppendRefusal(refusal, scope);
  return true;
}

/** Retries the cleanups that stalled, each on its own exact object. True when none is left. */
function drainStalledRetirements(): boolean {
  for (const retire of stalledRetirements.splice(0)) {
    try {
      retire();
    } catch {
      stalledRetirements.push(retire);
    }
  }
  return stalledRetirements.length === 0;
}

/** System Paste now borrows the same owner-bound append charge, not another accounting receipt. */
type PasteCharge = AppendCharge;

/**
 * Ends a bitmap this paste rejected: its charge is returned only when its close is confirmed. When it throws, the charge stays
 * and the cleanup is kept to be retried on that exact bitmap (with a ledger; with none nothing was charged and a failure
 * changes nothing). True when the bitmap is confirmed closed.
 */
function retireRejectedBitmap(release: (() => void) | undefined, charge: PasteCharge | undefined): boolean {
  try {
    if (release) release();
    else charge?.abandon();
    return true;
  } catch (error) {
    console.error('A rejected clipboard image could not be closed; its memory stays counted until it is:', error);
    return false;
  }
}

async function decodePreflightedClipboardImage(
  blob: Blob,
  mimeType: string,
  isWanted: () => boolean,
  admittedSize?: Size
): Promise<ImageBitmap> {
  const checkRequest = () => {
    if (!isWanted()) throw new ClipboardImageTurnedAway('The clipboard request is no longer current');
  };
  const normalizedMimeType = mimeEssence(mimeType);
  if (!PREFLIGHTED_CLIPBOARD_MIME_TYPES.has(normalizedMimeType)) {
    throw new Error(`Clipboard image format cannot be safely preflighted (${normalizedMimeType})`);
  }

  const createBitmap = globalThis.createImageBitmap;
  if (!createBitmap) throw new Error('ImageBitmap decoding is unavailable');

  if (BMP_CLIPBOARD_MIME_TYPES.has(normalizedMimeType)) {
    const source = await preflightBmpFile(blob, { allowNativeCompression: true });
    checkRequest();
    return createBitmap(source);
  }

  const signature = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  checkRequest();
  if (signature.length === 4 && new DataView(signature.buffer).getUint32(0, false) === 0x38425053) {
    throw new Error('Photoshop documents cannot be pasted as a single raster image');
  }

  const file = new File([blob], 'clipboard-image', { type: normalizedMimeType });
  const decoded = await loadDocumentFile(file, { isWanted });
  checkRequest();
  if (!('image' in decoded)) throw new Error('Clipboard content is not a single raster image');

  const width = decoded.image.naturalWidth || decoded.image.width;
  const height = decoded.image.naturalHeight || decoded.image.height;
  assertWithinDocumentPixelBudget({ width, height }, 'Clipboard image');
  // Do not make a second pixel copy if the first decoder already disagrees with the reservation.
  if (admittedSize && (width !== admittedSize.width || height !== admittedSize.height)) {
    throw new Error('Clipboard PNG did not decode to the size in its header');
  }
  return createBitmap(decoded.image);
}

/**
 * Where a `width` x `height` paste goes: centred in the VISIBLE frame, returned in DOCUMENT space.
 *
 * The centre is a canvas-space fact: the user sees `totalSize`, a window onto document space whose
 * top-left is the frame origin, and the renderer draws a layer at `layer.pos - frame.origin`. So
 * the centred canvas top-left (floored at the visible edge, so an oversize paste stays pinned
 * there, unscaled) is converted to document space exactly ONCE, here, by adding the origin: the
 * `pos` handed to `createLayerFromBitmap` is copied verbatim onto the layer by `createLayerSource`.
 * Leaving the origin out is not "avoiding a double offset": the renderer's subtraction is the
 * inverse of this addition, so without it the layer is drawn `-origin` away from the centre
 * (PEWORK-1072). Callers pass the LIVE state, read after any await, never a render closure.
 */
const centredPastePos = (
  state: { totalSize: Size; documentFrame?: DocumentFrame },
  width: number,
  height: number
): Pos => {
  const { totalSize } = state;
  const frame = resolveDocumentFrame(totalSize, state.documentFrame);
  return canvasToDocumentPos(
    {
      x: Math.max(0, Math.round((totalSize.width - width) / 2)),
      y: Math.max(0, Math.round((totalSize.height - height) / 2)),
      width,
      height,
    },
    frame
  );
};

/**
 * The next automatic "Layer N" label. Ordinary names number after the highest existing "Layer N".
 * A user can rename a layer to any digit string, so numbers beyond the safe-integer range (where
 * `max + 1` rounds back to an existing label, or becomes `Infinity`) are ignored when taking the
 * maximum and never produced. If the next number would be unsafe or is already a label, the
 * smallest unused positive number is used instead; with n layers that is found within n + 1 steps.
 * Existing labels are never changed.
 */
const getNextLayerName = (layers: Array<{ name: string }> | undefined) => {
  const items = layers ?? [];
  const names = new Set(items.map((layer) => layer.name));
  let highest = 0;
  for (const { name } of items) {
    const match = /^Layer (\d+)$/.exec(name);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value > highest) highest = value;
  }

  const next = highest + 1;
  if (Number.isSafeInteger(next) && !names.has(`Layer ${next}`)) return `Layer ${next}`;

  let candidate = 1;
  while (names.has(`Layer ${candidate}`)) candidate += 1;
  return `Layer ${candidate}`;
};

export const useSelectionClipboard = () => {
  const [
    {
      activeSelectionId,
      canvasRef,
      getCurrentState,
      isStoreMounted,
      isReleasingBackings,
      isWorkspaceShell,
      documentId: renderedDocumentId,
      documentRevision: renderedDocumentRevision,
      layers = {},
      selectionClipboard,
      selections,
      totalSize,
      documentFrame: currentFrame,
      adoptLayerBitmaps,
      selectionClipboardCharge,
    },
    dispatch,
  ] = useStore();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { createLayerFromBitmap } = useLayers();
  const createLayerFromBitmapRef = useRef(createLayerFromBitmap);
  useLayoutEffect(() => {
    createLayerFromBitmapRef.current = createLayerFromBitmap;
  }, [createLayerFromBitmap]);

  const captureDocumentRequestScope = (): DocumentRequestScope => {
    const state = getCurrentState();
    return { documentId: state.documentId, documentRevision: state.documentRevision };
  };
  const isDocumentRequestCurrent = (scope: DocumentRequestScope): boolean => {
    const state = getCurrentState();
    return (
      state.documentId === scope.documentId &&
      state.documentRevision === scope.documentRevision &&
      isStoreMounted() &&
      renderedDocumentId === scope.documentId &&
      renderedDocumentRevision === scope.documentRevision
    );
  };

  const isSelectionCurrent = (selection: Selection, scope: DocumentRequestScope, requireActive = false): boolean => {
    const state = getCurrentState();
    const currentSelections = state.selections ?? [];
    if (
      !isDocumentRequestCurrent(scope) ||
      currentSelections.find((candidate) => candidate.id === selection.id) !== selection
    )
      return false;
    return !requireActive || getActiveSelection(currentSelections, state.activeSelectionId) === selection;
  };

  const activeSelection = getActiveSelection(selections, activeSelectionId);

  const inCanvasSpace = (selection: Selection): Selection => ({
    ...selection,
    pos: documentToCanvasPos(selection.pos, documentFrame),
  });

  // The canvas survives a switch. Check before reserving or discarding a draft
  // and at the read itself, since discarding can synchronously redraw.
  function canCopyFrom(canvas: HTMLCanvasElement | null): boolean {
    if (
      !canvas ||
      !isDocumentRequestCurrent({ documentId: renderedDocumentId, documentRevision: renderedDocumentRevision })
    )
      return false;
    // Another photo's paint, and a canvas that says it cannot be read as the accepted presentation (a History command that could not
    // put its old pixels back), are refused alike; an unmarked canvas keeps the behaviour it always had.
    return !isPaintedForOtherDocument(canvas, renderedDocumentId);
  }

  function copySelectionSnapshot(
    selection: Selection,
    allocate?: SelectionCanvasAllocator,
    sourceCanvasOverride?: HTMLCanvasElement | null
  ) {
    const sourceCanvas = sourceCanvasOverride === undefined ? canvasRef.current : sourceCanvasOverride;
    if (!canCopyFrom(sourceCanvas)) return null;
    const imageSize = documentFrameSize(documentFrame);
    const backingScale = Number(sourceCanvas?.getAttribute('data-hidpi-ratio'));
    const sourceScale = {
      x:
        Number.isFinite(backingScale) && backingScale > 0
          ? backingScale
          : sourceCanvas
            ? sourceCanvas.width / imageSize.width
            : 1,
      y:
        Number.isFinite(backingScale) && backingScale > 0
          ? backingScale
          : sourceCanvas
            ? sourceCanvas.height / imageSize.height
            : 1,
    };
    return copySelectionToCanvas(sourceCanvas, inCanvasSpace(selection), imageSize, sourceScale, undefined, allocate);
  }

  /** The size the snapshot of `selection` will have, or null when it would copy nothing. */
  const snapshotSize = (selection: Selection) =>
    selectionCopySize(inCanvasSpace(selection), documentFrameSize(documentFrame));

  /** PEWORK-1538: false once the ledger has refused the copy, with the reason shown and nothing allocated. */
  function answerCopy(refusal: RasterCommandRefusal | null | undefined): boolean {
    if (refusal) reportAppendRefusal(refusal, commandStatusScope(getCurrentState()));
    // A command that fits answers an earlier memory refusal, which nothing else would take down after a plain Copy.
    else retireAppendRefusal();
    return !refusal;
  }

  type OwnedSelectionSnapshot = Readonly<{ snapshot: SelectionCanvasSnapshot; scratch: OwnedRasterScratch }>;
  type SelectionCopyAttempt = Readonly<{
    create(): OwnedSelectionSnapshot | null;
    abandon(): void;
    isSourceCurrent(): boolean;
  }>;

  /**
   * Reserves the whole selection-copy peak before the first canvas constructor. The output and every mask canvas then
   * receive exact physical receipts under the same owner; only the returned destination materializes the final RGBA hold.
   */
  function beginOwnedSelectionCopy(
    selection: Selection,
    owner: HeavyRelease,
    then: 'keeps-the-snapshot' | 'appends-a-layer'
  ): SelectionCopyAttempt | null {
    const sourceCanvas = canvasRef.current;
    if (!canCopyFrom(sourceCanvas)) return null;
    const size = snapshotSize(selection);
    if (!size) {
      answerCopy(undefined);
      return null;
    }
    const ledger = getWorkspaceLedger();
    const reservation = reserveSelectionCopy(selection, size, then, ledger);
    if (!answerCopy(reservation?.refusal)) return null;
    const pending = reservation?.pending;
    if (getWorkspaceLedger() !== ledger) {
      pending?.fail();
      return null;
    }
    const resources: Array<Readonly<{ release(): void; readonly settled: boolean }>> = [];
    let primary: OwnedRasterScratch | undefined;
    let created = false;
    let abandoned = false;

    const abandon = () => {
      if (abandoned) return;
      abandoned = true;
      const receipt = {};
      const settle = () => {
        let allSettled = true;
        for (const resource of resources) {
          try {
            resource.release();
          } catch {
            // Its own exact page receipt will retry the same backing.
          }
          if (!resource.settled) allSettled = false;
        }
        if (!allSettled) return false;
        if (pending?.state === 'pending') pending.fail();
        return true;
      };
      if (!pageView().retire(receipt, settle)) {
        console.error('Selection copy retirement remains unsettled');
      }
    };

    return {
      create() {
        if (created || abandoned) throw new Error('Selection copy attempt is no longer available');
        created = true;
        if (canvasRef.current !== sourceCanvas) {
          abandon();
          return null;
        }
        const allocate: SelectionCanvasAllocator = (width, height) => {
          const isPrimary = resources.length === 0;
          const resource = allocateOwnedRasterScratch(owner, width, height, {
            reserve: false,
            borrowed: sourceCanvas ? [sourceCanvas] : [],
            ledger,
            onBound: (bound) => resources.push(bound),
          });
          if (isPrimary) primary = resource;
          return {
            canvas: resource.canvas,
            confirm: () => resource.confirm(isPrimary ? pending : undefined),
            release: () => resource.release(),
          };
        };

        try {
          const snapshot = copySelectionSnapshot(selection, allocate, sourceCanvas);
          if (!snapshot || !primary?.confirmed) {
            abandon();
            return null;
          }
          abandoned = true;
          return { snapshot, scratch: primary };
        } catch (error) {
          abandon();
          throw error;
        }
      },
      abandon,
      isSourceCurrent: () => canvasRef.current === sourceCanvas,
    };
  }

  function copySelection(selection?: Selection | null): boolean {
    const state = getCurrentState();
    const requested =
      selection === undefined ? getActiveSelection(state.selections ?? [], state.activeSelectionId) : selection;
    if (!requested) return false;
    // Explicit Copy names a selection by ID; use its current geometry even when another selection is active.
    const target = (state.selections ?? []).find((candidate) => candidate.id === requested.id);
    if (!target || !canCopyFrom(canvasRef.current)) return false;
    const scope: DocumentRequestScope = { documentId: state.documentId, documentRevision: state.documentRevision };
    // While a release callback executes (in any Store of the page) a command takes no custody and allocates nothing; asked first, so
    // that the refusal is not reported as a stalled retirement.
    if (isReleasingBackings?.()) return false;
    // PEWORK-2046: the canvas shows the draft, so a copy would keep pixels that Cancel discards. Asked before anything is
    // retried, claimed or allocated, and the draft and the previous entry are left as they are.
    if (hasPendingGalleryDraft(state)) {
      reportAppendRefusal(GALLERY_DRAFT_COPY_REFUSAL, commandStatusScope(state));
      return false;
    }
    if (refusedWhileRetirementOwed(STALLED_COPY_REFUSAL, commandStatusScope(state))) return false;
    const owner = pageView().holdHeavy('selection Copy');
    if (!owner) return false;
    let owned: OwnedSelectionSnapshot | null = null;
    let transferred = false;
    try {
      if (!isSelectionCurrent(target, scope)) return false;
      if (refuseWhileDocumentGestureOpen()) return false;
      const attempt = beginOwnedSelectionCopy(target, owner, 'keeps-the-snapshot');
      if (!attempt) return false;
      try {
        owned = attempt.create();
      } catch (error) {
        if (error instanceof BackingAdmissionRefusedError) {
          answerCopy({ code: 'over-memory-budget', message: 'Not copied: ' + error.refusal.message });
          return false;
        }
        if (error instanceof BackingAliasRefusedError) {
          answerCopy({ code: 'over-memory-budget', message: `Not copied: ${error.message}` });
          return false;
        }
        if (error instanceof OwnedRasterScratchRetirementError) {
          console.error('Unpublished selection copy retirement remains unsettled', error);
          return false;
        }
        throw error;
      }
      if (!owned) return false;
      const { snapshot, scratch } = owned;
      if (!attempt.isSourceCurrent() || !isSelectionCurrent(target, scope)) return false;
      const clipboard: SelectionClipboard = {
        bitmap: snapshot.bitmap,
        copiedAt: Date.now(),
        name: SELECTION_LAYER_NAME,
        pos: canvasToDocumentPos(snapshot.pos, documentFrame),
        sourceSelectionId: target.id,
        sourceTool: target.sourceTool,
      };
      const transfer = scratch.prepareTransfer();
      let dispatchError: unknown;
      try {
        dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: clipboard });
      } catch (error) {
        dispatchError = error;
      }
      const accepted = getCurrentState().selectionClipboard?.bitmap === snapshot.bitmap;
      if (!accepted) {
        if (dispatchError !== undefined) console.error('Clipboard copy was refused by the Store', dispatchError);
        return false;
      }

      // Exact Store acceptance is irreversible. The prepared handoff has no mutable authority check after observers run.
      transferred = true;
      const lease = transfer();
      if (lease) selectionClipboardCharge.hold(snapshot.bitmap, lease);
      if (dispatchError !== undefined) console.error('Clipboard was accepted before an observer failed', dispatchError);
      if (isSelectionCurrent(target, scope)) {
        try {
          dispatch({ type: 'MARK_SELECTION_COPIED', payload: { id: target.id } });
        } catch (error) {
          console.error('Clipboard was accepted but the selection mark failed', error);
        }
      }

      return true;
    } finally {
      if (owned && !transferred) {
        try {
          owned.scratch.release();
        } catch (error) {
          console.error('Unpublished selection copy retirement remains unsettled', error);
        }
      }
      owner();
    }
  }

  async function pasteSelectionClipboardForScope(
    scope: DocumentRequestScope,
    operationOwner: HeavyRelease
  ): Promise<boolean> {
    // PEWORK-581: the clipboard survives into the workspace shell, where nothing can take the paste.
    if (isWorkspaceShell() || !isDocumentRequestCurrent(scope)) return false;
    const currentState = getCurrentState();
    const currentClipboard = currentState.selectionClipboard;
    if (!currentClipboard) return false;
    // The paste's own surface. The append keeps an immutable copy of it, never the surface itself.
    let copy: ReturnType<typeof createOwnedRasterScratch> | undefined;
    // PEWORK-1538: this frame keeps the entry reachable until the paste ends, so its raster stays counted until then.
    let giveBackSource: (() => void) | undefined;
    let accepted = false;
    try {
      const width = currentClipboard.pos.width || currentClipboard.bitmap.width;
      const height = currentClipboard.pos.height || currentClipboard.bitmap.height;
      assertWithinDocumentPixelBudget({ width, height }, 'Clipboard image');
      // PEWORK-1484: a full ledger has to refuse before the surface is allocated. Nothing from here to the append's own
      // admission awaits, so what is answered now is what that admission gets.
      const refusal = probeAppendCopy(currentClipboard.bitmap);
      if (refusal) {
        reportAppendRefusal(refusal, commandStatusScope(currentState));
        return false;
      }
      const ledger = getWorkspaceLedger();
      if (ledger) {
        const pinned = selectionClipboardCharge.borrow(ledger, currentClipboard.bitmap);
        // A reader that could not be pinned would copy a raster the ledger may stop counting under it: refused before the clone.
        if (!pinned) {
          reportAppendRefusal(CLIPBOARD_PIN_REFUSAL, commandStatusScope(currentState));
          return false;
        }
        giveBackSource = pinned;
      }
      const source = currentClipboard.bitmap;
      copy = createOwnedRasterScratch(operationOwner, source.width, source.height, [source], (canvas) => {
        if (cloneBitmapToCanvas(source, canvas) !== canvas)
          throw new Error('Clipboard clone returned a foreign canvas');
      });
      const created = await createLayerFromBitmapRef.current(
        {
          bitmap: copy.canvas,
          name: getNextLayerName(Object.values(currentState.layers ?? {})),
          pos: centredPastePos(currentState, width, height),
        },
        false,
        undefined,
        (latest) => centredPastePos(latest, width, height),
        undefined,
        undefined,
        () => {
          accepted = true;
        },
        undefined,
        undefined,
        operationOwner
      );
      if (!created) return false;
    } catch (error) {
      console.error('Unable to paste selection clipboard', error);
      // A step after acceptance failed: the layer is in the document, so the command happened.
      if (!accepted) return false;
    } finally {
      // The accepted edit is not rolled back by retirement failure. The exact clone
      // retains its physical/byte custody and bars the next producer until actual settlement.
      try {
        copy?.release();
      } catch (error) {
        console.error('Clipboard clone retirement remains unsettled', error);
      } finally {
        giveBackSource?.();
      }
    }

    return true;
  }

  async function pasteSelectionClipboard(): Promise<boolean> {
    const scope = captureDocumentRequestScope();
    if (isWorkspaceShell() || !isDocumentRequestCurrent(scope)) return false;
    // Asked first, as in Copy.
    if (isReleasingBackings?.()) return false;
    if (refusedWhileRetirementOwed(STALLED_RETIREMENT_REFUSAL, commandStatusScope(getCurrentState()))) return false;
    const owner = pageView().holdHeavy('selection clipboard Paste');
    if (!owner) {
      reportAppendRefusal(STALLED_RETIREMENT_REFUSAL, commandStatusScope(getCurrentState()));
      return false;
    }
    try {
      return await pasteSelectionClipboardForScope(scope, owner);
    } finally {
      owner();
    }
  }

  async function pasteSystemClipboardImage(scope = captureDocumentRequestScope()): Promise<boolean> {
    // PEWORK-581: the workspace shell takes no paste, so the clipboard is not read or decoded.
    if (isWorkspaceShell() || !isDocumentRequestCurrent(scope)) return false;
    // Reading and decoding come before the layer is made, and the photo has to stay for them too.
    // While a release callback executes (in any Store of the page) a command takes no custody and allocates nothing.
    if (isReleasingBackings?.()) return false;
    const releasePhysical = pageView().holdHeavy('clipboard Paste');
    if (!releasePhysical) {
      reportAppendRefusal(STALLED_RETIREMENT_REFUSAL, commandStatusScope(getCurrentState()));
      return false;
    }
    const endWork = beginLayerWork(scope.documentId);
    try {
      return await pasteSystemClipboardImageForScope(scope, releasePhysical);
    } finally {
      try {
        endWork();
      } finally {
        releasePhysical();
      }
    }
  }

  async function pasteSystemClipboardImageForScope(
    scope: DocumentRequestScope,
    operationOwner: HeavyRelease
  ): Promise<boolean> {
    // Capture the policy before the permission prompt. Even a replacement using the same ledger is a new request.
    const policy = getExportMemoryPolicy();
    const gated = getWorkspaceLedger() !== null;
    const isWanted = () => getExportMemoryPolicy() === policy && !isWorkspaceShell() && isDocumentRequestCurrent(scope);
    let refusal: RasterCommandRefusal | undefined;
    let charge: PasteCharge | undefined;
    let privateRelease: (() => void) | undefined;

    // Memory an earlier rejected clipboard bitmap still holds is not credited, and no other producer starts beside it: this is
    // asked before the permission prompt and before anything is fetched. The cleanup is retried on its own exact object.
    if (gated && !drainStalledRetirements()) {
      if (isWanted()) reportAppendRefusal(STALLED_RETIREMENT_REFUSAL, commandStatusScope(getCurrentState()));
      return false;
    }

    // Only a static PNG has a qualified admission. Skip other representations before asking for their bytes.
    // Report the reason only if no eligible representation succeeded and the request still owns the destination.
    function acceptsQualifiedImage(mimeType: string) {
      const type = mimeEssence(mimeType);
      if (!type.startsWith('image/')) return false;
      if (type !== 'image/png') {
        refusal ??= {
          code: 'unsupported-clipboard-format',
          message: 'Paste requires a still PNG image with the current memory settings.',
        };
        return false;
      }
      refusal = { code: 'invalid-clipboard-image', message: 'Could not read a still PNG image from the clipboard.' };
      return true;
    }

    /** A rejected bitmap could not be closed: this paste stops here, with no other encoding or item fetched. */
    function stalledRetirement() {
      refusal = STALLED_RETIREMENT_REFUSAL;
      return new ClipboardImageTurnedAway(STALLED_RETIREMENT_REFUSAL.message);
    }

    /** Whether memory is owed. Debt can arrive at any await, and what it then refuses words it as something else. */
    const memoryOwed = () => stalledRetirements.length > 0 || pageView().hasUnsettledMemory();

    /**
     * Asked before each step that charges the ledger or starts native work, not only once at the start: a rejected bitmap that
     * could not be closed may stall another paste at any await this one sits in, and nothing may start beside it from then on.
     * The refusal reports the stall, not the request that was cut short by it.
     */
    function mayStart() {
      if (!isWanted() || (charge && !charge.current())) return false;
      if (stalledRetirements.length === 0 && !pageView().retryUnsettledMemory()) return true;
      refusal = STALLED_RETIREMENT_REFUSAL;
      return false;
    }

    async function decodeImage(blob: Blob, mimeType: string): Promise<ImageBitmap> {
      let size: Size | undefined;
      // The unqualified mode can use other preflighted representations; it
      // still takes an exclusive unmeasured child receipt BEFORE native work.
      if (gated) {
        if (stalledRetirements.length > 0) throw stalledRetirement();
        const header = new Uint8Array(await blob.slice(0, PNG_HEADER_BYTES).arrayBuffer());
        if (!isWanted()) throw new ClipboardImageTurnedAway('The clipboard request is no longer current');
        if (stalledRetirements.length > 0) throw stalledRetirement();
        const measured = admitPngHeader(header);
        if (!measured.ok) throw new Error('Clipboard PNG header cannot be measured');
        size = measured;
      }
      const admitted = admitAppendCopy(size, operationOwner);
      if (!admitted.ok) {
        if (memoryOwed()) throw stalledRetirement();
        refusal = admitted.refusal;
        throw new ClipboardImageTurnedAway(admitted.refusal.message);
      }
      const admission = admitted.charge;
      charge = admission;
      privateRelease = undefined;

      try {
        admission.start();
        const bitmap = await decodePreflightedClipboardImage(blob, mimeType, mayStart, size);
        // Bind before checking late freshness: a genuine late result belongs to this receipt for retirement.
        privateRelease = admission.keep(bitmap);
        if (!privateRelease) throw new ClipboardImageTurnedAway('Clipboard custody was refused');
        return bitmap;
      } catch (error) {
        // Read before this paste lets go of its own copy, which must not decide why the paste ended.
        const owed = memoryOwed();
        if (!retireRejectedBitmap(privateRelease, admission)) throw stalledRetirement();
        charge = undefined;
        privateRelease = undefined;
        if (owed && isWanted()) throw stalledRetirement();
        throw error;
      }
    }

    try {
      const image = await readImageFromClipboard({
        acceptsType: gated ? acceptsQualifiedImage : undefined,
        isWanted,
        decodeImage,
      });
      if (!image) {
        if (refusal && isWanted()) reportAppendRefusal(refusal, commandStatusScope(getCurrentState()));
        return false;
      }

      // Set once the published document owns the bitmap; from then on it is not this paste's to close.
      let accepted = false;
      try {
        if (!isWanted()) return false;
        const { bitmap } = image;
        assertWithinDocumentPixelBudget({ width: bitmap.width, height: bitmap.height }, 'Clipboard image');
        const created = await createLayerFromBitmapRef.current(
          {
            bitmap,
            name: getNextLayerName(Object.values(getCurrentState().layers ?? {})),
            pos: centredPastePos(getCurrentState(), bitmap.width, bitmap.height),
          },
          false,
          isWanted,
          (latest) => centredPastePos(latest, bitmap.width, bitmap.height),
          undefined,
          undefined,
          () => {
            accepted = true;
            // The charge goes with the raster: its owner's release closes it and only then gives the bytes back.
            const release = privateRelease;
            if (release) adoptLayerBitmaps([bitmap], { documentId: scope.documentId, release });
            charge?.transfer();
          },
          undefined,
          undefined,
          operationOwner,
          charge
        );
        if (created) accepted = true;
        return accepted;
      } catch (error) {
        console.error('Unable to paste system clipboard image', error);
        return accepted;
      } finally {
        if (!accepted && !retireRejectedBitmap(privateRelease, charge) && isWanted()) {
          reportAppendRefusal(STALLED_RETIREMENT_REFUSAL, commandStatusScope(getCurrentState()));
        }
      }
    } finally {
      // A no-op once the charge moved to the published bitmap; otherwise that bitmap is closed by now or never existed.
      try {
        charge?.abandon();
      } catch (error) {
        console.error('Clipboard retirement remains unsettled', error);
      }
    }
  }

  async function layerViaCopy(scope = captureDocumentRequestScope()): Promise<boolean> {
    if (!isDocumentRequestCurrent(scope)) return false;
    // Asked first, as in Copy.
    if (isReleasingBackings?.()) return false;
    if (refusedWhileRetirementOwed(STALLED_LAYER_REFUSAL, commandStatusScope(getCurrentState()))) return false;
    const owner = pageView().holdHeavy('layer via copy');
    if (!owner) {
      reportAppendRefusal(STALLED_LAYER_REFUSAL, commandStatusScope(getCurrentState()));
      return false;
    }
    try {
      return await layerViaCopyOwned(scope, owner);
    } finally {
      owner();
    }
  }

  async function layerViaCopyOwned(scope: DocumentRequestScope, owner: HeavyRelease): Promise<boolean> {
    if (!isDocumentRequestCurrent(scope)) return false;
    const currentState = getCurrentState();
    const selection = getActiveSelection(currentState.selections ?? [], currentState.activeSelectionId);
    if (!selection || !canCopyFrom(canvasRef.current)) return false;
    if (isReleasingBackings?.() || refuseWhileDocumentGestureOpen()) return false;

    // Reserve the complete copy peak before the irreversible draft discard. The destination and nested mask canvases
    // are then exact receipts under this same owner; the append takes a same-owner read borrow of the destination.
    const attempt = beginOwnedSelectionCopy(selection, owner, 'appends-a-layer');
    if (!attempt) return false;

    // The copy is taken from the composited canvas, so a Filter Gallery draft still on it would be
    // copied into the new layer and recorded with it. Discard the draft first, which also redraws
    // its layer's own pixels; only the gallery's Apply commits a draft (PEWORK-261).
    try {
      discardFilterGalleryDraftsBeforeLayerCommand();
    } catch (error) {
      attempt.abandon();
      console.error('Unable to prepare Layer via Copy', error);
      return false;
    }
    if (!attempt.isSourceCurrent() || !isSelectionCurrent(selection, scope, true)) {
      attempt.abandon();
      return false;
    }
    let owned: OwnedSelectionSnapshot | null;
    try {
      owned = attempt.create();
    } catch (error) {
      if (error instanceof BackingAdmissionRefusedError) {
        reportAppendRefusal(
          { code: 'over-memory-budget', message: `Layer not added: ${error.refusal.message}` },
          commandStatusScope(getCurrentState())
        );
        return false;
      }
      if (error instanceof BackingAliasRefusedError) {
        reportAppendRefusal(
          { code: 'over-memory-budget', message: `Layer not added: ${error.message}` },
          commandStatusScope(getCurrentState())
        );
        return false;
      }
      if (error instanceof OwnedRasterScratchRetirementError) {
        console.error('Unpublished selection copy retirement remains unsettled', error);
        return false;
      }
      throw error;
    }
    if (!owned) return false;
    const { snapshot, scratch } = owned;
    if (!attempt.isSourceCurrent() || !isSelectionCurrent(selection, scope, true)) {
      try {
        scratch.release();
      } catch (error) {
        console.error('Unpublished selection copy retirement remains unsettled', error);
      }
      return false;
    }

    // The snapshot is this command's own surface: the append keeps an immutable copy of it, never the surface itself.
    let accepted = false;
    try {
      const created = await createLayerFromBitmap(
        {
          bitmap: snapshot.bitmap,
          name: getNextLayerName(Object.values(layers)),
          pos: canvasToDocumentPos(snapshot.pos, documentFrame),
        },
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        () => {
          accepted = true;
        },
        undefined,
        undefined,
        owner
      );
      if (!created) return false;
    } catch (error) {
      console.error('Unable to create a layer from the active selection', error);
      if (!accepted) return false;
    } finally {
      try {
        scratch.release();
      } catch (error) {
        // The append's acceptance is independent from whether its private source canvas can be retired immediately.
        console.error('Layer via Copy source retirement remains unsettled', error);
      }
    }

    return true;
  }

  return {
    activeSelection,
    copyActiveSelection: copySelection,
    hasActiveSelection: !!activeSelection,
    hasSelectionClipboard: !!selectionClipboard,
    layerViaCopy,
    pasteSelectionClipboard,
    pasteSystemClipboardImage,
    selectionClipboard,
  };
};
