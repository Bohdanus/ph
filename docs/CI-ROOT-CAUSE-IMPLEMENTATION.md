# CI root-cause localization: implementation contract

Planning document, not a claim of implemented functionality. King is authoritative for current ownership and state. Reconcile canonical origin/main before pickup; this branch is a mirror planning branch.

## Delivery sequence

- PEWORK-1214: baseline completion guard, existing ci-brief and tests.
- PEWORK-1215: independent pure per-occurrence extraction.
- PEWORK-1216: attempt-pinned collection, after 1214.
- PEWORK-1218: semantic comparison, after 1215 and 1216.
- PEWORK-1221: read-only first-parent interval planner, after 1218.

Full acceptance supplements: PEMSG-4591, PEMSG-4592, PEMSG-4600, PEMSG-4629. Follow SUPABASE-WORKFLOW.md and PUBLICATION-GUARD.md. Existing PEWORK-402 owns delivery receipt identity; 326/1174 own bisect execution; 1158 named ordinary pass; 1188 exact path proof; 149/151 reproduction admission; 1160 reconciliation coverage. Do not duplicate or bypass their scope.

## Evidence contracts

Keep observation identity (repository, workflow, run, attempt, job, SHA) separate from semantic failure signature and causal hypothesis. Missing identity or truncated evidence is unknown. A green job, skipped test or expected-failure pass is not named ordinary test success.

Example acceptance fixtures (illustrative API names):

```js
expect(compareOccurrences(head403, baseTimeout).changed).toHaveLength(1);
expect(assess(head403, baseTimeout).acceptable).toBe(false);
expect(planBoundary([goodA, unknownB, badC]).candidates).toEqual([B,C]);
```

A first-parent interval (A,C] is not proof C caused the regression. A good/bad/good/bad sequence is nonmonotonic; report transitions rather than recommend ordinary bisect. Never infer unchanged files from a capped GitHub compare inventory.

## Causal verification

Maintain hypotheses with evidence IDs, contradictory evidence, predicted observation, discriminating experiment and verdict. Reproduction records exact SHA, environment, command, seed, dependency and browser identities, signature and typed outcome. Exit 126/127, signals, timeout and unrelated failure are not proof of target regression. Reuse existing execution machinery; no second watcher or automated checkout.

Require a failing control and passing intervention under comparable conditions, with reversal where safe, before promoting deterministic causal claims. A test disabled by the intervention is not a fix. For external infrastructure causes use direct authoritative matching evidence; record why reproduction or commit boundary is not applicable.

Evidence levels: observed, localized, bounded (when applicable), reproduced, mechanism verified, fix verified. Model agreement cannot promote causal evidence. Fix verification requires relevant named ordinary execution and canonical CI proof. Scoped delivery and global green CI are separate verdicts.

## Acceptance and operational boundaries

Each card records exact canonical baseline, overlap review, actual test commands and exit codes, old-fail/new-pass or independent oracle, negative fixtures, independent review and origin/mirror publication evidence. Mock GH and inference for deterministic tests. Preserve bounded log reads, redact evidence before persistence or inference, never send secrets. Free-only optional analysis uses existing pool and quarantine, never paid fallback. Do not create another watcher, weaken publication guards, or mutate landing checkout.

Further causal ledger and reproduction evidence integration are planned, not claimable merely from this document. Verify existing source and King ownership before decomposition.
