# Nightly hardening runner (PEWORK-288, VERIFY-NH1)

A bounded, manual-first runner that re-runs the accepted-state sentinels and one rotating theme against one pinned
canonical SHA, and leaves a receipt. It verifies; it never repairs.

## What a night is

| Order | Item                                      | Source                                    |
| ----- | ----------------------------------------- | ----------------------------------------- |
| 1     | A1 accepted History state (overlap, H-I1) | `architecture-history-overlap.test.tsx`   |
| 2     | A2 autosave accepted revision (H04)       | `architecture-autosave-revision.test.tsx` |
| 3     | every open P0, then P1 finding supplied   | `--findings file.json` (caller's list)    |
| 4     | exactly one rotating theme                | `THEMES` in `plan.mjs`, by receipts       |

The budget is 60 minutes by default (`--budget`). What does not fit is listed as **debt** in the receipt, never
dropped silently. Both sentinels must fit or planning fails.

## Commands

```bash
node scripts/nightly-hardening.mjs plan --sha <40-hex> [--findings file.json] [--budget 60]
node scripts/nightly-hardening.mjs run --manual --sha <40-hex> [--findings file.json] [--timeout-min 30]
node scripts/nightly-hardening.mjs status [--findings file.json]
```

`plan` (the default) changes nothing. `run` needs `--manual`, refuses unless `HEAD` is exactly `--sha` with a clean
tree, and executes each item through `scripts/ph-heavy.mjs` (one exclusive heavy slot per machine). Receipts are
written to `.kilo/nightly/<sha>/receipt-<time>.json` (git-ignored, retained per SHA). Exit codes: 0 complete and
green or duplicate, 1 a failed/timed-out item or an unavailable/cancelled night, 2 usage, 3 not the pinned checkout.

A findings file is `[{ "id": "...", "severity": "P0"|"P1", "title": "...", "command": ["npx","vitest","run","<file>"],
"estimateMinutes": 5 }]`. The runner reads no database: whoever starts it supplies the list.

## Rules the code enforces

- **Same target is a duplicate**: same SHA, same Warsaw night, same sentinels and findings plans nothing. A new
  SHA, a new night or a new finding is a new target. The next night rotates to the next theme; an unavailable or
  cancelled night does not consume the theme.
- **A stale finding persists**: a finding closes only when a later run of its own check PASSes. FAIL, TIMEOUT,
  CANCELLED, NOT-RUN and "that run did not include it" all leave it open (`openFindingsAfter`).
- **No overlap**: an exclusive lock file under the receipt root carrying a random owner token. An empty lock counts as held for ten seconds (its holder is still writing). A lock is stale only when it is older than three hours **and** its process is gone; a live holder is never displaced. `release()` removes the file only while it still carries this run's token. One window remains between the final re-read of a stale lock and its removal; acceptable for a manual runner.
- **Unavailable host**: nothing runs, the receipt says `unavailable` with the reason, and every item is debt.
- **Cancellation** (SIGINT/SIGTERM): the running item is CANCELLED, the rest NOT-RUN and listed as debt.
- **No push, no repair, no source change**: only `npx vitest run <files>` and `npx tsc -b` (plus a reporter flag)
  are executable; `git`, `gh`, `npm`, `sed`, `python`, update/fix flags and anything else are refused at planning
  and again at execution. Receipts record `pushed: false`, `mutatedSource: false`.

## Limitations

- The theme list and sentinels are test commands, not a real-browser path. The card's "one independently observed
  real editor path" is not produced by this runner; a nightly receipt is test evidence, not that verdict.
- The receipt format (`ph-nightly-receipt/1`) is this runner's own: no PV1 receipt format existed in the repository
  to consume. Align it when one lands.
- There is no timer in this change. Scheduling once per Warsaw night belongs to the existing scheduler owner and
  needs a verified no-contention check against CI; until then the manual procedure above is the activation.
