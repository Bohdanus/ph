# WebGPU storage-format self-test (PEWORK-212 step C)

Card: PEWORK-212 (PH-37-S02). This page covers step C only: the self-test and its first measured
matrix. Steps A, B and D are still open:

- **A:** list every r16float, rg16float and read_write use in the specs.
- **B:** choose a format per map.
- **D:** file spec amendments.

Nothing in the application calls the self-test yet.

## What it checks

`src/engine/backends/webgpu/storage-self-test.ts` checks each format in the list below, for both
`write-only` and `read-write` access:

1. Create a 4×4 storage texture.
2. Compile a compute shader that names the format.
3. Build the pipeline.
4. Dispatch.
5. Copy the texture to a buffer.
6. Compare every sample exactly with values computed on the CPU.

Formats checked: rgba8unorm, rgba16float, rgba32float, r32float, r32uint, r16float, rg16float, r8unorm.

- **Write-only case:** the shader copies known values from a storage buffer into the texture.
- **Read-write case:** the texture is pre-filled with `writeTexture`, then the shader loads each
  sample, transforms it and stores it back in place:
  - floats: `v * 2 + 0.5`
  - UNORM: `1 - v`
  - uint: flip the high bit
- **Values:** every test value is exact in its format, so a pass means bit-exact and any
  difference is reported as a `mismatch`:
  - floats are multiples of 1/8 in [-2, 2];
  - UNORM8 values are compared as integer codes;
  - r32uint values are 16,777,216 + k for texel k, with the high bit set on odd texels. 16,777,217
    itself is not a test value: the eight odd high-bit values (0x81000001, 0x81000003, up to
    0x8100000f) need 32 significant bits, so they collapse in f32 and would expose a uint path
    routed through float. The other eight are even and below 2^31, and f32 holds them.

The self-test runs twice, because a format that works only with an optional feature must fail on
the baseline run. That is how a caller knows to take the fallback:

1. On a device with no optional features.
2. On a device with whichever `texture-formats-tier1` / `tier2` features the adapter offers.

WebGPU lets each adapter create only one device, so each run requests its own adapter.

A failure records the stage that refused:

| Stage      | Meaning                                                                |
| ---------- | ---------------------------------------------------------------------- |
| `texture`  | The format cannot be a storage texture on this device.                 |
| `shader`   | WGSL rejects the texel format.                                         |
| `pipeline` | The layout or pipeline is invalid, for example read_write not allowed. |
| `execute`  | Dispatch or copy failed.                                               |
| `readback` | The result buffer could not be mapped.                                 |

## Measured matrices

### Apple GPU (2026-12-10)

Run by `e2e/webgpu-storage-self-test.spec.ts`. Platform: Chrome for Testing 156 headless, macOS,
Apple Silicon, adapter `apple` / `metal-3`. The user-agent string in the test log says Windows
because the Playwright `Desktop Chrome` device preset, spread into the project in
`playwright.config.ts`, carries a Windows user agent (no e2e fixture sets one); trust the adapter
info instead. Chrome offered no software fallback adapter here (`forceFallbackAdapter`), so that
run was skipped.

| Format      | Baseline write-only | Baseline read-write | Tier1+2 write-only | Tier1+2 read-write |
| ----------- | ------------------- | ------------------- | ------------------ | ------------------ |
| rgba8unorm  | pass                | refused (pipeline)  | pass               | pass               |
| rgba16float | pass                | refused (pipeline)  | pass               | pass               |
| rgba32float | pass                | refused (pipeline)  | pass               | pass               |
| r32float    | pass                | pass                | pass               | pass               |
| r32uint     | pass                | pass                | pass               | pass               |
| r16float    | refused (texture)   | refused (texture)   | pass               | pass               |
| rg16float   | refused (texture)   | refused (texture)   | pass               | refused (pipeline) |
| r8unorm     | refused (texture)   | refused (texture)   | pass               | pass               |

Not one case returned wrong values. Each was either bit-exact or refused.

What this means for the contract (input to step B, not a decision):

- **Baseline devices:** the baseline column matches the 9 Dec SwiftShader layout matrix on this
  card. Only r32float and r32uint can be updated in place. r16float storage does not exist
  without the tiers. Every map that names r16float storage needs a baseline alternative:
  - r32float storage;
  - rgba16float write-only with ping-pong;
  - r16float as a render attachment.
- **Tiers on this GPU:** with both tiers, r16float works for both accesses. rg16float read-write
  is still refused, so a contract may not assume read_write for every two-channel half format
  even when tier2 is present.
- **Other adapters:** none measured. That includes a desktop discrete GPU, a mobile GPU and a
  software adapter. Hardening addendum 2 on the card asks for them before any amendment is final.

## How to rerun

```bash
npm run test:e2e:verbose -- e2e/webgpu-storage-self-test.spec.ts --reporter=list
```

Each run attaches the full report, `storage-self-test-default.json`, plus
`storage-self-test-fallback.json` when a fallback adapter exists. The test checks two things:

- The core formats pass on the baseline device: r32float and r32uint both ways, and the rgba
  formats write-only.
- No case anywhere returns wrong values.

It does not pin the rest of the matrix, because that is what is being measured.
