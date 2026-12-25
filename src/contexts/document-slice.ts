/**
 * PEWORK-578: the part of the store that belongs to ONE open document, as a value.
 *
 * A background photo keeps its own document state while another is active. That state is exactly these fields: everything the
 * reducer derives from or publishes for a document (layers, history, durable projection, selections, frame, identity). What is
 * deliberately NOT here is shared by every photo: the DOM refs, the tool, the colours, the selection clipboard and the view
 * transform (PE620 owns the view; it is restored from the returning photo's own prior view in a later slice, never copied here).
 *
 * The slice is captured from, and applied onto, the store state by plain object projection, so a restore reinstates the SAME
 * document id, revision, branch revision and history cursor the photo had when it left. Nothing is minted: a restore is not a
 * replacement (REPLACE_DOCUMENT mints a new id and would make the returning photo a different document).
 */
import type { StoreData } from './StoreContext.tsx';

export const DOCUMENT_SLICE_KEYS = [
  'hasImage',
  'hasUnsavedChanges',
  'fileName',
  'totalSize',
  'documentFrame',
  'documentResolution',
  'layers',
  'deletedLayers',
  'activeLayerId',
  'selections',
  'activeSelectionId',
  'selectionDraft',
  'selectionCleared',
  'history',
  'historyIndex',
  'documentId',
  'documentRevision',
  'branchRevision',
  'durableDocument',
  'durableStatus',
  'durableDiagnostics',
  'durablePresentation',
  'durableRenderProjection',
  'renderSelector',
] as const satisfies readonly (keyof StoreData)[];

export type DocumentSlice = Readonly<Pick<StoreData, (typeof DOCUMENT_SLICE_KEYS)[number]>>;

/** Frozen shallow copy of the document-owned fields. The values are shared, not cloned: the store treats them as immutable. */
export function captureDocumentSlice(state: StoreData): DocumentSlice {
  const slice: Record<string, unknown> = {};
  for (const key of DOCUMENT_SLICE_KEYS) slice[key] = state[key];
  return Object.freeze(slice) as DocumentSlice;
}

/** The state with exactly the document-owned fields replaced; every shared field is the same value as before. */
export function applyDocumentSlice(state: StoreData, slice: DocumentSlice): StoreData {
  const next: StoreData = { ...state };
  for (const key of DOCUMENT_SLICE_KEYS) (next as Record<string, unknown>)[key] = slice[key];
  return next;
}

/** True for an object that carries every document-owned key and a usable identity. Run-time guard for untyped callers. */
export function isDocumentSlice(value: unknown): value is DocumentSlice {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (!DOCUMENT_SLICE_KEYS.every((key) => key in record)) return false;
  return (
    typeof record.documentId === 'string' &&
    record.documentId !== '' &&
    record.documentId !== 'uninitialized' &&
    Number.isSafeInteger(record.documentRevision) &&
    Number.isSafeInteger(record.branchRevision)
  );
}
