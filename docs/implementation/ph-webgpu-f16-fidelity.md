# WebGPU rgba16float bit fidelity, and where each text_11 gate can run (PEWORK-258)

Card: PEWORK-258 (PH-39-S09). This page has three parts:

- the probe;
- what it measured on a real GPU and on the SwiftShader software adapter;
- the runner each text_11 acceptance gate needs.

It refines finding 9 of King document 32.

## The probe

`src/engine/backends/webgpu/f16-fidelity-probe.ts` pushes all 65,536 binary16 bit patterns through
each GPU path, in each of four channels, which is 262,144 values per path. It counts the values that
come back changed, by IEEE class: zero, subnormal, normal, infinity and NaN. For each class except NaN it keeps
up to two examples. NaN changes are counted but never sampled, so the report shows how many NaN
patterns changed and not what they changed to.

| Path                    | What moves the data                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `copy-buffer`           | `writeTexture`, then `copyTextureToBuffer`; no shader                                                        |
| `copy-texture`          | `writeTexture`, `copyTextureToTexture`, read back                                                            |
| `compute-load`          | `textureLoad` in a shader, f32 bits written to a buffer; compared with the exact widening (NaN payload kept) |
| `compute-store`         | exact f32 values from a buffer, `textureStore` into rgba16float, read back                                   |
| `compute-load-store`    | `textureLoad`, then `textureStore`                                                                           |
| `compute-store-uniform` | as `compute-store`, but each texel holds one pattern in all four channels                                    |

In every path except the uniform one, a texel holds four different patterns. A finite value can
therefore share its vec4 with an infinity or a NaN. The uniform path separates a change to a value
itself from a change caused by another lane of the same store.

`e2e/webgpu-f16-fidelity.spec.ts` runs the probe on the default adapter and on the forced fallback
adapter. It attaches the full report as JSON and logs the counts. It asserts only that the probe
ran completely and named the adapter kind. **The counts are data, not a pass or a fail.**

`summarizeAdapter` classes an adapter as `software` in two cases:

- it reports `isFallbackAdapter` (the field of the adapter info wins over the legacy `isFallbackAdapter`
  argument whenever it is present);
- its vendor, architecture, device and description, joined with spaces, contain a known CPU rasterizer
  name, matched case-insensitively as a substring: SwiftShader, llvmpipe, lavapipe, softpipe, WARP,
  Microsoft Basic Render, or the bare word `software`. The substring match is deliberately wide: an
  unrelated hardware name that contains `warp` or `software` would be classed software, which only
  makes the test rule below stricter.

## Measured, 2026-12-11

Both adapters were measured on the same Mac, in Chrome 158.0.8127.18 under Playwright.
SwiftShader needed `--enable-unsafe-swiftshader` (see "How to reproduce").

Each cell gives changed values, and in brackets how many of those were not NaN.

| Path                  | Apple `metal-3` (hardware) | Google `swiftshader` (fallback)                     |
| --------------------- | -------------------------- | --------------------------------------------------- |
| copy-buffer           | 0                          | 0                                                   |
| copy-texture          | 0                          | 0                                                   |
| compute-load          | 8,180 (0 non-NaN)          | 0                                                   |
| compute-store         | 8,180 (0 non-NaN)          | 10,232 (2,056 non-NaN: 8 infinities, 2,048 normals) |
| compute-load-store    | 8,180 (0 non-NaN)          | 10,232 (2,056 non-NaN: 8 infinities, 2,048 normals) |
| compute-store-uniform | 8,180 (0 non-NaN)          | 8,184 (8 non-NaN: the infinities only)              |

What this means:

1. **Metal changes only NaNs.** Every finite value and both infinities survive every path. Its
   compute paths change 8,180 of the 8,184 NaN inputs (2,046 per channel). An independent
   raw-bit check on the same adapter class found that the changed NaNs are canonicalised, not
   merely re-payloaded: every one comes back as the single quiet NaN, `0x7e00` through
   `textureStore` and `0x7fc00000` through `textureLoad`, and all 4,092 negative NaN inputs lose
   their sign. That leaves unchanged exactly the four inputs that already were the quiet NaN, one
   per channel, which matches the count. The probe itself cannot show this, because it keeps no
   examples of NaN changes (see "The probe"); the count of 8,180 is its measurement, the canonical
   form is the review's.
2. **SwiftShader's `textureStore` turns ±infinity into NaN** (`0x7c00` becomes `0x7fff`), whatever
   the other lanes hold.
3. **SwiftShader changes finite values only when they share a store with a non-finite lane.**
   - In the mixed texture, 2,048 normal values changed. For example, −1.0 (`0xbc00`) became
     `0xbc02`, in a texel whose first lane was +infinity.
   - With all four lanes equal, no finite value changed.
   - The planner's 1,032 non-NaN changes on Chromium 158.0.8127.107 headless are the same effect.
     The count differs with the build and with which patterns share a texel.
4. **SwiftShader's `textureLoad` and both copy paths are exact,** NaN payloads included.

**Consequence:** a bit-exact comparison of compute-written rgba16float data is valid on SwiftShader
when every lane of every stored vec4 is finite. It is not valid when any lane is infinite or NaN.
PEWORK-212's storage self-test writes finite multiples of 1/8 and passes exactly on SwiftShader,
which agrees. The composite kernels (`composite-gpu.ts`) write rgba32float, and use rgba16float
only for upload and `textureLoad`, so the store issue does not touch them.

### Rule for tests

Any test that compares GPU-written half data with a CPU reference bit for bit must meet at
least one of these:

- it runs on an adapter that `summarizeAdapter` classes as `hardware`, and no lane it compares holds a
  NaN (Apple `metal-3` is the only hardware adapter measured; it keeps every finite value and both
  infinities);
- it stores only finite values in every lane;
- it compares with an ulp bound.

None of the three allows a bit comparison of NaNs: SwiftShader and Metal both change them, so a
test must not expect a NaN payload or sign to survive a compute write.

No existing spec breaks this rule:

| Spec                       | Why it is within the rule                                      |
| -------------------------- | -------------------------------------------------------------- |
| `webgpu-storage-self-test` | finite values only                                             |
| `webgpu-composite*`        | outputs are rgba32float, or compared within a stated tolerance |
| `webgpu-f16-fidelity`      | asserts no counts                                              |

NaN payloads and signs are not preserved through compute on Metal either (see item 1 above). No test
should compare them.

## Where each text_11 gate can run

Hosted CI has no usable adapter: none on the Linux and Windows runners, and no software fallback
on macOS (PEMSG-840). So every WebGPU case skips there, and a skip is not evidence of correct
pixels. Runner tags:

| Tag           | Meaning                             |
| ------------- | ----------------------------------- |
| `cpu`         | runs anywhere                       |
| `chromium`    | needs Chromium, any adapter or none |
| `software-ok` | runs on SwiftShader                 |
| `hardware`    | needs a real GPU                    |

| Gate | What it checks                                              | Runner                                                                                                                               | Why                                                                                                                                                 |
| ---- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Leak stress: live textures and buffers, orphaned OPFS slabs | `software-ok`                                                                                                                        | Counting the pool's own allocations works on any adapter; slab counting is storage only                                                             |
| 2    | Tile codec bit identity                                     | `cpu`                                                                                                                                | CPU or WASM code, no GPU                                                                                                                            |
| 3    | Crash-orphan sweeper                                        | `chromium`                                                                                                                           | Lease release on worker termination; no GPU needed                                                                                                  |
| 4    | Device loss and downgrade                                   | `software-ok` for the injection and the recovery flow; `hardware` for bit-identical output, unless the data are finite in every lane | Needs the injection hook (PEWORK-250 item 1, PEWORK-253). Its 1e-4 tolerance is below one half step at 0.125 and above, so it demands bit identity. |
| 5    | 96 MB residency cap                                         | `hardware`, mobile class                                                                                                             | Peak GPU memory needs a real mobile-class adapter and a defined measurement. Browsers expose no GPU memory figure.                                  |

## How to reproduce

```bash
npx playwright test e2e/webgpu-f16-fidelity.spec.ts
```

On this Mac the default run measures the hardware adapter. The fallback test skips, because system
Chrome offers no SwiftShader adapter unless asked. To measure SwiftShader, launch Chrome with
`--enable-unsafe-swiftshader`. One way is a local Playwright config that adds that flag to each
project's `launchOptions.args`.

The flag is not added to the shared config. Doing so would make the hosted runs measure SwiftShader
as their default adapter, and that is a decision for PEWORK-213.
