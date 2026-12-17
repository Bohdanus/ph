# Kilo prescreen card triage (2026-12-17)

## Purpose and method

- Scope: auto-generated "Kilo prescreen" King cards (author agent c304dbc3, lanes "Kilo prescreen candidates" and "Kilo prescreen pre-6-Nov") in the ranges PEWORK-493..563 and PEWORK-639..939. Each claims an old commit removed lines that are still absent at HEAD.
- Method: read-only git archaeology, one Sonnet agent per file group (six groups, G1 to G6). Each agent read the removing commit, then searched HEAD for a replacing symbol, a later retiring commit, or a documented decision.
- Verdicts: INTENDED-REPLACED, INTENDED-DELETED, COSMETIC, STILL-MISSING, UNCLEAR.
- HEAD for the reports: local main at 90cd8e133 (G4 and G6 cite d9c09293a of the canonical-main worktree).
- Evidence is symbol and commit based. Nothing was run (no tests, builds, or app), and it was not independently re-verified except where Section 6 says so.
- This is NOT a registered independent review. Closing cards remains the owners' decision. No card was marked Done by this document.
- Sources: six scratch reports, one per group, summarised here. Group file mapping: G1 durable/history/store core, G2 layer, renderer, and image-load utilities, G3 UI components and configs, G4 tool descriptions and focus tools, G5 repository scripts (free-model, worktree, board), G6 PEWORK-493..563.

## 1. Result table

| Group | Cards | INTENDED-REPLACED | INTENDED-DELETED | COSMETIC | STILL-MISSING | UNCLEAR |
| ----- | ----- | ----------------- | ---------------- | -------- | ------------- | ------- |
| G1    | 38    | 32                | 4                | 2        | 0             | 0       |
| G2    | 51    | 38                | 9                | 3        | 1             | 0       |
| G3    | 61    | 43                | 15               | 3        | 0             | 0       |
| G4    | 21    | 16                | 0                | 1        | 4             | 0       |
| G5    | 106   | 90                | 10               | 6        | 0             | 0       |
| G6    | 69    | 66                | 0                | 3        | 0             | 0       |
| Total | 346   | 285               | 38               | 18       | 5             | 0       |

Discrepancies and caveats:

- The task brief counted 367 cards, but the six reports contain 346 table rows. The 21 card difference is not explained by any report. Cards not listed in the per-card index (Section 8) were not triaged.
- G6 states PEWORK-539 and PEWORK-540 were not in the query result (not Proposed [CANDIDATE]) and were not triaged. The range 493..563 would be 71 cards; G6 covers 69.
- G3 has no summary line, only a table; counts above come from counting its table rows. G5 has a header summary (106 cards: 6 COSMETIC, 10 INTENDED-DELETED, 90 INTENDED-REPLACED), which matches the table.
- G6 marks two verdicts with qualifiers (533 "weak", 555 "unverified"); both are counted as INTENDED-REPLACED here.
- G4 and G6 cite HEAD d9c09293a, the others 90cd8e133. Both are descendants of canonical main; no report flags a difference that matters.

## 2. Verdict meanings

- INTENDED-REPLACED: the removed lines were rewritten, moved, or superseded in the same or a later commit, and the behaviour is still present at HEAD.
- INTENDED-DELETED: the feature or code was removed on purpose by a named commit.
- COSMETIC: only wording, naming, export keyword, or styling changed.
- STILL-MISSING: behaviour that existed and is absent at HEAD without a recorded decision.
- UNCLEAR: no report used this verdict.

## 3. STILL-MISSING findings (5 cards, one root cause)

Cards: PEWORK-718, 697, 704, 705, 880.

Root cause: commit acb2f0e12 "Pre-merge state" (2026-10-05, about 334 files, about 30k lines removed) reverted features that had already landed on main. No later commit restores them. The prior audit of this loss is `docs/handoffs/pework-486-merge-loss-audit.md` (named by the requester; G4 refers to it as branch task/pework-486-historical-merge-audit, commit 68d2ef607, not in the HEAD tree). The umbrella ticket is PEWORK-944 [FOCUS-STROKE-RESTORE1]. Check both before opening new tickets (duplicate risk).

Blur and Sharpen brush strokes (697, 704, 718):

- Old behaviour (feature commits 65278a857, adfe5123, 351692ee8): dragging with Blur or Sharpen filtered only the brush footprint, with dabs interpolated, a shared brush size, and Blur widening the frame by the kernel radius under a raster cap. PEWORK-718 covers the `requestedBounds` stroke-frame widening in `stageProcessorInput`, which let a stroke widen the layer.
- Removed with it: FocusToolArea.tsx, BlurToolArea.tsx, focus-stroke-mask.ts, raster-bounds tests, and e2e/focus-tools-gesture.spec.ts.
- HEAD: Blur and Sharpen are whole-layer filters (Blur has a Radius slider; Sharpen's tool area is a hidden dummy). `stageProcessorInput` only has a pixel budget. Docs were reverted in step, so HEAD docs are consistent with the loss.
- Why it matters: AGENTS.md requires toolbar fidelity, and Photoshop's Blur and Sharpen are brush tools.
- G2 recommendation for 718: treat it as a feature gap (a product ticket "Blur/Sharpen as brush tools"), not as restoring the lines in isolation. Confidence that it is a regression of intent is low; the intent to drop the feature is inferred from HEAD wording in focus.ts and focus.notes.md, not from a stated decision.
- G4 restore suggestion: re-apply 65278a857, adfe5123, and 351692ee8 onto current main; expect conflicts in Main.tsx, history-adapter, materialization, presentation-evaluator, typeGuards, and tool-types. New test files need suite-budgets and test-write-boundaries entries.

Smudge carry and widening (705): the old smudge stroke could widen the layer frame, with the carried sample honoured for one dab (carriedAge). HEAD smudge has no carry or widening, so the bug adfe5123 fixed cannot occur, but a smudge dragged out of a tight layer stops at the layer edge. Restore only together with the Blur and Sharpen work; the carry bound must travel with the widening.

Ruler move and resize (880): commit afc6c92f let a press on the line body move it and a press on an end resize it (draft modes move and resize, a press without movement is a no-op). acb2f0e12 cut RulerToolArea.tsx by about 464 lines; HEAD only supports a fresh measure or Alt-protractor. The HEAD ruler description no longer claims edit-in-place, so docs are consistent, but Adobe documents move and resize. Restore would re-apply the afc6c92f hunks over later PEWORK-357 and PEWORK-612 changes.

Note: the same commit may have reverted more than these files; the audit named above likely owns the full list.

## 4. INTENDED-DELETED features (38 cards)

All are marked deleted on purpose by the reports. "Needs product confirmation" means the report found the removing commit but no doc stating the decision, or only a commit subject; product owners should confirm these were decisions.

| Feature                                                                                 | Cards                                       | Removing commit                                           | Decision evidence                                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Panel re-dock / relocation (left rail and right dock edge drag)                         | 659, 660, 661, 699, 656, 657, 658, 686, 666 | 38a38f59, 5aafa38a (rename in ffce263b)                   | Code comment says relocation intentionally retired, pinned right; docs/LAYERS-PANEL.md "pinned" row; PanelLayout forces sides. Documented.                                        |
| Mobile layers drawer pointer drag reorder                                               | 653, 654, 733                               | 26adcf26                                                  | Commit is an explicit revert of "mobile layer pointer reorder"; drawer uses move up and down. Commit-stated; needs product confirmation (AGENTS.md says no phone layouts).        |
| Layers row drag handle icon                                                             | 904                                         | 670b45be2 "Layers panel interaction fidelity"             | Commit subject only; needs product confirmation.                                                                                                                                  |
| First-use tour (App.tsx guide)                                                          | 701, 711, 825                               | c018032b1 "remove one-time first-use guide"               | Commit subject; needs product confirmation where no doc states the decision.                                                                                                      |
| Incremental stroke-preview helpers (spray, block stamp, tonal, eraser, canAppendStroke) | 689, 692, 702, 714, 790, 791, 817, 934, 935 | 270b346cd, 4c6027e26 (PEWORK-200), 3016202c3 (PEWORK-234) | Commit subjects ("remove unreachable draw preview path"); needs product confirmation where no doc states the decision.                                                            |
| Unused store field textareaRef                                                          | 722                                         | 31736ed5                                                  | Removed with fixtures and tests; TextToolArea owns its refs. Low risk.                                                                                                            |
| replay-coordinator.ts and replay-checkpoints.ts (dead code)                             | 723, 724                                    | 02863d7e                                                  | HANDOFF.md and docs/HISTORY-MIGRATION.md; boundary-gates test keeps them deleted. Documented.                                                                                     |
| GPT token-poll subsystem and agent-board "tokens" command                               | 642, 643, 644, 645, 646, 648, 649, 650, 729 | dc59d5e4                                                  | Commit deletes token-poll deliberately; no live references to token_window, recordTokenWindow, or consumption_known. Needs product confirmation where no doc states the decision. |
| fetchImplFactory in free-web-research                                                   | 667                                         | 4671c3b3                                                  | Commit message states the removal.                                                                                                                                                |

Subtotal check: 9 + 3 + 1 + 3 + 9 + 1 + 2 + 9 + 1 = 38.

## 5. Duplicate-chunk groups (cards that are chunks of one diff)

Listed as `codes: commit file`, so an owner can close a whole group at once. Groups come from each report's own duplicate notes.

G1:

- 862, 864: 6fb4b453 re-landing of 8d2f7a16, StoreContext.tsx
- 782, 792, 799: e95d6610, b45302d9, 5c0f9733 publishRecord rewrite, StoreContext.tsx
- 723, 724: 02863d7e, replay-coordinator.ts and replay-checkpoints.ts
- 647, 727, 728, 889, 652, 732, 891, 688, 788, 933: 8dc104ef large refactor (history-adapter.ts, history-append.ts, asset-registry.ts)

G2:

- 790, 934, 791, 935, 817: spray and block stamp guard, useLayer.ts (6fb4b453, 2fffe54a, d41f1cac)
- 689, 692, 702, 714: incremental stroke helpers, useLayer.ts
- 776, 777: layer-renderer.ts (6fb4b453, afb1eac6)
- 923, 924: layer-renderer.ts (6fb4b453, afb1eac6)
- 678, 771, 919, 903: snapshot functions, layer-renderer.ts (cf3ae7f6)
- 873, 877: renderRetainedSegment call, materialization.ts (91a11404, 8e70db0a)
- 683, 783, 927: applyDocumentCrop, useLayer.ts (e95d6610)
- 755, 905: maxLayerOrder, layer-utils.ts (1f2589d7)
- 824 overlaps existing PEWORK-457

G3:

- 656, 657, 658: SidebarRight.tsx 5aafa38a
- 659, 660, 661: SidebarLeft.tsx 38a38f59
- 653, 654, 733: MobileLayersDrawer.tsx 26adcf26
- 701, 825: App.tsx 871e236c
- 818, 828: DevStatusStrip.tsx (c489cfcc, 5fdcc673)
- 685, 928: buttonStyles.ts c7fa6dee
- 822, 853: vitest.config.ts (7eddb583, dea8b915)
- 775, 921, 902: isBedrock locked-layer guard, LayersTab.tsx and MobileLayersDrawer.tsx (e95d6610)

G4:

- 713, 716, 717: type-crop.ts appNotes literal (ba2055c0, f281acc5, 1016d9ac)
- 769, 795: Clear to Deselect rename, selection.ts (ee4db5ef, 0bd69450); overlaps PEWORK-468 (also 917 and 719)
- 829, 865: createFeatheredAlphaMask, util/selection.ts (359c8f39, b38c70f9)
- 697, 704, 705, 718, 880: one cause, see Section 3

G5:

- 639, 640, 641, 725, 726: free-research.mjs 4829eb96 (725 overlaps 639 on timeout lines)
- 642, 643, 644, 645, 646: db.mjs dc59d5e4
- 648, 649, 650, 729: agent-board.mjs dc59d5e4 ("tokens" command)
- 669, 670, 671, 664: free-model-pool.mjs 4829eb96, 4929aa0e, 497c520a
- 655, 676: free-model-pool.mjs ea4dc5dc, 9289e30c
- 706, 813: free-model-pool.mjs cee215e4, 0d09959c
- 756, 906: free-model-pool.mjs f9f94133
- 765, 848, 915: free-model-pool.mjs 9289e30c, c0c294a9
- 680, 779: free-model-pool.mjs a7befdb7
- 786, 787: free-model-quarantine.mjs 66f43389, 0662f141
- 662, 896: mirror-e2e.mjs a7ff0bc8
- 757, 907: mirror-e2e.mjs 73bf0deb
- 677, 770, 805: e2e-run.mjs f94ae129, fd43e7f8
- 681, 781, 926: dispose-worktree.mjs b63b38b1
- 758, 778: dispose-worktree.mjs 703c63d9, 5a548821
- 763, 841: dispose-worktree.mjs cef639d0, 59562029
- 801, 812, 939: dispose-worktree.mjs 7bbf710c, c64b7dd3
- 691, 693, 798: install-git-hooks.js dea8b915, c4b284f4
- 759, 832, 879: classify.mjs fd8d59c9, 11a3a57e, 1a263a5a
- 806, 859: worktree-inventory git.mjs b63b38b1
- 830, 842: worktree-inventory git.mjs fd8d59c9, 1a263a5a
- 839, 840: agent-board db.mjs 623572c1, 1c2602cc

G6:

- 493 to 503: free-model-pool.mjs 8dc9392a (499 to 502 overlap lines)
- 504, 505: main-landing 23a5ed54
- 506, 507, 508: f64a5a22 token cap
- 511, 512: board db.mjs aa1e064c
- 513, 514: free-chat-search.mjs 664bdac5
- 519, 520, 531, 546, 552: rotation-cursor lineage (415b3b02, f3cd6c33, 4d673885, a0ff1f52), useRect.ts
- 523, 524, 527: locked-layer delete guard a6df34d5 (LayersTab.tsx, MobileLayersDrawer.tsx)
- 557, 558: 2903ceac colors and levels finiteOrNeutral

## 6. Weak or unverified verdicts (from each report's Unverified section)

General: no test, build, or app run in any group; verdicts rest on diff and HEAD source reading.

G1:

- 690, 870: replay-vs-runtime layer id set equality and visible coverage count inferred from source, not exercised.
- 876: relies on commit text that self-anchored reorder matches reorderLayers; not re-executed.
- 826: assumed cancelHistoryReplayPresentation is the intended replacement for marking durable status stale; not traced into StoreContext.
- 819: HEAD export path read only at the savePsd and renderExportCanvas call sites.

G2:

- SVG and CSS security analyzers (665, 698, 774, 836, 894, 920) judged by presence of hardened successors, not by re-running their tests.
- 804: only the two quoted lines compared; PNG-entry ceiling not confirmed for every entry path.
- 878, 872, 831, 873, 877: call shapes read; materialization ordering (pixel-grid snap) not verified.
- 718: relies on acb2f0e12 being an unrecorded squash; intent of dropping the feature is inferred.
- 837, 869, 884: guard locations approximate; layer-renderer.ts changed heavily since.

G3:

- 653, 654, 733: revert commit and move guards confirmed, but not that a phone-hidden drawer is reachable.
- 818, 828: DevStatusStrip no longer renders the cursor suffix as text (only a data attribute); judged dev-only. Exact commit that removed the early return not checked (2296cc8d is the nearest).
- 701, 711, 825: removal commit c018032b1 found by log search; its message body not read beyond the subject.
- 890, 914, 695: COSMETIC from truncated card text plus HEAD inspection, not diffed line by line.

G4:

- Description-only cards compared by grep, not every sentence; some long appNotes sentences not diffed word by word.
- Card bodies are truncated in King; removed lines for 769, 795, 887 judged from the full diff.
- The pework-486 audit data was not inspected, so it is unconfirmed whether 697, 704, 705, 880 are already ticketed (PEWORK-944 is the umbrella named by the requester).

G5:

- Large free-model-pool.mjs group (23 cards) only spot-checked; 756, 897, 906, 938, 851 confirmed at symbol level only.
- 820 (weak, optional follow-up): HEAD collectWorktrees defaults base to main, so the old guard that required a resolved base is gone; a caller omitting base silently uses main. Not relied on by gates, but the guard could be restored or the default documented.
- 758, 763, 778, 809, 841, 912, 672, 760: only message wording or branch shape changed; wording not compared with tests.
- 892: assumed copilot session-store updated_at is ISO text; not checked against a live database.

G6:

- 533 (weak): the old wsl-setup.sh rejection of detached HEAD is gone; f9ab1de6 then fcae875eb replaced it with registered-worktree checks. Intent not confirmed in docs/WSL-SETUP.md; AGENTS.md uses detached worktrees, so likely intended.
- 555 (unverified): secrets.mjs regex compared by presence only.
- 495 to 498, 500, 501: retry and quota semantics matched by symbol presence only.
- 538, 535: guard logic restructured; equivalence judged from symbols.
- 519, 520: rotate hit-zone geometry changed on purpose; no visual check against Photoshop behaviour.
- 539, 540: absent from the query; not triaged.

## 7. How to use

- Owners may close INTENDED-REPLACED, INTENDED-DELETED, and COSMETIC cards by citing this file and the card's verdict in the per-card index. For INTENDED-DELETED cards, confirm the product decision first where Section 4 says so.
- Close duplicate-chunk groups (Section 5) together.
- Do not re-triage these cards; start from the evidence named here.
- Do not close the five STILL-MISSING cards on this basis; route them to PEWORK-944 and the pework-486 audit.
- Verdicts marked weak or unverified (Section 6) deserve a second look before closing.

## 8. Per-card index

Codes are PEWORK numbers. Grouped by report group, then verdict.

### G1

- INTENDED-DELETED (4): 666, 722, 723, 724
- COSMETIC (2): 788, 807
- INTENDED-REPLACED (32): 647, 652, 682, 688, 690, 708, 727, 728, 732, 768, 782, 789, 792, 799, 808, 819, 823, 826, 827, 838, 844, 858, 861, 862, 864, 868, 870, 876, 885, 889, 891, 933

### G2

- STILL-MISSING (1): 718
- INTENDED-DELETED (9): 689, 692, 702, 714, 790, 791, 817, 934, 935
- COSMETIC (3): 814, 882, 883
- INTENDED-REPLACED (38): 665, 678, 683, 698, 755, 771, 774, 776, 777, 783, 784, 803, 804, 815, 824, 831, 836, 837, 856, 863, 869, 871, 872, 873, 877, 878, 884, 886, 894, 898, 903, 905, 919, 920, 923, 924, 927, 930

### G3

- INTENDED-DELETED (15): 653, 654, 656, 657, 658, 659, 660, 661, 686, 699, 701, 711, 733, 825, 904
- COSMETIC (3): 695, 890, 914
- INTENDED-REPLACED (43): 651, 675, 679, 685, 694, 700, 710, 715, 730, 731, 754, 761, 764, 766, 767, 772, 773, 775, 780, 796, 810, 818, 821, 822, 828, 852, 853, 857, 860, 867, 888, 895, 902, 911, 916, 918, 921, 922, 925, 928, 929, 936, 937

### G4

- STILL-MISSING (4): 697, 704, 705, 880
- COSMETIC (1): 719
- INTENDED-REPLACED (16): 703, 707, 712, 713, 716, 717, 720, 721, 769, 795, 829, 835, 865, 874, 887, 917

### G5

- INTENDED-DELETED (10): 642, 643, 644, 645, 646, 648, 649, 650, 667, 729
- COSMETIC (6): 672, 785, 816, 843, 900, 912
- INTENDED-REPLACED (90): 639, 640, 641, 655, 662, 663, 664, 668, 669, 670, 671, 673, 674, 676, 677, 680, 681, 684, 687, 691, 693, 696, 706, 709, 725, 726, 756, 757, 758, 759, 760, 762, 763, 765, 770, 778, 779, 781, 786, 787, 793, 794, 797, 798, 800, 801, 802, 805, 806, 809, 811, 812, 813, 820, 830, 832, 833, 834, 839, 840, 841, 842, 845, 848, 849, 850, 851, 859, 866, 875, 879, 881, 892, 893, 896, 897, 899, 901, 906, 907, 908, 909, 910, 913, 915, 926, 931, 932, 938, 939

### G6

- COSMETIC (3): 542, 551, 560
- INTENDED-REPLACED (66): 493, 494, 495, 496, 497, 498, 499, 500, 501, 502, 503, 504, 505, 506, 507, 508, 509, 510, 511, 512, 513, 514, 515, 516, 517, 518, 519, 520, 521, 522, 523, 524, 525, 526, 527, 528, 529, 530, 531, 532, 533, 534, 535, 536, 537, 538, 541, 543, 544, 545, 546, 547, 548, 549, 550, 552, 553, 554, 555, 556, 557, 558, 559, 561, 562, 563
