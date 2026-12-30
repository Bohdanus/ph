/** Legacy replacement revision shared by import commands and accepted Workspace transitions.
 * Kept in a leaf module so the Store's semantic binding does not load the application's hooks.
 * Replaced by exact editor/session authority when the remaining Open commands are migrated. */
let imageImportRevision = 0;
export function documentImportRevision(): number {
  return imageImportRevision;
}
export function beginDocumentImport(): number {
  return ++imageImportRevision;
}
export function overtakeDocumentImports(): void {
  beginDocumentImport();
}
