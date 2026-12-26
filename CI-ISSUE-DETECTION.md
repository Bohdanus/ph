# CI Issue Detection Machinery

This document describes the current post-failure observer. It captures exact-run evidence and
preserves a failure receipt when analysis cannot complete. It does not change application code,
choose a fix, or attribute a commit without a verified reproduction.

## Current workflow

`.github/workflows/ci-failure-analysis.yml` observes completed `CI` runs that conclude `failure`,
`cancelled`, or `timed_out` only when the event is a same-repository `push` to `main`. A job-level
gate rejects pull requests, dispatches, foreign or missing head repositories, and other branches
before checkout, cache setup, or dependency install.

1. The source `CI` run has a small, non-blocking job that records the push event's `before` and
   `after` SHAs, repository, ref, run ID, and attempt in a 30-day artifact. The observer downloads
   only the artifact for that source run and attempt. It accepts the boundary only when the receipt
   matches the Actions API run's repository, push event, `main` branch, attempt, and head SHA.
   Missing or mismatched receipts leave the push range `unknown`.
2. The workflow checks out trusted default-branch code, with full Git history, and never checks out
   the failed revision. The analyzer requests the exact workflow attempt, verifies its head SHA
   against the event, and lists jobs and logs for that same attempt.
3. After the checkout attempt, a short shell bootstrap writes a bounded receipt without depending on
   repository code. It records `checkout` when checkout failed and `unknown` when the stage is not
   known. Since this runs after checkout, checkout cleanup cannot remove the fallback files.
4. API responses are capped at 2 MiB. A deterministic output-buffer overflow is not retried;
   transient network, timeout, HTTP 5xx, and rate-limit failures receive up to three attempts.
   Logs are capped at 8 MiB each for at most 20 failed or timed-out jobs and eight started cancelled
   jobs. Cancelled jobs with failed or timed-out steps are collected first. Unstarted or over-cap
   cancelled jobs are explicitly marked `not-collected`. Each job has a redacted excerpt of at most
   4,000 characters. Matching Playwright artifacts are scoped by run ID and attempt.
5. After checkout succeeds, an `always()` step verifies the JSON and Markdown pair against the event run,
   attempt, and SHA. It replaces missing, oversized, malformed, or mismatched output with an
   atomically written and read-back-verified receipt naming the failed or unknown stage.
6. The workflow uploads the exact hidden report paths under an attempt-specific artifact name and
   includes the Markdown report in the job summary. If checkout failed, it uploads the shell-created
   receipt instead.

## Independent evidence reconciliation

The same workflow schedules read-only reconciliation at minutes 7 and 37 and supports a manual run on
`main`. It inspects the last 28 days of same-repository push runs to `main`, including failed,
cancelled, and timed-out attempts hidden by a later rerun. It uses the first-parent commit that
introduced the versioned push-boundary marker as the rollout boundary; older runs are reported as
pre-rollout and are not treated as missing evidence.

After a 60-minute delivery grace period, it checks that each eligible attempt has a non-expired,
non-empty source-boundary artifact with the exact source run, attempt-specific name, `main` branch,
and head SHA. It also requires a completed or active run of the trusted analysis workflow whose run
title, workflow ID, event, repository, branch, and source SHA identify that source attempt, plus its
exact non-expired report artifact. Matching queued or running observers are deferred for up to three
hours. The check is read-only and never checks out source commits, creates issues, reruns workflows,
or writes coordination records.

The scan caps source and observer histories at 1,000 runs, prior-attempt lookups at 100, and failed
attempts per invocation at 20. When more failures are eligible, it rotates an oldest-first batch on
each half-hour slot so later attempts are not permanently starved. Hitting a cap, an API error, a
missing or expired artifact, a missing observer, or an observer that stalls produces a visible
failing workflow run and a bounded JSON and Markdown artifact. The next scheduled pass retries
unresolved recent evidence; caps are reported as incomplete rather than green.

The source boundary artifact is best-effort and does not gate the product CI result. If it is
missing, oversized, malformed, outside the runner temporary directory, from another attempt, or
does not match the exact same-repository main push and head SHA, the report records the range as
`unknown` and emits no push commit list. With a matching receipt, the analyzer records only bounded
commit IDs and parents from the trusted checkout. It still does not bisect or attribute a root cause
without a failure-specific reproduction whose good and bad endpoints verify the same literal
failure signature. Git parent order is never used as a substitute for the event's `before` SHA.

## Commands

```bash
# Analyze a specific run and attempt.
npm run ci:detect -- analyze \
  --run-id 123456789 \
  --attempt 2 \
  --head-sha <full-head-sha> \
  --repo Bohdanus/ph

# Inspect a saved run report.
npm run ci:detect -- report 123456789

# Manually analyze a range only after confirming its before boundary.
npm run ci:detect -- analyze-push \
  --sha <full-head-sha> \
  --before <verified-before-sha> \
  --repo Bohdanus/ph \
  --test-script "<failure-specific reproduction command>" \
  --expected-failure "<literal failure text>"
```

The manual `--before` value must be independently verified as the source push boundary. The
analyzer validates that it is an ancestor and that the supplied commit list matches the local
range. Before bisecting, it runs the selected command at both endpoints: the bad endpoint must
fail with the literal expected text, and the good endpoint must pass without that text. It then
runs the failure-signature predicate in a disposable clone. Unrelated failures, skipped tests,
infrastructure aborts, and an unverified endpoint produce no first-bad attribution. A successful
result applies only to that command and range; it does not prove a general root cause.

## Live run triage

```bash
node scripts/ci-brief.mjs <run-id> [--attempt N] [--base <previous-main-run-id>] [--base-attempt N]
```

`ci-brief` reads completed red jobs through the job-scoped Actions logs endpoint, so it can report
failure names while other jobs in the workflow are still running. It downloads at most 20 job logs,
capped at 8 MiB each, and returns a partial or missing-log warning when it cannot read every red
job. It never treats an unfinished workflow or incomplete log comparison as acceptable.

With `--base` it compares causes as well as names. NEW, COMMON and ABSENT count test names; the
`causes:` line counts mechanisms: error class, message, source line, call path, exit code and platform. A red run is
acceptable only when every cause is SAME. CHANGED, NEW and INCOMPARABLE (the base has the failure
only on another platform or browser) are refused. UNKNOWN is refused too: the log names no cause, or
states it only partly, so read that job by hand. The E2E skip-baseline job is compared by its whole
set of findings, and is UNKNOWN if its output is incomplete or not recognized. ABSENT means that the test did not fail here; it may
have been skipped, so it is not proof of a fix.

Each run is read at one attempt: the selected one, or the latest when the command starts. The brief
names that attempt and says how many jobs a partial rerun carried over from an earlier attempt.

## Standalone tools

For a local manual bisect, use `npm run ci:bisect -- --help` for the `start`, `continue`, `run`,
`reset`, `status`, `log`, and `replay` commands. It requires verified good and bad endpoints, and
stores state in `.ci-bisect-state/` inside the checkout being bisected. Run it from an isolated
task worktree, not the protected `main` checkout. The help documents the `run` exit-code contract.
The detection workflow does not call this interactive helper.

`start` follows the first-parent line by default, so the answer is a commit that landed on the branch and was
tested, never a side-branch commit (`--no-first-parent` bisects every commit). It refuses to start over uncommitted
changes to tracked files. For a flaky e2e failure add `--verify-endpoints --repeat 3` and use the single failing spec
as the test script, not the full suite: the good endpoint must pass every run, the bad one must fail on a majority,
and a commit whose repeats disagree is skipped as flaky instead of guessed. Each repeat multiplies the cost of every
step (at most 9).

`npm run ci:prompts -- list` lists the available triage templates. Use `get` or `save` with
`--var key=value`; `--allow-partial` leaves unspecified placeholders in the prompt. Supply only
bounded, redacted failure evidence. Treat model output as a proposal and validate each claim
against the captured job evidence and repository state.

## Requirements and limits

- `gh` must be available and authenticated with Actions read access. The workflow uses its
  read-only `GITHUB_TOKEN`.
- The analysis checkout uses full history. A run head must be reachable from that trusted
  checkout before local commit metadata can be reported.
- Historical dependencies, browser versions, environment variables, and generated assets are not
  recreated for each commit during a manual bisect. Do not treat a result as attributable if that
  setup changed or the selected reproduction is not stable.
- Artifacts are retained for 30 days. Long-term grouping, repair ownership, code changes, and
  post-fix verification remain manual; see
  [`CI-ISSUE-DETECTION-PROBLEMS.md`](CI-ISSUE-DETECTION-PROBLEMS.md).
- The independent reconciliation has bounded history and retry budgets. Its report is an alert and
  audit artifact; it does not persist a durable failure/outcome record or assign repairs.

The helper prompt templates remain available through `npm run ci:prompts`. Treat model output as
a proposal and validate each claim against the captured job evidence and repository state.
