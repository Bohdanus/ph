# CI preprocessing hardening handoff

Status: **unproven for landing**. The implementation and local gates pass.
Two independent read-only reviews remain unproven, coordination is pending for an
overlapping landing-guard file, and live ledger activation is not approved.

## Candidate

- Branch: `task/ci-preprocessing-hardening-20261215-20261215`
- Code candidate: `4eb7a7d71e7ea88fb0ce55e6164b01a65207fcfd`
- Candidate tree: `8e9eaf71616c92c7769907e6d101ea0dcadabaf2`
- Current `main`, `origin/main`, and `mirror/main`: `dab32bc0efc86e1cf49eebd6b7b1645d47905528`
- The candidate was clean and synchronized at the code-candidate pin. A docs-only
  update to this handoff follows; re-pin the branch head and tree before any review
  or landing.

The implementation adds bounded/redacted named-failure extraction; named-test
fingerprints and coverage-gap reporting in the shadow planner; source-workflow
identity verification; and a CI workflow step that emits a read-only shadow plan
artifact and summary. It writes no ledger rows and assigns no tickets. The branch
also carries focused test corrections for mobile toolbar visibility and
protection-profile inventories, plus a retry for the transient unlinked failure
log inspected by `main-landing`.

## Evidence

- Latest full unit suite: 25,967 passed, 254 expected failures, 23 skipped, one
  todo; 798 test files passed and one was skipped.
- Latest E2E helper suite: 2,165 passed, 11 expected failures across 39 files.
  Helper coverage: 96.90% statements, 93.94% branches, 97.27% functions, 97.00%
  lines.
- Typecheck passed. Lint passed with zero errors and 84 warnings. Production build
  passed in commit hooks.
- Focused CI observer/ledger tests, failure-log lock race tests, and a five-run
  lock-race repeat passed. A historical CI artifact was replayed through the
  workflow shell step after verifying its source workflow ID against GitHub.
  A negative control showed one base episode versus two candidate episodes for
  two named test failures.
- A read-only Supabase schema check confirmed `ci.record_failure` stores a
  job-level failure fingerprint and `ci.open_episode` independently keys open
  episodes by scope and fingerprint. This validates the planner's separate
  records structurally; it does not prove a live writer, ownership, or assignment
  contract. No database rows were written.
- The landing status currently reports the protected main checkout clean,
  frozen, and unoccupied at `dab32bc0`. The scoped `repo:state` check reports the
  candidate clear; unrelated worktree findings remain preserved and untouched.

## Review and coordination

No independent review was accepted. The tool-free free review runner returned no
review text: one route requires a tools array, and the text-only route hit provider
429 and an incomplete completion. These are failures, not no-findings reviews.
The exact final candidate needs two fresh read-only reviews with disjoint scopes:
observer/evidence/workflow trust, and ledger lifecycle/fingerprints/lock safety.

The candidate changes `scripts/main-landing.mjs`, which overlaps the area tracked
by PEWORK-268. Supabase shows PEWORK-268 in Review, attempt 4, owned by
`codex-review-steward-01a23bbc`, agent state Working; the recorded heartbeat is
2026-12-15 13:47 UTC and the item was last updated 2026-12-15 21:11 UTC. This is
stale relative to the 16 Dec check, so a live writer is not confirmed. Dot was
sent the candidate pin, overlap, and timestamps for owner/liveness disposition.
Do not treat the item as unowned or make more shared-path edits before disposition.

## Remaining work

1. Reconcile the PEWORK-268 overlap and preserve the sole-writer rule. If the
   lock-retry change must move or be dropped, do so in this isolated worktree,
   rerun affected gates, and review the resulting exact candidate.
2. Obtain two independent read-only reviews of the exact final commit/tree.
   Verify all findings locally and rerun affected tests.
3. Have the authorized ledger owner verify authenticated writer and assignment
   behavior before any live writes. Keep the workflow in shadow mode until then.
4. Recheck current refs and landing gates, then use the pinned landing procedure
   after review and coordination. Remote publication, mirror synchronization,
   and CI on the landed SHA have not happened and must be reported separately.
