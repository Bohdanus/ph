# Document-open route census

Record for PEWORK-573 (R1B, multi-image editing). Static read of the source at base `63565ce63`; nothing was
executed, so every runtime statement below is unverified until a test shows it. Feeds the session design in
[MULTI-DOCUMENT-SESSION.md](MULTI-DOCUMENT-SESSION.md). Paths are under `src/`; functions are named, not line-cited.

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

| Route                 | Entry                                                                 | First whole-file read, decode, allocation                                                            | Current document                                                                        | Overlap guard                                   |
| --------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------- |
| File > Open (desktop) | `DesktopHeader` then `confirmDiscard`, `useFile.openLoadImageDialog`  | `handleFileInputChange` calls `loadDocumentFile` before the caller gets data; the bitmap comes later | prompt first if dirty, silent replace                                                   | per-request resolver and `startedAtRevision`    |
| Start-page Open       | `components/Main/Main.tsx`, only when there is no image               | same as File > Open                                                                                  | none to protect                                                                         | same resolver and `startedAtRevision`           |
| Mobile menu Open      | `MobileMenuDrawer` `handleOpen`                                       | same as File > Open                                                                                  | as File > Open                                                                          | same; reachability unverified                   |
| Native picker input   | one hidden input in `contexts/useFile.tsx`, shared by the three above | as above; e2e `setInputFiles` skips `confirmDiscard`                                                 | as above                                                                                | as above                                        |
| Drag and drop         | `Main.tsx` `handleDrop`, first file only, not gated on an image       | calls `loadDocumentFile` itself, then `setImageFromUpload`                                           | `confirmDiscard`, then silent replace                                                   | `startedAtRevision`; latest approved drop wins  |
| Paste                 | Mod+V, `useSelectionClipboard.ts` `pasteSystemClipboardImage`         | `loadDocumentFile` (PSD refused), then `createLayerFromBitmap(false)`                                | adds a layer, no replacement                                                            | scoped by document id and revision              |
| New document          | File menu, start-page presets, custom size, mobile, dev-only default  | no file read; `createBlankLayer` builds a canvas synchronously                                       | `confirmDiscard` from the File menu and the mobile menu; the start-page presets skip it | bumps the revision, silently supersedes imports |
| Autosave recovery     | `contexts/AutoSaveContext.tsx` `recoverFromAutosave`                  | `loadAutosave` whole buffer, `loadPsd`, `setImageFromUpload`                                         | `confirmDiscard`, then replace                                                          | `recoveringRef` and `startedAtRevision`         |

Startup never restores automatically; it only reads metadata and shows a banner. The autosave write is not an open
route.

## Importer variants

The first whole-file read is the decode entry; the `ImageBitmap` is always allocated later.

- PSD: `arrayBuffer`, then ag-psd, one canvas per layer.
- TIFF, BMP, AVIF: `arrayBuffer` (TIFF after a size cap, BMP after header slices), a decoder, then `imageDataToImage`.
- ICO: `arrayBuffer`; a PNG entry through a blob URL, a BMP entry through `imageDataToImage`.
- GIF, PNG: header-slice preflight, then `FileReader.readAsDataURL` and an image element. No animation handling.
- SVG: `arrayBuffer` after a source-size cap, DOM parse, flattened PNG, image element.
- JPEG, WebP: header preflight, then the browser reads the file through a blob URL revoked in `finally`.

## Findings that matter for a second open

> **Status.** Finding 1 is closed for the single-document editor: the Open picker resolver by PEWORK-571 and the New
> dialog resolver by PEWORK-613 (a second request while the dialog is shown is refused with null, and an unmounting
> provider settles a waiting request). Finding 2 is closed for the decode phase of a drop (PEWORK-600) and of every
> File > Open caller (follow-up to PEWORK-571); what stays open is listed under the finding. The text below keeps the
> original analysis; the multi-image ownership question in finding 4 is still open.

1. **Picker resolver race (code reading, runtime unverified).** `openLoadImageDialog` overwrites
   `uploadResolverRef.current` without settling the previous resolver, so the first caller's promise never settles.
   `handleFileInputChange` awaits `loadDocumentFile` before it reads the resolver. With two overlapping Open
   requests, request 2's resolver can receive request 1's file, and request 2's own file is decoded and dropped.
   `openNewImageDialog` has the same shape with `newResolverRef`. Only the save dialog settles the previous request
   with null. This is PEWORK-571's subject; it needs a test with two overlapping `openLoadImageDialog` calls.
2. **No in-flight lock (partly closed).** The only supersession is the `imageImportRevision` counter, bumped at
   `setImageFromUpload` entry, so the decode phase of a drop or Open was not covered. A decoding drop could finish after
   a later New or recovery and replace it (inferred, unverified). **Closed:** `Main.handleDrop` (PEWORK-600) and all
   three File > Open callers (`DesktopHeader`, `MobileMenuDrawer`, the start-page button in `Main`) now take
   `documentImportRevision()` when the request starts, before the discard prompt, the picker and the decode, and pass
   it to `setImageFromUpload` as `startedAtRevision`. A decode that settles after any other replacement began opens
   nothing. In particular, an Open whose picker had fired used to publish its own data later with no token and replace
   a newer document and its edits (code reading, runtime unverified); it is now dropped. A cancelled picker or an empty
   pick never reaches `setImageFromUpload`, so it does not move the counter. **Still open:** there is still no lock, so
   the guard has no notion of start order. Of two overlapping Opens the first whose decode finishes opens, and the
   other is dropped even when it started later and is the one the user picked last (the drop route differs: the later
   approved drop wins, whichever finishes first). A later-started-wins rule would need a request sequence, and it
   would also drop a decoding Open whenever a second Open is started and cancelled. A dropped request gives no notice
   (`setImageFromUpload` returns false and the callers ignore it; the drop route gives none either). Edits made to
   the current document while an Open decodes do not move the counter, so the Open still replaces the edited
   document after the discard prompt was answered. The decode itself cannot be cancelled, so a dropped request still
   spends it.
3. **Routes that need a second-open check:** File > Open, start-page Open, mobile Open, drop, New and autosave recovery.
   None has a disable gate. Paste adds a layer and is not a replace route.
4. **Any single-slot owner must become session-scoped:** the picker resolvers, `imageImportRevision`, and the
   recovery refs.

## Not found

Open Recent, URL or query open, File System Access API, `launchQueue`, `file_handlers`, `share_target`, Mod+O and
Mod+N shortcuts (the `o` binding is the Dodge/Burn tool), layers-panel file drops (reorder only, by grep), duplicate
document, Revert, Open as layer, Place Embedded.

## Not verified

All runtime behaviour; whether `createImageBitmap` ownership transfers cleanly on every supersession path; whether
image-kind layers get a presentation cache; other keyboard hosts.
