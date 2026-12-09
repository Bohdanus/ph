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

`origin/main` has since moved past the first row through unrelated merges. Re-read the
refs at pickup; neither row authorizes a landing.

## Merged to `main`, with no product consumer yet

Each landed through `scripts/main-landing.mjs` on 8 Dec 2026. Checks were focused tests,
`tsc` and the pre-push suite; browser and e2e were not run for any of them.

| Ticket    | Module                                                | Wired into the app            |
| --------- | ----------------------------------------------------- | ----------------------------- |
| PEWORK-81 | `src/util/lut3d.ts` Float32 overflow rejection        | already a consumer-facing fix |
| PEWORK-75 | `src/util/tile-codec.ts`                              | no                            |
| PEWORK-74 | `src/util/defringe.ts`, `src/util/local-laplacian.ts` | no                            |
| PEWORK-2  | `src/util/clone-resample.ts`                          | no                            |
| PEWORK-80 | `src/util/smudge-*.ts`, `src/tools/smudgePickup.ts`   | no                            |
| PEWORK-76 | Curves menu, options bar and `useApplyCurves`         | yes (8-bit processor)         |

Known gaps recorded on the tickets, not fixed here:

- PEWORK-74: `anchors` in `local-laplacian` has no upper bound; dehaze and R/B detail
  alignment are not implemented; the spec's gate 3 on the textured fixture is not met at
  the default gain.
- PEWORK-76: Preset, Auto, eyedroppers, Show Clipping and live preview are not built; no
  history-replay or PSD-parity check for curves.
- PEWORK-80: the processor replays the whole stroke per call; `SMUDGE_REFERENCE_TRAVEL`
  is an open owner decision.

## Dependency state of the first wave

| Ticket                 | Waits on       | State                                 |
| ---------------------- | -------------- | ------------------------------------- |
| PEWORK-91              | nothing        | this document                         |
| PEWORK-92              | 91             | unblocked by this document            |
| PEWORK-87              | 91, 81         | 81 landed; unblocked by this document |
| PEWORK-89              | 91, 92         | blocked on 92                         |
| PEWORK-84              | 92, 89         | blocked                               |
| PEWORK-93              | 92, 89, 87     | blocked                               |
| PEWORK-88, 94, 98, 101 | 88 / 101 chain | blocked; 94 and 98 need 101           |

## Not established here

- Exact-run CI outcomes for the origin SHA, and the review receipts for tickets still in
  Review, were not collected for this ticket.
- Desktop and tablet benchmark profiles are not chosen.
- Notion is historical evidence only; its pinned base `aed12e4c` is stale.
