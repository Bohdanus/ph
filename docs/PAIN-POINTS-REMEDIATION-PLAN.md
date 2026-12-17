# Pain points and remediation plan (17 Dec 2026)

Status: proposal only, no code changed. Companion to `PUSH-GATE-SLIMMING-PLAN.md`, which covers gate cost. Another agent owns test parallelism, so everything below that touches the runner, the shards or the heavy-slot lock waits for that work to land.

Method: pain points taken from one long publishing session (six publish attempts, four gate failures, two CI runs). Research was done by 14 free-model jobs (three Kilo free routes, cost 0 on every call) on synthetic, source-free packets, then filtered against what this repo actually does. Free-model advice is a starting point, not evidence: each item carries the repo fact that supports or limits it. Decisions already taken by the owner (more shards instead of longer budgets, no loosening of the 200 ms run-phase limit, backups and throwaway rehearsal before production) are not reopened.

## Do first (cheap, no runner or shard changes)

| #   | Change                                                                                                                                                                               | Why                                                                                                       | Cost                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 1   | Gate prints every failing test file on its last lines                                                                                                                                | Each publish cycle surfaced one failure; the wrapper ends with "exit 1" and the names sit deep in the log | One reporter flag and a grep summary   |
| 2   | Lander checklist: before landing, run the touched tests plus the meta-tests (`test-write-boundaries`, `suite-budgets`, `e2e-timeout-contract`, `docs-index`, tool-description tests) | 3 of 4 gate failures were registration or census drift from other agents' landings                        | A section in AGENTS.md; later a script |
| 3   | Stop hand-maintained counts and registries (see P3)                                                                                                                                  | Same three failures                                                                                       | Per item                               |
| 4   | Rerun policy for capacity-cancelled macOS shards, written down                                                                                                                       | Cancelled shards were rerun by hand twice                                                                 | A paragraph, then one workflow step    |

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

## Suggested order

1. Items 1, 2 and 4 of "Do first" (hours, no runner changes).
2. P3 registries one at a time.
3. P4 attribution job, then P12 invariant checker.
4. After the parallelism work lands: P2 critical-set gate, P7, P5 shard sizing.
5. P8, P9, P11 as owner-reviewed designs.
