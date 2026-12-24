# Brief: filter registry invariants, determinism scan and the derived Gallery catalog

- Work item: PEWORK-1030 (FLT-INVARIANTS1), filters hardening programme (audit C slices G-INV, SCAN-ALL, and the
  catalog half of GAL-V2; findings M1, M4, L2).
- Status: tests and one pure module, plus one registry line: Surface Blur now declares `isIdentity` at Threshold 1.
  No filter's arithmetic and no stored format changed.
- Code: `src/filters/filter-gallery-catalog.ts` (new); `src/filters/filter-stack.ts` (version 1 types split from the
  catalog). Tests: `src/filters/__tests__/filter-registry.invariants.test.ts`,
  `src/filters/__tests__/filter-determinism-scan.test.ts`, `src/filters/__tests__/filter-gallery-catalog.test.ts`.

## Contract

**Invariants (G-INV).** One parameterised suite runs over every entry of `FILTER_REGISTRY`, every stored algo of
each, at the default, all-minimum, all-maximum and one hand-picked interior (`MID`) setting. It checks the
following.

- Coverage: every registered type has an independent oracle in the file (`ORACLES`, written from the module
  header's formula) or a row in `UNCOVERED` with its reason, plus a `BEHAVIOUR` row and a `MID` row. Registering a
  filter without them turns the suite red. Today only Surface Blur is `UNCOVERED`: its weights take a square root
  in doubles, so a byte-exact oracle would transcribe the code, and its independent oracle agrees within ±1.
- Output shape: a new `Uint8ClampedArray` of the input's length, input untouched, bit-identical on a second run,
  and sizes 1×1, 5×1 and 1×5.
- Oracle equality: on the fixed image, and on 40 seeded random images and settings per type. Half of those images
  are nearly transparent, which is where premultiplied rounding reaches the colour bytes.
- Halo sufficiency: the output at a pixel equals the filter's output on just that pixel's ±halo window. Changing
  every pixel at distance halo + 1 changes nothing there. Small halos are checked on a square image, large ones on
  a strip along each axis, each on a smooth image and on a noise image. Interior pixels and the first and last
  three on each side are checked; at the edge the crop runs from the edge to ±halo, so clamping is covered.
- Halo tightness: cropping one pixel less must change some output, except where `NOT_TIGHT` says why not. Gaussian
  radius 0.1, whose outer taps quantize to 0, is one such case, and so is Surface Blur at Threshold 1.
- Transparency: transparent black maps to a pinned pixel. Colour hidden under alpha 0 never changes a visible output
  pixel. A flat image, semi-transparent and alpha 1 included, maps to the hand-computed pixel: itself, the inverted
  colour, or 128 grey.
- Alpha is kept, or stays within the window's alpha range.
- Selection, through `applyFilterStackV2Cpu`: mask 0 gives the original bytes and 255 the filter's bytes. Values in
  between follow the premultiplied replacement formula of `replaceByCoverage`, re-written as an oracle. A
  two-filter stack applies coverage once, after the stack.
- Identity: every setting `isIdentity` accepts returns the bytes unchanged.
- The sliced form joins to `cpu`'s bytes. A `run` GPU form, given a runner whose `gaussianBlur` is the CPU Gaussian,
  gives `cpu`'s bytes.
- A sha256 pin per type, algo and setting on one fixed 24×20 image.

**Pins are justified, not regenerated.** For an oracle-covered type, the same run is first asserted equal to the
oracle, so the pin is the oracle's hash. Surface Blur's pins are self-pins and say so. Pins that equal the fixture's
own hash (`FIXED_SHA`) are identities, each annotated. A stored algo never changes its bytes. A failing pin is never
"fixed" by editing it: changed arithmetic is a new algo with new pins. A deliberate fixture or setting change re-pins
in the same commit, after the oracle assertions pass. The test file's header has the procedure.

**Determinism scan (SCAN-ALL).** The module list is derived. It is every `.ts` in `src/filters`, plus every module
outside the directory that one of them imports for a value (`tools/invert.ts`, `util/studio-filters.ts`,
`util/defringe.ts`, `util/blend-mode-registry.ts`), plus `tools/filter.ts`. The list is pinned, so a new kernel import
is noticed, and it is scanned either way. A relative import that resolves to no file (as written, or with `.ts`,
`.tsx` or `/index.ts`) fails the scan instead of being skipped. One hop only: `util/selection.ts` (the coverage mask,
reached through `tools/invert.ts`) is deliberately unscanned, because it decides which pixels are replaced, not a
filter's bytes.

The scan works on code only. Comments are removed by the TypeScript printer, not by a regular expression, so a `//`
inside a string or a `/*` inside a line comment cannot hide code. It bans:

- any `Math` function outside the exact set (`floor ceil round trunc abs min max sign imul clz32 fround`), `Math` used
  any other way, and `**`. The `Math` constants (`PI`, `E`, `LN2`, ...) are allowed: the specification fixes each to
  one Number value;
- `Date.now`, `new Date`, `Date()`, `performance.now`, and `crypto.getRandomValues` or `randomUUID`;
- assignment to `.filter` (including `+=`, `??=`, `||=`, `&&=`), and `toDataURL` or `toBlob`;
- the same members by bracket name (`x['now']`, `x['filter']`, ...), `eval` and `new Function`;
- `Intl`, `toLocale*` and `localeCompare`;
- dynamic `import()`, `require()`, `globalThis`, `self`, `window`, and a bare `Date` or `crypto`, any of which would
  hide the members above.

Exceptions are an `ALLOWED` table with exact counts and reasons. The table holds the sliced runner's clock (it
schedules slices and never decides bytes), Surface Blur's one `Math.sqrt` and its memory-estimate `**`, and Soft
Light's one `Math.sqrt`. The old hand-written list in `filter-registry.test.ts` is removed. It missed Mosaic, Offset,
Min/Max, Custom Kernel and Fade.

**Gallery catalog (GAL-V2, catalog half).** `FILTER_CATALOG` is now `deriveFilterCatalog(registry, menu, v1 types)`,
in `filter-gallery-catalog.ts`. It lists the following.

- The version 1 stack types, usable. Today that is Invert only.
- The Filter menu's synchronous filters (Gaussian Blur, Unsharp Mask, High Pass, Reduce Color Fringing), disabled. Each one's reason names
  its menu command, for example "Use Filter ▸ Blur ▸ Gaussian Blur… instead: the Filter Gallery can only stack Invert
  until it writes version 2 filter stacks." Reduce Color Fringing's menu command needs the GPU, so its reason can
  point at a command that is itself disabled.
- Nothing else. The Brightness/Contrast and Gradient Map placeholders are gone, as they are in no registry (audit
  decision D2's default). Box Blur and the CPU-sliced filters are not listed.

`FILTER_STACK_V1_TYPES` in `filter-stack.ts` is now the version 1 type list, frozen. The catalog had doubled as that
list before. The catalog lives in its own module because `filter-stack.ts` importing the registry would make an
import cycle (registry → `webgl2-filter-runner.ts` → `filter-stack.ts`) that throws at load time.

## Findings

- **Surface Blur at Threshold 1 is the identity (fixed here).** Its range weight is non-zero only at tonal distance
  0, so it weighs only identical pixels. The registry offered Threshold 1 to 255 "because 0 would be the identity"
  but declared no `isIdentity`, so OK at Threshold 1 recorded a history state that changed nothing. The definition
  now says `isIdentity: (params) => params.threshold === 1`. The minimum stays 1, because a stored Threshold 1 must
  keep passing validation on replay. The dialog's OK checks identity before it runs the sliced job, so at Threshold 1
  it runs no job and records nothing.
- **Gaussian-family halos over-declare at radius 0.1 and 0.2.** The halo is ceil(3σ), but the outer taps quantize to 0. This is safe, and only costs apron.

## Not done / handoff

- **Gallery v2 (the other half of GAL-V2).** The disabled entries become usable once the Gallery writes version 2
  stacks through `filterStackForApply`. That changes `useFilterGallery.ts`, `FilterGallery.tsx` and
  `filter-gallery-draft.ts` and is a separate slice.
- **Shared lines touched:**
  - `FilterGallery.tsx`: the import of `FILTER_CATALOG` only.
  - `e2e/filter-gallery-invert.spec.ts`: the one `title` assertion for the disabled Gaussian entry.
  - `filter-registry.test.ts`: the catalog import, the version 1 test, the first test's title, the removed scan, and
    the Surface Blur `isIdentity` expectation.
  - `filter-registry.ts`: one added line, `isIdentity` in `surfaceBlurDefinition`.
- **Needs a browser or GPU (not run here):** `e2e/filter-gallery-invert.spec.ts` (the updated title assertion), and
  every GPU form's byte parity (audit C slice GPU-COMPILE).
