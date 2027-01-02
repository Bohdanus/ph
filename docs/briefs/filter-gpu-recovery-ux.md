# Brief: GPU refusal recovery in the filter UI

- Work item: PEWORK-1036 (FLT-WIRE2). Follows the real-hardware findings of PEWORK-1034 (Apple M3 Pro, Claude Browser pane). Builds on `flt-gpu-only.md` (PEWORK-1027) and `filter-run-admission-wiring.md` (PEWORK-1033).
- Status: Draft for review. Unit tests run on the fake WebGL2 context. The real-GPU check (below) was done by hand in the Browser pane. Nothing here runs in CI on a GPU.
- Code: `src/hooks/useGpuRetryWhileRefused.ts` (new), `gpuRetryInMs` in `src/filters/gpu-runner-lifecycle.ts`, `gpuRetryDueInMs` in `src/filters/webgl2-filter-runner.ts`. Small edits to shared files are listed under "Shared files". Tests: `src/hooks/__tests__/useGpuRetryWhileRefused.test.tsx` (new) and a block in `DesktopHeader.test.tsx`.

## Defects fixed

1. **`Filter ▸ Filter Gallery…` ignored the GPU.** The item was disabled only with no image. Every Gallery entry has a GPU form, so the item now follows `filterMenuGpuRefusal(gpuState, 'Filter Gallery')`, the rule the Gaussian Blur item follows. It is disabled, with its reason in `title`, in `aria-describedby` and in `filter-menu-filter-gallery-reason`, only while the lifecycle is `blocked`. It stays enabled in `unknown`, `available`, `lost` and `restoring`. With no image it is disabled with no reason. Layer refusals (a locked layer, for example) do not disable it: the Gallery panel reports those itself, as it did before.
2. **A refusal left on screen in `lost` never asked again.** Suppose the Gaussian Blur dialog or the Gallery shows "…needs the GPU, and the GPU was lost. Try again when it is back." No other code asked for a context once the backoff had passed, so the refusal stayed until the next value change or Apply. Now `useGpuRetryWhileRefused(active)` asks once, when the lifecycle allows the next attempt.

## Contract

- **`gpuRetryInMs(snapshot, now, policy)`** (pure) returns the time until `mayCreateGpuContext` allows the next attempt while `lost`. It returns 0 when an attempt is allowed now. Otherwise it returns the rest of `gpuRetryDelayMs(failedCreations)` after `lastAttemptAt`. A clock that went backwards waits longer, as `mayCreateGpuContext` does. It returns null in any other state, for a non-finite clock or loss time, and when the creation budget leaves nothing. A `lost` state always has budget left (`lostOrBlocked`), so that last case is only a guard. The contract is "0 exactly when `mayCreateGpuContext` is true", and a sweep over 8 failure counts and 161 times tests it. The store has a matching `retryInMs()`, and the runner exports it as `gpuRetryDueInMs()`, with the lifecycle's own clock and policy.
- **`useGpuRetryWhileRefused(active)`** runs only while `active` is true and the state is `lost`. It sets one `setTimeout` for `gpuRetryDueInMs() + GPU_RETRY_MARGIN_MS` (50 ms). When it is due it takes the page for heavy work (`holdHeavy`) and calls `getWebGL2FilterRunner()` once, holding the page for that call alone (PEWORK-2312).
  - If the page is held (an Open, a reservation, a command, another heavy producer, memory still owed), nothing starts, no failure is counted and no backoff moves. The hook sets no timer and waits for the page's own notice that a custody ended (`watchIdle`), then asks again from the top. Memory owed has no notice of its own: the page settles it on the next ask, and whoever next takes the page and lets it go ends the wait.
  - If the attempt succeeds, the state becomes `available`. The caller's own GPU-state subscription then previews again.
  - If the attempt fails, `lastAttemptAt` and `failedCreations` change, `useGpuState` re-renders, and the effect sets the next timer for the doubled wait.
  - If the probe changed nothing (the timer fired early by the lifecycle's clock), the hook sets a timer for the rest of the wait, which is now positive.
  - The attempts are the lifecycle's own: at most `maxFailedCreations` (8) in a row, then `blocked`. From a loss at 0 they fall at 2,050, 4,100, 8,150, 16,200, 32,250, 62,300, 92,350 and 122,400 ms.
  - No timer runs while not `active`, nor in `unknown`, `available`, `restoring` or `blocked`. In `restoring`, the restore event and the caller's preview drive recovery. The timer is cleared on every dependency change, on unmount and when the dialog closes, because closing unmounts it. The hook adds no module-level state: it is a React effect with a `useState` counter.
- **Who is `active`:**
  - The dialog is active when `!sliced && status?.code === 'needs-gpu'`. Its existing subscription previews again when the state or the reason changes from outside. The timer's probe is outside the dialog's own runs, so `lost` to `available` asks for one preview. A failed attempt with the same reason asks for nothing, so there is still no preview loop. The final `lost` to `blocked` change asks for one preview, which shows the blocked sentence.
  - The Gallery is active when `(refusal ?? failure)?.code === 'needs-gpu'`. The Gallery had no GPU-state subscription. `usePreviewWhenGpuBack(active, state, preview)` previews the draft's stack once when, while active, the state moves from `lost` or `restoring` to `restoring` or `available`. If the Gallery's own preview brings the GPU back, that preview clears the refusal first, so the change it causes asks for nothing. No re-preview runs while an Apply is in flight (`applyingVersionRef`): Apply's own GPU check may bring the GPU back before the timer fires, and a re-preview then would replace the draft the commit owns (review of PEWORK-1036).

## Decisions

1. **The lifecycle owns the schedule.** The hook does not copy the backoff. It asks the lifecycle for the time until the next attempt, with the lifecycle's clock and policy, so a policy change or an injected clock in a test reaches the UI unchanged.
2. **One probe per due time, never a poll.** The bound on the total is the lifecycle's own failure cap and creation budget. The hook adds no counter of its own that could disagree with them.
3. **A 50 ms margin.** Browsers fire `setTimeout` no earlier than asked, but `performance.now()` and timer rounding can disagree by a millisecond. If the timer still fires early, the recheck sets a timer for the rest of the wait.
4. **The menu does not poll.** A `lost` GPU keeps the items enabled, as before; the dialog or the Gallery recovers once opened.

## Real-GPU verification (Apple M3 Pro, Claude Browser pane, by hand)

The renderer was `ANGLE Metal Renderer: Apple M3 Pro`. A 1,600 x 1,200 PNG was loaded by a `drop` on `[data-view-zoom]`. The tests then called `WEBGL_lose_context.loseContext()` on the runner's context with no restore, and touched nothing afterwards. Times are from the loss, read by polling every 250 ms, except where the Gallery item says otherwise.

- **Gaussian Blur dialog:** from 253 ms to 2,019 ms, the state was `lost` and the dialog showed "Gaussian Blur needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed." At 2,272 ms the state was `available`, the refusal was gone and the preview was back.
- **Backoff with failures:** `getContext('webgl2')` was stubbed to return null twice. The attempts came at 2,053 ms (failed), 4,103 ms (failed) and 8,155 ms (succeeded), against 2,050, 4,100 and 8,150 computed by hand. The refusal stayed until the success.
- **Menu while blocked:** with `getContext` returning null, `resetWebGL2FilterRunnerForTests()` was called and the Filter menu opened. The state was `blocked` (`no-webgl2`). `Filter Gallery…` was disabled, its `title` and `filter-menu-filter-gallery-reason` read "Filter Gallery needs the GPU (WebGL2), and it is not available in this browser. …", and a click opened nothing. Gaussian Blur was disabled with the same sentence. After a reset with a working `getContext`, the item was enabled again with no reason.
- **Filter Gallery:** Invert was previewing when the context was lost. About 100 ms later the stack was edited (its checkbox clicked off and on, 100 ms apart), and the clock for this log started about 100 ms after that, so about 200 ms after the loss. The refusal showed at the first poll, 252 ms on that clock, with the state `lost`. At the poll at 2,015 ms on that clock, about 2,215 ms after the loss, the state was `available`, the refusal was gone and the inverted preview was back on the canvas. That fits the timer's attempt at 2,050 ms after the loss (due at 2,000 plus the 50 ms margin) and the 250 ms polling. The poll before it, about 1,965 ms after the loss, still read `lost`.

This is a local manual check and cannot run in CI.

## Shared files (minimal, for the landing merge)

- `src/hooks/useFilterDialog.ts`: one import, and one hook call with its comment after the `progress` state.
- `src/hooks/useFilterGallery.ts`: one import, and four statements before the `return` (`gpuRefused`, the retry hook, `previewDraftAgain` with its no-Apply-in-flight guard, `usePreviewWhenGpuBack`).
- `src/components/DesktopHeader/DesktopHeader.tsx`: `galleryRefusal` (one statement); the Gallery `<button>` gets `disabled`, `title` and `aria-describedby`, plus the reason `<p>`.
- `src/filters/gpu-runner-lifecycle.ts`: `gpuRetryInMs` (new export), and `retryInMs` in the `GpuLifecycle` type and store.
- `src/filters/webgl2-filter-runner.ts`: the `gpuRetryDueInMs` export.
- `src/components/DesktopHeader/__tests__/DesktopHeader.test.tsx`: one added block of Gallery item tests.

## Not done / handoff

- The menu items do not re-probe while `lost`. They stay enabled, and opening the dialog asks.
- A Gallery whose preview was not refused (one shown before the loss, still on the canvas) sets no timer. Nothing is refused on screen, and its next edit asks the GPU.
