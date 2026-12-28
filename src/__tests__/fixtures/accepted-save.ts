import { rememberSaveFreshness } from '../../contexts/save-freshness.ts';
import { issueSaveReceipt } from '../../contexts/save-receipt.ts';
import type { StoreData } from '../../contexts/StoreContext.tsx';
import type { ImageSaveResponse } from '../../contexts/useFile.tsx';

/**
 * The result the Save writer hands back for a file written from `state`: a receipt issued for that document and the cursor it was
 * at, remembered with the freshness answer the response itself carries. A test that names a document by passing a bare response
 * to `handleImageSave` names none, and nothing is renamed or marked saved (PEWORK-1749).
 */
export function acceptedSave(
  state: Pick<StoreData, 'documentId' | 'documentRevision' | 'branchRevision' | 'historyIndex'>,
  response: ImageSaveResponse
): ImageSaveResponse {
  const receipt = issueSaveReceipt({
    documentId: state.documentId,
    fileName: response.fileName,
    cursor: {
      documentRevision: state.documentRevision,
      branchRevision: state.branchRevision,
      historyIndex: state.historyIndex,
    },
  });
  return rememberSaveFreshness(response, () => response.documentSinceSave, receipt);
}
