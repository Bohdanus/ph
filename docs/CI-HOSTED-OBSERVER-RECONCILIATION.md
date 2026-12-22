# Hosted CI observer reconciliation

Source audit 22 December 2026; planning branch only.

The deployed workflow .github/workflows/ci-failure-analysis.yml calls scripts/ci-issue-detect.mjs analyze and ensure-receipt, then ci-ledger-shadow.mjs plan. Scheduled reconciliation calls ci-reconcile.mjs. ci-brief.mjs is a separate diagnostic path; do not assume changes there reach the hosted observer.

## Immediate P0

PEWORK-1223 owns the independent generated-shell classification gap in ci-issue-detect.mjs buildFailureSignatureBisectScript and runEndpointReproduction. The shared classifier fix PEWORK-1174 alone cannot repair the generated shell. Test actual bash wrapper and endpoint parity. Infrastructure exits 124/126/127 cannot establish a bad commit even with matching literal output. Preserve existing explicit skip/abort behavior. No live hosted reruns.

## Existing machinery to preserve

- Exact attempt-specific artifact naming and workflow concurrency already exist.
- ci-reconcile.mjs checks exact source/observer artifact identities; PEWORK-1160 owns coverage windows.
- ci-issue-detect.mjs already verifies push boundary, verifies endpoint literal signature, and runs bisect in a disposable clone. Do not build a second execution engine.
- PEWORK-285 owns positive observer integration; PEWORK-402 receipt identity; PEWORK-149/151 reproduction admission; PEWORK-144/148 existing bounded Nemotron programme and Gate A. No automatic activation or new model dispatch.

## Integration gate

After PEWORK-1215/1216/1218 contracts stabilize, inspect actual analyzeRun report shape and ci-ledger-shadow consumers. Reuse shared evidence extraction and comparison where compatible, without changing artifact identity or weakening receipt fallback. Require offline fixtures proving existing observer output, missing evidence fallback, exact attempt isolation, and no causal promotion based solely on literal matching. Do not introduce a new observer, report store or scheduler. Any shared workflow edit requires existing CI owner coordination.

Related: CI-ROOT-CAUSE-IMPLEMENTATION.md, PEMSG-4591/4592/4600/4629/4639. Canonical origin verification and executable tests remain required.
