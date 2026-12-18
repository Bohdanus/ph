# PEWORK-319 bounded pilot

These receipts and sample sidecars came from the local system Chrome 159.0.8154.59 pilot on the base recorded in each receipt. The source digest identifies the benchmark implementation used. The base plus this digest identifies the offline candidate source, including the real loader and fixture modules at the base.

The run used three fresh browser contexts per synthetic fixture. It exercised the PNG FileReader/DataURL loader and a malformed-header refusal. It did not establish a safe memory profile. The short preflight, DataURL and image-load phases had no wholly contained process RSS samples. The receipt records those cells as unknown. The retained-element phase holds an image element and does not prove pixel residency. RSS can double-count shared pages and omit GPU allocations. Layer adoption and native-platform or physical-GPU qualification remain unmeasured.

Run the command in `e2e/bench/decoder-qualification.md` on an authorized idle host to produce fresh receipts. The sidecars preserve raw sampling intervals, boundary observations and elapsed times.
