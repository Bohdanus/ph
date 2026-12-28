/**
 * The receipt of one accepted Save (PEWORK-1749). Only the Save writer issues one, when the file has been written, and it
 * names the document the writer exported from and the cursor that document was at when its state was captured: that is what
 * the file holds. The Store spends it once, before it applies the write, so a plain object that merely has the same fields, a
 * receipt that was already spent, and a receipt nobody issued all change nothing.
 *
 * Both sets are weak and hold only identity, so a receipt that is dropped is gone.
 */
export type SaveCursor = { documentRevision: number; branchRevision: number; historyIndex: number };

export type SaveReceipt = Readonly<{
  documentId: string;
  fileName: string;
  /** Where the document was when the file's state was captured. A document that has moved from it is not what the file holds. */
  cursor: Readonly<SaveCursor>;
}>;

const issued = new WeakSet<object>();
const spent = new WeakSet<object>();

/** Issues the receipt of a Save the writer has accepted. The result is frozen and is the only object the Store will spend. */
export function issueSaveReceipt(receipt: SaveReceipt): SaveReceipt {
  const made: SaveReceipt = Object.freeze({
    documentId: receipt.documentId,
    fileName: receipt.fileName,
    cursor: Object.freeze({ ...receipt.cursor }),
  });
  issued.add(made);
  return made;
}

/** True exactly once for each receipt `issueSaveReceipt` made, and false for everything else, whatever it looks like. */
export function spendSaveReceipt(candidate: unknown): candidate is SaveReceipt {
  if (typeof candidate !== 'object' || candidate === null) return false;
  if (!issued.has(candidate) || spent.has(candidate)) return false;
  spent.add(candidate);
  return true;
}
