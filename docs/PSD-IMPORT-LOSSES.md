# PSD import losses

What `loadPsd` (`src/contexts/psd-utils.ts`) loses when it opens a PSD, and what the user is told (PEWORK-1334,
2026-12-25). Source: synthetic files written with the pinned `ag-psd` 31.0.3 and read by the real importer, in
`src/contexts/__tests__/psd-utils.loss-inventory.test.ts`, except where a row says otherwise. No file was made or
compared in Photoshop, so nothing here is a parity claim.

## How a warning reaches the user

`loadPsd` returns `warnings`; `loadDocumentFile` passes them on; `setImageFromUpload` (`src/hooks/useApp.ts`) shows them
all in one `window.confirm` ("PSD import limitations ... Open anyway?") before it replaces the document. Cancel keeps
the current document. File > Open (desktop, mobile, start page), drag and drop, and autosave recovery all take this path.
With no warnings there is no prompt, so a loss without a warning is told to the user nowhere. How browsers show a very
long list was not checked.

## Losses with a warning

| In the file                                                                  | What happens                                                                              | Warning                                                     |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Raster or vector mask, clipping, effects, knockout, vector fill or stroke    | Dropped; the layer keeps its raw pixels, unmasked and unstyled                            | "mask is unsupported ...", one per feature                  |
| Adjustment layer                                                             | Transparent 1 x 1 layer; the adjustment is not applied                                    | "adjustment is unsupported ..." and "No raster preview ..." |
| Any layer without pixels (empty, fill layer)                                 | Transparent 1 x 1 layer. The merged composite is not used, and no text says it exists     | "No raster preview ..."                                     |
| Unsupported blend mode on a layer (11 checked)                               | Normal                                                                                    | "Blend mode ... is unsupported; using normal."              |
| Group opacity                                                                | Multiplied into each child: two overlapping opaque children at 50% give .75 alpha, not .5 | "Group flattened to leaf layers ..."                        |
| Group blend mode                                                             | Dropped                                                                                   | Same general text; the mode is not named                    |
| Group mask, clipping, effects; artboard                                      | Dropped; children are not affected by them                                                | One per feature, plus the group text                        |
| Empty group                                                                  | Removed                                                                                   | The group text, which says "flattened"                      |
| Text, smart object (smart object: `psd-utils.test.ts`)                       | Raster preview only                                                                       | "... imported as a raster preview ..."                      |
| Partial lock                                                                 | Full layer lock                                                                           | "Photoshop lock flags ..."                                  |
| Per-layer frame animation state                                              | Dropped                                                                                   | "animationFrames is unsupported ..."                        |
| Blend If, group Fill (`psd-utils.test.ts`, `psd-utils.fill-opacity.test.ts`) | Ignored; group Fill is multiplied into opacity                                            | "Custom blending ranges ...", "Group Fill opacity ..."      |
| Grayscale                                                                    | Converted to RGB                                                                          | "Grayscale PSD converted to RGB."                           |
| No leaf layers                                                               | The merged composite becomes one layer                                                    | "No leaf layers ..."                                        |
| Extra channels, four or more in all, no leaf layers                          | The first one, even a saved selection, is applied as transparency; the rest are dropped   | "Extra channels are not preserved ..." (new)                |
| Grayscale, two or three channels, no leaf layers                             | All are dropped; the composite stays opaque                                               | "Extra channels are not preserved." (new)                   |
| Guides, layer comps, notes                                                   | Dropped                                                                                   | "... are not preserved." (new)                              |
| Document animation: two or more frames, or an enabled timeline               | Dropped                                                                                   | "Animation is not preserved." (new)                         |
| Links between layers                                                         | Dropped                                                                                   | "The link to other layers is not preserved." (new)          |
| Non-square pixels                                                            | Shown as square                                                                           | "Non-square pixels are shown as square ..." (new)           |
| ICC profile or explicit untagged status                                      | Metadata is dropped; original channel values remain unchanged                             | Profile metadata is not preserved; appearance may differ    |

A standard sRGB profile warns like any other, although dropping it does not change how the file looks: the scanner reads
only the resource framing, not the profile, so it cannot tell sRGB apart. Most files saved by Photoshop carry a profile
and therefore show the prompt.

The rows marked new were silent before PEWORK-1334. Files that contain them, and nothing else on the list, now show the
prompt.

## Silent losses

| In the file                                         | What happens                    | Why there is no warning yet                                                                        |
| --------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------- |
| Saved alpha or spot channels in a layered file      | Dropped                         | Channel count and names cannot safely be told apart from ordinary merged transparency              |
| Saved paths                                         | Dropped                         | The codec skips the resource without a log                                                         |
| Pixel data cut short                                | Missing samples stay zero       | `psd-preflight.test.ts` pins silence for a layer; a composite shows only the "No leaf layers" text |
| Photoshop Background                                | Ordinary unlocked layer         | The importer does not look for it; see `psd-background.ts`                                         |
| Slices                                              | Dropped                         | Not known here how to tell user slices from a default one                                          |
| XMP metadata, layer color label                     | Dropped                         | No effect on pixels                                                                                |
| Resolution that is malformed, or differs by axis    | Dropped; a usable one is kept   | No effect on pixels; see `document-resolution.ts`                                                  |
| Video layer source (from reading the code, no file) | Only the raster preview is kept | The importer does not check `pixelSource`, and the codec cannot write a fixture                    |

Whether to offer anything beyond the existing prompt, such as opening the merged composite instead, is an open product
decision.
