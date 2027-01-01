# Document-open route census

Record for PEWORK-573 (R1B, multi-image editing), refreshed under PEWORK-1166 on 2026-12-24. The original census was
based on `63565ce63`; current route claims were rechecked against paired origin and mirror main at
`7772a39fc421d7a14904d8ddda03e19c225969b2`. This was source and existing-test inspection only: no browser run or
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
called by some callers; it declines a second caller while a prompt is up, whether or not the document reads clean, and
otherwise resolves true at once for a document that is clean now (judged from the live store, not the caller's render).

## Routes

| Route                 | Entry                                                                     | First whole-file read, decode, allocation                                                                | Current document                                                                                                           | Overlap guard                                                                                        |
| --------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| File > Open (desktop) | `DesktopHeader` then `confirmDiscard`, `useFile.openLoadImageDialog`      | `handleFileInputChange` calls `loadDocumentFile` before the caller gets data; the bitmap comes later     | prompt first if dirty, silent replace                                                                                      | per-request resolver and `startedAtRevision`                                                         |
| Start-page Open       | `components/ImageChooser/useImageChooser.ts`, only when there is no image | same hidden picker and loader as File > Open                                                             | none to protect                                                                                                            | caller captures `startedAtRevision` before picker                                                    |
| Mobile menu Open      | `MobileMenuDrawer` `handleOpen`                                           | same as File > Open                                                                                      | as File > Open                                                                                                             | same; reachability unverified                                                                        |
| Native picker input   | one hidden input in `contexts/useFile.tsx`, shared by the three above     | as above; e2e `setInputFiles` skips `confirmDiscard`                                                     | as above                                                                                                                   | as above                                                                                             |
| File > Add Photo      | `DesktopHeader` or `MobileMenuDrawer`, `SecondPhotoProvider`              | bounded PNG header reservation, full static-PNG preflight, then native decode and bitmap materialization | candidate calls `workspace.addPhoto`; the existing photo remains parked                                                    | active-session/activation check and open ticket                                                      |
| Drag and drop         | `Main.tsx` `handleDrop`, first file only, not gated on an image           | calls `loadDocumentFile` itself, then `setImageFromUpload`                                               | `confirmDiscard`, then silent replace                                                                                      | `startedAtRevision`; the first open or drop to take the custody wins                                 |
| Paste                 | Mod+V, `useSelectionClipboard.ts` `pasteSystemClipboardImage`             | `loadDocumentFile` (PSD refused), then `createLayerFromBitmap(false)`                                    | adds a layer, no replacement                                                                                               | scoped by document id and revision                                                                   |
| New document          | File menu, start-page presets, custom size, mobile, dev-only default      | no file read; `createBlankLayer` builds a canvas synchronously                                           | `requestReplacement` from the File menu and the mobile menu, re-read after the size dialog; the start-page presets skip it | bumps the revision; a New whose revision moved while its dialog was open is dropped                  |
| Autosave recovery     | `contexts/AutoSaveContext.tsx` `recoverFromAutosave`                      | `loadAutosave` whole buffer, `loadPsd`, `setImageFromUpload`                                             | `confirmDiscard`, then replace                                                                                             | `recoveringRef` and `startedAtRevision`, asked again before `loadPsd` and at the codec's first yield |

File > Open (desktop, mobile, start page) and drop take the one open custody first (`reserveOpen` in
`contexts/useFile.tsx`, `contexts/open-decode-lane.ts`; PEWORK-1642), synchronously, before they count a request, ask
a question or open a chooser. The first command to take it wins: a later Open or drop is refused with a notice and
changes nothing, and neither waits nor replaces the holder. The custody is held through the question, the native
picker, the decode and the publication of the decoded image, and ends exactly once: when the command is declined,
cancelled or fails before a decode, or when the publication has finished. Elapsed time never ends it (after a minute the
notice says to reload). Every route that replaces the document calls `noteDocumentRequest()`
(`hooks/document-requests.ts`) when the user asks, before any prompt or picker (an Open or drop only once it holds
the custody). File > Add Photo gives way to a request made while its photo is loading; a route
that skips the call can replace, and so destroy, the photo just added.

In multi-photo mode (PEWORK-1774) the desktop and mobile menus add a tab instead of replacing. Open goes to
`openPicker` and New to `newPhoto` in `SecondPhotoProvider`, which share Add Photo's custody, outgoing-photo count,
ledger charge and `addPhoto`, so nothing is asked about. A New or Open that cannot be admitted is refused and changes
nothing; it never falls back to replacing. The one exception is the blank canvas a development session starts on
(`isStartupPlaceholder` in `contexts/new-document.ts`), which has nothing to keep and is replaced. Open beside a photo
takes what Add Photo takes, static PNG only. The mode is off by default, and then both commands are as the table says.
Drop and autosave recovery replace in either mode.

File > Add Photo shares that same custody across the provider boundary (PEWORK-1672): `SecondPhotoProvider`, below the store,
reads `reserveOpen` from the `FileProvider` above it and takes the custody in `openPicker`, synchronously, before the chooser,
the busy flag or any notice but its own refusal. While Open or a drop holds it, Add Photo is refused with nothing else changed;
while Add Photo holds it, Open and drop are refused the same way, whatever the ledger could still grant. Once a file is chosen
the hold becomes the decode custody of that file (`beginOpen`), so a refused command is told which photo is still opening and an
unmount of the lane does not end it. Cancelling the command while its decode still runs does not end the custody. A tree without
a `FileProvider` holds nothing. Only this route is migrated; the other commands keep their own gates until they consume the same
custody.

The custody ends exactly once, and only when the work is physically over: when the picker is dismissed with no file or cannot
be opened, when an add that did no work is refused, or, for an add that did work, after the decoder scratch has been handed back
and the staged canvases (and any they replaced) are confirmed freed. A layout effect may free those canvases after the photo is
already published, so the end of the loader or of the publication is not the end of the custody. If the scratch cannot be handed
back, a cleanup step failed, or a staged canvas could not be freed, the custody is NOT given back: the accepted photo stays, the
add says what is held (with Try again where an accepted photo is still owed), and no new producer starts beside memory not known
to be gone. That holds for every exit of the add once it has asked for memory: the final source detach, asking the staged
surfaces to report, the document charge being held back or settled in the refusal path, and a refusal path that itself throws
before its cleanup ran all count as memory not known to be gone, so the scratch is not credited, the custody stays, the accepted
photo is not reported as undone, and the notice says a reload may be needed. The caller gives the slot back from an unplanned throw
only when no memory was ever asked for (a read made before the admission call failed).

Each chooser request makes its own `<input>` (the pattern the Open picker uses), listens to its own `change` and `cancel`, and is
taken out of service, listeners removed and element detached, as soon as it is answered or dismissed. A stale or repeated event of
an older chooser therefore cannot consume the hold of a newer request, cancel an add that is already decoding, or start a second
decode, and there is no input outside a request, so no file reaches the add except through a chooser that asked for it. A file
refused for want of the custody is not a request: it ends nothing of the add that holds it. The loader is given the add's
`isWanted` (this operation is still the live one and its admission is still current), so a request that was torn down or whose
admission lapsed during the file sniff or header preflight stops before the object URL, the image source or the bitmap; a read or
native decode that has already started is not stopped and drains under the custody. The loader's own per-chunk PNG header loop
after a cancel is a separate residual (PEWORK-1642).

The tests mount the real providers and ledger with a stubbed chooser and hand-held decodes: they are controlled ports. A real
two-photo run with a native chooser in a browser stays PEWORK-1432.

Startup never restores automatically. It reads the whole stored recovery record (`loadAutosave`: the metadata and the
PSD bytes, not a metadata-only query), keeps the metadata for the banner and decodes nothing; the copy is opened only
when the user chooses Recover. The autosave write is not an open route.

**Workspace shell (PEWORK-581).** While photos are parked and none is active, the store refuses edits, and every route
above must also ask `isWorkspaceShell` (from the store provider's value) before it prompts, reads, decodes, resizes or
reports success: `confirmDiscard` answers no, the New dialog and the picker are not shown, and `setBlankImage`,
`setImageFromUpload`, `createBlankLayer`, `createLayerFromBitmap`, both pastes, drop, start-page presets and autosave
recovery refuse. `FileProvider` sits above the store and asks through `SaveDialogLiveStoreBridge`. Add Photo is
refused by its existing active-photo checks. A new route needs its own case in
`contexts/__tests__/route-guards.shell.test.tsx`. No production caller enters the shell yet.

## Importer variants

The first whole-file read is the decode entry; the `ImageBitmap` is always allocated later.

- PSD: `arrayBuffer`, then ag-psd, one canvas per layer.
- TIFF, BMP, AVIF: `arrayBuffer` (TIFF after a size cap, BMP after header slices), a decoder, then `imageDataToImage`.
- ICO: `arrayBuffer`; a PNG entry through a blob URL, a BMP entry through `imageDataToImage`.
- GIF: bounded header preflight, then a Blob URL and native image decode.
- PNG: bounded IHDR and chunk-header reads reject oversized or animated PNGs, then a Blob URL and native image decode.
  `validateDecodedImageDimensions` checks the selected intrinsic-or-layout dimensions and the generic pixel cap after
  decode; it does not compare decoded dimensions with IHDR, and a zero intrinsic size can be accepted through the
  layout-size fallback.
  Six `it.fails` tripwires in `contexts/__tests__/image-load-save-utils.png-decoded-dims.test.ts` record these geometry
  gaps. Neither the preflight nor the post-decode check bounds native decoder peak memory.
- SVG: `arrayBuffer` after a source-size cap, DOM parse, flattened PNG, image element.
- JPEG, WebP: header preflight, then the browser reads the file through a blob URL revoked in `finally`.

## Findings that matter for a second open

> **Current status (PEWORK-628).** The former post-decode resolver lookup in finding 1 below (PEWORK-571) is no longer
> current: the input-change handler captures the waiting resolver before decode, so a decode already in progress cannot
> be delivered to a later Open. The handler does not bind a delayed native input-change or cancel event to the Open call
> that caused it; see finding 1. `App` mounts `WorkspaceProvider`, `WorkspaceCarousel` and `SecondPhotoProvider`. The
> one production caller of `addPhoto` is `SecondPhotoProvider`, for Add Photo and, in multi-photo mode, File > New and
> File > Open (PEWORK-1774). That mode needs the `VITE_ENABLE_SECOND_PHOTO_OPEN=true` build flag, a
> reviewed decoder qualification and the active shared memory ledger. Application startup installs neither of the last
> two, so the route is unavailable by default. Unit coverage is not a measured memory bound and does not make the route
> safe to enable.

**Opt-in preview (PEWORK-2045).** A development server started with `VITE_MULTI_PHOTO_PREVIEW=true` turns multi-photo
mode on; a production build never takes it. `contexts/multi-photo-preview.ts` installs one shared budget at startup and
never replaces a policy already in force: 2 GiB where the browser reports 8 GB of memory, 1 GiB where it reports 4 GB,
none below that. A browser that reports no memory needs `VITE_MULTI_PHOTO_PREVIEW_BUDGET_MB` (256 to 4096). Beside an
open photo, File > Open admits static PNG files and File > New creates images up to 8192 pixels a side and 25
megapixels; the file may be up to 64 MB. The current photo's memory is counted only with the Move or Draw tool selected
and no selection; otherwise New and Open refuse and say which to change. The policy is marked `estimatedPreview`, never
`qualified`: the figures are arithmetic, so an admitted photo can still exhaust the tab's memory, and the photo off
screen has no recovery copy. The editor says so on screen at startup, or says why the preview stayed off. The budget
also switches on the memory checks of the other operations that use the shared ledger. It is off by default and is not
the reviewed activation described above.

A development build also accepts a test-only profile (`installTestOnlySecondPhotoProfile`), so that
`e2e/two-photo-real-journeys.spec.ts` can open a second photo through this route. It states which small PNGs may be
opened, needs no flag, and measures nothing. A production build refuses it and does not contain its admission code. A
ledger is still required, and nothing charges the photo already open, so the spec reserves that itself.

> `e2e/two-photo-isolation.spec.ts` remains sequential: it generates same-name, same-size PSDs with distinct pixels; its
> first behavior test opens A, edits and undoes A, then replaces A with B, while the other behavior tests open B alone
> or replace edited B with A. The replacement cases check stale state across replacement and give a useful oracle for
> future multi-photo coverage, but do not prove that A stays open or isolated after B is opened.
>
> **OOM status.** The 2026-12-22 PEWORK-319 Chrome receipts cover the PNG Blob-URL decoder.
> Across three fixture types and three contexts per fixture, no process-RSS sample is wholly contained in the
> preflight, file-source or image-load phase; the receipts make no `browserPeak` claim. The retained-element phase does
> not establish decoded-pixel residency. This is not a qualified safe decoder-peak profile, and `reserveFileOpen` has
> no production caller. The user-selected browser-managed quota applies to future IndexedDB recovery storage; it does
> not establish a decoder-RAM bound.

1. **Picker resolver lifecycle and native-event boundary (original base `63565ce63`; PEWORK-571).** The original
   post-decode lookup could hand an already-decoding file to a later Open; that path is closed because
   `handleFileInputChange` takes the currently waiting resolver before it awaits `loadDocumentFile`. Since PEWORK-1642
   the first picker wins: `openLoadImageDialog` never cancels, replaces or answers a waiting request, and a later request
   settles with null and changes nothing (no click, no new input, no question asked of its command). A request is admitted
   only with the lane's live hold (`OpenDecodeLane.holds`: taken in the running lifetime, still reserved) and while its
   `isWanted` says yes, checked before and after the question; a request with no hold takes the custody itself and is
   refused, and told, when it is taken. A cancel event, empty selection or provider unmount settles the waiting request
   with null. The `FileProvider overlapping Open requests (PEWORK-571)` cases in `src/contexts/__tests__/useFile.test.tsx`
   cover decode order, failure, cancellation, refusal of a later Open, unmount and a chosen file after cancel, and
   `useFile.picker-boundary.test.tsx` covers the admission rules at the provider boundary. Since PEWORK-1608 every Open
   request makes its own input element and binds its change and cancel listeners to it, and the handlers ignore an
   event from any other element, so an earlier picker’s late change or cancel event cannot settle a newer Open; the
   `useFile.test.tsx` cases deliver such events after a newer Open has installed its resolver, and a `click()` that
   throws settles that request with null. This is a jsdom and source-level result; no native browser picker was driven.
2. **Replacement revision guard and its boundary.** Desktop Open, Mobile Open (drawer reachability not verified here),
   and the empty-state `ImageChooser/useImageChooser` capture `documentImportRevision()` before prompt/picker/decode as
   applicable, then pass that token to `setImageFromUpload`. Drop captures before its prompt; autosave recovery captures
   after the discard confirmation and before reading/decoding its stored document. `setImageFromUpload` rejects a stale
   token at entry, then advances the shared revision once the replacement is accepted for materialization; raster
   creation also gets a live revision predicate. The `two overlapping File > Open requests` cases in
   `src/hooks/__tests__/useApp.image-upload.test.ts` pin that an import already in progress is dropped when another
   replacement begins, and that among two Opens with the same starting revision, the first one to enter the replacement
   path wins. This token is not a request-order lock: it does not cancel decoding and does not guarantee that the
   latest-started Open wins. Edits do not advance the import revision, so drop, File > Open (desktop, mobile) and
   autosave recovery also pass `setImageFromUpload` a `ReplacementApproval` (`requestReplacement`): content that
   changed since the yes is asked about again at the publication point, after any open gesture has ended. File > New
   (desktop, mobile) holds the same approval across its size dialog and re-reads it through
   `applyApprovedReplacement` in the task that calls `setBlankImage`. A recovery
   that opens nothing after an edit keeps its copy under the recovery hold. The start-page Open passes none: it runs only with no document.
3. **Open ordering: the first command wins (PEWORK-1504, PEWORK-1642).** One decode custody serves File > Open (desktop,
   mobile, start page) and drop. `Main.handleDrop` and the Open handlers take it with `reserveOpen` before
   `noteDocumentRequest`, the discard question and the chooser, and carry the same hold into `decodeForOpen` or
   `openLoadImageDialog`. A command that finds it taken is refused with a notice (`busy`), and nothing else changes: no
   request is counted, no question or chooser opens, nothing is decoded, and the holder's approval is not revoked. There
   is no waiting slot and no latest-wins replacement. A hold that never reaches a decode is given back by its command
   (decline, cancel, error) and by the provider going away; the physical decode keeps the custody until its result is
   published or refused, even across an unmount. After an unmount the load stops at its next guard (PEWORK-1642:
   `loadDocumentFile` asks the lane's lifetime after the bounded sniff, after each loader import and after the PSD payload
   read, hands the same predicate to the PSD decoder, and frees a decoded raster nobody will take); a read or decode that
   has already started is not stopped and stays charged until it ends. The tests are `open-decode-lane.*` in `src/contexts/__tests__` and
   `e2e/open-one-decode.spec.ts`. Residual: a native picker that never reports `cancel` keeps the hold until the page is
   reloaded; the browsers this app supports report it.
4. **Routes still needing multi-photo wiring:** drop and autosave recovery keep single-document replacement
   semantics, as do the start page's Open and New, which run only with no document. The multi-photo add path, which
   File > New and File > Open now share with Add Photo, does not reuse the Open resolver or accept formats other than
   static PNG. Paste adds a layer
   and is not a replace route. Autosave still uses one `current` IndexedDB key, so per-photo recovery is not
   implemented (PEWORK-582), and switching photos retires the parked photo's copy (PEWORK-1422). Admission and
   per-document recovery acceptance are tracked under PEWORK-577 and PEWORK-582.

## Not found

Open Recent, URL or query open, File System Access API, `launchQueue`, `file_handlers`, `share_target`, Mod+O and
Mod+N shortcuts (the `o` binding is the Dodge/Burn tool), layers-panel file drops (reorder only, by grep), duplicate
document, Revert, Open as layer, Place Embedded.

## Not verified in this refresh

No browser/E2E run or browser memory profiling was performed. Existing test assertions are identified above but were not
rerun here. Native picker timing, actual `ImageBitmap` lifetime on every supersession path, image-layer presentation
caches and other keyboard hosts remain unverified.
