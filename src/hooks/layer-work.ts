/**
 * PEWORK-1461: asynchronous work that will add a layer to one document, such as a paste still waiting for the clipboard
 * or its raster. The work gives up when its document is no longer the live one, so the workspace refuses to move that
 * document off screen until the work has ended.
 */
const running = new Set<Readonly<{ documentId: string }>>();

/** Marks work on a document as running. Call the returned function once it has ended, however it ended. */
export function beginLayerWork(documentId: string): () => void {
  const work = { documentId };
  running.add(work);
  return () => {
    running.delete(work);
  };
}

export function hasLayerWork(documentId: string): boolean {
  return [...running].some((work) => work.documentId === documentId);
}
