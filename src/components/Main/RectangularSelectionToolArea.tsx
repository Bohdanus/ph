import { type PointerEvent, type RefObject, useEffect, useMemo, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useRect } from '../../hooks/useRect.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureHeldByAnother,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
} from '../../hooks/document-gesture.ts';
import {
  clearSelectionDragPreview,
  readSelectionDragPreview,
  type SelectionDragPreview,
} from '../../hooks/selection-drag-preview.ts';
import type { RectXYSorted } from '../../contexts/general-types.ts';
import {
  createCommittedRectangleSelection,
  getActiveRectangularSelection,
  getSelectionRect,
} from '../../util/selection.ts';
import { documentFrameFromSize, documentToCanvasPos } from '../../contexts/document-frame.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import type { RectangularSelectionToolArgs } from '../../tools/rectangularSelection.ts';

type rectangularSelectionToolAreaProps = {
  className?: string;
  overlayCtxRef?: RefObject<CanvasRenderingContext2D | null>;
};

export const RectangularSelectionToolArea = ({ className }: rectangularSelectionToolAreaProps) => {
  const [
    {
      containerRef,
      toolOverlayRef,
      totalSize,
      documentFrame: currentFrame,
      selections,
      activeSelectionId,
      getCurrentState,
    },
    dispatch,
  ] = useStore();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { getToolArgs } = useCurrentTool();
  const args = getToolArgs('rectangular-selection') as RectangularSelectionToolArgs | null;
  const style = args?.style ?? 'normal';
  const fixedRatio = args?.fixedRatio ?? 1;
  const fixedWidth = args?.fixedWidth ?? 100;
  const fixedHeight = args?.fixedHeight ?? 100;
  const isEditingCommittedSelectionRef = useRef(false);
  /**
   * The pointer id this component's own claim was taken with, so the release
   * can prove it owns the claim. `onChangeEnd` receives only the rect, so the id
   * cannot be recovered there; the ref is what lets every release route name the
   * claim it is releasing.
   */
  const claimedPointerIdRef = useRef<number | null>(null);
  const claimReceiptRef = useRef<DocumentGestureReceipt | null>(null);
  const { commitSelection } = useSelectionHistory();

  function getPointerId(event: PointerEvent<HTMLDivElement>): number | null {
    return typeof event.pointerId === 'number' ? event.pointerId : null;
  }

  function ownsDocumentClaim() {
    return holdsDocumentGesture(claimReceiptRef.current);
  }

  /** The draft this press opened: once another gesture holds the document, the only one it may still cancel. */
  const ownDraftRef = useRef<unknown>(undefined);

  function cancelOwnedDraft() {
    const draft = getCurrentState().selectionDraft;
    if (isDocumentGestureHeldByAnother(claimReceiptRef.current) && draft !== ownDraftRef.current) return;
    if (draft.status === 'draft' && draft.sourceTool === 'rectangular-selection') {
      dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
    }
  }

  /**
   * Give up this component's claim, and only this one.
   *
   * `releaseDocumentGesture` ignores a release that names no open claim, a
   * different kind or pointer, or another claim's receipt, so every abort route can call this
   * unconditionally — including the unmount cleanup, which is what bounds a
   * leaked claim to the mount that leaked it.
   */
  function releaseDocumentClaim() {
    releaseDocumentGesture('rectangular-selection', claimedPointerIdRef.current, claimReceiptRef.current);
    claimedPointerIdRef.current = null;
    claimReceiptRef.current = null;
  }

  const activeRectangleSelection = getActiveRectangularSelection(selections, activeSelectionId);
  const activeRectangleRect = useMemo(
    () =>
      activeRectangleSelection
        ? getSelectionRect({
            ...activeRectangleSelection,
            pos: documentToCanvasPos(activeRectangleSelection.pos, documentFrame),
          })
        : null,
    [activeRectangleSelection, documentFrame]
  );

  const { pointerHandlers, pointerState } = useRect({
    imageSize: totalSize,
    initialRect: activeRectangleRect,
    aspectRatio: style === 'fixed-ratio' ? fixedRatio : null,
    fixedSize: style === 'fixed-size' ? { width: fixedWidth, height: fixedHeight } : null,
    containerRef,
    overlayRef: toolOverlayRef,
    // Adobe's marquee modifiers. They are asked for here rather than defaulted on in the hook
    // because `useRect` is shared with crop and the Move tool, and neither of them constrains a
    // drag. Shift squares the marquee, Alt grows it from the press point, and both at once is a
    // square centred on it.
    constrainToSquare: true,
    fromCentre: true,
    moveFreshDragWithSpace: true,
    // The ants are this selection's border (`Main.tsx:63`), so `useRect`'s own stroke is the same
    // rectangle one canvas below it. It is kept for the drag only, and the hook is the only thing
    // that knows when the drag starts and ends, so it is also the only thing that can tell the ants
    // loop to stand down for it — hence one prop rather than two separate wirings that could
    // disagree about the same gesture.
    borderMode: 'while-dragging',
    onChangeEnd: (rect: RectXYSorted) => {
      // FIRST, before anything can return. `onChangeEnd` is the single function
      // whose body covers BOTH exits — the early return below and the commit at
      // the end — so releasing here rather than at the commit statement is what
      // keeps a zero-size drag, whose `createCommittedRectangleSelection` returns
      // null, from leaving the claim set forever and the keyboard dead.
      releaseDocumentClaim();

      const existingSelection = isEditingCommittedSelectionRef.current ? activeRectangleSelection : null;
      const metadata = existingSelection
        ? {
            ...existingSelection.metadata,
            movedAtVersion: (existingSelection.metadata?.movedAtVersion ?? 0) + 1,
          }
        : undefined;
      const localSelection = createCommittedRectangleSelection({
        id: existingSelection?.id ?? uuidv4(),
        rect,
        imageSize: totalSize,
        metadata,
      });

      isEditingCommittedSelectionRef.current = false;

      if (!localSelection) {
        dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
        return;
      }

      const selection = {
        ...localSelection,
        pos: {
          ...localSelection.pos,
          x: localSelection.pos.x + documentFrame.x,
          y: localSelection.pos.y + documentFrame.y,
        },
      };
      // `onChangeEnd` is the gesture's real end: `useRect` calls it from its
      // pointer-up handler, after the RAF-throttled drag has finished
      // (`useRect.ts:392`). No `onChange`/`onRepaint` is wired up, so every
      // intermediate pointer move stayed a canvas overlay draw and dispatched
      // nothing — the store was untouched until this line. That is what makes one
      // call per completed gesture the whole story for a rectangle drag, and the
      // load-bearing reason this cannot be moved up into the move handler.
      const committed = commitSelection(selection, existingSelection ? 'move' : 'create') !== false;
      // Refused, and said by the writer: `false` puts the hook's rectangle back, and the ended drag leaves no draft open.
      if (!committed) dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
      return committed;
    },
    onCancel: () => {
      if (ownsDocumentClaim()) cancelOwnedDraft();
    },
  });

  const ownedPreviewRef = useRef<SelectionDragPreview | null>(null);
  const clearOwnedPreview = () => {
    clearSelectionDragPreview(ownedPreviewRef.current);
    ownedPreviewRef.current = null;
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // `useRect` refuses a non-primary button and a second pointer, but its return value cannot
    // distinguish that refusal from an accepted press that is not a committed-selection drag.
    // Return before claiming the document, changing the selection mode or drafting anything:
    // no release would ever finish a draft begun for a press the hook turned away.
    if (event.button !== 0 || pointerState.isMouseDown.current) return;

    const pointerId = getPointerId(event);

    // The claim, not the draft dispatch: a rectangle is the one gesture whose write lands on
    // release, so the window between this press and the `onChangeEnd` above is exactly the window
    // where a document-mutating shortcut would mutate the document the pending commit then
    // truncates. Claimed before delegating: `useRect` publishes the marquee preview as soon as it accepts the
    // press, so a refused claim must stop the press before it reaches the hook.
    if (!claimDocumentGesture('rectangular-selection', pointerId, claimReceiptRef)) return;
    claimedPointerIdRef.current = pointerId;

    const isEditingCommittedSelection = pointerHandlers.onPointerDown(event);

    // The hook leaves `isMouseDown` clear when it refuses a press (pointer capture can throw), and
    // no `onChangeEnd` will ever come for it, so give back the claim just taken and draft nothing.
    if (!pointerState.isMouseDown.current) {
      releaseDocumentClaim();
      return;
    }
    ownedPreviewRef.current = readSelectionDragPreview();

    isEditingCommittedSelectionRef.current = isEditingCommittedSelection;

    if (!isEditingCommittedSelection) {
      dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'rectangular-selection' } });
      ownDraftRef.current = getCurrentState().selectionDraft;
    }
  };

  /**
   * Capture loss can occur without a pointerup or pointercancel. The pointer-scoped
   * abort restores the rectangle and releases the matching claim, preview, and draft.
   * Normal pointerup has already settled both owners before implicit capture loss.
   * Each of the three is released by its own owner, so a press whose claim was taken from it drops only what is its own.
   */
  const handlePointerAbort = (event: PointerEvent<HTMLDivElement>) => {
    const ownsPress = claimedPointerIdRef.current === event.pointerId && claimReceiptRef.current !== null;

    // useRect owns the pointer-scoped drag state and must see the cancellation it owns. Its handler
    // rejects foreign pointer IDs before touching the rect, frame request, or overlay.
    pointerHandlers.onPointerCancel?.(event);
    if (!ownsPress) return;

    releaseDocumentClaim();
    clearOwnedPreview();
    cancelOwnedDraft();
  };

  /** A move or release of a press whose claim was taken from it is its cancellation: nothing more is drawn or committed. */
  const isRevokedPress = (event: PointerEvent<HTMLDivElement>) =>
    claimReceiptRef.current !== null && claimedPointerIdRef.current === getPointerId(event) && !ownsDocumentClaim();

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (isRevokedPress(event)) handlePointerAbort(event);
    else pointerHandlers.onPointerMove(event);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (isRevokedPress(event)) handlePointerAbort(event);
    else pointerHandlers.onPointerUp(event);
  };

  useEffect(() => {
    return () => {
      // An unmount between claim and commit is an abort like any other. Paired
      // with the provider-level `resetDocumentGestures`, this is what bounds a
      // leaked claim to the mount that leaked it.
      const owned = ownsDocumentClaim();
      if (owned) cancelOwnedDraft();
      releaseDocumentClaim();
      // Same reasoning for the preview entry, and the same bound: the slot is a
      // module-level variable that outlives this mount. `useRect`'s own teardown
      // clears it too, and on this tool the two run in the same commit.
      if (owned) clearOwnedPreview();
    };
  }, []);

  return (
    <div
      className={`${className} cursor-crosshair`}
      {...pointerHandlers}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerAbort}
      onLostPointerCapture={handlePointerAbort}
    ></div>
  );
};
