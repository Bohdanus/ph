# CI preprocessing hardening handoff

Status: **unproven for landing**. The implementation and local gates pass.
Two independent read-only reviews remain unproven, coordination is pending for an
overlapping landing-guard file, and live ledger activation is not approved.

## Candidate

- Branch: `task/ci-preprocessing-hardening-20261215-20261215`
- Candidate after syncing current local main: `da64cb57b283297066f5673e4364ecab3cfb8f58`
- Candidate tree: `34cf4894a1b39bfe131adbd2b9dcf06e80ee9ad1`
- Local `main`: `b7e7e28dd18b6db19ccb5dd74a22ac584af9074e`
- `origin/main` and `mirror/main`: `dab32bc0efc86e1cf49eebd6b7b1645d47905528`
- The candidate contains a merge of local main, which added only
  `scripts/lib/pinned-git-transport.mjs` and its two tests. No conflicts occurred.
  A docs-only handoff update follows; re-pin the branch head/tree before review or
  landing.

The implementation adds bounded/redacted named-failure extraction; named-test
fingerprints and coverage-gap reporting in the shadow planner; source-workflow
identity verification; and a CI workflow step that emits a read-only shadow plan
artifact and summary. It writes no ledger rows and assigns no tickets. The branch
also carries focused test corrections for mobile toolbar visibility and
protection-profile inventories, plus a retry for the transient unlinked failure
log inspected by `main-landing`.

## Evidence

- Latest full unit suite after the main sync: 25,967 passed, 254 expected failures, 23 skipped, one
  todo; 798 test files passed and one was skipped.
- Latest E2E helper suite: 2,165 passed, 11 expected failures across 39 files.
  Helper coverage: 96.90% statements, 93.94% branches, 97.27% functions, 97.00%
  lines.
- After the main sync, typecheck passed; lint passed with zero errors and 84
  warnings; E2E helper coverage passed at the values above. Production build and
  typecheck passed again in the merge commit hooks.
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
- After the PEWORK-268 merge, `main:landing status` reported local main clean,
  frozen, and unoccupied at `b7e7e28`. Dot confirmed no remote push or hosted run
  exists on `b7e7e28`; origin and mirror remain at `dab32bc0`. The scoped
  `repo:state` check passed before this sync; unrelated worktree findings remain
  preserved and untouched.

## Review and coordination

No independent review was accepted. The tool-free free review runner returned no
review text: one route requires a tools array, and the text-only route hit provider
429 and an incomplete completion. A Solar Mini review was stopped after Dot's
active PEWORK-268 session began using the same free review route; it returned no
text. These are failures, not no-findings reviews. The exact final candidate needs
two fresh read-only reviews with disjoint scopes: observer/evidence/workflow trust,
and ledger lifecycle/fingerprints/lock safety.

The candidate changes `scripts/main-landing.mjs`, which overlaps the area tracked
by PEWORK-268. Supabase shows PEWORK-268 in Review, attempt 4, owned by
`codex-review-steward-01a23bbc`, agent state Working; its recorded heartbeat is
2026-12-15 13:47 UTC and the item was last updated 2026-12-15 21:11 UTC. The
current Codex thread confirms the PEWORK-268 owner landed local main at `b7e7e28`
and has no modified files in common with this candidate. Dot explicitly said
that this does not grant another writer or resolve ticket-level ownership. No
remote publication or hosted CI exists for that local landing. Keep this candidate
isolated and obtain the PEWORK-268 implementation owner's disposition of the
lock-retry change before any landing.

## Remaining work

1. Reconcile the PEWORK-268 overlap with its implementation owner and preserve
   the sole-writer rule. If the lock-retry change must move or be dropped, do so
   in this isolated worktree, rerun affected gates, and review the exact result.
2. Obtain two independent read-only reviews of the exact final commit/tree.
   Verify all findings locally and rerun affected tests.
3. Have the authorized ledger owner verify authenticated writer and assignment
   behavior before any live writes. Keep the workflow in shadow mode until then.
4. Recheck current refs and landing gates, then use the pinned landing procedure
   after review and coordination. `origin/main` and `mirror/main` are still behind
   local main. Remote publication, mirror synchronization, and CI on the landed
   SHA have not happened and must be reported separately.
