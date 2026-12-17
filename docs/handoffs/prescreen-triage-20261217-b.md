# Kilo prescreen card triage, part 2 (PEWORK-955 to PEWORK-1021)

## Purpose and method

- Scope: the 67 "Kilo prescreen" cards in the range PEWORK-955..1021 (author agent c304dbc3, lane "Kilo prescreen pre-6-Nov", all Priority P3 "changed value; identifiers still exist at HEAD"). The first triage, `prescreen-triage-20261217.md`, covers 493..563 and 639..939 and says 955 and above were not triaged. This file continues it with the same verdict names and the same rules, and does not repeat any card from it.
- Method: read-only git archaeology. A throwaway script (not kept in the repository) took each card's commit and file, listed the removed lines of every hunk with the lines added next to them, and checked whether the added lines are present in the file at HEAD. All hunks of all 67 cards were then read by hand. For the 31 cards whose hunks were not all "rewritten and the rewrite still stands", each unresolved hunk got its own HEAD search (symbol, later retiring commit, or a documented decision).
- Verdicts: INTENDED-REPLACED, INTENDED-DELETED, COSMETIC, STILL-MISSING (UNCLEAR was not needed). Meanings are those of section 2 of the first triage.
- HEAD for this report: local main at `4d3b9d752`.
- Evidence is diff and symbol based. The only test run was `TextToolArea.test.tsx -t angle` (3 passed) for card 960. Nothing else was run: no build, no app, no other tests.
- This is NOT a registered independent review and no card was moved or closed by it. Closing a card stays the owner's decision.

## 1. Result table

| Cards | INTENDED-REPLACED | INTENDED-DELETED | COSMETIC | STILL-MISSING | UNCLEAR |
| ----- | ----------------- | ---------------- | -------- | ------------- | ------- |
| 67    | 58                | 3                | 5        | 1             | 0       |

Most cards are ordinary edits inside a feature or fix commit: a line was rewritten in the same commit and the rewrite is still at HEAD. The 36 cards listed first in section 6 were all of that kind on the script's first pass and were then confirmed by reading every hunk.

## 2. STILL-MISSING (1 card)

PEWORK-982 (`src/contexts/materialization.ts`, commit `adfe5123c` "Bound the stroke carry, interpolate the focus mask, and cap the stroke frame"). The card's removed lines are the `MAX_AFFINE_COORDINATE` import and an `allocatable &&` guard on the requested stroke bounds. At HEAD `materialization.ts` has neither. This is the same commit and the same root cause as PEWORK-697, 704, 705 and 718 in section 3 of the first triage: `acb2f0e12` "Pre-merge state" removed the brush-stroke Blur and Sharpen work and nothing restored it. Route it to PEWORK-944 together with those cards. PEWORK-944 S2a (`ec6737dc5`, Sharpen) and S2b (`0af0425b6`, Blur) re-implement the stroke itself on main; whether that work also covers the stroke-frame cap that `adfe5123c` added to `materialization.ts` was not checked here.

## 3. INTENDED-DELETED (3 cards)

| Feature                                                                | Cards | Removing commit                                                             | Decision evidence                                                                                                                                                                              |
| ---------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Panel re-dock (the rail swapping edges; `toolsSide`, `RE_DOCK_ZONE`)   | 966   | `38a38f59`, `5aafa38a`, `ffce263b` (the first triage's re-dock row)         | `SidebarLeft.tsx` has no `toolsSide`, `dockOnLeft` or `RE_DOCK_ZONE` at HEAD. Same family as 659, 660, 661, 699, 656, 657, 658, 686, 666 in the first triage, whose decision evidence applies. |
| Incremental block-stamp preview (`blockStamp` branch in `useLayer.ts`) | 963   | `270b346cd` "fix: remove unreachable draw preview path" (2026-11-06)        | `useLayer.ts` has no `blockStamp` or spray preview branch at HEAD. Same family as 689, 692, 702, 714, 790, 791, 817, 934, 935. Commit subject only; needs product confirmation.                |
| First-use tour marker refresh (`refreshMarkers`, `setMarkerVersion`)   | 968   | `c018032b1` "remove one-time first-use guide" (the first triage's tour row) | Nothing in `src` mentions `refreshMarkers` or `markerVersion` at HEAD. Same family as 701, 711, 825. Commit subject only; needs product confirmation.                                          |

## 4. COSMETIC (5 cards)

- 971 (`eyedropper-draw.ts`): the `appRef` line numbers moved with the code, and the Flow description was reworded. HEAD has no line-numbered `appRef` and still describes Flow.
- 991 (`useCurrentTool.tsx`): a comment about rotated source re-entry was reworded.
- 1000 (`worktree-inventory.mjs`): a comment on the bounded write audit was reworded. HEAD keeps the same three-day window comment.
- 1014 (`selection.ts` description): the Magic Wand sentence now reads "reports the matching-pixel count" and the description lists the real Tolerance, Contiguous and Smooth controls.
- 1016 (`selection.ts` description): the citations that pointed into `ellipticalSelection.ts` by line number were removed and none remain.

## 5. Duplicate-chunk groups

Listed as `codes: commit`, so an owner can close a group at once.

- 1006, 1008, 1009, 1010, 1018: `29438d11`, `56a8c996`, `c53f566b`, `c5a6fcc6`, `65e78f91`. Each appends one tool to the same `||` chain in `src/util/settings.ts` (`saveLastSettings`, the brush tools whose `points` are emptied). The only change is a trailing `||`. HEAD still lists `sharpen`, `spot-healing` and `healing-brush` there.
- 1005, 1006: `29438d11` (Patch tool MVP), in `useApp.ts` and `settings.ts`. 1005's selection-keeping rule became `preservesSelectionOnToolSwitch` (`01c44c0e8`), whose set includes `patch`.
- 965, 1011: `ea671cc0` (Star tool), `shape.ts` and `Shape.tsx`. 964 (`9b003556`) is the later triangle geometry change in `shape.ts`.
- 1017, 1018: `65e78f91` (Ruler tool) in `eyedropper-draw.ts` and `settings.ts`.
- 1019, 1020, 956: codec budget commits `1b605791` and `1fc7eae9`, in `gif-utils.ts` and `ico-utils.ts`.
- 978, 992, 993, 994: `892e3235` (text editing and affine export hardening) in `SidebarLeft.tsx`, `Main.tsx`, `TextEditOverlay.tsx`, `TextToolArea.tsx`.
- 980, 999, 1002: rotatable crop and text rectangles (`6decfaf5`, `e997dcb2`) in `CropToolArea.tsx` and `TextToolArea.tsx`.
- 986, 987, 988, 989: `a7ff0bc8` (the resize observer becomes a trigger and the client viewport is re-read) in `TextEditOverlay.tsx`, `StoreContext.tsx`, `useContainScale.ts`, `useWorkspaceFitScale.ts`.
- 969, 970: `2ce566a9` and `7818a94e`, `find-session-id.mjs` (same `FIND_SESSION_DAYS` change).
- 1004, 1012, 976: classifier lineage in `classify.mjs` (`e8864496`, `19f9a2f0`, `11a3a57e`). HEAD folds them into one rule: `protectedWorktree && uncommitted && !live` gives SALVAGE.
- 1001, 982: `materialization.ts` (`137f3faa`, `adfe5123c`). 1001 is replaced; 982 is not (section 2).

## 6. Per-card index

Codes are PEWORK numbers.

- STILL-MISSING (1): 982
- INTENDED-DELETED (3): 963, 966, 968
- COSMETIC (5): 971, 991, 1000, 1014, 1016
- INTENDED-REPLACED, rewritten in the same commit and the rewrite stands at HEAD, all hunks read (35): 958, 961, 962, 964, 969, 970, 972, 975, 978, 981, 983, 985, 986, 987, 988, 989, 990, 992, 993, 994, 997, 999, 1001, 1002, 1003, 1006, 1007, 1008, 1009, 1010, 1011, 1013, 1015, 1018, 1019
- INTENDED-REPLACED, moved or superseded and needed a HEAD search (23): 955, 956, 957, 959, 960, 965, 967, 973, 974, 976, 977, 979, 980, 984, 995, 996, 998, 1004, 1005, 1012, 1017, 1020, 1021

Where each of the 23 now lives or why it stands:

| Card | Where the behaviour is at HEAD                                                                                                                                         |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 955  | `git-operation-state.mjs`: `adminDirs` returns `{ dirs, readError }` and callers destructure it.                                                                       |
| 956  | `ico-utils.ts`: the `MAX_EDGE` check and both error messages are still there.                                                                                          |
| 957  | `useRect.ts` and `CropToolArea.tsx`: `latestImageSizeRef` was removed by `295ec3145` (clear overlay backing stores at device resolution), which clears at device size. |
| 959  | `image-load-save-utils.ts`: the CSS walkers now take `rawNode: unknown` and the `Raw` child check is still there; a later, stricter form of the same hardening.        |
| 960  | `TextToolArea.tsx`: `angle: placing ? NEUTRAL_TEXT_ANGLE : persistedArgs.angle`. Three rotation tests pass.                                                            |
| 965  | `shape.ts`: `star` is in `FigureType` and in the polygon and star branch.                                                                                              |
| 967  | `vitest.config.ts` uses `resolveVitestMaxWorkers`, whose condition covers CI, Windows and low-memory hosts (a superset of the old one).                                |
| 973  | `history-provenance.ts`: `provenance.toolName !== undefined`.                                                                                                          |
| 974  | `DevStatusStrip.tsx`: `durablePresentation.status === 'durable'` is part of the check.                                                                                 |
| 976  | `classify.mjs`: `curatedBlocksPrune` is used in the legacy branch and in the guard.                                                                                    |
| 977  | `git-operation-state.mjs` still carries the "no administrative directory claims this worktree" message.                                                                |
| 979  | `LayersTab.tsx`: both `<summary>` elements have `text-gray-800 dark:text-white`.                                                                                       |
| 980  | `CropToolArea.tsx`: `data-rotation={angle}`. Weak: the rotated-transform branch was read in the old diff and not located by its exact text at HEAD.                    |
| 984  | `Text.tsx`: the textarea handlers are gone because in-place editing replaced them; `committedArgs` carries the committed rect. Weak, see section 7.                    |
| 995  | `db.mjs`: `doctor({ dryRun })` returns the findings before recording.                                                                                                  |
| 996  | `StoreContext.tsx`: the navigation path builds `navigationState` and the append path keeps `nextState`.                                                                |
| 998  | `durable-render-projection.ts` admits `vector` sources; the check moved out of `StoreContext.tsx`.                                                                     |
| 1004 | `classify.mjs`: `protectedWorktree && uncommitted && !live` gives SALVAGE with the role named in the reason.                                                           |
| 1005 | `selection-tool-support.ts`: `patch` is in `SELECTION_PRESERVING_TOOL_NAMES`, used by `goToTool` through `preservesSelectionOnToolSwitch`.                             |
| 1012 | `classify.mjs`: `protectedWorktree` covers primary, `main` and the base branch, and the reason names the role.                                                         |
| 1017 | `eyedropper-draw.ts`: the record is typed for `eyedropper`, `color-sampler`, `draw` and `ruler`.                                                                       |
| 1020 | `ico-utils.ts`: dimensions are checked against `MAX_EDGE`, and the encode comment is present.                                                                          |
| 1021 | `useLayer.ts`: `placeholderUntouched: false` is set on the replacement args.                                                                                           |

## 7. Weak or unverified verdicts

General: no test, build or app run except the one named above; verdicts rest on diff and HEAD source reading.

- 980: see the table. The crop rotation behaviour itself was not exercised.
- 984: only the absence of the old textarea handlers and the presence of `committedArgs` were checked; the whole in-place editing commit was not re-read.
- 957, 959: judged by the presence of a later commit that replaced the lines (`295ec3145`) or a stricter form (`unknown` nodes). The CSS security tests were not run.
- 967: the worker policy helper was read at its call site and the condition line, not run.
- 971, 1014, 1016, 1017: tool description text, compared by grep and not sentence by sentence.
- 963, 966, 968 (INTENDED-DELETED): the removing commit is named, but for 963 and 968 only the commit subject records the decision; a product owner should confirm, as the first triage says for the same families.
- 982: whether PEWORK-944's stroke work already covers the stroke-frame cap was not checked.

## 8. How to use

- Owners may close INTENDED-REPLACED and COSMETIC cards by citing this file and the card's verdict in the per-card index. For INTENDED-DELETED cards, confirm the product decision first.
- Close duplicate-chunk groups (section 5) together.
- Do not close PEWORK-982 on this basis; route it to PEWORK-944.
- Verdicts marked weak or unverified (section 7) deserve a second look before closing.
