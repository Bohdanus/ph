# Pain points and remediation plan (17 Dec 2026)

Status: proposal only, no code changed. Companion to `PUSH-GATE-SLIMMING-PLAN.md`, which covers gate cost. Another agent owns test parallelism, so everything below that touches the runner, the shards or the heavy-slot lock waits for that work to land.

Method: pain points taken from one long publishing session (six publish attempts, four gate failures, two CI runs). Research was done by 14 free-model jobs (three Kilo free routes, cost 0 on every call) on synthetic, source-free packets, then filtered against what this repo actually does. Free-model advice is a starting point, not evidence: each item carries the repo fact that supports or limits it. Decisions already taken by the owner (more shards instead of longer budgets, no loosening of the 200 ms run-phase limit, backups and throwaway rehearsal before production) are not reopened.

## Existing board cards this plan builds on (do not duplicate)

| Card       | What it already covers                                                                                          | How this plan relates                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| PEWORK-947 | Gate uses a bounded parallel worker share (up to 65 percent of the machine) instead of 2 workers on small hosts | Owns "make the same gate faster". This plan only changes WHAT runs and the ORDER, never the worker policy |
| PEWORK-949 | First-come-first-served heavy-slot queue, narrow runs not waiting behind a gate                                 | Owns P7. Observed again on 17 Dec: a publish waited behind another agent's gate for its whole length      |
| PEWORK-945 | Preflight for a full temp disk before the gate                                                                  | Same family as P1: refuse before the expensive step                                                       |
| PEWORK-410 | One local gate for mandatory origin and mirror delivery                                                         | The publish pipeline this plan assumes                                                                    |

## Done on 17 Dec (landed, small, no runner changes)

| Change                                                                                                                                                                            | Effect                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Tool-description citations are file paths, never lines                                                                                                                            | Removed the failure class that broke publish 1                                                                                |
| `quiet-command` lists the failing test files as the last lines of a failed run, collected over the whole stream, so a failure in the dropped middle of long output is still named | The publish log ends with the file list, not only "exit 1"                                                                    |
| `npm run test:meta` (9 files, about 7 seconds): registration, census, docs-index, tool-description and citation guards                                                            | A lander can check drift before landing. On first use it found an unindexed handoff doc already on main                       |
| The gate runs `test:meta` as its FIRST command                                                                                                                                    | A drift failure now costs seconds, not a 20-minute cycle. Nothing was removed: the same tests still run inside the full suite |

## Do next (cheap)

| #   | Change                                                                                                                                                          | Why                                                                             | Cost                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------- |
| 1   | AGENTS.md lander checklist: run `npm run test:meta` and `npx vitest related <changed files> --run` before landing                                               | 3 of 4 gate failures were drift from other agents' landings                     | A short section                     |
| 2   | Promote the publish-candidate recipe to a script (fetch, merge origin/main into local main in the clean push-runner tree, run `test:meta` there, print the SHA) | It was done by hand six times; the merge and the check are the error-prone part | One small script and test           |
| 3   | Rerun policy for capacity-cancelled macOS shards, written down                                                                                                  | Reran by hand twice                                                             | A paragraph, then one workflow step |

## Pain points

### P1. Publishing aggregates everyone's breakage and costs about 11 minutes a cycle

Evidence: publishes 1 to 4 failed on four different causes, three of them in other agents' landings.

Options from research, filtered:

- Pre-land check that runs the changed-area tests and the meta-tests (consensus of several answers). Adopt, as a script run by the lander. Repo fit: landing already checks a tree hash, so it can host the check.
- A hosted GitHub merge queue or an auto-revert bot: rejected for now. It spends hosted minutes and changes ownership rules.
- A trunk verifier on the ARM box that runs the full unit suite after each landing and reports every failure at once: good as a canary, never blocking. The box has 2 cores and 1.9 GB, so it needs sharding or a larger instance first.

Owner decision needed: whether landing should refuse when the pre-land check was not run.

### P2. Gate cost

See `PUSH-GATE-SLIMMING-PLAN.md`: 59 percent of unit time is process-tooling tests; critical set locally, the rest in CI, with change-selected tooling tests. Research agreed on the split, on vitest `--changed` or `--related` as the selector, on a path map for tests whose wiring is dynamic, and on a guard that no test can be skipped everywhere (a generated manifest, plus "deferred N tests to CI" printed locally).

### P3. Documentation and registry coupling

Evidence: line citations in tool descriptions (fixed 17 Dec, citations are now file paths), census counts in two tests, a new test file needing entries in two meta-tests, `tooltips.ts` and `docs/TOOLS.md` generated from the same data.

Principles agreed by the research and consistent with the owner's request to drop rigid links:

1. Derive from the source, do not duplicate it. A count that can be computed from a directory listing or a type is computed.
2. Generate and diff: generated docs stay generated, and the test is "regeneration changes nothing".
3. Assert invariants, not enumerations: "every action has a class" instead of "34 actions, 27 session".
4. Registries (`suite-budgets`, `test-write-boundaries`): derive the default from a scan, keep only the exceptions in the checked-in list, so a new file gets a sensible default instead of a failing build.
5. Citations: path or symbol only; never a line number. Prose line numbers in `*.notes.md` have no test reading them and can be cleaned opportunistically.

Next steps (separate small changes, one per registry): census counts first, then the two meta-test registries. Each needs the owner of the test files named, so do not batch them.

### P4. Failure visibility and attribution

Evidence: the unit blob reporter hides test names, so a red shard needed an artifact download and a merge; the skip baseline listed bare titles while CI reports full paths (34 findings); each red run needed manual attribution.

Plan:

1. Emit a JUnit or JSON report next to the blob on every shard, uploaded with `if: always()`.
2. One attribution job after all shards: diff failing test ids against the last green run on the same shard and classify each as new, pre-existing, fixed, or infrastructure (cancelled, runner lost, missing artifact). Keep the classification reason in the output so real bugs are not hidden as infrastructure.
3. Post it as a step summary and check-run annotation, truncated to the first 10 with a link to the artifact (GitHub caps annotations).
4. Make the skip baseline compare normalised full title paths, and add a one-time check that every entry matches a CI-reported test.

Limits: needs access to run artifacts (90-day retention), and reads only public CI data.

### P5. Hosted CI capacity and receipts

Evidence: macOS shard 1 was cancelled twice for "not acquired by Runner"; pushes cancel automatic runs, so receipts use pinned dispatch.

- Rerun only capacity cancellations, at most twice, never failures. Reason: retrying real failures hides flakiness.
- Concurrency group per dispatched request id, so a second dispatch does not cancel the first.
- Smaller shards on macOS reduce the cost of a lost shard (consistent with the owner's "more shards, not longer budgets").
- Dropping or reducing Windows or macOS shards was suggested. Not recommended without measurement: this repo has platform-specific scripts and tests. First measure which failures only each OS has caught over the last 20 runs.

### P6. Local e2e is not provable

Evidence: local Playwright Chrome always crashes; the ARM box has no pinned Chrome for Testing build.

- Preferred: a pinned Linux container image for the e2e run, used by CI and by a remote box, so browser versions cannot drift.
- Add a per-publish smoke e2e subset (target under 5 minutes) on the remote Linux box or hosted CI; full e2e stays the pinned dispatch.
- Impact selection for e2e is a later step: it needs spec-to-feature tags and a rule for shared components, and risks silent gaps.

### P7. One machine, heavy resources

The owner's rule stands: one pipeline per machine, one full suite at a time. Research suggested tiered slots (light vs heavy), a fair FIFO queue, per-process memory budgets and offloading to the remote box. Only offloading and a light/heavy split are worth considering, and both touch the lock and worker policy that the parallelism work is changing. Park until that lands; then re-measure.

### P8. Board mechanics

Evidence: claiming bumps the attempt counter permanently, so claim-then-release (PEWORK-179) leaves a trace; leases expire while work continues; PEWORK-296 duplicated work after expiry.

Research converged with what PEWORK-77 already explores: an atomic conditional claim, the attempt number as a fencing token on every write, heartbeat renewal that reports a lost lease, explicit release, no automatic state transitions, and a handoff note the next claimer must read. Constraints from the owner's decisions: no automatic transitions, no schema or permission change without the rehearsal and backup path. Concrete small item: a read-only "can I take this" check that returns eligibility without incrementing attempts, so an agent can inspect a card before claiming it.

### P9. Production database changes

The research runbook matches the existing rule set (verified backup, restore test, throwaway rehearsal, restricted roles, `lock_timeout`, rollback plan). Five traps where the local clone gives false confidence, all observed here: local superuser versus the restricted production role, missing extensions (`pg_cron`, `vault`), synthetic or small data, search path and function ownership, and concurrency or lock behaviour. Add `lock_timeout` and `statement_timeout` to every migration file, and a "role parity" check to the rehearsal report. No production step is part of this plan.

### P10. Worktree sprawl

Evidence: 441 worktrees, 37 detached, 25 dirty, plus two zombie worktrees that held `main`.

Policy to adopt:

1. Trunk lives in exactly one worktree; the publish script fails fast if any other worktree holds it.
2. Every worktree gets an owner marker file at creation.
3. Idle time (latest of marker, HEAD commit, dirty-file mtime), not age, drives garbage collection; two phases (mark stale, then delete after a grace period).
4. Hard refusal to delete anything dirty, ahead of every remote, or whose detached HEAD is not reachable from a ref; pin a salvage ref first.
5. A cap on live worktrees, with a force-with-salvage escape.

The merge-release tool already reports skipped worktrees by reason, so item 4 builds on it.

### P11. "Main moved" landing retries

Landing already works from a tree hash and retries up to four times. The research favoured the tree-hash approach as the cheapest. Remaining improvement: when main moved but the merge is clean and the touched paths do not overlap the already-reviewed tree, accept without another full review. This is a landing-policy change for the owner of the landing script, not a quick fix.

### P12. Split-brain between local main, origin and mirror

Add one invariant checker that runs before and after publish: local main, origin main and mirror main must be an ancestor chain, no other worktree holds main, and remote heads equal the published SHA. Today these are checked by hand ("verify remote heads before claiming").

## Items the research suggested that this plan rejects or defers

- Auto-revert of red commits: removes other agents' work without their review.
- Hosted merge queue: cost and an ownership change.
- Dropping platform shards: needs measurement first (P5).
- Replacing real git in tooling tests with an in-process library: changes what the tests prove. Prefer copy-on-write template repositories (`cp -c`), fake clocks and shorter waits, with a small real-time subset kept.
- Rewriting vitest pools, workers or the heavy-slot lock: belongs to the parallelism work.

## Lessons from babysitting the publishes (17 Dec)

1. Test the candidate before gating it. The first thing to run on a publish candidate is the seconds-long meta set; the 20-minute gate should only ever be the first time something slow-and-real fails. A candidate that failed `test:meta` (an unindexed doc from another agent) would have burned a full gate.
2. A publish candidate goes stale in minutes. Another agent published while this one was queued, so the candidate lacked origin/main and had to be rebuilt. Build the candidate immediately before publishing, and re-check `origin/main` is an ancestor.
3. Stopping a background task does not stop what it started. Stopping a publish wrapper can leave the gate and its test workers running, and they keep the heavy slot. Before killing, identify processes by working directory; never kill another agent's gate (several look identical in `pgrep`).
4. The heavy slot is the real queue. Any agent's `gate:commit`, bench or gate holds it, so a publish can wait behind others for a long time with no output. Print queue position and the holder (PEWORK-949) and keep fast checks off the slot (which is why `test:meta` runs plain vitest).
5. Shell traps cost cycles: zsh does not word-split an unquoted variable (use an array), `process.exit` in a test child cut piped output so a truncation test passed for the wrong reason, and a loop that ends in a pipe to `cut` reports success for a failed landing (check the success line, not the exit status).
6. Verify delivery by remote heads, not by exit code: fetch origin and mirror and compare both to the published SHA.
7. Free-model research is cheap but concurrent jobs share a local quarantine lock file: run them serially or two at a time, and check the cost field of every result.

## Publication handoff for a pinned snapshot

Record the candidate SHA, pinned local and remote tips, expected ancestry, active publisher, queued commits and next checkpoint. Read live push endpoints again after the publisher finishes. Only the active publisher can disposition its gate. See the [publication guard](PUBLICATION-GUARD.md) for supported commands and outcomes.

| Situation                                   | Evidence and action                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Valid snapshot, local main advanced         | In the PEMSG-3404/3410 example, candidate `d925a0b5e597dc785b8e31ecfa069dc9ca2838e8` was based on remote `619a7336cbcd16943ebeadc3c07e103578355a58`; local `4f47fb6b06fa7b2586bd6c3b45e7e30a1eda2755` did not contain that snapshot. Let its valid gate finish. Queue the later local landing and reconcile the histories before pinning the next candidate. Local advancement alone is no reason to stop the gate. |
| A remote moved outside the expected lineage | Hypothetical: origin or mirror now points to a commit outside the pinned candidate's fast-forward lineage. Record the new tip and ask the publisher to reconcile the unique commits before another gate. Preserve both histories.                                                                                                                                                                                   |
| Both remotes contain the intended landing   | Hypothetical: fresh push-endpoint reads and ancestry confirm both contain the landing. Record delivery and start no gate for it. Any later local work remains separately queued.                                                                                                                                                                                                                                    |

After a partial result, record each remote receipt and the next checkpoint. Do not start a parallel gate, force-push or reset. A partial delivery does not establish synchronization.

## Suggested order

1. "Do next" items 1 to 3 (hours, no runner changes).
2. P3 registries one at a time.
3. P4 attribution job, then P12 invariant checker.
4. After the parallelism work lands: P2 critical-set gate, P7, P5 shard sizing.
5. P8, P9, P11 as owner-reviewed designs.
