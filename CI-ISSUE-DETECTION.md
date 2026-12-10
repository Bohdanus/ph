# CI Issue Detection Machinery

This document describes the current post-failure observer. It captures exact-run evidence and
preserves a failure receipt when analysis cannot complete. It does not change application code,
choose a fix, or attribute a commit without a verified reproduction.

## Current workflow

`.github/workflows/ci-failure-analysis.yml` observes failed `CI` runs only when the event is a
same-repository `push` to `main`. A job-level gate rejects pull requests, dispatches, foreign or
missing head repositories, and other branches before checkout, cache setup, or dependency install.

1. The workflow checks out trusted default-branch code, with full Git history, and never checks out
   the failed revision. The analyzer requests the exact workflow attempt, verifies its head SHA
   against the event, and lists jobs and logs for that same attempt.
2. After the checkout attempt, a short shell bootstrap writes a bounded receipt without depending on
   repository code. It records `checkout` when checkout failed and `unknown` when the stage is not
   known. Since this runs after checkout, checkout cleanup cannot remove the fallback files.
3. API responses are capped at 2 MiB. A deterministic output-buffer overflow is not retried;
   transient network, timeout, HTTP 5xx, and rate-limit failures receive up to three attempts.
   Failed-job logs are capped at 8 MiB each, at most 20 jobs, with a redacted excerpt of at most
   4,000 characters per job. Matching Playwright artifacts are scoped by run ID and attempt.
4. After checkout succeeds, an `always()` step verifies the JSON and Markdown pair against the event run,
   attempt, and SHA. It replaces missing, oversized, malformed, or mismatched output with an
   atomically written and read-back-verified receipt naming the failed or unknown stage.
5. The workflow uploads the exact hidden report paths under an attempt-specific artifact name and
   includes the Markdown report in the job summary. If checkout failed, it uploads the shell-created
   receipt instead.

`workflow_run` does not provide an authenticated push-before SHA. The analyzer reads only bounded
commit IDs and parent IDs from the trusted local Git checkout. If the failed head is unavailable,
or no explicit before boundary is supplied, the report records the range as `unknown`, emits no
push commit list, and does not bisect or attribute the failure. It never treats a commit's first
parent as proof of the push boundary.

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
node scripts/ci-brief.mjs <run-id> [--base <previous-main-run-id>]
```

`ci-brief` reads completed red jobs through the job-scoped Actions logs endpoint, so it can report
failure names while other jobs in the workflow are still running. It downloads at most 20 job logs,
capped at 8 MiB each, and returns a partial or missing-log warning when it cannot read every red
job. It never treats an unfinished workflow or incomplete log comparison as acceptable.

## Standalone tools

For a local manual bisect, use `npm run ci:bisect -- --help` for the `start`, `continue`, `run`,
`reset`, `status`, `log`, and `replay` commands. It requires verified good and bad endpoints, and
stores state in `.ci-bisect-state/` inside the checkout being bisected. Run it from an isolated
task worktree, not the protected `main` checkout. The help documents the `run` exit-code contract.
The detection workflow does not call this interactive helper.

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

The helper prompt templates remain available through `npm run ci:prompts`. Treat model output as
a proposal and validate each claim against the captured job evidence and repository state.
