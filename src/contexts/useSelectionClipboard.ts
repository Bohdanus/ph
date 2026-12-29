import { pageView } from './open-physical-scope.ts';
import { useLayoutEffect, useRef } from 'react';
import type { Pos, Selection, SelectionClipboard, Size } from './general-types.ts';
import { paintedDocument } from './painted-document.ts';
import { useStore } from './StoreContext.tsx';
import { refuseWhileDocumentGestureOpen } from '../hooks/document-gesture.ts';
import { useLayers } from './useLayer.ts';
import {
  cloneBitmapToCanvas,
  copySelectionToCanvas,
  getActiveSelection,
  selectionCopySize,
  type ClipboardCanvas,
  type StrandedCanvasSink,
} from '../util/selection.ts';
import { admitAppendCopy, probeAppendCopy, type AppendCharge } from './append-admission.ts';
import { getExportMemoryPolicy } from './export-memory-gate.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { probeSelectionCopy, reserveSelectionCopy } from './selection-copy-admission.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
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
import { discardFilterGalleryDraftsBeforeLayerCommand } from '../hooks/filter-gallery-draft.ts';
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

/** What Layer via Copy says when memory from an earlier snapshot it could not publish is still held. */
const STALLED_LAYER_REFUSAL: RasterCommandRefusal = {
  code: 'over-memory-budget',
  message:
    'Layer not added: memory held by an earlier clipboard image could not be released. Reload the page to continue.',
};

/** What a paste says when memory from an earlier rejected bitmap is still held: it cannot start another producer beside it. */
const STALLED_RETIREMENT_REFUSAL: RasterCommandRefusal = {
  code: 'over-memory-budget',
  message:
    'Paste unavailable: memory held by an earlier clipboard image could not be released. Reload the page to continue.',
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
 * Ends a snapshot the copy made and did not publish (the ledger refused to keep it, or kept nothing and threw): its backing is
 * reset and only a reset that is confirmed gives the reservation back. A reset that is not confirmed leaves the reservation where
 * it is (nothing is credited for backing that may still be held) and keeps the exact cleanup, which is retried before the next
 * copy, paste or Layer via Copy, each refused until it is confirmed (PEWORK-1664, PEMSG-7607, PEMSG-7630).
 */
function settleUnpublishedSnapshot(
  canvases: readonly { width: number; height: number }[],
  pending: { fail: () => void } | undefined
): void {
  const confirmedReset = () => {
    for (const canvas of canvases) releaseCanvas(canvas);
    return canvases.every((canvas) => canvas.width === 0 && canvas.height === 0);
  };
  if (confirmedReset()) {
    pending?.fail();
    return;
  }
  console.error('An unpublished clipboard snapshot could not be reset');
  // Without a reservation nothing is counted for it, so there is nothing to keep counted and nothing to refuse for.
  if (!pending) return;
  stalledRetirements.push(() => {
    if (!confirmedReset()) throw new Error('The clipboard snapshot is still not reset');
    pending.fail();
  });
}

/**
 * With a ledger, a command that is about to allocate retries the cleanups that stalled first and is refused, saying so, while one
 * is still owed: nothing is allocated beside memory that may still be held (PEMSG-7607, PEMSG-7630). True when it was refused.
 */
function refusedWhileRetirementOwed(
  refusal: RasterCommandRefusal,
  scope: ReturnType<typeof commandStatusScope>
): boolean {
  if (!getWorkspaceLedger() || drainStalledRetirements()) return false;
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

/** A paste's charge that can be told to stay where it is: the one thing its `abandon` must never do for an uncertain bitmap. */
type PasteCharge = AppendCharge & { retain: () => () => void };

function pasteCharge(charge: AppendCharge): PasteCharge {
  let retained = false;
  return {
    abandon: () => {
      if (!retained) charge.abandon();
    },
    keep: (copy) => charge.keep(copy),
    /** Stops `abandon` from crediting; the returned function is the one real credit, for when the cleanup is confirmed. */
    retain: () => {
      retained = true;
      return () => charge.abandon();
    },
  };
}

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
    const paint = paintedDocument(canvas);
    return paint === null || paint.documentId === renderedDocumentId;
  }

  function copySelectionSnapshot(selection: Selection, stranded?: StrandedCanvasSink) {
    const sourceCanvas = canvasRef.current;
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
    return copySelectionToCanvas(sourceCanvas, inCanvasSpace(selection), imageSize, sourceScale, stranded);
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

  function copySelection(selection: Selection | null | undefined = activeSelection): boolean {
    if (!selection || !canCopyFrom(canvasRef.current)) return false;
    // The toolbar's Copy does not go through the keyboard's gate. Refused here, before anything is allocated: during a
    // decode the Store takes the new clipboard and drops the mark on the selection, leaving half a copy (PEWORK-1538).
    // A topology command that holds the page, an Open that reserves, and a decode all refuse it alike (PEMSG-8121), which is what
    // `refuseWhileDocumentGestureOpen` asks the page for; nothing is allocated, replaced or marked.
    if (refuseWhileDocumentGestureOpen()) return false;
    // With a ledger, memory an earlier unpublished snapshot still holds is not credited and nothing is allocated beside it (PEMSG-7607).
    if (refusedWhileRetirementOwed(STALLED_COPY_REFUSAL, commandStatusScope(getCurrentState()))) return false;
    // PEWORK-1538: reserved beside whatever the clipboard still holds, so a refused copy keeps the clipboard, the
    // selection and History as they were.
    const size = snapshotSize(selection);
    const reservation = size && reserveSelectionCopy(selection, size, 'keeps-the-snapshot');
    if (!answerCopy(reservation?.refusal)) return false;
    // Nothing to copy: taking the snapshot would still decode the selection's mask, with no room asked for it.
    if (!size) return false;
    const pending = reservation?.pending;
    // The snapshot this copy made and has not yet published: what it must reset before it gives the reservation back.
    let unpublished: { width: number; height: number } | null = null;
    // Canvases the copy made inside and could not confirm reset (a failed draw, no 2D context, a mask's scratch): they never reach
    // this function, so what is owed for them is only known through here (PEMSG-7632).
    const stranded: ClipboardCanvas[] = [];

    try {
      const snapshot = copySelectionSnapshot(selection, (canvas) => stranded.push(canvas));
      if (!snapshot) return false;
      unpublished = snapshot.bitmap;
      // A scratch that may still be held shares the reservation the snapshot is about to take over: nothing is published, and
      // the finally below keeps the reservation counted until every one of them is confirmed reset.
      if (stranded.length > 0) {
        reportAppendRefusal(STALLED_COPY_REFUSAL, commandStatusScope(getCurrentState()));
        return false;
      }

      const clipboard: SelectionClipboard = {
        bitmap: snapshot.bitmap,
        copiedAt: Date.now(),
        name: SELECTION_LAYER_NAME,
        pos: canvasToDocumentPos(snapshot.pos, documentFrame),
        sourceSelectionId: selection.id,
        sourceTool: selection.sourceTool,
      };
      if (pending) {
        // In one step the snapshot's share becomes a hold on this very canvas and the scratch's share goes back.
        const held = pending.acquire(snapshot.bitmap);
        if (!held.ok) return false;
        selectionClipboardCharge.hold(snapshot.bitmap, held.lease);
      }
      // From here the clipboard's charge settles the snapshot: it holds it (a store that has closed gives the lease back at once),
      // or there is no ledger and nothing counted.
      unpublished = null;
      dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: clipboard });
      dispatch({ type: 'MARK_SELECTION_COPIED', payload: { id: selection.id } });

      return true;
    } finally {
      const owed = unpublished ? [...stranded, unpublished] : stranded;
      if (owed.length > 0) settleUnpublishedSnapshot(owed, pending?.state === 'pending' ? pending : undefined);
      else if (pending?.state === 'pending') pending.fail();
    }
  }

  async function pasteSelectionClipboardForScope(scope: DocumentRequestScope): Promise<boolean> {
    // PEWORK-581: the clipboard survives into the workspace shell, where nothing can take the paste.
    if (isWorkspaceShell() || !isDocumentRequestCurrent(scope)) return false;
    const currentState = getCurrentState();
    const currentClipboard = currentState.selectionClipboard;
    if (!currentClipboard) return false;
    // As for the system paste: no clone beside memory an earlier snapshot or rejected bitmap may still hold (PEMSG-7630).
    if (refusedWhileRetirementOwed(STALLED_RETIREMENT_REFUSAL, commandStatusScope(currentState))) return false;

    // The paste's own surface. The append keeps an immutable copy of it, never the surface itself.
    let copy: ReturnType<typeof cloneBitmapToCanvas> | undefined;
    // PEWORK-1538: this frame keeps the entry reachable until the paste ends, so its raster stays counted until then.
    let giveBackSource: (() => void) | undefined;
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
      copy = cloneBitmapToCanvas(currentClipboard.bitmap);
      const created = await createLayerFromBitmapRef.current(
        {
          bitmap: copy,
          name: getNextLayerName(Object.values(currentState.layers ?? {})),
          pos: centredPastePos(currentState, width, height),
        },
        false,
        undefined,
        (latest) => centredPastePos(latest, width, height)
      );
      if (!created) return false;
    } catch (error) {
      console.error('Unable to paste selection clipboard', error);
      return false;
    } finally {
      // The paste has ended, and its answer stands whatever the clone does now: each side is reset on its own, and a side
      // that refuses is left to the garbage collector. The hold on the clipboard's raster goes back either way.
      if (copy) releaseCanvas(copy);
      giveBackSource?.();
    }

    return true;
  }

  async function pasteSelectionClipboard(): Promise<boolean> {
    return pasteSelectionClipboardForScope(captureDocumentRequestScope());
  }

  async function pasteSystemClipboardImage(scope = captureDocumentRequestScope()): Promise<boolean> {
    // PEWORK-581: the workspace shell takes no paste, so the clipboard is not read or decoded.
    if (isWorkspaceShell() || !isDocumentRequestCurrent(scope)) return false;
    // Reading and decoding come before the layer is made, and the photo has to stay for them too.
    const releasePhysical = pageView().holdHeavy('clipboard Paste');
    if (!releasePhysical) {
      reportAppendRefusal(STALLED_RETIREMENT_REFUSAL, commandStatusScope(getCurrentState()));
      return false;
    }
    const endWork = beginLayerWork(scope.documentId);
    try {
      return await pasteSystemClipboardImageForScope(scope);
    } finally {
      try {
        endWork();
      } finally {
        releasePhysical();
      }
    }
  }

  async function pasteSystemClipboardImageForScope(scope: DocumentRequestScope): Promise<boolean> {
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

    /**
     * Asked before each step that charges the ledger or starts native work, not only once at the start: a rejected bitmap that
     * could not be closed may stall another paste at any await this one sits in, and nothing may start beside it from then on.
     * The refusal reports the stall, not the request that was cut short by it.
     */
    function mayStart() {
      if (!isWanted()) return false;
      if (stalledRetirements.length === 0 && !pageView().retryUnsettledMemory()) return true;
      refusal = STALLED_RETIREMENT_REFUSAL;
      return false;
    }

    async function decodeImage(blob: Blob, mimeType: string): Promise<ImageBitmap> {
      if (!gated) {
        const bitmap = await decodePreflightedClipboardImage(blob, mimeType, mayStart);
        const admitted = admitAppendCopy({ width: bitmap.width, height: bitmap.height });
        if (!admitted?.ok) throw new ClipboardImageTurnedAway('The clipboard result could not be admitted');
        charge = pasteCharge(admitted.charge);
        privateRelease = charge.keep(bitmap);
        if (!privateRelease) throw new ClipboardImageTurnedAway('Clipboard custody was refused');
        return bitmap;
      }
      // Another paste may have stalled while this one waited for its permission prompt or its bytes: nothing starts beside it.
      if (stalledRetirements.length > 0) throw stalledRetirement();

      const header = new Uint8Array(await blob.slice(0, PNG_HEADER_BYTES).arrayBuffer());
      if (!isWanted()) throw new ClipboardImageTurnedAway('The clipboard request is no longer current');
      // The header was awaited: a stall that began meanwhile stops this paste before it reserves anything.
      if (stalledRetirements.length > 0) throw stalledRetirement();
      const size = admitPngHeader(header);
      if (!size.ok) throw new Error('Clipboard PNG header cannot be measured');
      const admitted = admitAppendCopy(size);
      if (!admitted) throw new ClipboardImageTurnedAway('The clipboard memory policy is no longer active');
      if (!admitted.ok) {
        refusal = admitted.refusal;
        throw new ClipboardImageTurnedAway(admitted.refusal.message);
      }
      const admission = pasteCharge(admitted.charge);

      try {
        // The remaining steps (signature, file preflights, native decode, bitmap copy) ask `mayStart`, so a later stall also stops them.
        const bitmap = await decodePreflightedClipboardImage(blob, mimeType, mayStart, size);
        charge = admission;
        // A shared or malformed result is refused before the Store can publish it.
        privateRelease = admission.keep(bitmap);
        if (!privateRelease) throw new ClipboardImageTurnedAway('Clipboard custody was refused');
        return bitmap;
      } catch (error) {
        if (!retireRejectedBitmap(privateRelease, admission)) throw stalledRetirement();
        // A stall that began while the file was loading comes back as the loader's own "superseded" error, which would only end
        // this encoding: it ends the whole paste, so no other item is fetched, and what is reported is the stall.
        if (!(error instanceof ClipboardImageTurnedAway) && stalledRetirements.length > 0 && isWanted()) {
          throw stalledRetirement();
        }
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
          }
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
    if (!activeSelection || !canCopyFrom(canvasRef.current)) return false;
    if (refuseWhileDocumentGestureOpen()) return false;
    // Before the discard below, which cannot be taken back, and before anything is allocated (PEMSG-7630).
    if (refusedWhileRetirementOwed(STALLED_LAYER_REFUSAL, commandStatusScope(getCurrentState()))) return false;

    // PEWORK-1443, PEWORK-1538: the discard below cannot be taken back, so a full ledger has to refuse before it, for
    // the copy's scratch and for the append. Nothing from here to the append's own admission awaits.
    const size = snapshotSize(activeSelection);
    if (!answerCopy(size && probeSelectionCopy(activeSelection, size, 'appends-a-layer'))) return false;
    if (!size) return false;

    // The copy is taken from the composited canvas, so a Filter Gallery draft still on it would be
    // copied into the new layer and recorded with it. Discard the draft first, which also redraws
    // its layer's own pixels; only the gallery's Apply commits a draft (PEWORK-261).
    discardFilterGalleryDraftsBeforeLayerCommand();
    const snapshot = copySelectionSnapshot(activeSelection);
    if (!snapshot) return false;

    // The snapshot is this command's own surface: the append keeps an immutable copy of it, never the surface itself.
    try {
      const created = await createLayerFromBitmap({
        bitmap: snapshot.bitmap,
        name: getNextLayerName(Object.values(layers)),
        pos: canvasToDocumentPos(snapshot.pos, documentFrame),
      });
      if (!created) return false;
    } catch (error) {
      console.error('Unable to create a layer from the active selection', error);
      return false;
    } finally {
      releaseCanvas(snapshot.bitmap);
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
