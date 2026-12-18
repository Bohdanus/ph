# Brief: GPU-only filter execution, typed refusal and the runner lifecycle

- Work item: PEWORK-1027 (FLT-GPU-ONLY1), audit A slices A1, A2, A3 and the A12 hygiene that touches them, plus the fixes from its independent review (findings 1-12). Programme decisions: ADR 0011 (written separately by the coordinator).
- Status: Draft for review. Pure TypeScript plus fake-GL tests; nothing here ran on a real GPU.
- Code: `src/filters/gpu-runner-lifecycle.ts` (new, pure), `src/filters/gpu-filter-dispatch.ts` (new), `src/hooks/filter-gpu-refusal.ts` (new), `src/hooks/useGpuState.ts` (new), `src/filters/webgl2-filter-runner.ts` (typed errors, lifecycle wiring). Test fixtures: `src/__tests__/fixtures/oracle-webgl2-runner.ts`, `src/__tests__/fixtures/fake-webgl2.ts`. Small edits to shared files are listed under "Shared files".

## Contract

**A filter-registry entry with a GPU form runs on the GPU or not at all.** Invert (v1 stacks and the v2 entry), Gaussian Blur, Unsharp Mask and High Pass, as filters (the processor, the dialog, the gallery, history replay), never run their CPU function outside a test. The same CPU kernels still run in production outside the filter registry; those are the known exceptions below. Everything the GPU cannot do throws `FilterGpuUnavailableError` (a `FilterShaderError`) with a `reason`:

| reason          | when                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `no-webgl2`     | no context can be had (no `OffscreenCanvas`, `getContext` null or throwing on first use)                           |
| `context-lost`  | the context is lost before or during the run (also: it gives no texture limit), or was lost too often              |
| `out-of-memory` | the GL error flag reads `OUT_OF_MEMORY` after the read, or when a step failed                                      |
| `texture-limit` | a raster side is over `MAX_TEXTURE_SIZE`; refused before any texture exists and before the processor stages pixels |
| `compile`       | a shader did not compile or a program did not link (the driver log is the message)                                 |
| `gl-error`      | any other GL error, an incomplete framebuffer, a missing GL object                                                 |

Each reason maps to the one refusal code `needs-gpu` with a sentence (`filterGpuRefusal`). A GPU that is `blocked` for a reason other than no WebGL2 or losses (a context that could never be built) says so, not that WebGL2 is missing. Errors that are not the GPU's (a `RangeError` for a bad radius or raster) pass through untouched and are not counted.

**Known exceptions: the same kernels outside the filter registry.** These are production CPU paths that are not filters and are out of scope for this card; the source scan pins exactly these importers (`gpu-only-execution.test.ts`, `ORACLE_KERNELS`), so a new one fails a test.

| Path                                       | Kernel                                           | What it is                                                         |
| ------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------ |
| `src/tools/invert.ts` (`invert` processor) | `invertPixels`                                   | Image ▸ Adjustments ▸ Invert, a CPU command, not the Invert filter |
| `src/tools/blur.ts`                        | `gaussianBlurRgba8`                              | the Blur brush, on its own small region                            |
| `src/tools/sharpen.ts`                     | `unsharpMask`                                    | the Sharpen brush, on its own small region                         |
| `runCpuOnlyFilter` (`gpu-filter-dispatch`) | Box Blur, Median, Surface Blur, Dust & Scratches | registry entries with no GPU form; refuses one that has a GPU form |
| `runFilterCpu` (`filter-contract.ts`)      | any `cpu`                                        | the stack oracle; only `applyFilterStackV2Cpu` and tests use it    |

`applyFilterStackV2` has no default `run` any more: a caller names its backend, so leaving it out cannot reach the CPU reference.

**Where the refusal surfaces.**

- The processor (`tools/filter.ts`) checks the GPU (runner, a context still alive, the texture limit) before it allocates its canvas or copies any pixels, for a stack that needs the GPU.
- The dialog (`useFilterDialog`) refuses `needs-gpu` before anything runs, at every layer size, from the lifecycle (`getWebGL2FilterRunner()`, `getGpuState()`); the 65,536-pixel CPU tier (`FILTER_DIALOG_CPU_MAX_PIXELS`) is gone. A preview or OK that fails on the GPU reports that run's own reason instead of `preview-failed` / `commit-refused`: `withGpuRunScope` records the GPU refusal thrown inside the synchronous call (the preview, or the synchronous part of the commit, where the processor runs), so a failure of some other run meanwhile is never blamed on it. No preview runs while OK commits.
- The dialog previews again when the GPU state or its reason changes from outside (`subscribeGpuState`): a loss, a restore. A failure count alone, or a change its own preview or commit caused (the first open creating the context, a failure it reports, a rebuild after a restore), asks for nothing, so a failing preview never asks for itself again.
- The menu (`DesktopHeader`) disables Gaussian Blur, Unsharp Mask and High Pass with the reason once the lifecycle is `blocked`. It probes the GPU once when the Filter menu opens on a document with an image, if nobody has yet; with no image it creates no context. `unknown`, `lost` and `restoring` stay offered: the dialog asks again.
- Undo, redo and history clicks: the processor's throw fails the navigation closed through the existing `catch` in `useHistory.ts` (`History replay is unavailable`, a `HistoryReplayEntryError` whose cause is the `FilterGpuUnavailableError`); the history index, entries and layers are unchanged and the durable status reads `unavailable`. The same navigation succeeds once the GPU is back, and the durable status returns to `current` with no diagnostics (`filter-contract.replay.test.tsx`); no history file needed a change.

**The lifecycle** (`gpu-runner-lifecycle.ts`): `unknown | available | lost | restoring | blocked`; events `created`, `create-failed(reason)`, `contextlost`, `contextrestored`, `run-failed(reason)`; injected clock; frozen snapshots. Two separate bounds:

- **Budget, successful creations only**: at most 3 contexts (or rebuilds after a restore) in any 60 s. A loss that would need a fourth blocks until reload.
- **Failed attempts**: they do not spend that budget. While `lost`, the next attempt waits 2 s after a loss (measured from the loss, not from the creation before it) and after the first failure, then 4, 8, 16 s, capped at 30 s; the 8th failed attempt in a row blocks: from a loss at 0 the attempts fall at 2, 4, 8, 16, 32, 62, 92 and 122 s. A success resets the count. A ten-second GPU outage therefore recovers (attempts at 2, 4, 8 s fail, the one at 16 s succeeds).

Constants: `DEFAULT_GPU_LIFECYCLE_POLICY = { maxCreations: 3, windowMs: 60_000, retryAfterMs: 2_000, maxRetryAfterMs: 30_000, maxFailedCreations: 8 }`. `no-webgl2` on first use blocks at once. A `null` from `getContext` after a context once existed reads as `context-lost`.

**The runner wiring**: `webglcontextlost` (with `preventDefault`, so the browser may restore) and `webglcontextrestored` on the runner's `OffscreenCanvas`; only the current canvas moves the state. Construction (`createVertexArray`) is inside the try: a failure is `create-failed`, never an untyped throw (audit M1). A context lost at creation is a failed creation. After a restore the same runner rebuilds its vertex array and drops its program cache; programs compile again on their next use (lazily). `getError()` is drained (at most 8 reads) at the start of each run (audit M2). A context the runner drops, or one that failed to build, is given back at once with `WEBGL_lose_context` (listeners detached first; never a context already lost), so it does not wait for collection while Chrome caps live contexts.

`gaussianBlurRgba8Accelerated` is GPU-only now: it returns `{ backend: 'webgl2', fallbackReason: null }` or throws the typed error.

## Decisions

1. **One code, six reasons.** `RasterCommandRefusalCode` already had `needs-gpu`; no code is added to the shared union. The reason picks the sentence.
2. **Out of memory and texture limits do not change the state.** They refuse that run; the next, smaller one may succeed. Only a lost context moves the lifecycle.
3. **A dialog with no runner**: blocked reads the reason it was blocked for; lost or restoring reads "the GPU was lost, try again"; otherwise `no-webgl2`.
4. **Tests that drove the processor through jsdom install an oracle stand-in runner** (`oracle-webgl2-runner.ts`); the dialog's lifecycle tests run the real runner on the fake context (`fake-webgl2.ts`). Tests that asserted the CPU fallback were rewritten on purpose to assert the typed refusal and that the oracle is not called (spied).
5. **The source scan** (`gpu-only-execution.test.ts`) finds every way production code could reach an algorithm's `cpu` (a call, `?.(`, `.call`, `.apply`, an alias, a bracket, a destructuring or a destructured parameter; checked against samples of each), allows exactly `runFilterCpu` and `runCpuOnlyFilter`, and pins the importers of the oracle kernels to the allow-list above. One file is exempt, with its reason: `engine/memory/workspace-domain-charge.ts`, whose `cpu` is a byte count.
6. **Mutation checks.** Each rule above has a hand-written mutant that a test kills: the review's 20 mutants of the new logic (the dialog's listener: every notification, its own run, a reason change; a preview mid-commit; attribution by the global last failure; the run scope; failed creations spending the budget; the failure cap; the exponential backoff and its cap; a success resetting the count; a lost context's null texture limit, twice; the context release, and not releasing a lost one; the processor's precheck before staging, and not for an empty stack; `applyFilterStackV2`'s default; the menu probe without an image; the blocked sentence) and 8 bypasses of the source scan injected into a production file (`?.(`, `.call`, an alias, a bracket, a destructuring, a multi-line renamed destructuring, a destructured parameter, a new kernel importer). Four survived the first pass, each now caught by a test added for it.

## Shared files (minimal, for the landing merge)

- `src/tools/filter.ts`: imports; `runFilterOnGpuOrCpu` deleted (now `runFilterAlgorithm` in `gpu-filter-dispatch.ts`); doc comment; the stack read and the GPU check moved before the canvas is made; the v2 call; the v1 path (two lines).
- `src/filters/filter-contract.ts`: `applyFilterStackV2`'s `run` parameter has no default; two doc comments.
- `src/hooks/raster-command-refusal.ts`: `FILTER_DIALOG_CPU_MAX_PIXELS` and `filterDialogGpuRefusal` deleted (moved without the CPU tier to `filter-gpu-refusal.ts`).
- `src/hooks/useFilterDialog.ts`: imports; the `cpuMaxPixels` option became `gpuState`; the `needsGpu` block in `buildArgs`; `runningRef`, `asOwnRun` and `gpuRunRefusal`; the preview and the commit run inside `withGpuRunScope`; no preview while committing; one effect subscribing to the GPU state.
- `src/components/DesktopHeader/DesktopHeader.tsx`: two imports, `useGpuState(openMenu === 'filter' && hasImage)`, and one `??` term in `filterCommandRefusal`.
- `src/contexts/__tests__/architecture-workspace-session-contract.test.ts`: the module-state census, five runner and dispatch entries (`instance`, `hadContext`, `lifecycle`, `gpuStateListeners`, `runScope`) replace two; count 39 to 42 on main.
- `e2e/skip-baseline.json`: three entries for the `test.fixme` tests below.

## Not done / handoff

- **e2e rewrites on local hardware (TODO).** Three Chrome tests asserted the removed CPU fallback. They are `test.fixme` (bodies kept, one-line reason) and listed in `e2e/skip-baseline.json`, so the CI skip check expects them:
  1. `e2e/filter-gaussian-webgl2.spec.ts`, "falls back to the CPU from the original input: no WebGL2, too large, context lost mid-run": rewrite as three refusals (`no-webgl2`, `texture-limit`, `context-lost`) from `gaussianBlurRgba8Accelerated`, input untouched.
  2. `e2e/filter-gallery-invert.spec.ts`, "without WebGL2 the preview and Apply run on the CPU and give the same pixels": rewrite as the gallery refusing (today the generic `preview-failed`, see below) with nothing applied.
  3. `e2e/filter-gaussian-dialog.spec.ts`, "without WebGL2 a photograph is refused with its reason, …": the dialog sentence changed, and opening the Filter menu now blocks the lifecycle, so the menu item is disabled with its reason before the dialog can open; assert that.
- **CI and WebGL2**: neither `playwright.config.ts` nor `.github/workflows/ci.yml` passes a GPU flag (`--use-angle`, `--enable-unsafe-swiftshader` and the like); the suite runs headless on hosted Linux, Windows and macOS runners. The specs that assert backend `webgl2` (`filter-contract-v2.spec.ts`, `filter-sharpen-dialog.spec.ts`, `filter-gallery-invert.spec.ts`) imply headless Chrome there gives WebGL2, presumably through SwiftShader (`gpu-verification-harness.spec.ts` checks for that renderer under its software profiles). Not verified here.
- **Filter Gallery** (`useFilterGallery.ts`, another lane). Its preview goes through `tempUpdateLayer`, which catches the processor's error and returns false, so `filterGpuRefusalForError` cannot see it there. What it needs: either a lifecycle check in its `buildArgs` (as `useFilterDialog` does with `filterDialogGpuRefusal`, before anything runs), or the per-run reason (`withGpuRunScope` around `tempUpdateLayer`), plus disabling `Filter ▸ Filter Gallery…` when the lifecycle is `blocked`. Until then its v1 Invert without a GPU shows the generic `preview-failed`; accepted for now.
- **A dialog left refused after a loss** previews again only on a state change from outside (a restore) or a new value; a context replaced rather than restored after the backoff is not noticed until then.
- **Needs local hardware**: that `webglcontextlost` / `webglcontextrestored` fire on `OffscreenCanvas` in this Chrome and how long a restore takes; that the restored runner is byte-identical to the oracle; whether real drivers raise `OUT_OF_MEMORY` or lose the context under memory pressure; whether the budget and backoff fit a real GPU process restart; that `loseContext` on a dropped context frees it.
- A4-A11 (admission, memory plan, stress harness, profiles) are other slices.
