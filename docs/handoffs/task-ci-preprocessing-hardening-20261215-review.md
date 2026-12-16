# CI preprocessing hardening review handoff

Status: unproven for landing. The implementation and local gates are complete.
Independent review and live ledger activation remain outstanding.

## Candidate

- Branch: `task/ci-preprocessing-hardening-20261215-20261215`
- Implementation commits before this handoff: `92ed5dec61985dc30e94c6262adf0f22c92fbaff`, `0364a87e10a0e498f2511439e2e8ef788fe112ac`, `e1ad259c4`, `f4b945d98`, `cf554f14d`
- Main when this note was first written: `da9faab86a2174a6cea78f61040da8294c4ba887`. Main advanced again during validation. Refresh the branch and all review pins before landing.
- Review the full diff from that main to the candidate. The branch also contains
  the test corrections for mobile tool visibility and protection-profile inventories,
  plus the failure-log lock inspection retry.

## Evidence

- The observer extracts bounded, redacted Vitest and Playwright test identities
  before excerpt truncation. The shadow planner records per-test fingerprints,
  flags incomplete evidence, groups shared signatures and checks workflow identity.
- The CI analysis workflow produces a read-only shadow artifact and summary.
  It performs no ledger writes or ticket assignments.
- The full unit suite passed with 25,885 tests passing, 254 expected failures,
  23 skipped and one todo. The E2E helper suite passed with 2,162 tests and
  11 expected failures. E2E helper coverage passed at 96.89% statements.
- Typecheck, build, lint and focused CI tests passed. A historical artifact
  was replayed through the workflow shell step with its source workflow ID
  verified through GitHub. A negative control showed one episode on the base
  and two on the candidate for two named failures.
- Free-model review attempts returned timeouts, quota errors or incomplete
  completions. No independent review was accepted.

## Remaining work

1. Obtain fresh independent read-only reviews of the exact candidate, covering
   extraction and workflow trust separately from ledger lifecycle and lock safety.
   Verify findings and rerun affected tests before landing.
2. Check current main and the scoped landing gate. If main moved, refresh the
   task branch and review the resulting diff again. Use the repository's pinned
   landing procedure after review.
3. Have the authorized ledger owner verify the authenticated writer and assignment
   contract before enabling live writes. Check replay idempotency and ownership
   against that runtime. The shadow plan alone cannot establish live delivery.
4. Publish only with explicit authorization for the verified origin history.
   Confirm the resulting CI run and mirror state separately.
