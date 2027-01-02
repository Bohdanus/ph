/**
 * Document-scoped "a pointer gesture that writes the document is in progress" flag.
 *
 * WHAT IT IS FOR. A gesture that commits on release — a rectangle draw, a layer
 * move, a brush stroke, a shape draw, a color-replacement stroke, a quick-selection
 * stroke, a Patch Tool drag, a polygon's anchor or body drag, a freehand lasso —
 * holds the document in a state its own writer will append to later. A
 * keyboard shortcut that runs in that window mutates the document behind the
 * gesture's back, and the two interleavings that do it silently lose committed
 * work: an undo/redo replaces `selections` from the SAME `history` array, so
 * `history.length` never moves and the pending commit's
 * `entries.slice(0, cursor + 1)` then truncates the redo tail with no other
 * symptom; `mod+c` bumps `metadata.copiedAtVersion` in place with no append at
 * all. So the fix belongs at the INPUT layer, before any dispatch: this module
 * says "a document-committing gesture is open", and `useKeyboardEvents` refuses
 * every document-mutating shortcut while it is.
 *
 * WHY A LEAF MODULE AND NOT A CONTEXT VALUE. Two of the components that own
 * gestures are tested with `useKeyboardEvents.tsx` mocked out wholesale, and a
 * gate carried on a context that the keyboard hook reads would simply vanish in
 * those files — the mock replaces the whole module, so the provider that would
 * have carried the value never renders. A module-level ref that the TOOL AREA
 * imports directly survives that mock, because the tool area imports this file
 * for real. It is a module and not React state for the second reason: claiming a
 * gesture must not re-render anything. Every `pointerdown` on a surface would
 * re-render the whole tree through a context value, which is a per-gesture cost
 * on the input path for a flag nothing renders.
 *
 * WHY A REF AND NOT A QUEUE. A refused shortcut is dropped, not queued, and that
 * is a decision rather than an omission. The pointer channel has no queue to copy
 * from — `usePointerPosition` is a set of pure predicates that drop — and there is
 * no flush point that exists today: flushing would have to run after
 * `useRect.handlePointerUp` finished its own bookkeeping, re-entering `goToTool`
 * or `undo` at exactly the layer the race already lives. Queuing `mod+z` is also
 * semantically wrong: once the drag commits, the correct undo target is the drag's
 * OWN entry, which does not exist until release, so a queued undo would undo the
 * new drag instead of what the user pressed it against.
 *
 * Its one import is the foreground authority (PEWORK-1749), itself a leaf over the page's physical scope: while a decode holds the
 * page the same input layer refuses a stroke, a drag or a mutating shortcut at its entry, so none of them previews as accepted and
 * is then dropped at a commit the Store refuses.
 */
import {
  announceForegroundRefusal,
  foregroundAdmits,
  foregroundPageOperationHeld,
  foregroundTopologyHeld,
} from '../contexts/foreground-authority.ts';

export type DocumentGestureKind =
  | 'polygon-selection'
  | 'freehand-lasso'
  | 'rectangular-selection'
  | 'elliptical-selection'
  | 'single-row-marquee'
  | 'single-column-marquee'
  | 'layer-transform'
  | 'paint-stroke'
  | 'brush-stroke'
  | 'shape-draw'
  | 'eraser-stroke'
  | 'color-replacement'
  | 'quick-selection'
  | 'patch-tool'
  | 'text-box'
  | 'crop-box';

export type DocumentGesture = {
  kind: DocumentGestureKind;
  pointerId: number | null;
};

/**
 * Proof of one successful claim, minted by that claim and never repeated. A kind and a pointer id name
 * the input, not its owner: the same pair is claimed again by the next press of a mouse, and `null` is
 * shared by every synthetic pointer. So only the receipt releases or transfers a claim that has one.
 */
export type DocumentGestureReceipt = symbol;

/** Where a claim writes its receipt, typically the claimer's own ref. A refused claim leaves it as it was. */
export type DocumentGestureReceiptSlot = { current: DocumentGestureReceipt | null };

/**
 * Proof that the open claim now belongs to a pending operation (PH-03, `edit-admission.ts`), not to
 * a pointer. It is the only key that releases such a claim: `releaseDocumentGesture` ignores it,
 * so a stale surface, an old provider or a late duplicate cannot free a claim they do not own.
 */
export type DocumentOperationTicket = symbol;

/** What a pending operation lends the claim: the way to cancel it. */
export type DocumentOperationHold = Readonly<{
  /** Cancel the operation. It must settle, and settling must release its ticket. */
  abort: () => void;
}>;

type OpenGesture = DocumentGesture & {
  receipt: DocumentGestureReceipt | null;
  operation?: { ticket: DocumentOperationTicket; hold: DocumentOperationHold };
};

/**
 * The one open claim, or `null`. A single slot rather than a set because the
 * document has one owner at a time, and that is enforced PER SURFACE rather than
 * here: every tool area routes its press through
 * `usePointerPosition.isPointerDownValid` — directly (`DrawToolArea`,
 * `ShapeToolArea`, `EraserToolArea`) or through `usePaintStroke` / `useRect`
 * (`MoveToolArea`, `RectangularSelectionToolArea`, `CropToolArea`,
 * `TextToolArea`) — which refuses a non-primary button and a second pointer,
 * and `PolygonClickToolArea`, which never asks the hook, refuses a second press
 * itself while one of its own gestures is running. Two concurrent
 * document-committing gestures cannot exist, and a set would only hide a
 * double-claim behind a success return nobody checks.
 */
let openGesture: OpenGesture | null = null;
const documentGestureListeners = new Set<() => void>();
let notificationQueued = false;

function notifyDocumentGestureListeners(): void {
  if (notificationQueued) return;
  notificationQueued = true;
  queueMicrotask(() => {
    notificationQueued = false;
    // A failed UI observer must not strand a later release waiter. Preserve the first
    // asynchronous error, but report it only after every listener had its notification.
    let failure: { error: unknown } | undefined;
    for (const listener of documentGestureListeners) {
      try {
        listener();
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  });
}

/** Subscribe to gesture ownership changes for UI that must refresh after a no-op pointer release. */
export function subscribeDocumentGesture(listener: () => void): () => void {
  documentGestureListeners.add(listener);
  return () => documentGestureListeners.delete(listener);
}

/** Resolves once no claim is open: at once when none is, otherwise after the release. */
export function documentGestureEnd(): Promise<void> {
  if (openGesture === null) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribeDocumentGesture(() => {
      if (openGesture !== null) return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * Claim the document for a gesture. First claim wins.
 *
 * Returns `false` when a gesture is already open, which is what makes this a
 * gate rather than a counter: a caller that loses the race owns nothing and gets
 * no receipt, so `releaseDocumentGesture` ignores whatever it later calls.
 *
 * `slot` receives the receipt of this claim. Every surface passes one; a claim
 * without one is released by kind and pointer alone, which only a test that
 * stands in for another surface should want.
 */
export function claimDocumentGesture(
  kind: DocumentGestureKind,
  pointerId: number | null,
  slot?: DocumentGestureReceiptSlot
): boolean {
  if (openGesture !== null) return false;
  // A foreground decode holds the page: no stroke or drag starts, so nothing previews as accepted and is then thrown away at the
  // commit the Store would refuse (PEWORK-1749). The refusal is said, and it is not a race lost: nothing is open.
  // Nor while a topology command already admitted holds the page: a stroke claimed then would defeat it (PEMSG-8104). The command's
  // own commit is not an input route and is not asked here.
  // Nor while a semantic command (a History command, waiting for an earlier holder or not) holds the page: a stroke claimed then would
  // commit into a document the command is about to replay over, and the Store refuses that commit (PEWORK-1672, PEMSG-11245 review).
  if (!foregroundAdmits() || foregroundTopologyHeld() || foregroundPageOperationHeld()) {
    announceForegroundRefusal();
    return false;
  }

  const receipt = slot ? Symbol(`document-gesture:${kind}`) : null;
  if (slot) slot.current = receipt;
  openGesture = { kind, pointerId, receipt };
  notifyDocumentGestureListeners();

  return true;
}

/**
 * Release the claim for this gesture, and only this one.
 *
 * A release that names a different kind or pointer than the open claim, or does
 * not carry its receipt, is ignored rather than honoured, so a surface tearing
 * down an abandoned gesture cannot unblock the keyboard under the gesture that is
 * actually running, even one with the same kind and pointer. Release without an
 * open claim is a no-op, so every abort route can call it unconditionally.
 */
export function releaseDocumentGesture(
  kind: DocumentGestureKind,
  pointerId: number | null,
  receipt: DocumentGestureReceipt | null = null
): void {
  if (openGesture === null) return;
  // A claim a pending operation holds is released by its ticket and nothing else, even by a
  // release whose kind and pointer match (a synthetic pointer id is `null` for everyone).
  if (openGesture.operation) return;
  if (openGesture.kind !== kind || openGesture.pointerId !== pointerId || openGesture.receipt !== receipt) return;

  openGesture = null;
  notifyDocumentGestureListeners();
}

/**
 * Hand the open claim from the pointer to a pending operation, in one step.
 *
 * The claim is never released and re-taken, so no keystroke or second gesture can slip in between
 * pointer-up and the operation's own end: the document stays held. Returns the ticket that
 * releases it, or `null` when the open claim is not this kind, pointer and receipt, or already belongs
 * to an operation (the caller then owns nothing and must cancel its operation). The ticket replaces
 * the receipt: after this the gesture that claimed holds nothing.
 *
 * While an operation holds the claim, `isDocumentGestureOpen` stays true, so every refusal that
 * guards a gesture guards the operation too. An undo, redo, keyboard shortcut, tool switch or layer
 * selection that arrives meanwhile is refused and said (`refuseWhileOperationHeld`): it neither waits for
 * the operation, nor queues, nor aborts it. The operation is the edit the user already asked for, and it
 * ends by settling or by `cancelDocumentOperation`, which only a deliberate cancel reaches (PEWORK-1633).
 */
export function transferDocumentGestureToOperation(
  kind: DocumentGestureKind,
  pointerId: number | null,
  hold: DocumentOperationHold,
  receipt: DocumentGestureReceipt | null = null
): DocumentOperationTicket | null {
  if (openGesture === null || openGesture.operation) return null;
  if (openGesture.kind !== kind || openGesture.pointerId !== pointerId || openGesture.receipt !== receipt) return null;

  const ticket: DocumentOperationTicket = Symbol(`document-operation:${kind}`);
  openGesture = { kind, pointerId, receipt: null, operation: { ticket, hold } };
  notifyDocumentGestureListeners();

  return ticket;
}

/**
 * Release the claim a pending operation holds. A ticket that is not the open claim's is ignored,
 * so an operation that already settled, or one from a replaced provider, cannot free the claim of
 * a newer one. Call it from the operation's `onSettled`, and again just before its append, which
 * the history writers refuse while a gesture is open.
 */
export function releaseDocumentOperation(ticket: DocumentOperationTicket): void {
  if (openGesture?.operation?.ticket !== ticket) return;

  openGesture = null;
  notifyDocumentGestureListeners();
}

/**
 * Cancel the pending operation that holds the claim, if one does. Returns whether there was one. This is the deliberate cancel
 * (the Escape key, a teardown): an unrelated command that arrives while the operation runs is refused instead of cancelling it.
 *
 * The claim is released whether or not the operation's own cleanup does it: a pending edit that
 * mishandled its settlement must not leave the keyboard dead for the rest of the session.
 */
export function cancelDocumentOperation(): boolean {
  const held = openGesture?.operation;
  if (!held) return false;

  try {
    held.hold.abort();
  } finally {
    releaseDocumentOperation(held.ticket);
  }
  return true;
}

/** Names the pending operation holding the claim, so a control offered for it cannot act on its successor. */
export function heldDocumentOperation(): DocumentOperationTicket | null {
  return openGesture?.operation?.ticket ?? null;
}

/** `cancelDocumentOperation`, only while the operation holding the claim is still `ticket`. */
export function cancelHeldDocumentOperation(ticket: DocumentOperationTicket): boolean {
  return openGesture?.operation?.ticket === ticket && cancelDocumentOperation();
}

/**
 * The question every input path that mutates the document asks: is a gesture open, so this action
 * must be refused? Answers yes while any claim is open. When the claim belongs to a pending operation
 * the refusal is said and the operation is left running: an edit the user already asked for is not
 * thrown away by a command that does not name it, and a fresh invocation after it settles is the way
 * to run the command (PEWORK-1633). The action itself is dropped, never queued or replayed.
 */
export function refuseWhileDocumentGestureOpen(): boolean {
  if (openGesture === null) {
    // A foreground decode refuses the command too, with nothing to cancel: the operation it would cancel is not what was pressed
    // against, and the command would be refused by the Store anyway (PEWORK-1749).
    // Nor does a topology command already admitted, in any Store of the page, take an independent command beside it (PEMSG-8127).
    // Nor a semantic command that holds the page, waiting or not: History owns it until it ends, and the Store refuses everything
    // that is not its own, so the command is refused here and said, before anything is committed or discarded for it (PEWORK-1672).
    if (foregroundAdmits() && !foregroundTopologyHeld() && !foregroundPageOperationHeld()) return false;
    announceForegroundRefusal();
    return true;
  }
  refuseWhileOperationHeld();
  return true;
}

const heldOperationRefusalListeners = new Set<() => void>();

/**
 * Hear that a command was refused because a pending operation holds the document, so the surface that shows notices can say why
 * nothing happened. It decides nothing: the refusal has been made by the time it is told.
 */
export function subscribeHeldOperationRefusal(listener: () => void): () => void {
  heldOperationRefusalListeners.add(listener);
  return () => heldOperationRefusalListeners.delete(listener);
}

/**
 * Whether a pending operation holds the claim, so that a command which is not that operation's own must be refused; says so when it
 * does. A pointer gesture (nothing transferred yet) is not an operation and is not said here: its own surface already owns it.
 * Never cancels, never queues, and changes no state: it is the one question the command routes ask (history, shortcut, tool switch,
 * layer selection).
 */
export function refuseWhileOperationHeld(): boolean {
  if (openGesture?.operation === undefined) return false;
  for (const tell of [...heldOperationRefusalListeners]) {
    try {
      tell();
    } catch (error) {
      try {
        console.error('A refused command could not be said', error);
      } catch {
        // The sink failed; the refusal stands.
      }
    }
  }
  return true;
}

/** Whether the open claim belongs to a pending operation rather than to a pointer. */
export function isDocumentOperationHeld(): boolean {
  return openGesture?.operation !== undefined;
}

/** Whether a document-committing gesture is open. This is the keyboard gate's whole question. */
export function isDocumentGestureOpen(): boolean {
  return openGesture !== null;
}

/** Whether the open claim is still the one that minted `receipt`. */
export function holdsDocumentGesture(receipt: DocumentGestureReceipt | null): boolean {
  return receipt !== null && openGesture?.receipt === receipt;
}

/**
 * Whether a claim other than the one that minted `receipt` is open. While one is, a gesture that lost its claim takes back only
 * what is still the very object it put in a shared slot: a layer id or a draft's source tool would name the successor's too.
 */
export function isDocumentGestureHeldByAnother(receipt: DocumentGestureReceipt | null): boolean {
  return openGesture !== null && !holdsDocumentGesture(receipt);
}

/** The open claim, for a caller that needs to name it. Never a stored reference to a live object. */
export function readDocumentGesture(): DocumentGesture | null {
  return openGesture === null ? null : { kind: openGesture.kind, pointerId: openGesture.pointerId };
}

/**
 * Drop every claim.
 *
 * The module-level slot outlives any one mount, so without this a gesture whose
 * release route was missed — an unmount between claim and commit, a test that
 * leaked a claim into the next case — would gate every later keystroke in the
 * session. `KeyboardEventsProvider` calls it on mount and on cleanup, which is
 * what bounds a leak to the mount that leaked it: a new provider starts with no
 * claim, and the one that goes away takes its claim with it.
 */
export function resetDocumentGestures(): void {
  if (openGesture === null) return;
  const held = openGesture.operation;
  openGesture = null;
  notifyDocumentGestureListeners();
  // The claim is already gone, so an operation that was holding it must not go on to publish.
  // Best effort: a reset happens at teardown, and a failing rollback must not stop it.
  try {
    held?.hold.abort();
  } catch {
    // Nothing to do: the claim is released and the operation's own session will dispose it.
  }
}
