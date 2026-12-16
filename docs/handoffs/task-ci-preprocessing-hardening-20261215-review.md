# CI preprocessing hardening handoff

The watcher extracts bounded, redacted test identities and produces a read-only
shadow plan. It does not write ledger rows or assign tickets. The workflow checks
source identity and reports coverage gaps.

## Review and fixes

The first candidate was reviewed by Luna and free reviewers. The reviews found
false episode closure from unrelated successful shards, incomplete legacy
excerpts marked complete, foreign artifacts marked complete, and a duplicate
test inventory entry. A free ledger review also found that failure and episode
fingerprints differed. The implementation now requires explicit fingerprint
proof to close episodes and uses the same fingerprint for each recorded failure
and episode. Strict artifact validation rejects incomplete or foreign identities.
The second Luna review also found truncated unnamed evidence and nonactionable
jobs in proposed failure records. Both now remain visible as coverage gaps or
findings without producing misleading failure records.

Later free reviews identified paths with spaces, missing source-run binding,
and shadow failures affecting the observer result. The workflow now binds the
plan to the exact run, attempt and SHA and keeps shadow failures nonblocking.
Malformed persisted names remain diagnostic only and cannot open episodes.
Strict API callers also require a complete, explicit run identity. Log headings
are labeled unverified and need independent corroboration before live use.

The live ledger requires versioned fingerprints and enumerated values for
classification, evidence and baseline. The planner now emits values within those
constraints and keeps diagnostic details separately. Named test titles retain
their numbers because those numbers can be meaningful.

The unrelated landing lock change was removed from the candidate to resolve the
PEWORK-268 overlap. No changes were made to that ticket or its owner’s work.

## Validation

The focused ledger, observer and inventory tests passed with 244 tests after the
review fixes. Free ledger, workflow and parser reviews and the paid Luna review
were assessed against the source. The workflow execution test covers successful,
refused and malformed plans. Some other free routes returned provider errors.
Typecheck, E2E helper coverage and build passed before the final review edits.
The full unit run on an earlier revision also exposed an intermittent failure in
the unchanged `main-landing-alert.test.mjs` concurrent log-lock test. Twelve
isolated reruns passed. The failure was at `readFailureLogLock` while inspecting
the path. A zero-link path snapshot is rejected there, although an unlinked
descriptor is treated as changing. This is a plausible race to investigate, and
the exact cause of the observed failure remains unconfirmed. The landing code is
outside this change and remains with its existing owner for disposition.
The subsequent full run found the new test fixture writes missing from the
resource-boundary inventory. Their temporary-directory scope and exact patterns
are now classified, and the nine boundary tests pass. Check full-suite results
against the exact revision being landed.

## Limits

The shadow collector does not currently supply fingerprint-level passing
evidence. Episodes therefore remain open until a trusted collector supplies it.
Live ledger writes, assignment, and cross-repository scope isolation require
separate verification before activation. Hosted CI must verify the landed
revision after publication.
