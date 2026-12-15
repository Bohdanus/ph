# PEWORK-153: filter intake, one working filter (Invert)

**Status: needs independent review before landing.** Pushed to `origin` as a task branch only.
Not merged to `main`, and not pushed to the mirror.

- Base: `main` = `origin/main` = `mirror/main` = `d95506eda5b62449cfb7e57d8aeecdfd165a907c`
- Branch: `task/filter-intake-20261208-20261208` (head SHA is recorded on PEWORK-153 and in the commit
  that carries this file)
- Proposal reviewed: `impl/ai-filters-phase1-20261123`. Reviewed head `1b686324`; mirror head when
  checked `3fa32c7df1`.

## Task 1: ADR claims

The branch ADR `docs/adr/0002-filter-system-hardening.md` is brought in as
[`docs/adr/0004-filter-system-hardening.md`](../adr/0004-filter-system-hardening.md).

- **Status:** changed from Accepted to **Proposed**.
- **Number:** 0002 collided with `0002-everyday-parity-bar.md` on the branch and on `main`, and
  `main` also holds 0003, so it is now **0004**.
- **Claims:** the ADR has the full table with evidence.

| Claim                                         | Verdict                                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Luminance → Rec.709 "globally, 99/99"         | False: the worker still has the old weights 52 times                                                 |
| Epsilon guards (Burn, Dodge, Divide, Reflect) | False in effect: present, but `BLEND_MODE_FRAGMENT` does not compile. Reflect(0, 1) returns 0, not 1 |
| Camera Raw exposure `pow(2.0, u_exposure)`    | False: the slider runs −400…400 and is passed unscaled, so 2^400 overflows                           |
| Premultiplied alpha in blend modes            | False: does not compile. By analysis, a transparent blend layer turns the base black                 |
| Smart Sharpen "verified"                      | Untested: no evidence cited                                                                          |
| TypeScript and lint clean                     | Untested on the branch                                                                               |
| Filter unit tests 36/36                       | False as stated: neither head has a test file under `src/filters`                                    |
| All shaders compile                           | False: 36 of 104 fail to compile in Chrome 156 (listed in the ADR)                                   |
| Neural filters use the AI pipeline            | Untested. The probe below finds dispatch and cold init broken                                        |

## Task 2: reported failures, reproduced

I ran the handoff package's probe (`nemotron-filter-handoff`, zip sha256 `09b7b229…`, SHA256SUMS
all OK) against both heads. **Both fail 10 of 10, with the same results**:

| Check                   | What the branch does                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| graph-order             | Runs Output, Brightness/Contrast, Invert, Source: consumers before inputs                         |
| graph-add-wiring        | Adding a filter leaves Source and Output unconnected (`null`, `null`)                             |
| metadata-controls       | Panel updates do not reach the filter (enabled, opacity, blend mode and mask unchanged)           |
| snapshot-map            | A snapshot holds `{}`: `Map`s are lost through JSON                                               |
| history-restore         | Throws `parsed.nodes is not iterable`                                                             |
| processor-sync-contract | The tool returns a Promise, and callers fail with `toolResult is not iterable`                    |
| ai-template-dispatch    | All 15 `isAI` templates are unrecognised by renderer dispatch                                     |
| classic-shader-mapping  | Registered classic filters with no shader (gradient-map, noise.reduce, noise.median, sketch.*, …) |
| ai-cold-initialization  | Cold inference never reaches the lazy initializer ("ONNX Runtime Web not available")              |
| inpaint-shape           | The LaMa tensor has 327,680 values for shape [1, 4, 256, 256] = 262,144                           |

**Later commits fixed none of these.** The six first-parent commits after `1b686324` are:

- two merges of `main`;
- Draw HiDPI, PNG round-trip, Move redo and macOS blank-affine fixes (the ADR's Sprint 2 list).

None touches `src/filters`.

## Task 3: Invert end to end

No proposal code was carried over. It was a clean reimplementation, shaped by the failures above:

- **Plain stack, not a graph** (`src/filters/filter-stack.ts`). It holds
  `{ version: 1, filters: [{ id, type, enabled }] }` in order. It survives JSON, `structuredClone`,
  history args and reload unchanged, and has no port bookkeeping. It answers graph-order,
  graph-add-wiring, snapshot-map and history-restore. `normalizeFilterStack` treats stored input
  as untrusted: it drops unknown, unavailable, malformed and duplicate entries and caps the
  length at 16.
- **Synchronous processor** (`src/tools/filter.ts`). It returns a `ToolResult` tuple like every
  other raster processor, which answers processor-sync-contract. It is registered as
  `commit: 'raster'`, replayed as `raster-processor`, and selection-aware like Invert and Curves.
- **WebGL2 runner** (`src/filters/webgl2-filter-runner.ts`):
  - an integer pipeline from start to finish (RGBA8UI textures, `usampler2D`, `texelFetch`,
    `uvec4` output, integer readback);
  - a full-screen triangle built from `gl_VertexID`;
  - a program cache per type, with uniform locations cached per program object;
  - compile and link failures throw with the driver log.

  The GPU result equals the CPU reference byte for byte, so replay on a device without WebGL2
  (or after a GPU failure) restores the same pixels.

- **UI.** A new top-level **Filter ▸ Filter Gallery…** menu. The options-bar panel has:
  - Add (Invert only);
  - per-entry show/hide, move up/down and delete;
  - a live preview through `tempUpdateLayer`;
  - **Apply**, which records one `TOOL_ACTION`;
  - **Cancel**, which drops the preview and records nothing.

  Unavailable filters are listed and disabled, with the reason in the tooltip. Filters refuse the
  bedrock layer and a layer holding another tool's preview, as Invert does.

- **Registration.** Done the way the Curves commit `744665603a` did it: tool types, settings,
  toolsMap, icon, toolbar mapping, descriptions, tooltips and the regenerated `docs/TOOLS.md`.

### Files changed

- **New:**
  - `src/filters/filter-stack.ts`, `src/filters/webgl2-filter-runner.ts`
  - `src/tools/filter.ts`, `src/hooks/useFilterGallery.ts`
  - `src/components/ToolbarsRight/FilterGallery/FilterGallery.tsx`
  - `src/assets/tool-icons/currentColor/filter.svg`
  - `src/filters/__tests__/filter-stack.test.ts`, `src/tools/__tests__/filter.test.ts`
  - `e2e/filter-gallery-invert.spec.ts`
  - `docs/adr/0004-filter-system-hardening.md`, this report
- **Modified:**
  - `src/components/DesktopHeader/DesktopHeader.tsx` (Filter menu)
  - `src/contexts/tool-types.ts`, `src/tools/settings.ts`, `src/util/settings.ts`
  - `src/tools/toolProcessors.ts`, `src/tools/toolsMap.ts`
  - `src/components/SidebarLeft/{toolIcons.tsx,types.ts}`, `toolbar-mapping.ts`
  - `src/tools/descriptions/{transform.ts,tooltips.ts}`, `docs/TOOLS.md`
  - roster pins in `tool-processors.test.ts`, `toolIcons.test.tsx` and `toolDescriptions.test.ts`

### Commands and results

| Command                                                                                                                                                                       | Result                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run tsc`                                                                                                                                                                 | clean                                                                                                                                                |
| `npx eslint` on every changed file                                                                                                                                            | clean                                                                                                                                                |
| `npm run build`                                                                                                                                                               | exit 0                                                                                                                                               |
| `npx vitest run src/filters src/tools/__tests__/filter.test.ts src/tools/__tests__/tool-processors.test.ts src/tools/descriptions src/components/SidebarLeft toolbar-mapping` | 25 files, 635 passed, 13 expected-fail                                                                                                               |
| `npx vitest run src/components/DesktopHeader toolbar-mapping.test.ts src/util/__tests__ src/contexts/__tests__/history`                                                       | 96 files, 3371 passed, 119 expected-fail                                                                                                             |
| `npm test` (full unit suite)                                                                                                                                                  | 507 files: 15,338 passed, 199 expected-fail, 29 skipped. The first run had 3 failures; on the committed tree all 3 pass on re-run (see the next row) |
| re-run of the 3: `skills-mirrors.test.mjs`, `StoreContext.boundary-gates.test.ts`, `text.test.ts`                                                                             | 3 files, 165 passed                                                                                                                                  |
| `npm run test:e2e -- e2e/filter-gallery-invert.spec.ts --workers=1` (Chrome for Testing 156.0.8078.80)                                                                        | 2 passed at the first push; 4 passed after the review round (autosave-draft and no-WebGL2 tests added)                                               |

**What the e2e asserts:**

1. **In the browser's own WebGL2.** The runner compiles and links. On 64×32, 3×2 and 1×7 rasters
   with random partial alpha plus fully transparent and fully opaque pixels, with and without a
   coverage mask, and with Invert once and twice, it gives **0 byte mismatches** against the CPU
   reference. Alpha is untouched, and single-Invert passes change pixels, so it is not a
   pass-through.
2. **The user path, on the 800×600 (non-square) document:**
   - Ctrl+A, Ctrl+J copies the backing to a layer.
   - Filter ▸ Filter Gallery opens the panel. Gaussian Blur is disabled, with a "Not available yet"
     tooltip.
   - Add Invert gives one entry, and the preview goes black. The app's own module reports the
     `webgl2` backend.
   - Hide shows the original and Show shows the preview again.
   - **Cancel** restores white, empties the stack and leaves the History row count unchanged.
   - Add, then **Apply**, gives black and **exactly one** new History row, labelled `filter`.
   - **Undo** gives white and **redo** gives black, with no extra rows.
   - After autosave, **reload and Recover** keep the inverted layer.

The shader's integer coverage blend has its own unit test. It runs all 256 values × 256 coverages
against the CPU `invertPixels` (0 mismatches) and pins the GLSL lines it transcribes.

## Untested, or tested only partly

- **Transparency in the UI flow.** The UI path uses an opaque layer. Transparent and partly
  transparent pixels are covered in the real-browser GPU test and the processor unit test, not by
  opening a transparent file in the UI.
- **Save/reopen through a file.** "Reopen" is autosave recovery. Recovery opens the stored document
  as a new one-row history, as it does for every tool on `main`, so the reopened pixels come from
  the stored document, not from replaying the filter args. Replay from stored args is exercised by
  redo. A PSD or PNG save-and-open was not run for this slice.
- **WebGL2 missing, or context loss, in a real browser.** The CPU fallback and the GPU-failure
  fallback are unit-tested with a stubbed context only.
- **The FilterGallery component** was first covered by the e2e only; the review round added `FilterGallery.test.tsx` (button wiring, labels, double Apply).
- **Platforms.** Windows and macOS were not run: Linux, WSL, Chrome 156 only. HiDPI projects were not
  run.

## Open questions for the reviewer

1. **Menu placement.** Photoshop has no Invert in the Filter Gallery: it is Image ▸ Adjustments ▸
   Invert, which `main` already has, and that is noted in the tool description. Invert was the
   filter PEMSG-617 chose for the slice. Keep it as the gallery's first filter, or swap it for
   the first real gallery filter once one is verified?
2. **History row on tool switch.** Leaving the Marquee to open the gallery records a `Selection`
   History row. Opening Image ▸ Adjustments ▸ Curves does the same on `main` today, so this slice
   did not introduce it. Is it intended?
3. **The proposal's other ~128 filters.** Should each come in through this stack and runner, one
   verified filter at a time, with its own GPU-vs-CPU test, as the catalog's disabled entries
   assume?

## Addendum 2026-12-09: review round before landing

Reviewers: Dot's v3 hardening supplement (document 6), a free Upstage: Solar Mini 4.5 read-only review of the
filter sources, and a Sonnet review of the final diff. Every free-model finding was checked against the
code before acting.

| Finding                                                                          | Verdict                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Move buttons swapped (the ↓ button moved the entry toward the top)               | **Real, fixed.** Up now moves toward index 0; covered by `FilterGallery.test.tsx` (wiring and labels)                                                                                                                                                                    |
| Apply stays enabled while the async commit runs, so a double click commits twice | **Real, fixed.** A ref guard plus a disabled button; covered by a unit test that clicks twice                                                                                                                                                                            |
| `createSelectionAlphaMask(selection, size, selection)`                           | **False.** The same call is in the `curves` processor in `src/tools/curves.ts`; the third argument is the snapshot fallback                                                                                                                                              |
| `previewLayers.current` read from store state                                    | **False.** The store exposes the ref; the e2e preview/Cancel/Apply flow depends on it and passes                                                                                                                                                                         |
| The shader test never runs WebGL2                                                | Already covered: the e2e test compiles and links the real shaders and compares bytes with the CPU path                                                                                                                                                                   |
| Gallery draft leaking through autosave (Dot's P0 hypothesis)                     | **Not reproduced for Cancel.** New e2e: draft previewed for 14 s, Cancel, 14 s, reload, Recover restores the original pixels. A reload with the gallery still open restores the draft, as it does for every previewing tool (autosave snapshots live previews by design) |
| No-WebGL2 browser                                                                | New e2e overrides `OffscreenCanvas.getContext('webgl2')` to null: the preview and Apply run on the CPU backend and give the same pixels                                                                                                                                  |

Still not tested: context loss in the middle of a run, saving and reopening a real PNG or PSD file,
UI-level transparency, and Windows or macOS. Only one filter is available, so two-entry ordering is
checked by the pure `moveFilter` unit tests and the button wiring, not end to end.
