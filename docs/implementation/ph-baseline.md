# PH programme baseline (PH-00)

Evidence ledger for the PH-2026-12-08 programme. It records what is on `main`, what is
merged but not wired, and what is blocked. It does not mark any application feature
implemented. Live ticket state is in Supabase project `geqasetpxtiifukhnhir`
(`work_items`); this file is a dated snapshot, not the authority.

## Refs at snapshot (9 Dec 2026)

| Ref                                    | Value                                                      | Source                                |
| -------------------------------------- | ---------------------------------------------------------- | ------------------------------------- |
| `origin/main` (drguz69/lightshopy.com) | `98ae3128576b8f25925a34e227bbde94bea9352f` after PEWORK-80 | `git ls-remote origin`                |
| `mirror/main` (Bohdanus/ph)            | `98ae3128576b8f25925a34e227bbde94bea9352f`                 | `git ls-remote mirror`                |
| Base the programme plan pinned         | `45acb47b53e2471cf1b2bff9ffad4febfe768fab`                 | PH plan; superseded by the rows above |

Re-pinned 9 Dec 2026 evening: `origin/main` and `mirror/main` were tree-identical after the
mirror reconciliation (last verified at `3d802e5f4`; origin has moved on since). Each section
below states the ref it was measured at.

`origin/main` has since moved past the first row through unrelated merges. Re-read the
refs at pickup; neither row authorizes a landing.

## Merged to `main`, with no product consumer yet

Each landed through `scripts/main-landing.mjs` on 8 Dec 2026. Checks were focused tests,
`tsc` and the pre-push suite; browser and e2e were not run for any of them.

| Ticket    | Module                                                | Wired into the app                                      |
| --------- | ----------------------------------------------------- | ------------------------------------------------------- |
| PEWORK-81 | `src/util/lut3d.ts` Float32 overflow rejection        | no (only its own test imports it)                       |
| PEWORK-75 | `src/util/tile-codec.ts`                              | no                                                      |
| PEWORK-74 | `src/util/defringe.ts`, `src/util/local-laplacian.ts` | no                                                      |
| PEWORK-2  | `src/util/clone-resample.ts`                          | no (only `liquify-field.ts` imports it, itself unwired) |
| PEWORK-80 | `src/util/smudge-*.ts`, `src/tools/smudgePickup.ts`   | no                                                      |
| PEWORK-76 | Curves menu, options bar and `useApplyCurves`         | yes (8-bit processor)                                   |

Known gaps recorded on the tickets, not fixed here:

- PEWORK-74: `anchors` in `local-laplacian` has no upper bound; dehaze and R/B detail
  alignment are not implemented; the spec's gate 3 on the textured fixture is not met at
  the default gain.
- PEWORK-76: Preset, Auto, eyedroppers, Show Clipping and live preview are not built; no
  history-replay or PSD-parity check for curves.
- PEWORK-80: the processor replays the whole stroke per call; `SMUDGE_REFERENCE_TRAVEL`
  is an open owner decision.

## Dependency state of the first wave

| Ticket                 | Waits on       | State                                         |
| ---------------------- | -------------- | --------------------------------------------- |
| PEWORK-91              | nothing        | this document                                 |
| PEWORK-92              | 91             | landed (`ph-history-admission.md`), in Review |
| PEWORK-87              | 91, 81         | landed (`src/engine/contracts`), in Review    |
| PEWORK-89              | 91, 92         | unblocked once 92 leaves Review               |
| PEWORK-84              | 92, 89         | blocked                                       |
| PEWORK-93              | 92, 89, 87     | blocked                                       |
| PEWORK-88, 94, 98, 101 | 88 / 101 chain | blocked; 94 and 98 need 101                   |

## Host target (PEWORK-172)

Measured on `main` at `9cb23e04a`, in non-test `src/`:

| Probe                                                                                 | Result                                                                                        |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Files using `navigator.gpu`, `GPUDevice`, `GPUBuffer`, `GPUTexture`, `requestAdapter` | 0                                                                                             |
| `.wgsl` files tracked                                                                 | 0                                                                                             |
| Files using a `webgl` context                                                         | 0                                                                                             |
| Files using `OffscreenCanvas` (Canvas2D)                                              | 43                                                                                            |
| `src/engine/`                                                                         | `contracts/` (PEWORK-87) and, since PEWORK-99 core, `retouch/gradient-solver/` (CPU, unwired) |

The running host is Canvas2D with CPU raster maths. Any spec step that assumes a tiled
WebGPU or WebGL2 host, WGSL kernels or GPU residency does not apply to the code as it
stands, and belongs to the unbuilt PH-08 prototype. Until that prototype is admitted, a
spec's GPU section is a design reference only, and the CPU function is the oracle.

The spec files themselves live outside this repository and were not amended. This section
is the in-repo record of the decision; each spec needs a matching addendum by its owner.
The M0 host audit (what the target browsers and devices actually expose) still has no
recorded result.

## Existing-capabilities inventory, re-pinned (PEWORK-177)

The earlier pins, `aed12e4c` (Notion) and `45acb47b` (PH plan), are ancestors of `main`
and omit the 8 Dec merges. Present on `main` now: smudge engine, clone resampler, tile
codec, Curves, the LUT Float32 fix, defringe and Local Laplacian (table above), plus the
colour and raster contracts. Develop-graph modules (`develop-color`, `highlight-recovery`,
`lens-geometry`, `pchip-curve`, `lut3d`) were already present at the plan's pin. Use the
refs table, not either old pin, as the base for new work.

## Drive patches against open tickets (audit, 9 Dec 2026)

Checked with `git apply --check` against `origin/main` a9274cef0 (a snapshot; main has moved). A ticket with a ready Drive patch must start from that patch, not from scratch. Status below was updated after the audit.

| Ticket (state)        | Drive patch                                                       | Applies to current main                                                                                             |
| --------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| PEWORK-207            | `PEWORK-207_1eb4a0de_base-401237e1_0001-smudge-hardening.patch`   | Applied unchanged and landed as `1bbfc9e4c`; independent fuzz tests added by another agent in `d9839d745`           |
| PEWORK-69             | `PEWORK-69_base-401237e1_file-roundtrip-hide-pixel-grid.patch`    | Applied unchanged and landed (merge `3d802e5f4`); negative control on Chrome 156 fails without it, passes with it   |
| PEWORK-136 (Proposed) | `PEWORK-136_base-45acb47b_openToolFlyout-overflow-fallback.patch` | No: likely superseded by `9046c6fe0` (tool-rail routing, landed 8 Dec); read the patch and verify before reapplying |
| PEWORK-137 (Proposed) | `PEWORK-137_base-45acb47b_discard-prompt-test-fix.patch`          | No: likely superseded by `0c3ba474c` (landed 8 Dec); read the patch and verify before reapplying                    |
| PEWORK-76 (Done)      | `..._0003-curves-adjustment-replay-tests.patch`                   | Partly: curves icon and header wiring already exist; the replay tests in it need a check for what is still missing  |
| PEWORK-52 Liquify     | v6 `1mXXlXzfrOL0SW5lSls7ZD3pd4UvAtWFr`                            | Imported as `liquify-tiled-field.ts`, `liquify-brush.ts`; v6's image-level tests imported in `abdde39c2`            |

## Not established here

- Exact-run CI outcomes for the origin SHA, and the review receipts for tickets still in
  Review, were not collected for this ticket.
- Desktop and tablet benchmark profiles are not chosen.
- Notion is historical evidence only; its pinned base `aed12e4c` is stale.
