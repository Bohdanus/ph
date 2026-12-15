# CI evidence H0 contract

PEWORK-145 · recipe `nemotron-ci-capacity-20261208-v3` · review candidate

## Scope and authority

H0 pins the offline contract for H1 and H2. One trusted controller invokes the
processor once for one supplied Playwright JSON report, bounded excerpts and a
controller manifest. No model is needed for deterministic output. PEMSG-599
covers the approved initial phase. Check the current Supabase decision and
owner before activating a route. The revised document is a design reference
until its publication is recorded. No permission, spending, CI dispatch or
worker write authority is added here.

The first slice excludes archive extraction, downloads, XML, polling, indexes,
services, scheduling and database changes. H0's local test verifies the contract
and fixtures. H1 implements processing and H2 validates delivery. The test does
not establish either implementation or a live model route.

## Reuse and write sets

- `scripts/ci-brief.mjs` exports `extractFailures` for text logs and
  `failureKey` for normalized names. Its summary parser does not read JSON.
- `scripts/e2e-skip-baseline.mjs` exports `classifyE2EReport` and
  `collectListedTestIdentities` for Playwright report and inventory structure.
  Reuse their validation and identity conventions where applicable. Neither
  exports a complete unexpected-failure ledger. Add the smallest missing
  JSON failure traversal in H1 after checking the actual report shape.
- `scripts/ci-reconcile.mjs` provides existing run/artifact reconciliation
  patterns. Retain the supplied workflow, run, attempt, job, platform, artifact,
  report digest and original references. A digest alone does not establish a
  run or a new execution.
- `scripts/lib/evidence-redaction.mjs` provides `redactEvidence`. Preserve
  origin and identify redacted or truncated excerpts. Reject unexpected
  sensitive input before any model route.
- `scripts/free-review-batch.mjs` and `scripts/free-model-pool.mjs` provide
  the existing free adapter and bounded invocation patterns. H1 must bind a
  named question and actual invocation to the task and manifest; use fixed
  injected responses in tests. No paid fallback.
- H0 changes this plan, two fixture files and
  `scripts/__tests__/ci-evidence-h0.test.mjs` only. H1's proposed write set is
  one offline processor and its focused tests, reusing the modules above.
  H2 owns validation tests and bounded delivery. Check live ownership and
  existing implementations before opening either write set.

## Evidence and bounds

The projections in `scripts/__tests__/fixtures/ci-evidence-h0-reports.json`
come from GitHub Actions `Bohdanus/ph` run 48696685779, attempt 1,
`.github/workflows/ci.yml`, workflow ID 395389467, commit
`3243702abd033a6fb54f44650e82e7760e63d865`. Run and artifact metadata were
checked through GitHub. The three original `test-results/results.json` files
were read from the named artifacts and hashed. The JSON reporter version is
1.65.0. The archive was used for this local investigation only. The committed
projection contains identities, counts and JSON pointers, with no raw logs,
attachments or source paths. It cannot prove the full test scope, errors,
retry history or runner observations. The stored original hashes identify
original bytes, and the separate projection hash identifies the checked-in
bytes. The artifact metadata did not expose a provenance file in these
archives. The source claims are historical mirror evidence.

The controller supplies trusted source identity and requested scope separately
from test-reported fields. Compare requested source, actual checkout, workflow
SHA, attempt, job, platform and shard. Record missing runner observations as
unknown. Keep every failure and its original pointer, including secondary
failures. Never promote a receipt-shaped report field to controller evidence.
A cached parse retains each delivery identity and never establishes a new run.
The controller rejects mismatched identity before parsing. The expected parse
counts describe H1 behavior; H0 checks the fixture contract only.

Proposed H1 limits are 16 MiB per JSON input, depth 64, 64 KiB total supplied
text, 1 MiB output and 5 seconds processing. Bound reads before parsing,
validate depth and reject oversize or unsupported input explicitly. The
controller must enforce the processing deadline outside the parser. Retain
original bytes separately from bounded redacted excerpts. These are contract
limits to test in H1, not existing runtime guarantees.

## Five-case manifest

`scripts/__tests__/fixtures/ci-evidence-h0-cases.json` pins the five cases,
source metadata, expected failure IDs and references, call counts, decision
expectations and unchanged external state. Input hashes cover UTF-8
`JSON.stringify` of the delivery array in the order implemented by the H0
test. Each envelope separates controller source, delivery ID and test-reported
payload. Payload hashes are pinned separately. Expectations were derived from the downloaded reports before model
interpretation. Variants are synthetic.

| Case | Expected outcome |
| --- | --- |
| deterministic | Seven Windows visual failures, exact pointers, no adapter or decision card. |
| duplicate-delivery | Same Linux payload delivered twice, one parse, both delivery identities retained, zero calls. A changed attempt requires independent provenance validation. |
| incomplete | Truncated Windows projection omits seven failures while retaining the nonzero count. Mark incomplete with zero calls. Missing stats, zero tests and missing scope are also negative H1 variants. |
| wrong-identity | Synthetic platform mismatch against the controller manifest. Reject with zero calls and no merged observation. |
| ambiguity | Four Linux failures remain distinct. One named question binds two failure IDs. Synthetic diagnostic excerpts and a fixed complete response exercise one adapter call and one requested review card. The interpretation remains unproven. |

The duplicate case uses identical bytes with separate deliveries. Reuse an
interpretation only for the identical question and full evidence manifest.
Changed provenance requires revalidation. For ambiguity, the synthetic excerpts are explicitly test-reported and bound
to failure IDs. H1 must require bounded supporting excerpts before invoking
the adapter. Missing excerpts remain incomplete and cause no call.

H1/H2 negative variants cover fabricated citations, malicious instructions,
forged receipt origin, omitted secondary failure, a synthetic sensitive
sentinel, corrupt cache or journal, interrupted response, revoked late
response and review-queue saturation. Reject invalid output without external
mutation. Model suggestions remain hypotheses.

Run the H0 contract and existing parser tests with

```sh
npm run --silent test -- scripts/__tests__/ci-evidence-h0.test.mjs scripts/__tests__/e2e-skip-baseline.test.mjs scripts/__tests__/ci-brief.test.mjs
```

## Comparison and decision

Compare A current trusted handling, B deterministic preparation, and C the
same preparation plus conditional Nemotron. Freeze case identity, family,
difficulty, evidence available and known resolution before comparison. Use
independent matched cases or blinded prior time records. A known historical
resolution is suitable for correctness checks and cannot establish time saved.
Keep the five cases as the screening denominator, including rejected,
blocked, unused and inconclusive results. Expand toward twenty only after a
recorded evidence-based decision.

For each arm record trusted collection, investigation, review and correction
time, model and runner costs, usefulness before supersession and the actual
increment beyond deterministic preparation. Include harness and maintenance
cost. Use observed effort where available and label estimates. No savings
are established by this H0 contract. Record retain, narrow or stop per path
at Gate A. H3 needs separate scoped approval and independent review.

## Engineering ledger

The cumulative H0–H2 checkpoint is four active trusted-engineering hours.
Include discovery, implementation, review, corrections and initial screening.
Earlier planning time and cost are unknown. Record actual or estimated
incremental time at each handoff without resetting the ledger. At the
checkpoint record a decision and any specifically authorized continuation.
This candidate has not started the pilot or activated inference.
