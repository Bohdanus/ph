# Filter run admission wiring (PEWORK-1033, FLT-WIRE1)

Wires the pure admission modules of PEWORK-1028 (`docs/briefs/filter-budget-admission.md`) into the product, on top
of the GPU-only rule of PEWORK-1027 (`docs/briefs/flt-gpu-only.md`). A live filter run that is too large for this
device is refused with a typed reason **before anything is allocated or staged**; replay (undo, redo, history
clicks) is never refused by admission. Programme decisions: ADR 0011.

## Contract

| Where                                     | When                                                                           | Asks                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `useFilterDialog` `buildArgs`             | every preview, after the `needs-gpu` lifecycle check, before staging           | `gateFilterDialogRun`, purpose `preview`                                                 |
| `useFilterDialog` `runPreview` (sliced)   | Median, Surface Blur, Dust & Scratches: the reason shown before OK             | the same, purpose `preview` (CPU plan; the GPU is not probed)                            |
| `useFilterDialog` `ok`                    | after the identity early return, before the sliced read and the commit         | `gateFilterDialogRun`, purpose `commit`, freeze guard left at its default `'off'`        |
| `useFilterGallery` `buildArgs`            | preview and Apply, after the empty-stack check, before the selection is staged | the lifecycle (`filterDialogGpuRefusal`) for a GPU stack, then `admitFilterStack`        |
| `useFilterGallery` `refusal`              | every render                                                                   | `filterMenuGpuRefusal`: a `blocked` GPU disables Apply with its reason (no probe)        |
| `installFilterBudgetProfile` (`filters/`) | once, by the startup owner, when a profile exists                              | `qualifyFilterBudgetProfile`, then `setFilterBudgetProfile`; fails closed on any refusal |

- The texture limit is passed as `gpuMaxSide() ?? null` (unknown skips the check), never `?? 0` (a bad request).
- The GPU state passed is `available` with a runner in hand, else the lifecycle's state (`filterLiveGpuState`).
- Codes: `needs-gpu` keeps the gate's sentence; `over-memory-budget`, `over-time-budget` and
  `over-replay-freeze-ceiling` are new `RasterCommandRefusalCode`s (`rasterCommandBudgetRefusal`), with the gate's
  estimate sentence; `invalid-request` is our bug, logged, and reads as `preview-failed` or `commit-refused` by
  purpose.
- A refusal runs nothing, stages nothing and records nothing. In the dialog it removes the dialog's own preview and
  replaces the previous status; it schedules no other preview (the PEWORK-1027 loop rule is unchanged). A later
  admitted preview clears it.
- The Gallery now reports a run's own GPU failure (`withGpuRunScope` around `tempUpdateLayer` and the synchronous
  part of `updateLayerByTool`) as `needs-gpu` with its reason, instead of `preview-failed` / `commit-refused`. This
  closes the Gallery handoff of `flt-gpu-only.md`.

## Decisions

1. **The lifecycle sentence stays first in the dialog.** `filterDialogGpuRefusal` (no runner, lost, blocked, texture
   limit) still answers before the gate: its sentences name the lifecycle reason, which the gate's generic
   `needs-gpu` cannot. The gate's `needs-gpu` is the second line; the gate is the only budget check.
2. **OK is asked once, as a commit, after the identity check**: identity values still close without running, and
   `buildArgs(values, 'commit')` does not ask as a preview first.
3. **No profile exists, so none is installed.** `installFilterBudgetProfile` is the one production caller of
   `setFilterBudgetProfile` (pinned by a source scan). Until the startup owner calls it with a qualified profile the
   memory and time budgets are inactive; `needs-gpu` and the texture limit apply now.
4. **Replay cannot reach admission.** A source scan pins that no production file under `src/tools`, `src/contexts`
   or `src/engine` imports `filter-admission.ts` or `hooks/filter-run-admission.ts`, that the import closure of
   `tools/filter.ts`, `tools/toolProcessors.ts` and `contexts/useHistory.ts` contains neither (nor the startup
   module), and that `filter-admission.ts` has exactly two production importers. A hook test commits a step, installs
   a profile that refuses every live run, and undoes and redoes it with no gate call.
5. **Review fixes (Opus review of the first commit).**
   - A refused OK previews its values again (`requestPreview`), as a failed commit does: OK had dropped their
     pending preview, so the older admitted preview would otherwise stay under the refusal. The re-run preview is
     refused and removes it; a refused preview schedules nothing, so it cannot loop.
   - Identity values (Gaussian radius 0) are not admitted on preview: they run nothing, so an over-budget layer
     shows no budget refusal for them (OK already closed without asking). The lifecycle check is unchanged.
   - Gallery Apply asks the GPU and admission only when it will run the processor. Publishing the preview's own
     record (`reusableDraftPreview`) runs and allocates nothing, so a GPU lost after the preview does not refuse
     it. Apply still builds its args (and stages the selection snapshot) first, as before this card, because the
     reuse decision compares those args with the draft's.
   - The Gallery's advance `refusal` reads the injected `gpuState` option, as its runs do (`useGpuState()` only
     subscribes, for the re-render).
   - The gate's closing "Your image is unchanged." reads "Nothing was changed.", as every other raster-command
     refusal does, in `filterAdmissionRefusal` (the 1028 module's own sentences are unchanged).
   - Not done: deduplicating the dialog's `webgl2Available` / `webgl2MaxSide` with the helper's probes (it would
     grow the shared-file diff), and logging an `invalid-request` once per message (it needs module state and a
     census entry; it is reachable only through a caller bug).
6. **Existing Gallery tests run with a GPU.** The Gallery now probes the runner like the dialog, so four jsdom test
   files install the oracle stand-in runner (`oracle-webgl2-runner.ts`) as `useFilterGallery.apply-reuse` already
   did; no assertion changed.

## Tests and mutation check

`src/hooks/__tests__/filter-run-admission.test.ts` (mapping, live state, injection point, source scans),
`useFilterDialog.admission.test.tsx` (real store: call sites and arguments, budget − 1 / budget / budget + 1 for GPU
bytes, CPU bytes, live side and time on a hand-computed Invert plan, sliced refusal before the layer is read, status
replacement and no loop, replay), `useFilterGallery.admission.test.tsx` (the same for the Gallery, the blocked
state, the per-run GPU reason, Apply by reuse or by recompute). 32 hand-written mutants of the wiring (each gate dropped, each purpose swapped,
`maxTextureSize` ignored or `?? 0`, the code mapping, freeze guard enforced, no profile passed, the blocked state,
the per-run reason, fail-closed install, each review fix, an admission import in the processor and in history) were all killed.

## Shared files (exact lines, for the landing merge)

- `src/hooks/raster-command-refusal.ts`: three codes added to `RasterCommandRefusalCode`; new
  `rasterCommandBudgetRefusal` (additive).
- `src/hooks/useFilterDialog.ts`: one import; new `admissionRefusal` callback; `buildArgs` takes `purpose` and asks
  the gate for a preview after the `needsGpu` line; the sliced `runPreview` status adds `?? admissionRefusal(...)`;
  the two `buildArgs` calls pass their purpose; `ok` asks as a commit before `if (sliced)`; two dependency lists.
- `src/hooks/useFilterGallery.ts`: imports; three optional probe options (`gpuAvailable`, `gpuMaxSide`,
  `gpuState`) kept in `liveRef`; `refusal` adds the blocked GPU; `buildArgs` takes `purpose` and checks the GPU and
  admission before staging; `gpuRunRefusal`; `withGpuRunScope` around the preview and the commit; two dependency
  lists.
- Tests: the oracle-runner `vi.mock` block added to `raster-command-hooks.refusals`, `raster-commands.bedrock-in-place`,
  `useFilterGallery.draft-store` and `useFilterGallery.draft`.
- `src/filters/__tests__/filter-determinism-scan.test.ts`: `filter-budget-startup.ts` added to the pinned module list
  (one line).

## Not done / handoff

- **Startup:** reading the observed fingerprint (`WEBGL_debug_renderer_info`, UA-CH, `deviceMemory`,
  `hardwareConcurrency`) and where the committed profile and receipts live are owner decisions; the caller then
  passes them to `installFilterBudgetProfile` once. No profile is invented here.
- **Freeze guard:** stays `'off'`; enforced only with the PEWORK-266 checkpoint integration (`hasCheckpoint`).
- **Menu:** `Filter ▸ Filter Gallery…` is not disabled in `DesktopHeader` when the GPU is blocked (the panel's Apply
  is, with the reason). One `filterMenuGpuRefusal` term there would do it; left to the header's owner.
- **Needs local hardware:** whether the admitted limits hold on a real GPU (the profile from the stress harness,
  PEWORK-1029); the Gallery's per-run reason on a real context loss. e2e specs were not touched.
- **e2e TODO (not touched here):** item 2 of `flt-gpu-only.md`'s e2e list (`filter-gallery-invert.spec.ts`, no WebGL2)
  should now expect `needs-gpu` with the Gallery sentence, refused before the preview runs, not `preview-failed`.
