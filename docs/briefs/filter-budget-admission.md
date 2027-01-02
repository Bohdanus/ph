# Filter memory plan, admission, stack bound, replay freeze guard and budget profile (PEWORK-1028)

Audit A slices A6, A4, A5 (the bound, not fusion), A8 and the schema/validator part of A11. All five are new
pure modules under `src/filters/`. Nothing in the app imports them yet, so this changes no behaviour until the
wiring below lands. The programme decisions are in ADR 0011 (no CPU fallback, admission inactive until a
qualified profile exists, replay never refused by admission, 2 s replay freeze ceiling).

**Precondition for the wiring: PEWORK-1027 first.** The CPU bound below is valid only once PEWORK-1027 (A1/A2: the
typed GPU-only refusal, the CPU fallback after a `FilterShaderError` removed from `tools/filter.ts`) is on main.
Until then a failed GPU run falls back to the CPU reference, which allocates outside this plan (the CPU Gaussian
holds about 20N more). The admission wiring must not land before it.
Met since: PEWORK-1027 has landed, and a filter with a GPU form no longer falls back to the CPU.

## Contract

| Module                     | Entry points                                                                                                                                   | Never throws on hostile input |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `filter-memory-plan.ts`    | `planFilterPeak(request)`, `planFilterStackPeak({stack, width, height, hasSelection, rasterMask?})`                                            | yes, typed refusal            |
| `filter-admission.ts`      | `admitFilterRun({plan, profile, live, purpose})`, `admitFilterStack(...)`, `gateFilterDialogRun(request)` (the seam), `setFilterBudgetProfile` | yes                           |
| `replay-cost.ts`           | `estimateReplayMs(stack, pixels, backend)`, `replayFreezeVerdict(...)`, `REPLAY_FREEZE_CEILING_MS = 2000`                                      | yes                           |
| `filter-budget-profile.ts` | `qualifyFilterBudgetProfile({profile, expectedDigest, receipts, observedFingerprint})`, `readFilterStressReceipt`, `filterBudgetDigest`        | yes                           |

Every module reads a caller's object once, from own data properties only. On a plan or a profile an accessor or a
Proxy trap is never called: those are accepted only by `WeakSet` brand, unread. A caller's `stack` is data, read
exactly once by the strict reader (`readStoredFilterStack`), which does call a getter on it that once. Every output is frozen. Byte arithmetic uses the workspace ledger's `checkedMul`
and `checkedAdd`, so a size whose bytes are not a safe integer is an `overflow` refusal. Only the planner's own
plans (a `WeakSet` brand) and only the qualifier's own profiles are accepted downstream. A hand-built
`{ qualified: true }` or `{ ok: true, gpuBytes: 0 }` is not accepted.

### The plan (A6), re-derived from the code

N = width x height. Every GPU texture of one runner call lives until `RunResources.dispose()`, so the peak is the
sum of what the call creates.

| Path                                   | GPU textures at the high-water mark                                               | CPU (JS heap and canvas)                                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Invert v2 (`runFragment`)              | source 4N + target 4N + pack 4N = **12N**                                         | readback 4N                                                                                                            |
| Gaussian (`gaussianBlur`)              | source 4N + weights 4·taps + RGBA16UI 8N + result 4N + pack 4N = **20N + 4·taps** | readback 4N, weights upload 4·taps                                                                                     |
| Unsharp Mask, High Pass                | as the Gaussian                                                                   | + combine output 4N                                                                                                    |
| Invert v1 stack of k (`run`)           | source 4N + mask N (selection) + min(k, 2) x 4N + pack 4N                         | readback 4N                                                                                                            |
| Median, Surface Blur, Dust & Scratches | none                                                                              | dialog read canvas 4N, banded raster 4N, job output 4N, kernel scratch                                                 |
| Every processor call (held throughout) |                                                                                   | canvas 4N + ImageData 4N + browser staging 4N = **12N**, mask N (selection), decoded raster mask ceil(mask pixels / 8) |
| While a selection's coverage is built  |                                                                                   | coverage N + distances 8N; sliced: input 4N + output 4N too                                                            |
| After the last run, with a selection   |                                                                                   | last result 4N + `replaceByCoverage` output 4N                                                                         |

**Packed raster selections (PEWORK-2114).** A raster selection is read through its decoded bytes, which are sized by
its mask, not by the layer, and stay cached for the whole call. The request carries the mask's dimensions
(`rasterMask: {width, height}`); the two hooks and both admission entry points pass them. A stress receipt case has no
such field, so a receipt cannot record a raster selection.

**Browser staging (review finding 7).** ADR 0005 "Peak memory" counts ~275 MiB = 12N at 24 MP for "canvas,
ImageData and its staging" (+183 MiB measured in the renderer). `getImageData` and `putImageData` each copy the
whole raster through a browser-side buffer JS never sees. They are not concurrent (`getImageData` returns before
the filters run, `putImageData` runs after them), so one 4N staging term is counted. The processor base is 12N,
not 8N.

**How v2 runs combine (max + carry).** `applyFilterStackV2` hands run i the previous run's result and drops the
reference after the assignment; only the ImageData stays. So the reachable CPU peak is the processor terms plus
the largest of: run i's own allocations plus the 4N result it reads (i ≥ 1); and, with a selection, the coverage
phase before the first run (9N beside the coverage itself) and 8N at the end.
V8 runs a full collection before it reports out-of-memory, so the reachable set, not the sum of every allocation,
is what can crash the tab. This is an upper bound on what is reachable, not a measurement; RSS may show more until
a collection, and that slack is stress item 5. Example: 16 Gaussians r = 64 at 4 MP (2048 x 2048) plan
12N + 4N + 4N + weights ≈ 80 MiB. The old sum, 12N + 16 x 4N, was 304 MiB against a 128 MiB limit.

**Correction to ADR 0005 "Peak memory":** its 366 MiB for the 24 MP Gaussian is 16N ("source, RGBA16UI pass 1,
result"). It leaves out the RGBA8 pack (readback) target. The code holds 20N + 4·taps: 480,001,540 bytes (458 MiB)
at 6000 x 4000, r = 64. ADR 0005 itself is not edited in this slice; the A12 hygiene card owns that.

The GPU terms and the readback and combine `Uint8ClampedArray` terms are marked `recorded`, meaning **recorded
at the WebGL API surface**. They are pinned exactly by `filter-memory-plan.test.ts`, which runs the real runner on
a recording fake WebGL2 context. The fake sums width x height x bytes-per-texel of live textures and keeps the
high-water mark, and the test intercepts the `Uint8ClampedArray` constructor. It runs every registry entry with a
GPU form, over 1x1 to 5x200 and the radius range, and the v1 stack with k = 1, 2, 3 and 16. The test fails if a
registry GPU filter has no fixture. The other CPU terms are `analytic`, read from the code.

**What the fake cannot see** (below the API):

- ANGLE D3D11's `readPixels` staging texture (about 4N);
- Metal's upload staging;
- Chrome's GPU-process transfer and shared-memory copies for uploads and readbacks;
- lazy zero-initialisation of `texImage2D(null)` textures, and allocator slack;
- the app's baseline GPU memory: compositor layer textures and other open documents.

The profile's 30 % margin (limits at most 0.7 x the largest passing plan) must absorb all of these, the baseline
included. That is why stress item 8 runs the ladder in-app with a realistic document loaded.

A stack's GPU peak is its largest run (`gpuBytes`). Its sum (`gpuChurnBytes`) bounds the case where the driver
frees deleted textures late (audit M4, unmeasured). **Admission ignores `gpuChurnBytes`** until stress item 5
measures whether `deleteTexture` frees promptly.

A v2 entry whose `algo` is not the registry's current `algo` for its type is refused as `unplanned-algo`: the plan
models only the current algorithm's allocations. Box Blur has no GPU or sliced form, so it is
`no-live-path`. A studio filter in a multi-entry stack is also `no-live-path`.

### Admission (A4) and the stack bound (A5)

The order of checks is: replay exemption, a plan refusal, `needs-gpu`, then (only with a qualified profile) the
live side, GPU bytes, CPU bytes and estimated time.

- A value equal to a limit is admitted, and one more is refused. This is tested at budget − 1, budget and
  budget + 1 for every limit.
- **`needs-gpu` is checked with or without a profile.** It is a fact, not a budget. A GPU plan is refused unless
  `gpuState === 'available'` and both sides are at most `maxTextureSize`. Only a `maxTextureSize` of `null` (or,
  in the dialog gate, an absent one) means unknown: the texture-limit check is skipped, and nothing is refused
  for it. Any other value that is not a positive safe integer (`'x'`, `NaN`, `-5`, `0`, `1.5`) is
  `invalid-request`, at every entry point alike.
- Only plans and refusals the planner made (one `WeakSet` brand) are accepted. Anything else, including a Proxy,
  a revoked Proxy or a frozen object with getters, is `invalid-request` without being read. Every entry point is
  wrapped in `try`/`catch` as a last line.
- `admitFilterStack` reads the caller's stack exactly once, strictly (a getter on it runs that once); the plan
  keeps that frozen copy (`plan.stack`) and the time estimate is taken from it, so a getter that changes per
  read cannot split the two checks.
- Without a qualified profile the gate admits with `gate: 'inactive'`, and today's 25 M pixel cap stays the
  only bound.
- `purpose: 'replay'` is always admitted, even with no GPU, an overflowing plan or every budget exceeded.
- Sliced studio runs yield between slices, so they are not timed against `maxRunMs`. Their memory is checked.
- `admitFilterStack` sums the entries' time estimates against `maxStackMs` and checks the stack plan's bytes
  (GPU: largest run; CPU: max + carry) against the per-run limits. `MAX_FILTER_STACK_LENGTH` (16) still bounds the entry count.
- Messages say "estimate", state the need rounded up and the limit rounded down, and end with "Your image is
  unchanged."

### Replay cost and freeze guard (A8)

One replayed step is one `filter` processor call:

```
ms = processorFixedMs + MP * processorBaseMsPerMp + Σ entries
  GPU entry:    MP * (msPerMp + msPerMpPerHaloPx * halo)
  sliced entry: studioFilterEstimateMs through the registry's sliced.estimateMs
```

Here MP = pixels / 1e6. **The fixed term** `processorFixedMs` is the per-call cost a tiny raster still pays
(upload, `readPixels` sync, the `getImageData` / `putImageData` calls). Without it no model can qualify a
receipt that holds both a strip and a megapixel case: a 16384 x 1 strip (0.016 MP) measured at 3 ms needs a base
of about 183 ms/MP, which then over-estimates 1 MP by more than 3 x. The step with no enabled entry is 0 ms (no
processor call).

`ADR0005_REFERENCE_COST_MODEL` is a fit to ADR 0005's processor tables: **fixed 4.3 ms, base 4.5 ms/MP**, and
Gaussian / Unsharp / High Pass at 1.9 / 5.9 / 4.9 ms/MP + 0.038 ms/MP per halo pixel. The fixed term and the
base were fitted together (0.1 grid, smallest worst relative error over the GPU cells). **Pinned:** it is within
25 % of all 25 measured processor cells (the worst is ±10.9 %: +10.9 % Gaussian r = 16 at 16 MP, −10.9 %
Gaussian r = 64 at 4 MP; the old 5.3 ms/MP with no fixed term was +17.8 %). ADR 0005 has no cell below 4 MP,
so the fixed term is weakly determined by it; stress item 4 fits it from strips. The studio model is
within 35 % of all 11 cells of the PEWORK-248 table (the worst is +30 %). The model is `studio-bands.ts`'s own,
and it leans slow by design.

`replayFreezeVerdict` refuses OK (`over-replay-freeze-ceiling`) when the estimate is strictly above 2000 ms and
no checkpoint will hold the result. A GPU-form step with no GPU is `needs-gpu`, never a CPU time.

With the reference model, a single GPU step at the 25 MP cap stays under 2 s: the worst case, Unsharp Mask
r = 64, is 4.3 + 25 x (4.5 + 5.9 + 0.038 x 192) ≈ 447 ms (pinned within 1 % by `replay-cost.test.ts`). Surface Blur
r = 16 on 12 MP is refused at about 156 s.

**The guard is off by default in the dialog gate** (`gateFilterDialogRun({ ..., freezeGuard: 'off' | 'enforce' })`,
default `'off'`). Enforced, it refuses OK on ordinary documents:

| Filter (sliced)                | r = 1: OK refused above              | Registry default radius: OK refused above |
| ------------------------------ | ------------------------------------ | ----------------------------------------- |
| Median                         | (2000 − 4.3) / (4.5 + 622) ≈ 3.19 MP | default r = 1: ≈ 3.19 MP                  |
| Dust & Scratches (threshold 0) | (2000 − 4.3) / (4.5 + 622) ≈ 3.19 MP | default r = 1: ≈ 3.19 MP                  |
| Surface Blur (r = 1 is 5 taps) | (2000 − 4.3) / (4.5 + 280) ≈ 7.01 MP | default r = 5 (81 taps): ≈ 1.33 MP        |

Median and Dust & Scratches cost 600 + 22·r ns per pixel and Surface Blur 200 + 16·taps ns
(`studioPixelCostNs`); 1 ns per pixel is 1 ms per MP. The thresholds are pinned at the exact pixel by
`filter-admission.test.ts`. Turn the guard on (`'enforce'`) only together with the PEWORK-266 checkpoint
integration, which passes `hasCheckpoint: true` for steps a checkpoint will hold. The preview gate (memory,
`needs-gpu`, texture limit) stays on in both modes.

### Budget profile and qualification (A11, schema and validator)

A profile, `ph.filter-budget-profile/1`, is committed JSON for one hardware fingerprint. The fingerprint has
`renderer`, `gpuVendor`, `driver`, `browserBuild`, `deviceMemory`, `hardwareConcurrency` and `os`. The profile
holds the `limits` (`maxGpuBytesPerRun`, `maxCpuBytesPerRun`, `maxLiveSide`, `maxRunMs`, `maxStackMs`), a
`costModel`, `derivation: {rule: 'fraction-of-largest-passing', fraction ≤ 0.7}`, a `measurementRef` and
`receiptDigests`.

`qualifyFilterBudgetProfile` returns the only object `setFilterBudgetProfile` accepts. It refuses with a typed
kind on any of these:

- the profile's canonical sha256 is not the committed `expectedDigest`;
- the receipt set is not exactly the one the profile names;
- any fingerprint differs between the profile, a receipt and the observed hardware, field for field;
- the renderer is a software rasterizer;
- a receipt's planned bytes differ from this build's `planFilterPeak`;
- a passing case has fewer than 3 repetitions;
- a byte limit is above `fraction` x the largest passing plan, or at or above any failing case it can be blamed
  on (crash, context loss, out of memory). A failure with a GPU form (`plannedGpuBytes > 0`) caps only the GPU
  limit, since its CPU bytes are not what it ran out of. A failure without one (the studio filters) caps only the
  CPU limit. So a Median 8000 x 8000 out-of-memory does not block a GPU profile;
- `maxLiveSide` is above the largest passing side (the larger of width and height);
- the cost model under-estimates any passing case's measured processor time (`cost-model-underestimates`), or
  estimates more than 3 x it (`cost-model-overestimates`, `MAX_OVERESTIMATE`). Without the upper bound an absurd
  base cost would qualify and then refuse every run on time.

**`diagnostics`.** A receipt and each case may carry an optional `diagnostics` object: free plain JSON for the
harness (RSS, GPU-process memory, long tasks). It is bounded (an object; at most 64 KiB of canonical JSON
(`MAX_DIAGNOSTICS_JSON`); within the reader's depth and node bounds), ignored by every rule above, and part of the
receipt's digest. Every other unknown key is still refused.

## Decisions taken here

1. **`needs-gpu` is checked even with no profile.** The ADR 0011 GPU-only rule needs no measurement, and the
   gate is the one place a preview and OK can ask before allocating. It duplicates `filterDialogGpuRefusal`
   until A2 removes the 65,536 px CPU tier. The wiring should then use the gate's answer only.
2. **No admission in the `filter` processor.** The audit suggested defence in depth there, but the processor
   also runs replay and cannot tell replay from a live run. Gating it would break "never refuses replay".
3. **The freeze guard is off by default (coordinator decision).** The 2 s ceiling is an owner policy, not a
   measured budget, and enforced alone it refuses Median above about 3.19 MP (table above). It is enabled
   (`freezeGuard: 'enforce'`) only together with the PEWORK-266 checkpoint integration. Enforced, GPU steps use
   the reference model until a profile exists; no single GPU step at the cap reaches the ceiling, so in practice
   it affects only the sliced studio filters (ADR 0011 D2).
4. **The CPU plan is an upper bound on what is reachable (max + carry), not a measurement.** It assumes V8
   collects before it reports out-of-memory. The stress harness measures the RSS slack (item 5).
5. **The stack GPU peak is the largest run, not the sum.** The runner disposes between runs. The sum is
   reported as `gpuChurnBytes` and ignored by admission until churn is measured.
6. **The receipt shape is defined here, minimally** (`ph.filter-stress-receipt/1`, `FilterStressCase`), as
   what the qualifier reads. PEWORK-1029's receipt must carry at least these fields with these meanings. Extra
   measurements go under the optional `diagnostics` object (receipt or case). Any other key is refused.

## Not done / handoff

### Wiring (other lanes own these files; exact lines)

`src/hooks/raster-command-refusal.ts`: add the codes `'over-memory-budget' | 'over-time-budget' |
'over-replay-freeze-ceiling'` to `RasterCommandRefusalCode`. `needs-gpu` already exists, and `invalid-request` can
map to `'preview-failed'`.

Do not land any of this before PEWORK-1027 (see the top of this brief).

`src/hooks/useFilterDialog.ts`, in `buildArgs` directly after
`if (needsGpu) return { kind: 'refused', refusal: needsGpu };` (about line 321):

```ts
const size = rasterCommandSize(target);
const gate = gateFilterDialogRun({
  type,
  params: values,
  ...size,
  hasSelection: Boolean(getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null)),
  purpose: 'preview',
  gpuState: liveRef.current.gpuAvailable() ? 'available' : 'unavailable', // A3: the lifecycle state instead
  maxTextureSize: liveRef.current.gpuMaxSide() ?? null, // null = unknown: the texture check is skipped
});
if (!gate.ok)
  return {
    kind: 'refused',
    refusal: { code: gate.code === 'invalid-request' ? 'preview-failed' : gate.code, message: gate.message },
  };
```

In `ok`, after the `isIdentityFilterStack` early return and before `if (sliced)` (about line 590), make the same
call with `purpose: 'commit'` and `hasCheckpoint: false`, and no `freezeGuard` (default `'off'`). PEWORK-266
sets `hasCheckpoint` and `freezeGuard: 'enforce'` together once checkpoints exist. On refusal,
`setStatus(refusal)` and return `{ ok: false, refusal }`.

Wiring notes:

- (a) Wiring the gate's `needs-gpu` removes today's 65,536 px CPU tier for small rasters. That removal is slice
  PEWORK-1027's; the existing small-raster hook tests (the CPU tier in `useFilterDialog` tests) are rewritten
  there, not here.
- (b) Do not pass `gpuMaxSide() ?? 0`. An unknown max side must be `null` (or the key left out). The gate then
  skips the texture-limit check and never returns `invalid-request` for it, so an unknown side does not show as
  `preview-failed`. Any other non-positive or non-integer value (`0`, `-5`, `1.5`, `NaN`, `'x'`) is a caller
  bug and is `invalid-request`, the same answer `admitFilterRun` gives. Pinned by `filter-admission.test.ts`.
  This holds even when the GPU is lost or unavailable, deliberately: a garbage side such as `0` is refused in
  every GPU state, so callers must pass `gpuMaxSide() ?? null`, never `?? 0`.
- (c) The Gallery gets no freeze guard. It calls `admitFilterStack`, which has none.

`src/hooks/useFilterGallery.ts` `buildArgs` (about line 202): call
`admitFilterStack({stack, width, height, hasSelection, profile: getFilterBudgetProfile(), live, purpose})`
before preview and Apply, with `live.maxTextureSize` `null` when unknown.

`src/contexts` startup (needs its owner): read the committed profile, its digest and its receipts. Read the
observed fingerprint (`WEBGL_debug_renderer_info` renderer and vendor, the UA-CH full version, `deviceMemory`,
`hardwareConcurrency`, the UA-CH platform version). Call `qualifyFilterBudgetProfile` and then
`setFilterBudgetProfile` on success. Open question for the owner: bundling the receipts into the app, versus
qualifying once in a Node script and shipping only the digest. The qualifier needs the receipts.

### What the local stress harness (PEWORK-1029) must measure

These numbers turn the analytic plan into a qualified profile. All of them come from on-demand local runs on
real GPU hardware, never CI.

1. **Per case, the qualifier's required fields:**
   - the request: `type`, `version`, `params`, `width`, `height`, `hasSelection`, `stackLength`;
   - `phase` (preview / apply / undo / redo);
   - `outcome` (pass / crash via `page.on('crash')` / context-lost via `webglcontextlost` or `isContextLost()`
     after the run / out-of-memory via GL `OUT_OF_MEMORY` or a typed refusal / timeout / refused);
   - `repetitions` (3 or more for a pass);
   - `processorMs`, the median of the `filter` processor call's own time;
   - `plannedGpuBytes` and `plannedCpuBytes` from `planFilterPeak` in the same build;
   - optionally `diagnostics` (free JSON, at most 64 KiB) for everything else.
2. **The fingerprint, once per receipt:**
   - `UNMASKED_RENDERER_WEBGL` and `UNMASKED_VENDOR_WEBGL`;
   - the ANGLE backend and driver version (`GL_VERSION` and the renderer string);
   - the browser's exact build;
   - `navigator.deviceMemory` and `navigator.hardwareConcurrency`;
   - the OS and its version.

   Refuse to run on SwiftShader, llvmpipe or Basic Render.

3. **The ladder that bounds the limits.** For each GPU filter (Invert v2; Gaussian r = 0.1, 2, 16, 64; Unsharp
   and High Pass r = 2.5, 64; Invert v1 stacks of k = 1, 2, 16 with and without a selection), step through 4,
   8, 12, 16, 20, 24 and 25 MP. Then go above the cap with the processor called in-page and the cap overridden
   for the experiment only, until the first crash, context loss or out-of-memory. Add wide and tall strips at
   `MAX_TEXTURE_SIZE` − 1, at the limit and at + 1. Use a fresh browser context per step. Both "largest
   passing" and "smallest failing" planned bytes come from this ladder.
4. **The cost model fit:**
   - Invert at every size, including the `MAX_TEXTURE_SIZE` strips and 1x1, gives `processorFixedMs` (the
     intercept) and `processorBaseMsPerMp` (the slope), fitted together;
   - the Gaussian at a fixed size over r = 0.1 to 64 gives `msPerMp` and `msPerMpPerHaloPx`;
   - Unsharp Mask and High Pass at the same radii give their combine cost.

   The fitted model is then inflated until no passing case is under-estimated (the qualifier refuses
   otherwise). On this machine, also re-measure the studio filters (Median r = 10 and 100, Dust & Scratches
   r = 16, Surface Blur r = 5 and 16, at 1, 4 and 12 MP). If `studioPixelCostNs` under-estimates them by more
   than 35 %, the freeze guard is unsafe here and the constants need a new fit.

   Mind the over-estimate bound at the small end: a passing case whose measured median is below
   `processorFixedMs / 3` (about 1.4 ms with the reference 4.3 ms; the fixed term is fitted per machine) is
   refused as `cost-model-overestimates`. So the ladder must not add 1x1-scale cases that run much faster than a
   strip.

5. **Calibration of the analytic CPU and GPU terms** (recorded beside the cases; not used by the qualifier yet):
   - renderer RSS peak delta per run against `plannedCpuBytes`, to check the max + carry bound and the RSS
     slack before a collection, and the `getImageData` / `putImageData` staging term (4N);
   - GPU process memory per run on Windows and Linux (Metal does not show it in RSS) against `plannedGpuBytes`;
   - GPU memory over 20 previews of the same size against `gpuBytes` and `gpuChurnBytes` (does `deleteTexture`
     free promptly?);
   - the studio filters' synchronous replay working set (renderer RSS delta), which the plan does not model.
6. **Replay additivity:** undo after 10 and 20 GPU steps at 16 and 25 MP, against the sum of `estimateReplayMs`
   per step.
7. **Faults:** first-preview shader compile time; the time to restore after `WEBGL_lose_context.loseContext()`
   mid-preview, mid-apply and mid-replay; whether `webglcontextrestored` fires on `OffscreenCanvas`.
8. **In-app with a realistic document loaded.** Repeat the top of the ladder (16 to 25 MP, plus the first
   failing step) in the app itself, with a realistic document open (several full-size layers, a visible canvas,
   a second document open). This measures what the fake cannot see: the app's baseline GPU memory (compositor
   layers, other documents), ANGLE D3D11 `readPixels` staging, Metal upload staging and Chrome's transfer
   copies. If the first failing step falls within 1 / 0.7 of the planned bytes, the 30 % margin is too small on
   that machine.

The derivation script then writes the profile JSON:

- `limits` = floor(0.7 x the largest passing planned bytes), strictly below the smallest failing case;
- `maxLiveSide` = the largest passing side;
- `maxRunMs` and `maxStackMs` = the owner's policy;
- the cost model as fitted and inflated.

It also writes `filterBudgetDigest(profile)` for review. The folder and its reviewer are owner decisions (audit
D8).

### Not in this slice

- Fusing a v2 stack into one GPU `execute` (A5, M).
- The texture pool (A7).
- The checkpoint cache (A9, PEWORK-266).
- The A3 lifecycle state machine. `FilterGpuLiveState` anticipates its states.
- Editing ADR 0005's 366 MiB figure (A12).
