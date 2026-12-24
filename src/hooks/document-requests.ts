/**
 * How often the user has asked to replace the document: Open, New, a drop or a recovery. It counts the choosing;
 * `documentImportRevision()` moves only when an import starts applying, so it cannot order two choices.
 */
let requestCount = 0;

export function noteDocumentRequest(): void {
  requestCount++;
}

export function documentRequestCount(): number {
  return requestCount;
}
