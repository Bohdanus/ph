# Document-open route census

Record for PEWORK-573 (R1B, multi-image editing), refreshed under PEWORK-1166 on 2026-12-22. The original census was
based on `63565ce63`; current route claims were rechecked against paired origin and mirror main at
`a5ff5de2ac8c694bccb0af55f5e62013cd8c5ad9`. This was source and existing-test inspection only: no browser run or
memory measurement was performed, and tests named below are not claimed as executed in this refresh. Feeds the session
design in [MULTI-DOCUMENT-SESSION.md](MULTI-DOCUMENT-SESSION.md). Paths are under `src/`; functions are named.

## Shared pipeline

1. `contexts/image-load-save-utils.ts` `loadDocumentFile` sniffs the first 64 bytes and calls a per-format loader.
   It returns an `HTMLImageElement`, or a `PsdDocument` of canvases.
2. `hooks/useApp.ts` `setImageFromUpload` bumps the module-level `imageImportRevision`.
3. Raster: `contexts/useLayer.ts` `createLayerFromBitmap(replaceDocument = true)` makes the `ImageBitmap`, then
   `REPLACE_DOCUMENT` is dispatched, then the bitmaps are adopted. PSD: a confirm prompt on warnings, one
   `ImageBitmap` per image layer (`Promise.allSettled`), a revision re-check, `REPLACE_DOCUMENT`, adoption.
4. `contexts/StoreContext.tsx` on `REPLACE_DOCUMENT`: builds the durable document, calls
   `getAssetRegistry().disposeDocument(oldId)` when the id changed, then projects the new state.
5. Afterwards one owned `ImageBitmap` is shared by `layer.bitmap`, `layer.source.bitmap` and the first history
   entry (PSD: one per layer plus a baseline). No `Blob` or `File` is retained; the image element and data URL
   are dropped.

No open route has its own dirty check. The only guard is `confirmDiscard` in `contexts/UnsavedChangesContext.tsx`,
called by some callers; it resolves true at once for a clean document and declines a second caller while a prompt is
up.

## Routes

| Route                 | Entry                                                                     | First whole-file read, decode, allocation                                                                | Current document                                                                        | Overlap guard                                     |
| --------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------- |
| File > Open (desktop) | `DesktopHeader` then `confirmDiscard`, `useFile.openLoadImageDialog`      | `handleFileInputChange` calls `loadDocumentFile` before the caller gets data; the bitmap comes later     | prompt first if dirty, silent replace                                                   | per-request resolver and `startedAtRevision`      |
| File > Add Photo      | `DesktopHeader` or `MobileMenuDrawer`, `SecondPhotoProvider`              | bounded PNG header reservation, full static-PNG preflight, then native decode and bitmap materialization | candidate calls `workspace.addPhoto`; the existing photo remains parked                 | active-session/activation check and open ticket   |
| Start-page Open       | `components/ImageChooser/useImageChooser.ts`, only when there is no image | same hidden picker and loader as File > Open                                                             | none to protect                                                                         | caller captures `startedAtRevision` before picker |
| Mobile menu Open      | `MobileMenuDrawer` `handleOpen`                                           | same as File > Open                                                                                      | as File > Open                                                                          | same; reachability unverified                     |
| Native picker input   | one hidden input in `contexts/useFile.tsx`, shared by the three above     | as above; e2e `setInputFiles` skips `confirmDiscard`                                                     | as above                                                                                | as above                                          |
| Drag and drop         | `Main.tsx` `handleDrop`, first file only, not gated on an image           | calls `loadDocumentFile` itself, then `setImageFromUpload`                                               | `confirmDiscard`, then silent replace                                                   | `startedAtRevision`; latest approved drop wins    |
| Paste                 | Mod+V, `useSelectionClipboard.ts` `pasteSystemClipboardImage`             | `loadDocumentFile` (PSD refused), then `createLayerFromBitmap(false)`                                    | adds a layer, no replacement                                                            | scoped by document id and revision                |
| New document          | File menu, start-page presets, custom size, mobile, dev-only default      | no file read; `createBlankLayer` builds a canvas synchronously                                           | `confirmDiscard` from the File menu and the mobile menu; the start-page presets skip it | bumps the revision, silently supersedes imports   |
| Autosave recovery     | `contexts/AutoSaveContext.tsx` `recoverFromAutosave`                      | `loadAutosave` whole buffer, `loadPsd`, `setImageFromUpload`                                             | `confirmDiscard`, then replace                                                          | `recoveringRef` and `startedAtRevision`           |

Startup never restores automatically; it only reads metadata and shows a banner. The autosave write is not an open
route.

## Importer variants

The first whole-file read is the decode entry; the `ImageBitmap` is always allocated later.

- PSD: `arrayBuffer`, then ag-psd, one canvas per layer.
- TIFF, BMP, AVIF: `arrayBuffer` (TIFF after a size cap, BMP after header slices), a decoder, then `imageDataToImage`.
- ICO: `arrayBuffer`; a PNG entry through a blob URL, a BMP entry through `imageDataToImage`.
- GIF: bounded header preflight, then a Blob URL and native image decode.
- PNG: bounded IHDR and chunk-header reads reject oversized or animated PNGs, then a Blob URL and native image decode;
  decoded dimensions are validated before the image is returned.
- SVG: `arrayBuffer` after a source-size cap, DOM parse, flattened PNG, image element.
- JPEG, WebP: header preflight, then the browser reads the file through a blob URL revoked in `finally`.

## Findings that matter for a second open

> **Current public status at `a5ff5de2a`; PEWORK-628 integration candidate is separate.** The original PEWORK-573
> resolver finding below is historical; current source no longer overwrites a resolver while its decode is running.
> Public main mounts `WorkspaceProvider` and `WorkspaceCarousel`, but still has no production caller of `addPhoto`,
> `reserveFileOpen` or `createOpenTicket`. The current PEWORK-628 candidate adds a separate static-PNG `Add Photo`
> route in `SecondPhotoProvider`, backed by `workspace.addPhoto`, and keeps File > Open/New unchanged. Its admission
> requires the explicit `VITE_ENABLE_SECOND_PHOTO_OPEN=true` build flag, a reviewed decoder qualification and the active
> shared memory ledger; the latter two are not installed by application startup, so the picker remains disabled by
> default. Candidate unit coverage is not a browser run, a
> measured memory bound, or proof that the route can safely be enabled. Existing E2E behavior still does not prove a
> production Add Photo workflow.
>
> `e2e/two-photo-isolation.spec.ts` remains sequential: it generates same-name, same-size PSDs with distinct pixels; its
> first behavior test opens A, edits and undoes A, then replaces A with B, while the other behavior tests open B alone
> or replace edited B with A. The replacement cases check stale state across replacement and give a useful oracle for
> future multi-photo coverage, but do not prove that A stays open or isolated after B is opened.
>
> **OOM status.** The current public tree includes a fresh PEWORK-319 Chrome run through the PNG Blob-URL decoder.
> Across three fixture types and three contexts per fixture, no process-RSS sample is wholly contained in the
> preflight, file-source or image-load phase; the receipts make no `browserPeak` claim. The retained-element phase does
> not establish decoded-pixel residency. This is not a qualified safe decoder-peak profile, and `reserveFileOpen` has
> no production caller. The user-selected browser-managed quota applies to future IndexedDB recovery storage; it does
> not establish a decoder-RAM bound.

1. **Historical picker resolver finding (original base `63565ce63`; closed for the single-document flow by PEWORK-571).**
   The original census described a single resolver being read after decode, which could hang or cross-assign overlapping
   Open requests. That description is not current. In `useFile.tsx`, `openLoadImageDialog` takes and clears any still
   waiting resolver, settles the superseded request with null, then installs the new resolver. When the input changes,
   `handleFileInputChange` takes the resolver before it awaits `loadDocumentFile`; the in-flight decode keeps its own
   resolver and cannot be handed to a later Open. A cancel event, empty selection, provider unmount, or supersession
   settles a waiting request with null. The `FileProvider overlapping Open requests (PEWORK-571)` cases in
   `src/contexts/__tests__/useFile.test.tsx` cover decode orders, failure, cancellation, supersession, unmount and a
   stray late input event. These are existing test assertions, not a result of running them in this refresh.
2. **Replacement revision guard and its boundary.** Desktop Open, Mobile Open (drawer reachability not verified here),
   and the empty-state `ImageChooser/useImageChooser` capture `documentImportRevision()` before prompt/picker/decode as
   applicable, then pass that token to `setImageFromUpload`. Drop captures before its prompt; autosave recovery captures
   after the discard confirmation and before reading/decoding its stored document. `setImageFromUpload` rejects a stale
   token at entry, then advances the shared revision once the replacement is accepted for materialization; raster
   creation also gets a live revision predicate. The `two overlapping File > Open requests` cases in
   `src/hooks/__tests__/useApp.image-upload.test.ts` pin that an import already in progress is dropped when another
   replacement begins, and that among two Opens with the same starting revision, the first one to enter the replacement
   path wins. This token is not a request-order lock: it does not cancel decoding and does not guarantee that the
   latest-started Open wins. A replacement that begins after an Open's discard prompt can still replace edits made
   while its file decodes, because edits do not advance the import revision.
3. **Drop ordering is separate.** `Main.handleDrop` checks the import revision after the prompt and increments
   `latestDropRef` only for an approved drop. After decode it drops a superseded sequence before calling
   `setImageFromUpload`; the later approved drop wins regardless of decode completion order. This is a source-level
   observation in this census, not a browser race result.
4. **Routes still needing multi-photo wiring:** File > Open (desktop/mobile/empty-state), drop, New and autosave recovery
   retain single-document replacement semantics. The PEWORK-628 candidate covers only a separate static-PNG Add Photo
   path; it does not reuse the existing Open resolver, accept other formats, or alter one-photo replacement behavior.
   Paste adds a layer and is not a replace route. Current autosave still uses one `current` IndexedDB key; per-photo
   recovery is not implemented.

## Not found

Open Recent, URL or query open, File System Access API, `launchQueue`, `file_handlers`, `share_target`, Mod+O and
Mod+N shortcuts (the `o` binding is the Dodge/Burn tool), layers-panel file drops (reorder only, by grep), duplicate
document, Revert, Open as layer, Place Embedded.

## Not verified in this refresh

No browser/E2E run or browser memory profiling was performed. Existing test assertions are identified above but were not
rerun here. Native picker timing, actual `ImageBitmap` lifetime on every supersession path, image-layer presentation
caches and other keyboard hosts remain unverified.
