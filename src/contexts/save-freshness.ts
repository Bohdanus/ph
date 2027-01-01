import type { SaveReceipt } from './save-receipt.ts';
import type { ImageSaveResponse } from './useFile.tsx';

type Check = () => ImageSaveResponse['documentSinceSave'];

/**
 * A Save result is applied after the await that returns it, so `documentSinceSave`, computed when the file was
 * written, can be out of date by then. The writer records how to ask again and whoever applies the result asks.
 */
const checks = new WeakMap<ImageSaveResponse, Check>();
/** The receipt the writer issued for this result (PEWORK-1749). A writer with no document to export from issues none. */
const receipts = new WeakMap<ImageSaveResponse, SaveReceipt>();

export function rememberSaveFreshness(
  response: ImageSaveResponse,
  check: Check,
  receipt?: SaveReceipt | null
): ImageSaveResponse {
  checks.set(response, check);
  if (receipt) receipts.set(response, receipt);
  return response;
}

/**
 * The receipt the Save writer issued for this result, or `undefined` for a result it did not make (or made without a document to
 * export from). Nothing names a live document in its place: a Save with no receipt changes no document's name or saved state.
 */
export function savedReceiptOf(response: ImageSaveResponse): SaveReceipt | undefined {
  return receipts.get(response);
}

export function documentSinceSaveAtApply(response: ImageSaveResponse): ImageSaveResponse['documentSinceSave'] {
  const check = checks.get(response);
  return check ? check() : response.documentSinceSave;
}
