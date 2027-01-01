/**
 * Per-test time budgets, named by what they are for rather than by how long they are.
 *
 * These were 52 bare `test.setTimeout(60_000)`-shaped literals across 15 spec files, and
 * a bare number is the one kind of constant that costs nothing to write and everything to
 * read: nothing in `test.setTimeout(90_000)` said whether 90s was for a third-party page
 * load or for a document that replays a long history, so the budget could not be judged
 * against the work it was paying for. Only the export flow had a name for its own
 * (`INTEGRATION_TEST_TIMEOUT_MS` in `export/helpers.ts`, which is now an alias of
 * `DEFAULT_TEST_TIMEOUT_MS` below — the export sequence is a routine-length one).
 *
 * A value appearing twice under two names is deliberate, not a leftover: `layers.spec.ts`
 * and `photopea.spec.ts` both get 90s and they are not the same kind of test, so a single
 * name for both would be the abstraction the rest of this file refuses to make.
 *
 * Two budgets are NOT here, and should not be added:
 *
 * - Per-assertion and per-action timeouts (`click({ timeout: 5_000 })`,
 *   `waitForFunction(..., { timeout })`) are a different thing: they bound one step, and
 *   their value is about how long the UI is allowed to take, not about how much work the
 *   test does. Several specs already name their own for exactly that reason —
 *   `PIXEL_POLL_TIMEOUT_MS` in `paint-tools.spec.ts`, `CANVAS_READY_TIMEOUT_MS` in the
 *   export helper tests.
 * - The Playwright default, 30s, which is configured in `playwright.config.ts` and is what
 *   a test gets for free. A test that needs more says which of the budgets above.
 *
 * `__tests__/timeouts.unit.test.ts` fails if a bare numeric literal reappears in a
 * `test.setTimeout(...)` or `test.describe.configure({ timeout: ... })` anywhere under
 * `e2e/`, so the next magic number is a named test rather than a review comment.
 */

/** The routine budget: draw, assert, and clean up. Most tests need nothing longer. */
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

/**
 * A test that replays a long document — `layers.spec.ts` reorders and deletes every layer
 * in sequence, each an undoable step, and the whole chain is what has to fit the budget.
 */
export const SEQUENTIAL_LAYER_TEST_TIMEOUT_MS = 90_000;

/**
 * A test that hands the page to photopea.com. The budget covers a third party's page load
 * and file ingest, neither of which this repository controls, which is why it is longer
 * than a local test of the same work would need.
 */
export const THIRD_PARTY_PAGE_TEST_TIMEOUT_MS = 90_000;

/**
 * The paint-tools block: each test opens an options bar, builds a layer fixture, strokes,
 * and then makes three history round trips with a capture per poll. The comment above
 * `test.describe.configure` in `paint-tools.spec.ts` says the same thing and should move
 * here with it if the number moves.
 */
export const PAINT_TOOLS_TEST_TIMEOUT_MS = 120_000;

/**
 * A search test that iterates many viewport heights and reloads the page at each step.
 * The search in `no-document-overflow.spec.ts` does ~45 page loads (descent + bisect + sweep)
 * in a single test. Under parallel CPU contention, each page load takes 2-5s instead of 1s,
 * so 60s is insufficient. 180s provides ~4s per load headroom.
 */
export const SEARCH_TEST_TIMEOUT_MS = 180_000;

/**
 * The export geometry sweep reloads and saves across eight desktop/tablet layouts, beyond the
 * routine test budget.
 */
export const EXPORT_LAYOUT_SWEEP_TEST_TIMEOUT_MS = 120_000;

/** Full HiDPI Draw preview/commit comparison copies both backing stores and checks every device pixel. */
export const HIDPI_PIXEL_COMPARISON_TEST_TIMEOUT_MS = 90_000;

/** Autosave recovery tests seed IndexedDB state, hold startup reads, and verify recovery across document changes. */
export const AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS = 90_000;

/** WebGPU composition tests compare tiled GPU kernels with CPU references across several atlas banks. */
export const WEBGPU_COMPOSITE_KERNEL_TEST_TIMEOUT_MS = 120_000;

/** Composite session startup, device-loss recovery, CPU fallback, and ordered frame checks. */
export const WEBGPU_COMPOSITE_SESSION_TEST_TIMEOUT_MS = 120_000;

/** WebGPU storage self-tests request adapters and read back several texture formats, including fallback. */
export const WEBGPU_STORAGE_SELF_TEST_TIMEOUT_MS = 90_000;

/** Worker tests launch repeated workers and measure startup, transfer, compute, and cancellation latency. */
export const RENDER_WORKER_HARNESS_TEST_TIMEOUT_MS = 120_000;

/** Worker-side composite cancellation and frame ordering across CPU and WebGPU paths. */
export const RENDER_WORKER_COMPOSITE_TEST_TIMEOUT_MS = 120_000;

/** Stable tile identity reuse and resends across repeated worker composites. */
export const RENDER_WORKER_TILE_ID_TEST_TIMEOUT_MS = 180_000;

/** Worker cache eviction, resends, and output verification under a constrained tile budget. */
export const RENDER_WORKER_TILE_EVICTION_TEST_TIMEOUT_MS = 180_000;

/** Worker canvas presentation, frame ordering, cancellation, and device recovery. */
export const RENDER_WORKER_PRESENT_TEST_TIMEOUT_MS = 120_000;

/** Multi-resolution worker presentation and readback benchmark. */
export const RENDER_WORKER_PRESENT_LATENCY_TEST_TIMEOUT_MS = 600_000;

/** WebGPU cache residency, eviction, and CPU-reference comparisons. */
export const WEBGPU_COMPOSITE_CACHE_TEST_TIMEOUT_MS = 240_000;

/**
 * The GPU verification harness (PEWORK-213): a page load, an adapter and device request, a 200-run
 * texture round-trip loop for the leak audit, and the seam-torture CPU reference, which blurs a
 * 1024 x 768 canvas twice (about 1.5 s of CPU). On the software adapter each round trip is a few
 * milliseconds; the budget leaves an order of magnitude over what was measured.
 */
export const GPU_HARNESS_TEST_TIMEOUT_MS = 120_000;

/**
 * The 12 megapixel case of `filter-studio-dialog.spec.ts` (PEWORK-248): the page builds and encodes a
 * 4000 x 3000 photograph, the app decodes it, and two sliced filters (Median at radius 10, about 8 s
 * of arithmetic, then Surface Blur at radius 3, about 8 s) run on it with a main-thread probe watching.
 * Each is more than 10 s on a quiet machine, so the budget leaves room for a busy one.
 */
export const STUDIO_FILTER_12MP_TEST_TIMEOUT_MS = 240_000;

/**
 * The 200-stroke undo/redo leak audit on a 4 megapixel document (PEWORK-213, pass 3). It draws 200
 * strokes (about 90 ms each), runs 160 undos and 160 redos over a history that grows to 163 states
 * (about 100 ms each at the end), reads the whole 4 MP canvas back and collects garbage at every one of
 * its 20 checkpoints, then rewinds to the opening state, replays to the end and discards the document.
 * Measured at 2 to 2.5 minutes on macOS arm64 with Chrome 158 (a stroke or an undo or redo about 0.1 s). It has
 * never finished on Linux or Windows: there its first `Runtime.queryObjects` did not return (see
 * `leak-audit-cdp.ts`), so no timing exists for them.
 *
 * Three budgets, nested. `LEAK_AUDIT_CDP_CALL_TIMEOUT_MS` is the longest any one protocol call may take, and it is
 * what turns a call that never returns into an error that names it. In the 1102 calls of a passing macOS run the
 * slowest was a `Runtime.queryObjects` at 303 ms (average 160 ms; the next slowest method, a forced collection, took
 * at most 45 ms), so 30 s is 100 times the worst healthy call, while the Linux CI hang was still pending after 553 s.
 * `LEAK_AUDIT_BUDGET_MS` is the audit's own clock, three times the whole measured run (126 s) and under a third of
 * the 20 minute CI shard limit: past it the run stops with an error that says where it was. The test timeout is that
 * budget plus a minute, so the audit's own, labelled error always arrives before Playwright's anonymous one.
 */
export const LEAK_AUDIT_CDP_CALL_TIMEOUT_MS = 30_000;
export const LEAK_AUDIT_BUDGET_MS = 360_000;
export const LEAK_AUDIT_TEST_TIMEOUT_MS = LEAK_AUDIT_BUDGET_MS + 60_000;

/**
 * The real 16 megapixel photograph of `filter-real-photo.spec.ts` (PEWORK-625, opt-in): the page decodes a
 * 4624 x 3468 JPEG, and Gaussian Blur, Unsharp Mask or High Pass then previews, cancels, commits, undoes and redoes
 * on it, each step followed by a whole-canvas read of 64 MB. One filter is one test; the budget leaves room for a
 * busy machine.
 */
export const REAL_PHOTO_FILTER_TEST_TIMEOUT_MS = 240_000;

/** Full 12 MP Patch photo qualification, including commit and history replay. */
export const PATCH_PHOTO_POC_TEST_TIMEOUT_MS = 300_000;

/**
 * One group of the options-bar audit (`options-bar-polish.spec.ts`): it selects each tool of a group in turn,
 * measures its bar, opens More and runs an axe scan, so a group of six tools is minutes of work, not seconds.
 */
export const OPTIONS_BAR_AUDIT_TEST_TIMEOUT_MS = 300_000;

/** A ruler readout layout test that drags long signed measurements across several desktop canvas sizes. */
export const RULER_READOUT_LAYOUT_TEST_TIMEOUT_MS = 90_000;

/** The options-bar overflow threshold test checks adjacent widths, resize direction, and the open More panel. */
export const OPTIONS_BAR_OVERFLOW_THRESHOLD_TEST_TIMEOUT_MS = 90_000;

/** Old and new Eraser coverage compared byte for byte over every mode, then a full-resolution stroke. */
export const ERASER_COVERAGE_PARITY_TEST_TIMEOUT_MS = 180_000;

/** Bounded and whole-raster Eraser reads compared over the case matrix in the real rasterizer. */
export const ERASER_BOUNDED_READ_TEST_TIMEOUT_MS = 120_000;

/** Several photos opened in the development preview, each decoded, painted and saved. */
export const MULTI_PHOTO_PREVIEW_TEST_TIMEOUT_MS = 240_000;

/** Regional and whole-raster Gradient output compared over a case matrix and one large photo-sized raster. */
export const GRADIENT_REGION_PARITY_TEST_TIMEOUT_MS = 120_000;

/** 12 megapixel decodes of `decoded-rgba-upload.spec.ts`, each read back whole beside a second, copied upload. */
export const DECODED_RGBA_UPLOAD_12MP_TEST_TIMEOUT_MS = 120_000;

/** Regional and whole-raster rectangle masks compared over a case matrix and 12 and 25 megapixel rasters. */
export const RECTANGLE_REGION_PARITY_TEST_TIMEOUT_MS = 180_000;

/** Old and new Eraser selection coverage compared byte for byte over a case matrix and 12 and 25 megapixel rasters. */
export const ERASER_RECTANGLE_REGION_PARITY_TEST_TIMEOUT_MS = 300_000;
