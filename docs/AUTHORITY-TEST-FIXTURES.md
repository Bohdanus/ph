# Editor authority test fixtures

This guide covers the fixture migration in PEWORK-1986. The source baseline is public main
`fe245da4c156bccfd69b76f36738a18304c0e290`. PEWORK-1672 owns shared runtime integration. The
[client cutover](https://github.com/Bohdanus/ph/pull/281) maps what each migrated command must accept and publish.
Use the fixture below to verify that contract on the exact branch where it runs.

## Choose the test boundary

| Boundary                 | Drive                                                                                                                                                                                               | Observe                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mounted semantic command | Mount the actual Store and Workspace providers, plus the File or tool provider involved. Use public commands. Control a specific native port or publication callback.                               | Typed refusal or acceptance, actual Store and Workspace state, and exact starts or retirements.                                                          |
| Lower-boundary fault     | Use the raw Store dispatch to prove an unauthorized write is refused. When the test requires a forced event at an otherwise unreachable boundary, identify the exact injected call and show it ran. | Exact action, owner and attempt, whether the reducer applied it, and resulting custody. Keep the equivalent ordinary command refusal in a separate case. |
| Pure model or planner    | Supply values, exact identities and bounded event sequences.                                                                                                                                        | Ordering, arithmetic, planned effects and model invariants. Test native effects in their own boundary.                                                   |
| Native product journey   | Use the existing browser workflows and actual Canvas/GPU or encoder ports. For contention, hold only the required native result or callback.                                                        | Real pixels and dimensions, actual starts and downloads, observable refusal, a fresh accepted input, and native settlement.                              |

[`editorAuthorityProbe.ts`](../src/__tests__/fixtures/editorAuthorityProbe.ts) issues an exact grant in a white-box Store
test. Keep the original dispatch for bypass checks. [`foreground-owner.ts`](../src/__tests__/fixtures/foreground-owner.ts)
can force a write during a held decode to exercise cancellation or revalidation. A white-box grant can only establish
behavior at the tested boundary. [`workspaceRegistryProbe.ts`](../src/__tests__/fixtures/workspaceRegistryProbe.ts)
can inspect the real private binding. Treat snapshots and slice contents as read-only.

## Mounted first-wins recipe

1. Prepare distinguishable A and B fixtures through the real entry points. Snapshot document IDs and revisions, History
   row IDs, cursor and branch, dirty flags, and relevant layer or backing identities. Copy values used to detect in-place
   mutation, such as opacity, current History row content, and selected pixels.
2. Start the first command and observe the exact decoder, renderer, or encoder invocation. Keep its input and result
   identities distinct from other fixtures, even for equal dimensions. Capture its deferred callback ahead of any
   assertion that can fail.
3. While it is held, request the independent command. Assert the typed refusal and verify no new native invocation,
   no queued publication, and unchanged accepted state after each refusal. Check parked state as well as live state.
4. Release or cancel the first invocation and await its terminal result. Where it accepts, assert exact Store and
   Workspace publication. Keep the numeric reservation, heavy owner, outstanding physical receipts, actual disposal
   effects and pending presentation or persistence writes observable independently. A returned result can precede physical
   completion. Adopted backings should still work through Undo, Redo, or Close.
5. After the specific obligation settles, issue a fresh command. Verify a new native start or accepted command receipt
   and the intended result. If the scenario involves Save, check a delayed acknowledgement on its actual document and
   revision separately from encoder settlement.

For cleanup faults, count the failed first retirement and verify the receipt stays outstanding. A successful retry can
finish without a diagnostic. When retry also fails, assert the specific reported error and the exact still-held receipt.
In `finally`, release deferred results, restore only the original faulted backing's disposer, and retry the real receipt
with the existing bounded settlement helper. Verify exact close counts for owned, already retired and borrowed sources.
If the test and cleanup both fail, preserve both errors in the output. A reset of shared state can hide a retained
backing, and mocked ledger emptiness can hide a live physical obligation.

The before/after distinction matters in CI. A test that expected an independent Close to overtake a decode used to
fail at `Close.ok`. The replacement verifies busy refusal, unchanged History and roster, exact retirement, and a fresh
successful Close. A test that expected an immediate aggregate PSD error used to fail at the log assertion. The
replacement tests the initial silent debt and the exact retry error while preserving the original decode refusal.
See PEWORK-2000 [PR #282](https://github.com/Bohdanus/ph/pull/282) and PEWORK-2007
[PR #278](https://github.com/Bohdanus/ph/pull/278).

## Migration census

The attempt identifies the evidence reviewed for this inventory. Keep implementation with the listed lane and verify
the exact candidate before adopting any result.

| King lane and attempt                 | Fixture and finding                                                                                                                                                                                  | Classification and acceptance evidence                                                                                                                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PEWORK-1967 a1                        | `src/__tests__/App.save-ack-model.test.tsx`, PR #275. A held callback could escape a failing scenario.                                                                                               | Fixture lifetime. Bound each model hop, distinguish refusal from pending composition, and drain before the next Save. The recorded candidate has 19 passing cases.                                                                                          |
| PEWORK-1969 a1                        | `WorkspaceContext.import-switch.sequences.test.tsx`, PR #276. The approval double claimed renewal but stayed stale. The original shard lost its worker and report.                                   | Infrastructure and fixture contract. Approval can renew only after real progress. The observed candidate reported 13 passing cases and a terminal shard report. Keep worker/shard evidence separate from product acceptance.                                |
| PEWORK-1971 a1                        | `LayersTab.dispatch.test.tsx`. The dispatch-only mock omitted Store acceptance for the action it was asked to accept.                                                                                | Obsolete test double. The landed handler-level fixture distinguishes accepted and refused dispatch. Cross-provider atomicity belongs to a mounted Store test.                                                                                               |
| PEWORK-1972 a1                        | `useApp.psd-import-terminal-custody.test.tsx`. Faulted raster cleanup could contaminate the next case.                                                                                               | Fixture lifetime. Observe both starts, restore the exact test-owned disposer after assertion failure, and drain actual debt. Terminal cases passed as controls in PEWORK-2010.                                                                              |
| PEWORK-1973 a1 / PEWORK-2010 a1       | `useApp.psd-import-lifetime.model.test.tsx` and `useApp.psd-import-renewal.model.test.tsx`, PR #290. The old diagnostic and retirement counts no longer represented shared settlement.               | Obsolete oracle. Check callback and publication identity, silent initial debt, exact retry error and sibling disposal. Recovered two-file candidate passed 170 model cases plus ten terminal controls. Isolated mutants and independent review remain open. |
| PEWORK-1974 a1                        | `export-growth-admission.contract.test.tsx`. A growth test needs exact frame geometry and an independent physical retirement witness.                                                                | Fixture scope. Preserve the refusal and the before/after size oracle. Recovered candidate reports 19 passing cases. A numeric grant alone cannot qualify native release.                                                                                    |
| PEWORK-1975 a1                        | `useSelectionClipboard.bitmap-ownership.test.tsx`, PR #277. A bitmap injected after the decoder did not carry its actual retirement receipt.                                                         | Obsolete test double. Enter through the actual decode callback, check source identity, refusal, close counts and unchanged History.                                                                                                                         |
| PEWORK-1976 a0                        | `WorkspaceContext.import-switch.test.tsx`. Old expectations allow overlap. A proposed replacement compared aliased snapshots.                                                                        | Policy-negative. Compare detached values after each busy result and after cancellation. Verify no queued command, then a fresh Switch or Close. Resolve remaining value-oracle findings in PEMSG-9925.                                                      |
| PEWORK-1978 a1, routed to PEWORK-1984 | Candidate `document-edit-acceptance.regression.test.tsx` from PEMSG-9515. A Crop caller must refuse correctly or commit exactly once and clear the right draft.                                      | Mounted positive and policy-negative controls. Verify real accepted History, bounds and pixels before treating a refusal or claimed success as a production regression. The candidate is separate from the shared runtime.                                  |
| PEWORK-1790 a1                        | Root PR #243. The watcher in `publication-authority.test.tsx` used a writable refusal map, and `e2e/activation-memory.spec.ts` had a visible-shape allocation stress correction.                     | Obsolete watcher plus native stress oracle. Use `watchRefusals` and dispose it in `finally`. Keep real backing sizes, scope limits and the root's independent qualification.                                                                                |
| PEWORK-1658 a0                        | Reuse [`two-photo-editing-isolation.spec.ts`](../e2e/two-photo-editing-isolation.spec.ts) and [`history-overlap-rollback.spec.ts`](../e2e/history-overlap-rollback.spec.ts) on the integrated pilot. | Native product acceptance. Pin distinct photo pixels, History and exact ownership across held Open/Switch/History/Close and fresh recovery. Verify that rollback preserved the accepted image and branch.                                                   |
| PEWORK-1657 a0                        | Reuse [`activation-memory.spec.ts`](../e2e/activation-memory.spec.ts) and the existing PEWORK-1250 / PEWORK-1432 workflows.                                                                          | Native release qualification. Use the same integrated revision for the 12 MP pilot and 25 MP target, with the established process-tree ceiling. Include allocation counts, physical settlement and actual IndexedDB recovery on the required hosts.         |

Treat a positive command failure as a product regression only after the actual command reached the intended boundary
with valid inputs and correct authority, and the negative or fault controls still behave as specified. A missing shard
report, worker crash or earlier fixture failure can leave later cases inconclusive. Record the first confirmed failure
and the report's coverage separately. Expected failures should reach the precise named limitation rather than an earlier
generic busy refusal.

## Adoption order

1. Keep the existing prepared candidates separate. Run the exact mounted files beside the root pilot first. Use the
   lowest-cost witness that can observe the behavior, with a recorded head and a terminal report. For example, CI1203
   shard 4 reported 70 ordinary failures, 47 grouped around PSD model diagnostics. PR #290's 170 passing model cases
   are scoped evidence. The report's completeness and the native or mutation qualification are separate checks.
2. For each family in PEWORK-1984, identify the real command, its acceptance result, and the owner that retires each
   backing. Apply the same recipe in existing suites. Replace a private seam only when the actual command or existing
   observation gives the required evidence.
3. After the root pilot passes, run the browser journeys on the same accepted candidate with the existing GPU, memory
   and host requirements. Reserve hosted reruns for a material new candidate or changed evidence. Keep targeted local
   cases, mutation checks and complete hosted shards recorded separately so one result cannot stand in for another.
