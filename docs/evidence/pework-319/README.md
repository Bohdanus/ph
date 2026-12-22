# PEWORK-319 bounded pilot

The original receipts in this directory are the local Chrome 159.0.8154.59 pilot recorded in their provenance. They exercised the older PNG FileReader/DataURL path and are preserved as historical evidence.

The dated `2026-12-22-blob-url/` receipts are a fresh Chrome 159.0.8154.113 run against the current PNG Blob URL path. Each receipt records build `8d4417803a818c6499d8c590f625e5aca777470c` and benchmark source digest `9d23eb42409f19699935059b2ff6ca1102f20f0ddf90119ca3cfcb9c59f1e300`. It used three fresh browser contexts per fixture and confirmed malformed-header refusal. The source path was observed directly for each repetition.

| Fixture                       | Prepared RSS samples | Preflight | File source | Image load | Retained element |
| ----------------------------- | -------------------: | --------: | ----------: | ---------: | ---------------: |
| 256 × 256 flat, stored        |                  2/3 |       0/3 |         0/3 |        0/3 |              3/3 |
| 256 × 256 flat, compressed    |                  3/3 |       0/3 |         0/3 |        0/3 |              3/3 |
| 1024 × 1024 noise, compressed |                  3/3 |       0/3 |         0/3 |        0/3 |              3/3 |

These runs do not establish a safe memory profile: no preflight, file-source or image-load RSS sample was wholly contained in its phase, and the receipts explicitly make no browser-peak claim. The retained-element phase holds an image element and does not prove pixel residency. RSS can double-count shared pages and omit GPU allocations. Layer adoption and native-platform or physical-GPU qualification remain unmeasured. Keep the second-open path disabled until the applicable qualification and integration gates are satisfied.

Run the command in `e2e/bench/decoder-qualification.md` on an authorized idle host to produce fresh receipts. The sidecars preserve raw sampling intervals, boundary observations and elapsed times.
