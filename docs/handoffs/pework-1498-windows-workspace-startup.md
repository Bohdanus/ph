# PEWORK-1498 Windows shape workspace startup

The first attempt of the Dash test in [CI #679, attempt 1, Windows shard 7][job679]
failed in the shared `beforeEach`. Navigation had returned when the five-second
`workspace-canvas` visibility assertion expired. The test had yet to select a tool
or draw. The same test passed on its first retry.

## Evidence from the Windows jobs

| Run            | Source commit                              | Windows shard 7                                                                                               |
| -------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| [#678][job678] | `2535c54250665104a5a0b26322121643d32c5872` | 154 passed, one skipped. Verified 8 GiB limit, peak 2,314,134,504 bytes.                                      |
| [#679][job679] | `ae5bb912f80e015b7110ac03a632e2890d1e2de2` | 153 passed, one flaky, one skipped. Verified 8 GiB limit, peak 2,323,234,816 bytes, zero limit notifications. |
| [#680][job680] | `89a78e39cc462947b0bf158291f234bd7f0873fd` | 154 passed, one skipped. Verified 8 GiB limit, peak 2,300,411,904 bytes, zero limit notifications.            |

The [original #679 report archive][report679] contains the failure screenshot,
accessibility snapshot, and console summary. It shows the application header,
`Loading your workspace…` inside `main`, and a 1×1 surface in the footer's render
status. The failed attempt recorded zero console errors, page errors, warnings,
and request failures. Its report contains no browser trace. The attached trace
belongs to the passing retry. In that trace, the accessibility snapshot before
the visibility assertion also shows the loading status, then the canvas becomes
visible and the test draws the lines.

The #679 source commit changes the session ID resolver and its documents and
tests. That commit contains no editor startup or shape changes. These runs show a
startup visibility failure. The specific pending operation remains unresolved.

## What the loading state identifies

- [`extended-test.ts`][fixture] seeds the development workspace session marker
  for the standard e2e entry before navigation.
- [`E2EDefaultDocument`][app] waits for the autosave check to finish before it
  creates the clean 800×600 document. Its condition also checks `hasImage`.
- [`Main`][main] renders `Loading your workspace…` when `hasImage` is false and
  `isCheckingAutosave` is true. The gesture root uses `display: none` while
  `hasImage` is false. The failure snapshot therefore captured an application
  still checking for autosave, before a document was visible.
- [`AutoSaveContext`][provider] clears the visible check on either resolution
  or rejection of `loadAutosave()`. A rejection keeps the separate recovery
  write hold in place. [`loadAutosave()`][storage] awaits the shared IndexedDB
  open and then the record read and readonly transaction. A pending open, pending read, or delayed
  JavaScript delivery could each account for the snapshot.

## Reproduction on a Windows runner

Capture the first failure if this recurs. Keep the existing timeout and the Dash
pixel assertions. On a focused, memory-capped Windows run, retain the first-attempt
trace and record the autosave open, record read and transaction completion times,
plus the first document ID, visible canvas, and backing dimensions. Record
whether the development workspace marker was present before navigation completed.

A controlled startup fixture can hold the autosave read before releasing it. Check
that the loading status and hidden canvas persist during the hold, then that the
expected 800×600 document and its DPR-scaled backing become ready before shape
selection. Keep a second control in which the canvas stays hidden after the read
completes. The readiness check should fail that control. If a normal Windows
startup reproduces a stalled storage operation, investigate at that boundary and
preserve the existing recovery write hold.

First-attempt storage timing and a controlled reproduction on Windows remain outstanding.

[fixture]: ../../e2e/fixtures/extended-test.ts
[app]: ../../src/App.tsx
[main]: ../../src/components/Main/Main.tsx
[provider]: ../../src/contexts/AutoSaveContext.tsx
[storage]: ../../src/contexts/autosave-storage.ts
[job678]: https://github.com/Bohdanus/ph/actions/runs/51844008708/job/160281178318
[job679]: https://github.com/Bohdanus/ph/actions/runs/51848494032/job/160295638150
[report679]: https://github.com/Bohdanus/ph/actions/runs/51848494032/artifacts/17873850228
[job680]: https://github.com/Bohdanus/ph/actions/runs/51853794245/job/160312604877
