# King queue metrics

Run `node scripts/king-queue-metrics.mjs SNAPSHOT.json` for a JSON report. Add `--watch` to print a new report when the file changes. The command only reads the file and writes to the console. It does not connect to King or change tickets.

The snapshot contains three arrays.

- `items` contains `code`, `state` and the timestamp `stateEnteredAt` in ISO format with a timezone. A Ready for publication item can carry `stage: "verification"` and `stageEnteredAt` when verification has been independently observed. Blocked items can carry an observed `blockedStage` of `review`, `publication-ready` or `verification`.
- `events` contains `code`, `from_state`, `to_state` and `at` from work item events. Include `kind: "rejected"` only for separately recorded rejection evidence. King state events alone cannot establish rejected attempts.
- `rules` contains the current `from_state` and `to_state` pairs from King state rules.

The report counts valid transitions in the last 24 hours, explicit rejections, and recorded transitions outside the supplied rules separately. It alerts on those last two categories and on queue ages of at least eight hours. Missing or future timestamps remain unknown. Verification and blocked-stage attribution require explicit evidence. Snapshot completeness and freshness remain the exporter’s responsibility. No alert changes King state.
