# ADR 0002: Everyday-parity bar for legacy-vs-durable comparisons

- Status: Accepted
- Date: 2026-11-30
- Baseline inspected: `main` at `16cca5587f1444af4497eeb41ce7c209c22b36a8`
- Scope: Pixel comparison budget for legacy-vs-durable parity in undo, redo, history-panel jumps, disabled-row toggles, and PNG/PSD export of those states

## Decision

Replace exact-byte equality with a measurable _everyday-parity bar_ for legacy-vs-durable comparisons after navigation and export. The bar is implemented as named constants in a shared helper built on the existing per-channel `channelDelta` in `e2e/helpers/image-comparison.ts`.

| Check                                                                      | Bar                                    |
| -------------------------------------------------------------------------- | -------------------------------------- |
| Per-channel difference (R, G, B, A) at any pixel                           | At most 2 of 255                       |
| Pixels that differ at all                                                  | At most `max(256, 0.1% of the canvas)` |
| Document size; layer count, order, ids, names, visibility, opacity, bounds | Exact                                  |
| History titles, cursor, disabled flags, text content                       | Exact                                  |

Where it applies:

- Legacy-vs-durable comparisons after undo, redo, history-panel jumps, and disabled-row toggles
- PNG/PSD export of those states

Where it does NOT apply:

- Tests against Photoshop reference behaviour
- Colour-accuracy tests
- Tests of a tool's own output

## Rationale

Every recorded legacy-vs-durable difference with a measured maximum is 1 step, spread over 42–118 channel bytes. The bar clears all of them with headroom. A visible regression — a shifted edge, a missing stroke, a wrong colour — still fails.

The bar is derived from the operator ruling 2026-11-27 (Ruling 1): "a few pixels" is acceptable, and it becomes one measurable test bar to keep agents from reading this as either "anything goes" or "still exact".

## Implementation

1. **Shared constants** in `e2e/helpers/image-comparison.ts`:
   - `EVERYDAY_PARITY_MAX_CHANNEL_DELTA = 2`
   - `EVERYDAY_PARITY_MAX_DIFF_PIXEL_RATIO = 0.001` (0.1%)
   - `EVERYDAY_PARITY_MIN_DIFF_PIXELS = 256`

2. **Shared helper** `meetsEverydayParityBar(result: CompareResult): boolean` that rejects size mismatches, checks
   `channelDelta` max per channel, and applies the combined pixel allowance
   `diffPixels <= 256 || diffRatio <= 0.001`. Do not use `CompareResult.matches` as the parity decision:
   `compareScreenshots` applies its separate generic pixel budget.

3. **Record in gate exceptions** in `docs/TESTING.md` (Gates) and `AGENTS.md`, which today say "never weaken gates". Without that note, agents will treat the change as forbidden and revert it.

4. **Report measured delta** on every pass, so creep toward the limit is visible in CI logs.

5. **Re-run the macOS `blank-affine` case** against the bar. It passes if its maximum delta is 2 or less; otherwise it stays a real failure.

6. **Runtime behaviour doesn't change**: any conversion or replay failure still falls back to legacy for the whole document.

## Consequences

- Exact assertions stay unchanged for non-durable comparisons (Photoshop reference, colour accuracy, tool output).
- The macOS `blank-affine` failure in `e2e/OPEN_PROBLEMS.md` is re-evaluated against the bar.
- CI logs will show measured per-channel deltas for every legacy-vs-durable comparison, enabling drift detection.
- No tolerance parameter is added to `compareScreenshots`; the bar is a separate decision layer applied by callers.

## Reconsider this decision when

- A visible regression passes the bar but should have been caught.
- The measured deltas consistently approach the bar limits.
- A stricter operator ruling is issued.
