# Live filter dialogs

Gaussian Blur, Unsharp Mask, High Pass and Reduce Color Fringing can use automatic
application on qualified native hardware and within the measured size limits.
The production qualification list is currently empty. A development-only pilot
can be enabled with `VITE_FILTER_LIVE_PILOT=1` on identifiable hardware. The dialog keeps explicit Apply for other
filters, unverified renderers, and interactions that exceed the elapsed-time
budget. The GPU and selection admission checks continue to apply.

The canvas previews the latest values on the next animation frame. After a
short quiet period, the dialog publishes its owned preview. Subsequent changes
render from the original raster and replace the same unchanged history tail.
Done flushes pending values. Escape and switching tools finish an automatic
session. Durable presentation replay is deferred until the session closes and
checks the document and history tail before starting. An unrelated edit,
selection change, or history movement invalidates
the session. Explicit sessions retain their existing cancellation behavior.

Numeric drafts that are empty or non-finite suspend automatic settlement immediately.
All invalid fields must be corrected before settlement resumes. Closing while a
draft is invalid discards the pending draft and preserves any already published
history. Explicit Apply also refuses invalid drafts. An already dispatched
commit cannot be revoked by typing a later invalid draft.

## Verification

Run the focused checks from an isolated worktree.

```sh
npx tsc -b --pretty false
npx vitest --run --maxWorkers=1 src/contexts/__tests__/filter-history-tail.test.ts src/hooks/__tests__/filter-live-eligibility.test.ts src/hooks/__tests__/useFilterDialog.store.test.tsx src/hooks/__tests__/useFilterDialog.admission.test.tsx src/hooks/__tests__/useFilterDialog.sliced.test.tsx src/components/FilterDialog/__tests__/FilterDialog.test.tsx
npm run test:e2e -- e2e/filter-live-session.spec.ts --workers=1
```

The browser tests force admission to exercise session behavior on software
WebGL as well. They establish pixel and replay behavior when they pass.
They do not establish native GPU performance.

On a native hardware-accelerated Chrome host, run the opt-in interaction
measurement through the repository's heavy-work guard.

```sh
VITE_FILTER_LIVE_PILOT=1 PH_BENCH=1 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts filter-live-hardware
```

The receipt records the renderer, browser, commit, dirty state, image size,
sampled screenshot changes and history row counts. It requires review and does
not certify final parameter publication latency. Screenshot capture can miss
intermediate frames and adds overhead. Verify actual visible and durable
latency on each target device and image size before qualifying the one-second
requirement. Synchronous staging, GPU readback and history projection can still
block the main thread before an elapsed-time check can run.
