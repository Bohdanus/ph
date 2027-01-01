# Decode entrypoints (PEWORK-211, decode audit)

Card: PEWORK-211 (PH-37-S01), deliverable D. This page lists every place where application code turns
an image into 8-bit pixels, which user action reaches it, and whether a 16-bit file can get there.
The test `src/engine/capability/__tests__/decode-entrypoints.test.ts` keeps this page honest: it scans
non-test source and fails on any decode site that is not on its reviewed list, and it fails if a
`file-decode` entry on that list is not named here.

Sites are cited as file plus function, never by line number, because line numbers go stale.

## What this audit cannot do yet

The test that would say "fails if an 8-bit path is used for a 16-bit file" **cannot be written until
PEWORK-126 lands.** It needs a 16-bit decoder to route files to, and there is none. PEWORK-126 (PNG16
and TIFF16 decode) is out of scope for this card and has not landed. Until then the most this audit can
do is:

- list the paths that take a 16-bit file and reduce it to 8 bits (the table below, column "16-bit file
  reaches it");
- pin that list, so a change to it shows up in review (`PATHS_THAT_QUANTISE_16_BIT_FILES` in the test).

When PEWORK-126 lands, the paths marked "yes, quantised" are the ones to re-route, and the pinned list in
the test is where that change will be visible.

## The three user actions

Open and drop share one custody (`src/contexts/open-decode-lane.ts`, PEWORK-1504, PEWORK-1642): one of their
files is decoded and published at a time, and the first command to take it wins. A command takes it before it asks a
question or opens a chooser; a later one is refused with a notice, nothing waits, and nothing is replaced. Elapsed time
never starts a second decode: after `OPEN_STUCK_AFTER_MS` the notice a refused command gets says to save and reload.
Paste, Add Photo and autosave recovery do not take the custody, so each of those can still decode while an open or a
drop does.

All three end in one function, `loadDocumentFile` in `src/contexts/image-load-save-utils.ts`. It reads
the first 64 bytes, then picks a loader by file extension, MIME type or byte signature, in this order:
PSD, TIFF, BMP, AVIF, ICO, GIF, SVG, then everything else.

| Action                           | Entry point                                                                                                                                                                                                      | Reaches                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| OPEN (file picker)               | `handleFileInputChange` in `src/contexts/useFile.tsx` (the `file-open-input` element)                                                                                                                            | `loadDocumentFile`                                                            |
| DROP (drag a file onto the page) | `handleDrop` in `src/components/Main/Main.tsx`                                                                                                                                                                   | `loadDocumentFile`                                                            |
| PASTE (system clipboard)         | `pasteSystemClipboardImage` in `src/contexts/useSelectionClipboard.ts`, which reads the clipboard through `readImageFromClipboard` in `src/util/clipboard.ts` and decodes with `decodePreflightedClipboardImage` | `createImageBitmap` for BMP, `loadDocumentFile` for everything else it allows |

After any of them, the decoded image goes to `setImageFromUpload` in `src/hooks/useApp.ts` (open and
drop) or to the layer-creation path in `src/contexts/useLayer.ts` (paste). Both copy it to an immutable
`ImageBitmap` (`immutableRaster`). That step only sees pixels that are already 8-bit.

Paste has an allow-list of MIME types (`PREFLIGHTED_CLIPBOARD_MIME_TYPES`): BMP, GIF, ICO, JPEG, PNG, SVG
and WebP. AVIF and TIFF are left out on purpose, and a PSD signature is refused outright. See finding 3
below for how that list can be sidestepped.

While the shared memory policy is installed, system paste is narrower: only a still PNG is eligible. Its header is measured and
admitted against the ledger before it is decoded, the decoded size must equal the header's width and height, other encodings
are refused with a visible reason, and an invalid PNG does not fall through to another encoding or item. A rejected bitmap whose
`close` throws keeps its charge: nothing is credited until that same bitmap is closed, no other encoding is fetched, and the
next paste retries the close and is refused until it is confirmed. With no policy installed the allow-list above applies unchanged.

## Decode paths

"16-bit file reaches it" means a 16-bit-per-channel input can arrive at that code through the loader
dispatch above. "Yes, quantised" means it is then reduced to 8 bits.

| Format       | File and function                                                                                                      | Reached by        | 16-bit file reaches it                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PNG, GIF     | `src/contexts/image-load-save-utils.ts` `loadImageFile` (`new Image` through a scoped Blob URL after format preflight) | open, drop, paste | Yes, quantised, by the browser. `rejectOversizedPng` checks dimensions and chunk order and accepts 16-bit PNGs; GIF import keeps the browser's first-frame behavior.  |
| SVG, other   | `src/contexts/image-load-save-utils.ts` `loadImageFile` (`new Image` through a data URL)                               | open, drop, paste | Yes, quantised, by the browser. SVG is flattened before the browser decodes the resulting PNG.                                                                        |
| JPEG, WebP   | `src/contexts/image-load-save-utils.ts` `loadImage` (`new Image` through a blob URL)                                   | open, drop, paste | No. Neither format is above 8 bits in browsers.                                                                                                                       |
| TIFF         | `src/contexts/tiff-utils.ts` `loadTiffFile`, `tiffCanvasToImage`, and the `utif` import                                | open, drop        | Yes, quantised, silently. `convertTiffRgb16ToRgba` (RGB with associated alpha) rounds each sample to 8 bits; other 16-bit pages go through `UTIF.toRGBA8`.            |
| AVIF         | `src/contexts/avif-utils.ts` `loadAvifFile`, and the `@jsquash/avif` import                                            | open, drop        | Yes, quantised inside the codec (`decode` returns `ImageData`, which is RGBA8). Not tried with a 10 or 12-bit AVIF here.                                              |
| BMP          | `src/contexts/bmp-utils.ts` `loadBmpFile` (hand-written decoder into RGBA8)                                            | open, drop, paste | No. BMP has no 16-bit-per-channel mode.                                                                                                                               |
| BMP on paste | `src/contexts/useSelectionClipboard.ts` `decodePreflightedClipboardImage` (`createImageBitmap`)                        | paste             | No, as BMP above.                                                                                                                                                     |
| ICO          | `src/contexts/ico-utils.ts` `loadIcoFile` (DIB entries by hand, PNG entries by `new Image`)                            | open, drop, paste | A PNG entry could be 16-bit and would be quantised by the browser. Icons are 8-bit by convention.                                                                     |
| PSD          | `src/contexts/psd-utils.ts` `loadPsd` (`ag-psd`)                                                                       | open, drop        | **Refused.** The header depth is read first and anything other than 8 throws "Only 8-bit PSD documents are supported". Paste refuses a PSD signature before decoding. |

TIFF and AVIF are reached by paste only through signature sniffing (finding 3). BMP, TIFF, AVIF and ICO
are "reached by" paste for the same reason: `loadDocumentFile` routes by bytes as well as by MIME type.

## Sites that are not decode entry points

The scanner also finds these. Each is on the reviewed list with a reason, and none of them opens a file.

- **Plumbing for an already-decoded image.** `loadImageSource` and `imageDataToImage` in
  `src/contexts/raster-utils.ts` re-wrap RGBA8 pixels the app wrote itself. `immutableRaster` in
  `src/hooks/useApp.ts` and in `src/contexts/useLayer.ts`, `registerBaselineAsync` in
  `src/contexts/asset-registry.ts`, `materializePresentationBitmap` in
  `src/contexts/layer-presentation.ts` and `toOwnedBitmap` in `src/contexts/materialization-bitmap.ts` copy
  an existing canvas or image into an `ImageBitmap`.
- **Canvas readback.** About 30 files call `getImageData` on a canvas that already exists, mostly the
  brush, filter and selection tools. The data is 8-bit before they run. They are covered by one entry per
  file with a site count.
- **Encoders.** `savePsd`, the TIFF encoder (`encodeTiff`) and the AVIF encoder import
  (`@jsquash/avif/encode` in `src/contexts/useFile.tsx`) write files.

## Findings

1. **TIFF 16-bit is quantised without a message.** A 16-bit TIFF opens, looks plausible and is 8-bit in
   memory. PSD refuses the same kind of input loudly. The two behave differently, and which is right
   depends on what PEWORK-126 decides 16-bit import should do.
2. **PNG 16-bit goes through the browser.** `rejectOversizedPng` reads the IHDR only to check size and
   chunk order. A 16-bit PNG is then decoded by `new Image`.
3. **The paste MIME allow-list is not the whole gate.** `decodePreflightedClipboardImage` rejects a
   MIME type that is not on the list, but a blob typed as an allowed MIME (for example `image/png`)
   whose bytes are a TIFF or an AVIF is routed to `loadTiffFile` or `loadAvifFile` by the signature check
   in `loadDocumentFile`. The comment on the allow-list says those two are excluded until their decoders
   can enforce a pixel budget before allocating. This is reachable only by an application that puts
   mistyped bytes on the clipboard, and browsers normally hand back a re-encoded PNG, but the audit
   records it. It is a finding, not a change: this card does not alter the loaders.
4. **Chromium clipboard images are probably 8-bit by construction** (the async clipboard API returns a
   re-encoded PNG). That was not checked in a browser here.

## What the scanner does not see

The scanner parses TypeScript and reports the primitives named below, so a name in a comment or string is
never a site and the enclosing function comes from the syntax tree. It reports:

- `new Image`, `new ImageDecoder`, `createImageBitmap` (called or only referenced), `getImageData`;
- the type name `HTMLImageElement` and `document.createElement('img')`;
- an import of `@jsquash/*`, `ag-psd`, `utif` or a name that looks like another image codec.

It does **not** see:

- a hand-written quantiser such as `to8Bit` in `tiff-utils.ts`. The audit above covers those by reading
  them; the TIFF, BMP and ICO decoders are on the list because of the `new Image` or `HTMLImageElement`
  sites beside them. A new hand-written decoder in a file that contains none of the primitives would not
  be found;
- `drawImage`. A canvas copy is not scanned, because the quantisation happens where the image is made
  (`new Image`, `createImageBitmap`) and where pixels are read back (`getImageData`);
- `<img>` in JSX, which displays an image and does not give the app pixels;
- a codec package that is not in the scanner's name pattern. The import census in the test covers that
  case: every package imported by non-test source must be on `REVIEWED_PACKAGES`, so a new dependency
  fails the test until someone says whether it decodes images.

## Updating the list

When the test fails:

1. For an **unclassified decode site**, read the code. If it opens a file or blob the user supplied, add
   a `file-decode` entry with its triggers and a yes or no for 16-bit input, and name its file and
   function in this page. Otherwise classify it as plumbing, readback, bitmap copy, or encoder, with a
   reason of one sentence.
2. For a **site that no longer exists**, delete its entry.
3. For a **count change** in an existing function, check that the new site is the same kind as the others,
   then change the count.

## Not verified

- No real Safari (iOS or desktop) or Firefox run. The paths above are read from source and exercised by
  the existing unit tests, not by a browser.
- No 10 or 12-bit AVIF file, and no 16-bit PNG, TIFF or ICO-PNG file was opened to measure the loss.
- The Chromium clipboard claim in finding 4.
