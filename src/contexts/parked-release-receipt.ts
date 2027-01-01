/**
 * The receipt of one accepted close of a parked photo (PEWORK-1751, PEDEC-50). Only the workspace's close issues one, at the moment
 * the registry has accepted the removal of that photo's session, and it names that photo. The Store spends it once, before it retires
 * the photo's backing, so a release nobody authorised (a stale handle, a menu, a caller that skipped the close, the delegation of
 * an unrelated Open) changes nothing: the retirement of a photo is not an action a caller can take by naming it.
 *
 * Both sets are weak and hold only identity, so a receipt that is dropped is gone. A plain object with the same fields, a receipt
 * that was already spent, one issued for another photo and one nobody issued are all refused, whatever they look like.
 */
export type ParkedReleaseReceipt = Readonly<{ documentId: string }>;

const issued = new WeakSet<object>();
const spent = new WeakSet<object>();

/** Issues the receipt of a parked photo's close that the workspace has accepted. The result is frozen and is the only object the Store will spend. */
export function issueParkedReleaseReceipt(documentId: string): ParkedReleaseReceipt {
  const made: ParkedReleaseReceipt = Object.freeze({ documentId });
  issued.add(made);
  return made;
}

/** Whether `candidate` is a receipt `issueParkedReleaseReceipt` made for `documentId` that has not been spent. Spends nothing. */
export function isLiveParkedReleaseReceipt(candidate: unknown, documentId: string): candidate is ParkedReleaseReceipt {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    issued.has(candidate) &&
    !spent.has(candidate) &&
    (candidate as ParkedReleaseReceipt).documentId === documentId
  );
}

/**
 * True exactly once for each receipt `issueParkedReleaseReceipt` made, and only for the photo it names; false for everything else.
 * A receipt presented for another photo is not spent, so it can still be used for its own.
 */
export function spendParkedReleaseReceipt(candidate: unknown, documentId: string): candidate is ParkedReleaseReceipt {
  if (typeof candidate !== 'object' || candidate === null) return false;
  if (!issued.has(candidate) || spent.has(candidate)) return false;
  if ((candidate as ParkedReleaseReceipt).documentId !== documentId) return false;
  spent.add(candidate);
  return true;
}
