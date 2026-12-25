import type { ImageSaveResponse } from './useFile.tsx';

type Check = () => ImageSaveResponse['documentSinceSave'];

/**
 * A Save result is applied after the await that returns it, so `documentSinceSave`, computed when the file was
 * written, can be out of date by then. The writer records how to ask again and whoever applies the result asks.
 */
const checks = new WeakMap<ImageSaveResponse, Check>();

export function rememberSaveFreshness(response: ImageSaveResponse, check: Check): ImageSaveResponse {
  checks.set(response, check);
  return response;
}

export function documentSinceSaveAtApply(response: ImageSaveResponse): ImageSaveResponse['documentSinceSave'] {
  const check = checks.get(response);
  return check ? check() : response.documentSinceSave;
}
