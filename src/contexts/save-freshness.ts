import type { ImageSaveResponse } from './useFile.tsx';

type Check = () => ImageSaveResponse['documentSinceSave'];

/**
 * A Save result is applied after the await that returns it, so `documentSinceSave`, computed when the file was
 * written, can be out of date by then. The writer records how to ask again and whoever applies the result asks.
 */
const checks = new WeakMap<ImageSaveResponse, Check>();
/**
 * The document the file was written from (PEWORK-1749): the writer's record, not whatever is live at apply. `null` is a writer that
 * had no live document to record, which names no document a receipt could apply to.
 */
const writtenFrom = new WeakMap<ImageSaveResponse, string | null>();

export function rememberSaveFreshness(
  response: ImageSaveResponse,
  check: Check,
  documentId?: string | null
): ImageSaveResponse {
  checks.set(response, check);
  if (documentId !== undefined) writtenFrom.set(response, documentId);
  return response;
}

/**
 * The id of the document this Save's file was written from: a string the writer recorded, `null` when the writer recorded that it
 * had none, `undefined` for a result no writer made (a caller that hands one in names the live document by being the caller).
 */
export function savedDocumentId(response: ImageSaveResponse): string | null | undefined {
  return writtenFrom.get(response);
}

export function documentSinceSaveAtApply(response: ImageSaveResponse): ImageSaveResponse['documentSinceSave'] {
  const check = checks.get(response);
  return check ? check() : response.documentSinceSave;
}
