# Filter run admission wiring (PEWORK-1033, FLT-WIRE1)

> **Integration boundary, 31 Dec 2026:** This brief records the original budget wiring; it does not establish
> editor-wide exclusion or physical resource custody. PEWORK-1648 records a mounted fake-GL counterexample in which
> a cold filter preview starts GPU work while an independent Open owns the page. Numeric budget admission and GPU
> availability are not authorization to allocate. The contract below is an integration target for the PEWORK-1672
> owner, not a claim that the current filter path already enforces it.

## GPU producer integration target

Reuse the editor-lifetime authority and its exact physical receipts; do not add a filter-specific lock or a second
resource registry. One accepted command owns each independent producer. A preview, Apply, replay or export must
acquire the existing authority before native context creation or rebuild, input staging, texture creation, readback,
and submission. Nested work is allowed only as an explicit delegation of that same owner. Capability observation
must be nonallocating: a getter that lazily creates a context is a producer, not a read-only availability check.

Bind the operation to the exact document lifetime, layer, accepted revision, selection, parameters and session.
Revalidate after every asynchronous boundary and immediately before publication or transfer. A changed target,
closed session, context loss or revoked owner refuses publication without changing History, accepted pixels, dirty
state, autosave or another session's preview. Apply may reuse only the exact still-current owned result through the
shared acceptance transaction; otherwise refuse or use an explicitly admitted fresh operation. Do not silently
recompute an expensive CPU fallback for a GPU filter.

The same owner must cover the entire handoff from computation through accepted publication or refusal and the
resulting settlement. Completion of a compute promise is not permission to clear its operation scope or release
producer ownership before the awaiting publication continuation has finished. Bind result offer, take and cleanup to
the exact session and operation handle; cleanup from an older completion must not clear a successor's slot or result.
This is a requirement on the shared authority and existing runner, not an additional lock or scheduler.

For acceptance, the Store/Workspace/History transaction publishes one canonical immutable logical snapshot;
React observes that accepted snapshot rather than rerunning the caller's mutable command. A delayed or skipped render
is not a physical retirement receipt. A presentation reader must acquire the exact backing before it starts; a stale
reader that has not started must refuse, and an already-admitted reader keeps its holder until settlement. Do not copy
native pixel buffers per observation or make ordinary render timing the owner of native resource cleanup. View-only
preferences need a verified nonsemantic path so they neither mutate accepted document content nor invalidate an
otherwise valid owner. This is the PEWORK-1930 integration target, not a claim that the current Store has it.

Context recovery belongs to the same authority. `useGpuRetryWhileRefused` currently calls
`getWebGL2FilterRunner()` from a timer; that call can create a native context. A busy refusal alone is insufficient:
when the retry is due and the lifecycle does not change, the hook can re-arm at the 50 ms margin. The integrated
path must retain only an optional, session-bound health intent and wait for actual authority-idle notification and
the lifecycle backoff before attempting an admitted probe. Busy is not a GPU creation failure and must not consume
the failure budget. Cancel the intent when its owning session or target becomes stale; a health probe must never
apply a filter. Do not introduce a GPU-specific scheduler or lock.

Bind context creation, callbacks, rebuild and retirement to the exact context incarnation under that same authority.
A late callback or cleanup for an old context must not change its successor's lifecycle or release its resources.
Register exact per-resource settlement obligations before callback-capable detach or deletion. A throwing or ambiguous
cleanup retains its own debt until its actual effect is confirmed; an aggregate failed-delete count cannot establish
which native object was released and must not authorize blind replay of all deletions. Preserve the primary run result
or refusal separately from cleanup diagnostics. These are integration requirements based on controlled schedules,
not a claim that those schedules have occurred on a native GPU.

Keep at most one running preview and one replaceable latest parameter intent, not a queue of raster outputs. A stale
result is retired before a subsequent independent allocation. Cancellation fences future publication immediately,
but it does not return numeric credit or release exclusion while native work, readers or physical retirement remain
unsettled, unless the common authority permits safe progress with an exactly detached, quarantined resource and its
accounted debt retained. Register the exact obligation before invoking callback-capable cleanup; retain it across unmount, target
switch and reference replacement. Release each owned resource and credit once after physical settlement. A failure
after accepted publication is diagnostic and must not undo the accepted transaction; uncertain cleanup remains debt.

Qualification belongs on the integrated owner branch. With real Store and filter entry points plus controlled GL and
backing ports, hold Open while attempting a cold and warm preview and Apply: assert no context, texture, readback,
native submission or publication starts before admission. Reverse the order and attempt Open, switch, close and
History during a held filter; verify refusal before allocation and a fresh successful retry after settlement. Exercise
reentrant GL callbacks, delayed completion, cancel, document/layer replacement and same-name reopen, context loss and
restore, stale and foreign results, throwing and after-effect cleanup, and policy-present and policy-absent physical
debt. Verify exact pixels, selection, History and dirty state, and that unrelated documents and resources stay intact.
Specifically hold the authority busy through a due retry and verify no native probe, failure-count increase or
50 ms retry loop; then release it and verify one backoff-respecting probe for the still-current session. Exercise
cold creation and detach reentry, stale old-context callbacks, before- and after-effect retirement faults, and mixed
per-object cleanup outcomes. Verify a successor remains usable and only its exact resources can be retired.
Pause after compute resolves but before the publication continuation. Attempt ordinary competing Close and Switch:
verify those commands are refused while the filter owns the editor, the target remains current, and the original
filter may complete. Separately exercise authorized cancellation, unmount, revocation or lifetime invalidation:
the old result must refuse publication and its ownership and resources must drain through actual settlement. In a
controlled port, arrange for cleanup of an obsolete, already settled or safely quarantined and accounted handle to
run after a successor has installed its own operation/result; verify the successor remains intact and only exact
handles are cleared. This does not admit a successor while the common authority forbids progress due to unsettled
debt. Inject failures both before and after acceptance: the former must not publish, while the latter must preserve
the accepted snapshot and retain any unsettled physical debt.
These controlled tests do not establish native GPU behavior. Run pinned real-hardware parity, context-loss, memory and
race qualification on supported browsers before enabling or claiming the production contract.

### Lessons from existing editors

- [GIMP's GEGL architecture](https://developer.gimp.org/resource/writing-a-filter/architecture-install/) represents
  image processing as a graph and distinguishes point operations from neighborhood operations whose required input
  extends beyond the output. Carry the existing registry's exact halo and edge semantics into any future regional
  execution plan; qualify seams, transparent pixels, selection and full-frame parity before using a region. A graph
  description does not itself grant memory, authorize publication or prove a GPU implementation safe.
- [Krita's stroke queue](https://docs.krita.org/en/untranslatable_pages/strokes_documentation.html) distinguishes
  sequential, concurrent and barrier jobs, and describes only one stroke executing on the CPU at a time. The useful
  principle here is explicit ordering and a bounded execution boundary, not a second scheduler: keep one admitted
  filter producer and one replaceable parameter intent under the existing editor authority. Logical cancellation must
  still wait for actual resource settlement. GEGL and Krita are native architectures; their behavior does not prove
  WebGL driver behavior or justify copying their concurrency or memory limits into this browser application.

Existing repository work is the starting point for any future regional filter path: `src/engine/raster/read-set.ts`
already prepares and pins declared input footprints with halos and refuses reads outside the prepared set.
`src/engine/verification/chart-seam-torture.ts` and `gpu-seam.ts` provide separate CPU and WebGPU seam-verification
work. These are not evidence that the current WebGL filter runner uses tiled inputs or shares the editor authority.
Before integrating them, verify edge-mode and selection semantics, exact format/alpha behavior, memory admission,
resource lifetime and stale-result handling against the actual filter path; the WebGPU verification is not a WebGL
driver qualification. Prefer adapting these existing components over introducing a second tile or read-set model.

Wires the pure admission modules of PEWORK-1028 (`docs/briefs/filter-budget-admission.md`) into the product, on top
of the GPU-only rule of PEWORK-1027 (`docs/briefs/flt-gpu-only.md`). The original budget contract refuses an
over-budget live run before filter staging; it does not prove that earlier capability probes allocate nothing.
Replay is exempt from this live numeric budget, but still requires physical custody and fail-closed History behavior.
Programme decisions: ADR 0011; the integration boundary above records the later shared-authority requirement.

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
- **Needs local hardware:** whether the admitted limits hold on a real GPU (the profile from the stress harness,
  PEWORK-1029); the Gallery's per-run reason on a real context loss.
