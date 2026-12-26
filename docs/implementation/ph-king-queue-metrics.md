# King queue metrics

Run `node scripts/king-queue-metrics.mjs SNAPSHOT.json` for a JSON report. Add `--watch` to print a new report when the file changes. The command only reads the file and writes to the console. It does not connect to King or change tickets.

The snapshot contains three arrays.

- `items` contains `code`, `state` and the timestamp `stateEnteredAt` in ISO format with a timezone. A Ready for publication item can carry `stage: "verification"` and `stageEnteredAt` when verification has been independently observed. Blocked items can carry an observed `blockedStage` of `review`, `publication-ready` or `verification`.
- `events` contains `code`, `from_state`, `to_state` and `at` from work item events. Include `kind: "rejected"` only for separately recorded rejection evidence. King state events alone cannot establish rejected attempts.
- `rules` contains the current `from_state` and `to_state` pairs from King state rules.

The report counts valid transitions in the last 24 hours, explicit rejections, and mismatches against the supplied current rules separately. It alerts on those last two categories and on queue ages of at least eight hours. Missing or future timestamps remain unknown. Verification and blocked-stage attribution require explicit evidence. Set `asOf` and `eventsCompleteSince` to the snapshot time and the start of the exporter’s complete event window. Throughput uses the snapshot time when valid. Coverage is unknown without both timestamps. A mismatch against current rules does not establish a historical violation. No alert changes King state.

Supply immutable event IDs as positive decimal strings. Exact duplicates count once. Missing or conflicting IDs and unknown states appear in `anomalies`, and `partial` indicates that the counts should be read as observations rather than complete totals.

Watch mode reports on file changes. It uses the wall clock at each read, so an unchanged snapshot does not emit a new report when an age threshold passes. A malformed read sets a failing exit status until a later read succeeds.
