import {
  type EditAdmission,
  type EditOperation,
  type EditOperationCallbacks,
} from '../engine/history/edit-admission.ts';
import { releaseDocumentOperation, type DocumentOperationTicket } from './document-gesture.ts';
import type { PendingStrokeEdit } from './usePaintStroke.ts';

/**
 * The glue between a pointer gesture and an asynchronous edit (PH-03, PEWORK-84).
 *
 * `beginPendingStrokeEdit` starts an `EditOperation` and builds the `PendingStrokeEdit` that
 * `usePaintStroke` (in `holdClaimOnCommit` mode) takes from `onCommit`. The hook then transfers the
 * document claim to it, and the claim is released exactly when the operation ends, however it ends:
 * committed, aborted, superseded, its session disposed.
 *
 * ```ts
 * onCommit: (points) => {
 *   const pending = beginPendingStrokeEdit(admission, { onAbort: rollBackPreview });
 *   if (!pending) return;
 *   startWorker(points).then((result) => {
 *     if (!pending.operation.prepare()) return;
 *     void pending.operation.commit(() => {
 *       pending.releaseClaim(); // the history writers refuse while a gesture is open
 *       appendHistory(result);
 *     });
 *   });
 *   return pending.edit;
 * }
 * ```
 *
 * `releaseClaim` is for the instant before the append. It is idempotent and a no-op once the claim
 * is released or was never this operation's, so calling it on every path is safe.
 */
export type PendingStrokeHandle = Readonly<{
  operation: EditOperation;
  /** What `onCommit` returns. */
  edit: PendingStrokeEdit;
  /** Release the document claim now. Call it inside `commit`'s `append`, before writing history. */
  releaseClaim: () => void;
}>;

export const beginPendingStrokeEdit = (
  admission: EditAdmission,
  callbacks: EditOperationCallbacks = {}
): PendingStrokeHandle | null => {
  let ticket: DocumentOperationTicket | null = null;
  let settled = false;
  const releaseClaim = () => {
    if (ticket) releaseDocumentOperation(ticket);
  };

  const operation = admission.begin({
    onAbort: callbacks.onAbort,
    onSettled: (outcome) => {
      settled = true;
      releaseClaim();
      callbacks.onSettled?.(outcome);
    },
  });
  if (!operation) return null;

  const edit: PendingStrokeEdit = {
    abort: () => void operation.abort('cancelled'),
    adopt: (adopted) => {
      ticket = adopted;
      // The operation ended before it was handed the claim (superseded, aborted): do not keep it.
      if (settled) releaseClaim();
    },
  };
  return { operation, edit, releaseClaim };
};
