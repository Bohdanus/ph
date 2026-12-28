import type { Action } from '../../contexts/StoreContext.tsx';
import { issueParkedReleaseReceipt } from '../../contexts/parked-release-receipt.ts';

/**
 * The release of a parked photo as the workspace's accepted close submits it, with a receipt issued for exactly that photo (PEWORK-1751).
 *
 * The Store retires a parked photo only against such a receipt, so a test that needs the retirement itself, and not the close that
 * leads to it, submits it through this. It is a test's way of standing in for the workspace close; production code reaches the receipt
 * only through `closeParked`, which a source-scan test pins.
 */
export function releaseParked(documentId: string): Extract<Action, { type: 'RELEASE_PARKED_DOCUMENT' }> {
  return { type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId, receipt: issueParkedReleaseReceipt(documentId) } };
}
