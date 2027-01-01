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
node scripts/nightly-hardening.mjs run --manual --sha <40-hex> [--findings file.json] [--timeout-min 30]   # 1 to 240
node scripts/nightly-hardening.mjs status [--findings file.json]
```

`plan` (the default) changes nothing. `run` needs `--manual`, refuses unless `HEAD` is exactly `--sha` with a clean
tree, and executes each item through `scripts/ph-heavy.mjs` (one exclusive heavy slot per machine). Receipts are
written to `.kilo/nightly/<sha>/receipt-<time>.json` (git-ignored, retained per SHA). Exit codes: 0 complete and
green or duplicate, 1 a failed/timed-out item or an unavailable/cancelled night, 2 usage (a bad argument, or a `--findings` file that is missing, not JSON or not an array), 3 not the pinned checkout.

A findings file is `[{ "id": "...", "severity": "P0"|"P1", "title": "...", "command": ["npx","vitest","run","<file>"],
"estimateMinutes": 5 }]`. The runner reads no database: whoever starts it supplies the list.

## Rules the code enforces

- **Same target is a duplicate**: same SHA, same Warsaw night, same sentinels and findings plans nothing. A new
  SHA, a new night or a new finding is a new target. The next night rotates to the next theme; a night that did not
  run its theme (unavailable, cancelled, or the theme left as debt because the budget was full) does not consume it,
  so the same theme is planned again.
- **A stale finding persists**: a finding closes only when a later run of its own check PASSes. FAIL, TIMEOUT,
  CANCELLED, NOT-RUN and "that run did not include it" all leave it open (`openFindingsAfter`).
- **No overlap**: an exclusive lock file under the receipt root carrying a random owner token. An empty lock counts as held for ten seconds (its holder is still writing). A lock is stale only when it is older than three hours **and** its process is gone; a live holder is never displaced. `release()` removes the file only while it still carries this run's token.
- **Breaking a stale lock is serialized** by a second exclusive-create file, `run.lock.break`. The breaker re-reads the lock while holding it and removes the lock only if it is still byte-for-byte what was judged stale, so a run that was paused between judging and breaking finds its successor's lock and backs off instead of deleting it (twelve contenders on one stale lock produce exactly one winner; before this, 8 racing processes gave 1 to 3 winners per trial). If the break file is held, or a crashed run left it behind, the night is refused (`unavailable`, with the reason) and the leftover is **never** broken automatically: remove `run.lock.break` by hand after checking that no run is starting.
- **Bounded time**: `--timeout-min` must be plain decimal digits from 1 to 240 (`abc`, `0`, `-5`, `Infinity`, `1e3` and `100000` are refused with exit 2 before anything runs). One monotonic run deadline (the plan budget, 60 minutes by default) spans the whole night: each item gets at most the time that is left, and once it is spent every remaining item is NOT-RUN with the reason `run deadline exhausted` and is debt.
- **A timeout is not an exit.** On timeout or cancellation the wrapper is stopped (SIGTERM, then SIGKILL) and the night continues only after three things were observed: the wrapper has exited, the guarded command's registered process group has no live member, and the wrapper's heavy-slot holder record is gone (protection released). That is `drained: true`. If any of it cannot be observed (the wrapper will not die, a group is still alive, the record remains, the slot state is unreadable, or the platform has no process groups, as on Windows) the item is TIMEOUT with `drained: false`, no further heavy task starts, the rest is NOT-RUN debt, and the runner writes `quarantine.json` under the receipt root. Every later run is refused until an operator looks at the machine and removes that file (`status` prints `quarantined`). A runner that reports a timeout without saying it drained is treated the same way.
- **Protection is mandatory**: the wrapper is always started with `PH_HEAVY_REQUIRE_PROTECTION=1`, whatever the caller's environment says. If the heavy slot cannot be held the wrapper exits 75 with `DEFERRED` and starts nothing; that item is NOT-RUN (not a pass, not a failure of the command), the night stops, and the receipt is `unavailable` so the same target is planned again.
- **Unavailable host**: `executePlan` takes an optional `hostAvailable` check; when it says no, nothing runs, the receipt says `unavailable` with the reason, and every item is debt. The command line supplies no such check, so there the `unavailable` nights are the other refusals above: the run lock is held, a quarantine marker is present, or the heavy-slot wrapper defers. A busy heavy slot is one of those: with protection required the wrapper waits a bounded time, then exits 75 (deferred) instead of running out the item's timer. A refused night lists every planned item as debt.
- **Cancellation** (SIGINT/SIGTERM): the running item is CANCELLED, the rest NOT-RUN and listed as debt.
- **Caller loss** on POSIX: the heavy wrapper watches a dedicated pipe from the nightly caller. If the caller exits
  abruptly, the wrapper stops its identity-verified group and releases its slot. A queued keeper also abandons its
  wait when its caller pipe closes. Group identities are checked again before escalation. An unprovable group is
  left for the existing stale-holder recovery procedure. If the direct command exits with live in-group descendants,
  the wrapper drains them and reports failure. Windows does not provide this process-group protection.
- **No push, no repair, no source change**: only `npx vitest run <files>` and `npx tsc -b` (plus a reporter flag)
  are executable; `git`, `gh`, `npm`, `sed`, `python`, update/fix flags and anything else are refused at planning
  and again at execution. Receipts record `pushed: false`, `mutatedSource: false`.

## Limitations

- The theme list and sentinels are test commands, not a real-browser path. The card's "one independently observed
  real editor path" is not produced by this runner; a nightly receipt is test evidence, not that verdict.
- The receipt format (`ph-nightly-receipt/1`) is this runner's own: no PV1 receipt format existed in the repository
  to consume. Align it when one lands.
- Drain is judged by process group: a descendant that deliberately leaves the guarded command's group (its own session) is not observed. The runner also needs `scripts/ph-heavy.mjs`'s own process-group registration; where that is unavailable the night is deferred, not run unprotected.
- Receipts are not pruned (an unavailable one stays and every run reads them all); fine for a manual runner, to be revisited with scheduling.
- There is no timer in this change. Scheduling once per Warsaw night belongs to the existing scheduler owner and
  needs a verified no-contention check against CI; until then the manual procedure above is the activation.
