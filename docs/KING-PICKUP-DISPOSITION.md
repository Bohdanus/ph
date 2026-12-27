# Pickup disposition: proposed owner-reviewed contract (PEWORK-1612)

**Status:** review proposal and read-only diagnostics, not a deployed migration. No claim,
message rewrite, state change, schema change, or new API is performed by either SQL file.
The existing pickup procedure and dispatch admission rules remain authoritative.

## Reproduce the current visibility defect

Run `scripts/king-pickup-disposition-audit.sql` as one authorized read-only statement.
It mirrors the non-message predicates of the deployed `public.pickup(text,text,interval)`
and lists every otherwise matching row, its owner/state/attempt, every excluding message
code, kind, and matched subject token. A catalog fingerprint guards against silently
reporting a different selector; a mismatch produces null counts and null rows rather
than an empty reserve. The hash is a drift check, not an authorization or security boundary.

The December 26 catalog snapshot on PostgreSQL 17.12 had fingerprint
`19caa875364d2e51d9144948047b1bbc`. Two consistent observations returned 46/44
and 47/45 otherwise-matching/legacy-passing rows as the live board changed.
The same two exclusions were present in both:

- PEWORK-1598: ordinary UPDATE PEMSG-6858 matched the substring `claimed` in
  `unclaimed`. It is still a P0 single-writer coordination question, not permission
  to claim it. Ask the incumbent publication owner and Dot to verify disposition.
- PEWORK-1610: HANDOFF PEMSG-6896 is a real delivery lead for PEWORK-1599 / PR94.
  Keep it outside fresh implementation; use the existing named publisher route and
  verify the candidate SHA and canonical custody.

The diagnostic deliberately reports proposed counts as null. No protected disposition
inventory exists in the live catalog at this observation. Do not equate 44 or 45
selector matches with an implementation reserve: research, delivery, duplicate and
unverified scope remain separate. Consume reason codes in PEWORK-1531's report and
PEWORK-1534's routing after these owners reconcile their own candidates.

## Reconcile prior attempts separately

`rows` and both legacy counts retain the original attempt-zero scope.
`prior_attempt_rows` and `prior_attempt_count` cover only unowned Proposed items
with positive attempts passing all the other non-message gates. They are neither a
complete release history nor an implementation reserve. Each has a false legacy
match and an unknown proposed match. Structural exclusions take precedence over
subject matches, and the complete message list survives both classifications.

Before any retry, check the last owner and events, active worktrees, candidate SHA,
review evidence and both published refs. Route an existing candidate to recovery,
record delivery if verified, and preserve unresolved blockers. Only the authorized
dispatcher can approve a bounded retry after excluding overlap. Never reset attempts.

Regression check in a disposable fixture with otherwise matching inputs:

- One fresh row and three unowned rows with attempts 1, 2 and 7. Give attempt 1 no
  message, attempt 2 an UPDATE containing `unclaimed`, and attempt 7 both a HANDOFF
  and an UPDATE containing `candidate`. Add one owned retry and one retry depending
  on a missing item.
- Expect one fresh match, three prior attempts (attempt only, subject, structural),
  both messages on attempt 7, and no owned or dependency-blocked rows. Changing the
  expected catalog fingerprint must null both arrays and every count.
- Compare the original and revised fresh JSON arrays in one statement. They must be
  equal even when positive attempts exist.

## Reuse the existing admission design

The repository has `supabase/migrations/20261220120000_require_dispatch_intake_decision.sql`
and `docs/DISPATCH-ADMISSION-ROLLOUT.md`. The catalog did not contain
`dispatch_intake_decisions` or `dispatch_claim_admissions` at the observation.
The proposed change is an extension of that protected receipt design, not another
tracker, not an alternative claim API, and not a migration that can be copied to
production now. Deployment requires the dispatch/database owners, PEWORK-1181 state
compatibility, actual grants, rehearsal, backup and explicit approval.

Extend the protected intake receipt (or revise the still-unapplied migration through
its existing owner) to bind exact current work item identity, title, body, evidence,
prior attempt and dependencies; protected source and ownership verification; explicit
disposition and route (implementation, delivery/review, held); approval provenance and
a bounded expiry. Record issuance and expiry as finite database timestamps. Require issuance at or before evaluation, expiry strictly after evaluation, and an owner-approved maximum lifetime measured from issuance. The fixture uses a one-hour maximum. The current intake prototype binds title, prior attempt, dependencies
and evidence but does not bind body, message dispositions, route, or expiry. Do not
reuse a stale approval when one of those inputs changes. The typed schema must constrain
values and reject malformed fields. No permissive defaults for approvals.

### Message classification

Do not change existing messages to remove matching words. No negation heuristics or
word boundaries solve this contract: an UPDATE with “no candidate exists” is not proof
there is no candidate. Legacy messages are unclassified. Reconcile each legacy message
with its exact immutable identity and content fingerprint before recording the owner-approved
advisory disposition in the existing protected receipt. The synthetic fixture uses
short illustrative fingerprints; production must use a versioned canonical serialization
of immutable message ID, kind, subject, body, work-item identity and any disposition-bearing
fields, and compare the exact current material (or a collision-resistant digest thereof).
A changed message must never inherit an approval by code alone. Preserve the message ledger.

To avoid permanently withholding ordinary new updates, the runtime must have a typed,
authenticated/authorized advisory-versus-custody ingress. A verified advisory update is
independent of its subject text and repeated advisory updates do not reset approval.
A new/unreviewed legacy message remains unresolved. The new structured field is immutable
at insert, not inferred from free text or set by a shared connector as an authorization
shortcut. Establish actual authenticated writer authority first; existing shared privileged
SQL identities are only caller-asserted audit labels. If that ingress cannot be protected,
retain fail-closed behavior and do not deploy the proposed selector.

A genuine HANDOFF or BLOCKER always vetoes fresh implementation even when labelled
advisory. Custody/blocker/unknown classifications also veto; the named review/publisher
flow handles the preserved candidate or hold. No automatic clearing via a later message,
no editing append-only history, and no blanket backfill. Reconcile and explicitly route
legacy rows one at a time; if no authority exists to resolve a historical structural
message, leave the card out and ask the existing owner for a disposition.

## Proposed selector/claim integration for implementation review

The executable synthetic query `scripts/king-pickup-disposition-contract.sql` expresses
the old versus proposed selection and reason precedence with synthetic fixtures only.
In production use typed relations and reuse a single reviewed predicate in pickup and
diagnostics (the following is a specification, not DDL):

1. Keep all existing non-message pickup predicates, including native Proposed, absent
   owner, attempt zero, title/body/evidence hold guards, size and dependency checks.
   PEWORK-1181 owns state vocabulary. Do not change dependency approval here; in particular
   preserve existing claim-admission checks if they are stricter than the preliminary selector.
2. Join the one protected intake receipt by work_item_id, verify exact binding above,
   validate approval, exact current inputs, source and ownership verification, and both
   timestamps before emitting any route. BLOCKER by kind or a protected blocker classification
   on any message vetoes both routes. Resolve delivery as described below. Only the
   implementation route may proceed toward a fresh claim.
3. For implementation reject HANDOFF/BLOCKER or non-advisory structured messages. Reject any unclassified
   legacy message except a matching owner-reviewed advisory receipt entry bound to its
   current exact identity and fingerprint. Do not consult subject text for a verified
   structural advisory message.
4. Acquire the existing dispatch admission transaction advisory lock **before** choosing
   a row, not after acquiring a row lock. Use the existing final state/owner/attempt CAS,
   row lock and fenced transition. Ensure protected decision changes, relevant message
   inserts and work-item/dependency changes serialize against the same lock in READ
   COMMITTED; re-read all predicates at the actual claim boundary. Without this,
   a new block or revoked receipt can race with selection. Do not weaken the existing
   claim/resume/retry/lease triggers or create a path through direct claim_work_item.
   Verify the exact deployed function bodies and lock ordering during rehearsal.
5. Keep receipt writes restricted to the database owner's reviewed path. Set RLS and
   deny direct shared-role modification; no new default PUBLIC execute or definer API.
   Do not assume service_role is authenticated per-agent. Explicitly test privileges
   and role inheritance, existing serialization and trigger order.

This is a proposed migration contract. The final typed DDL/RPC patch needs the existing
admission owner's schema-custody decision; do not generate or deploy a second competing
migration. In particular, adding a new receipt/message discriminator only after the
protected intake migration has been reconciled is essential. Avoid the tempting smaller
patch that drops the message predicate, matches word boundaries, or relies on a
caller-controlled flag.

### Named delivery requires current custody

The delivery receipt must match independently verified current work item, authorized publisher,
repository-scoped commit and tree, and the immutable handoff code and fingerprint. Resolve the
publisher against the authenticated principal and current role, and the artifact against the
reviewed repository and publisher inventory. Reject absent, malformed, ambiguous or revoked
authority. Do not copy the candidate fields out of the receipt as their own verification.
In the fixture, `verified` models this independent result for one repository. Its example
publisher, commit, tree and fingerprint are synthetic, including in the PEWORK-1610 case.

Require exactly one matching HANDOFF with protected custody classification. It must be the
only message without a verified advisory disposition. A missing or duplicate handoff,
changed fingerprint, unknown update or later custody change yields `delivery-needs-review`.
A legacy UPDATE cannot be assumed harmless because it lacks a keyword. Repeat the checks
under the same admission lock immediately before routing and recheck at publication.
A named route is a review lead only. It never grants a claim or permission to publish.

## Acceptance and rollout

- Run the synthetic SELECT; expect one result with scenario_count 69 and mismatches 0.
  It includes old false rejection, reviewed advisory, ambiguous legacy, exact fingerprint
  change, repeated verified advisory, real handoff and blocker, explicit named delivery,
  unknown/malformed/missing receipt and message, stale expiry, changed item binding,
  held/already delivered, active owner, stale attempt and unresolved dependency controls.
  Synthetic receipt values and timestamps are not live approval or concurrency evidence.
- All 69 cases passed. The previous predicate failed 16 cases with expanded custody coverage.
  Removing the live fingerprint comparison, allowing extra non-advisory messages and dropping
  the independent custody comparison caused 1, 4 and 6 failures respectively.
  The preceding 48-case revision corrected ten cases of receipt validation, blocker precedence
  and finite bounded lifetimes. Earlier 38-case mutations ignoring legacy
  subject, the structural veto, unresolved messages, body binding and expiry caused
  respectively 9, 2, 7, 1, 3 mismatches. Replacing the catalog hash with zeros yielded
  null counts and rows. These were SELECT-only; no disposable local Postgres was available.
- On an isolated restored schema (independent cluster, not production), verify actual
  migration ordering/ACL/RLS/trigger constraints, ordinary direct claim and pickup
  paths, stale attempt and concurrent ownership, approval revocation, new BLOCKER
  and dependency change while selection is blocked on the admission lock. Require
  zero claims from denied rows and exactly one claim/receipt from two competing eligible
  claimers. Verify lock ordering avoids deadlock or retries safely. Assert malformed
  typed inputs fail closed and neither shared role nor advisory sender can mint approval.
- In one read-only consistent snapshot of rehearsal data, evaluate both exact predicates
  for every row, not just legacy matches. Full-outer-join per-code verdicts and emit
  current owner/state/attempt, both booleans, receipt identity/reason and excluding
  message codes for **every** changed row; include zero change as a measured result.
  A missing/invalid receipt inventory is unknown, never an inflated reserve.
  Independently review every broadened row with its owner; PE1598 remains unclaimed
  until both readiness and existing writer custody are verified; PE1610 remains a
  publisher lead. Compare the report and actual claimed rows in isolated tests.
- Obtain database and dispatch-owner approval of exact migration, independent C-risk
  review, encrypted verified recovery backup and rehearsal, pause dispatch, confirm
  legacy dispositions, deploy only under the existing rollout procedure, check
  catalog and receipts, monitor wrong admissions and lock waits. Stop on discrepancies.
  Roll forward or rehearse a fail-closed rollback; do not restore a permissive selector
  blindly. Repository PR publication is not database deployment.

No live decision row, claim attempt, lease, dependency, grant, message or RPC was changed
by the diagnostic or fixture. The King work item's normal coordination status is separate.

## Additional routing reports

PEWORK-1660 is a fresh runtime follow-up announced by HANDOFF PEMSG-7055. The live selector also excludes it. This contract keeps HANDOFF excluded from automatic implementation. Route this case to the existing workspace writer after checking PEWORK-1650, PEWORK-1647, and PEWORK-1645. Any future automatic distinction between a fresh-work notice and candidate custody needs a protected owner disposition bound to the exact message and work item. Preserve the original message.

PEWORK-1667 (closure) and PEWORK-1671 (hold) illustrate UPDATE subjects that can
suppress discovery. The synthetic attempt-zero pairs require protected advisory review.
They give no live approval. Check both the deployed and documented eligibility predicates.
A release, changed scope or completed implementation requires a new disposition.

Reconcile positive attempts per scope before any retry. The December 27 report in
PEMSG-7224 supersedes the earlier PEWORK-1620 claim snapshot. At recheck all three were
unowned Proposed with prior attempts. Preserve their events and verify both published refs.

- PEWORK-1620 attempt 2 has reported paired Color Range delivery at `e0f714b`.
  Verify the full scope and route closure evidence to the owner.
- PEWORK-1660 attempt 1 has reported early refusal coverage at `08782e12` and
  `4b695b1f`. Route final refusal and native qualification separately.
- PEWORK-1650 attempt 1 has reported replacement and recovery work at `e0f714b`
  and `70c8ba9f`. Keep remaining shared authority work with the PEWORK-1672 integrator.

These are coordination reports. No automatic closure, attempt reset or reimplementation
follows from a commit reference or an unowned state.
