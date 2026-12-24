# PNG decoder qualification pilot

Run this opt-in benchmark from a task worktree on an authorized idle host.

```sh
PH_DECODER_BENCH=1 PH_HEAVY_REQUIRE_PROTECTION=1 PH_LOCK_MAX_WAIT=30s \
  node scripts/ph-heavy.mjs pe319-pilot -- npm exec -- playwright test \
  -c e2e/bench/playwright.bench.config.ts decoder-qualification.bench.ts
```

The runner uses system Chrome, the real PNG `loadImageFile` path (currently a scoped Blob URL and the native image decoder), then converts the returned image to an `ImageBitmap` as the application does before layer adoption. It uses synthetic stored and compressed fixtures, including a bounded large decoded raster with a small encoded file. It writes validated receipts and raw sample sidecars to `test-results/decoder-qualification`. It checks the live heavy-slot holder, bounds fixture size and repetitions, and records the Git base and benchmark source digest. Other working-tree changes block the pilot.

Each repetition uses a fresh browser context to avoid reusing a prior decoded image. The prepared, preflight, file-source, image-load, bitmap-materialization and retained-bitmap phases follow observable API boundaries. The receipt names the source path observed in every repetition and fails if repetitions disagree. Explicit `createImageBitmap` establishes a retained decoded raster, while its precise transient peak still may be missed. The fixture is prepared before timing, and its residency remains part of process RSS. The process sampler may miss short phases; samples are attributed only when their full sampling interval falls inside a phase. Missing observations remain null. Sampled process RSS can double-count shared pages and omit GPU allocations. Heap boundary values are not browser peaks. The runner does not exercise layer adoption or establish a safe production profile.

A pilot result needs independent review before any qualification decision. Profile activation and additional compute are outside this benchmark.
