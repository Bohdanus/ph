# PSD metadata qualification (PEWORK-1335)

Scope: research and fixtures only, against `ag-psd` 31.0.3. See [PSD import losses](PSD-IMPORT-LOSSES.md) for the
existing PEWORK-1334 warning inventory. This qualification isolates profile identity, encoded pixels, resolution,
layer protection and Background; it does not change the codec, importer, exporter, warning policy, recovery or
editor models. No Photoshop-produced file, native rendering or cross application round trip has been measured.

## Source and measured boundary

Adobe's [file format specification](https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/) describes image
resources 1005 (resolution), 1039 (embedded ICC bytes) and 1041 (intentionally untagged flag), transparency channel
ID -1 and the layer protection setting `lspf`. Adobe's
[color profile explanation](https://helpx.adobe.com/photoshop/desktop/adjust-color/color-profiles/change-a-documents-color-profile.html)
distinguishes assigning a profile (numeric samples stay fixed) from converting to preserve appearance (samples can
change). Its [layer protection reference](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/transform-manipulate-layers/lock-layers.html)
distinguishes partial locks for transparent pixels, content and position from full protection. Its
[resolution explanation](https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/resize-adjust-resolution/image-size-resolution-and-resampling.html)
separates pixel count from print size and density.

The executable corpus is `src/contexts/__tests__/psd-utils.metadata-qualification.test.ts`; it reads files with the
real codec, calls application `loadPsd` and `savePsd`, checks resource bytes outside the codec, and verifies decoded
layer metadata and exact raster samples. The test canvas only copies equal-size opaque strips at the origin: it
cannot validate color-managed display, compositing, clipping, transparent editing, or the real browser graphics stack.
These are **current-behavior characterizations, not acceptance tests for the desired metadata policy**.

| File distinction                                                                 | Synthetic proof                                                                                                                       | Current application projection                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embedded standard sRGB versus synthetic wide RGB, identical encoded 8-bit RGB    | Distinct real ICC resource bytes, exact same encoded samples; external conversion reference differs                                   | Both become unchanged RGB numbers with a dropped-profile warning (sRGB is not recognised yet); both export without resource 1039                                                                                      |
| Absent profile versus intentionally untagged                                     | Resource 1041 present and true only for the latter; codec reads it                                                                    | Same unchanged samples; only the untagged file warns; export omits the flag                                                                                                                                           |
| Tagged grayscale                                                                 | Real gray ICC resource, single raw channel, external reference differs from byte replication                                          | RGB channel replication, profile, grayscale and flattened-composite warnings; no profile survives export                                                                                                              |
| Tagged 72 and 300 PPI                                                            | Resource 1005 survives byte-for-byte, same strip and dimensions                                                                       | Resolution survives; embedded profile independently disappears. Broader resolution proof already in `psd-utils.resolution.property.test.ts`                                                                           |
| Transparency / image / position / all / unlocked                                 | Distinct codec descriptors and header transparency flag; independent hidden position-locked layer                                     | All partial protections become one full lock with warning. Export sets the header transparency flag and composite/position protection for all locked layers; `lspf.transparency` itself is false. Visibility survives |
| Bottom without transparency channel versus equally opaque bottom with channel -1 | Paired files use the same name, coordinates and pixels; only the writer's Background option differs; raw channel IDs distinguish them | Neither becomes an app Background on bare PSD import. The existing v1 sidecar marks the app's own recovery case; export includes channel -1 even with sidecar, and the marker is still required on recovery           |

`ag-psd`'s `imageResources` handler for 1039 is gated by `MOCK_HANDLERS`; it does not expose a production ICC
descriptor. Its 1041 and `lspf` handlers do run. In `psd-utils.ts`, `ownLock` projects the input flags to a boolean
and `savePsd` emits coarse protection; `markedBackgroundLayer` and `psd-background.ts` constrain sidecar recovery.
Do not infer native Background identity from the opaque pixels, layer name, layer position alone, or the lock flag.
Keep the PEWORK-259/408 versioned marker contract, including invalid-marker and hidden-recovery controls.

## Profile fixture provenance

These are generated technical ICC profiles, not copies of a vendor's proprietary profile files. The fixture
`src/contexts/__tests__/fixtures/psd-metadata-profiles.ts` embeds the generated bytes in base64 to avoid filesystem
or color-engine dependencies in Vitest.

- sRGB: LittleCMS built-in `cmsCreate_sRGBProfile` via Pillow `ImageCms.createProfile('sRGB')` (LittleCMS 2.19).
  588 bytes; SHA-256 `ee41a5b0080f2251a8adcda7d99235bbe2eb64857fb5ce045fe303130fea9da1`.
- Synthetic wide RGB: system LittleCMS 2.16 `cmsCreateRGBProfile`, white xy (0.3127, 0.3290), primaries R
  (0.64, 0.33), G (0.21, 0.71), B (0.15, 0.06), each Y=1, shared `cmsBuildGamma` 563/256; save using
  `cmsSaveProfileToMem`. 568 bytes; SHA-256 `956415e2449db2a21e25bdba1f60d9d0b2fb8c6b33064b9bb5a8dfd0e71034ad`.
  Its primaries and transfer exponent serve as a wide-gamut control, not an Adobe RGB (1998) file or native reference.
- Gray: system LittleCMS 2.16 `cmsCreateGrayProfile` with `cmsD50_xyY` and `cmsBuildGamma` 1.8.
  348 bytes; SHA-256 `aa865a15f264ec0d228dcf0032451b65892e40e4a05f63af1f2859578f1dcbce`.

The exact pinned bytes were opened using Pillow `ImageCms.getOpenProfile(BytesIO(profile_bytes))`, applied to a
one-row RGB or L image via `ImageCms.profileToProfile` into the pinned sRGB profile, relative colorimetric intent,
flags=0 (no BPC), outputMode='RGB', 8-bit. The sRGB control passed unchanged. The recorded reference is for this
engine/settings only; flags, quantization and other engines can differ. The app does not run this conversion.

| Encoded RGB   | Wide RGB converted to sRGB | RGB assigned sRGB (unchanged) |
| ------------- | -------------------------- | ----------------------------- |
| 80, 140, 100  | 9, 141, 98                 | 80, 140, 100                  |
| 150, 100, 60  | 167, 100, 55               | 150, 100, 60                  |
| 64, 128, 192  | 0, 129, 196                | 64, 128, 192                  |
| 128, 128, 128 | 129, 129, 129              | 128, 128, 128                 |

The gray inputs 32, 96, 160, 224 converted to neutral sRGB 43, 115, 176, 230 respectively. Recompute the numeric
reference from the embedded bytes when qualifying a replacement engine; do not generate the reference by using the
app's current rendering path. Header ICC dates and profile descriptions may differ between generator releases; keep
the captured bytes and hashes until deliberately updating the fixture.

## Required native evidence before policy or runtime changes

Use an authorized native Photoshop workstation, recording exact app/OS build, installed profiles (save profile
description and hash), color policy, conversion engine, intent, BPC, dither and whether an embedded profile is saved.
Use self-authored strips, not existing artwork. Preserve each original PSD plus SHA-256, structural resource and
channel manifest, numeric pixel readouts and independently exported converted PNG where applicable.

1. Make 8-bit sRGB and actual Adobe RGB (1998) files containing the same RGB numbers from the table. Use assignment
   to vary the profile without changing numbers. Convert a duplicate to sRGB using recorded engine, relative
   colorimetric intent, BPC off and dither off. Record decoded samples for original and converted files; compare to
   the native converted reference rather than a screenshot of a color-managed desktop. Include an in-gamut and
   clipped sample; do not expect agreement with LittleCMS to be bit-identical.
2. Save an explicitly untagged file and a file with no embedded profile. Open both under recorded preserve/ask/working
   profile policies, capturing resource 1041 and the selected behavior. Add grayscale with native embedded gray
   profile; record native sRGB conversion separately from replication.
3. Save identical raster geometry at 72 and 300 PPI with resampling disabled; confirm encoded pixels and dimensions
   remain constant while the PPI changes. Reopen, resave, and compare the resource against the existing PPI proof.
4. Save a genuine native Background and a normal opaque bottom layer also named Background, with identical pixels.
   Record actual channel set and metadata; rename or hide the ordinary layer as a negative control. Save native
   individual locks and all-lock (including hidden and partially transparent layers), inspect header bit and
   `lspf`, reopen and test what paint, erase and move actually permit. Capture edit restrictions and the versioned
   app recovery marker as separate contracts; never use apparent opacity to infer Background.
5. Keep 16/32-bit, CMYK, Lab and PSB outside this qualification, explicitly rejected until separately admitted
   and measured. Existing decoder/preflight suites cover the current rejection boundary.

For the owner of the subsequent runtime change: first bound any resource scan by the already-admitted file range
and distinguish absent, malformed, explicitly untagged, recognized sRGB and non-sRGB/unknown profiles. Until a
profile conversion/retention path is qualified, warn or refuse explicitly rather than silently claim appearance
preservation. Resolve profile and untagged policy with the product owner before stamping sRGB or preserving bytes;
preserving raw ICC bytes after changing samples is not fidelity. Keep independent lock dimensions and visibility
distinct through the document model, history, editing guards and export rather than adding another competing
Background or lock authority. If the editor cannot support an independent flag, the existing explicit warning is
safer than silently relaxing protection. Move these characterization assertions to the new admitted behavior with
new native evidence when that implementation lands.
