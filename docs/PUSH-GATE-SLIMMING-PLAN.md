# Push gate slimming plan

Status: superseded in part by PEWORK-1402. The push gate no longer runs the whole unit suite (see [testing](TESTING.md)); the measurements and the rest of the plan below are historical.

## Where the time goes

The push gate (`scripts/gate-push.mjs`) runs the whole unit suite (`npm test`, about 812 files) and then `test:performance`. The numbers below come from the four unit shards of hosted CI run 12 (sum of per-file durations, so they are comparable between files but not wall clock).

| Area                                  | Files | Seconds | Share |
| ------------------------------------- | ----: | ------: | ----: |
| `scripts/__tests__` (process tooling) |   138 |    1050 |   59% |
| `src/**` (the product)                |   677 |     743 |   41% |

Concentration: the top 10 files are 39% of all time, the top 25 are 60%, the top 50 are 75%, the top 100 are 88%.

Costliest files (seconds): publication-batch 126, tv-rl-deconvolution 122, landing-crash 102, merge-takeover-guard 97, publish-main-ssh 56, free-model-pool 44, task-start 43, free-model-kilo 40, ph-lock 40, protection-profile 35, publication-guard 32, architecture-smudge-union-allocation 32, lasso-prompt 31, chart-seam-torture 31, smudgePickupFuzz 30, main-worktree-guard 29.

Of the top 16, twelve are process or git tooling tests that spawn real processes and repositories. They protect the landing machinery, not the editor.

## Principle

The push gate is a smoke screen for the pushed tree, not the proof. The full suite already runs in hosted CI, sharded, on the published SHA. One gate per machine stays as it is. What changes is what that one gate runs.

## What is already done and what other cards own

- Done 17 Dec: `test:meta` is the gate's first command (seconds) and failing test files are listed at the end of a failed run.
- PEWORK-947 owns the worker share for the same gate (up to 65 percent of the machine; measured wall time 35 to 40 minutes on a 12-core 7.8 GB host versus about 19 on this Mac). PEWORK-949 owns the heavy-slot queue. This plan must not duplicate them: it changes only WHICH tests the gate runs and WHEN, so the gains multiply.
- Safety argument for every item below: a test dropped from the push gate must run in hosted CI on the published SHA, and a test moved to a faster position keeps running. A skip is a decision with a CI owner.

## Proposal, in order of cost and risk

1. **Gate = typecheck + build + critical set** (cheap, one line in `PUSH_GATE_COMMANDS`). The first step, `test:meta`, is already in.
   Critical set: every `src/**` test file except a named slow list, plus the meta-tests that fail on registration drift (`test-write-boundaries`, `suite-budgets`, `e2e-timeout-contract`, `docs-index`, `tool-descriptions`, the census tests). Those meta-tests are fast and caused most of the publish failures seen on 17 Dec.
2. **Process-tooling tests run only when they can have changed**: select `scripts/__tests__/*` files by a dependency map from `scripts/**` paths touched since the last published SHA (vitest `--changed <sha>` is the cheap start). A change under `scripts/lib/publication*` runs the publication tests; an editor-only change runs none of them. Full set stays in CI.
3. **Move the long-tail property and fuzz tests to a `slow` project** that CI runs and the gate skips: tv-rl-deconvolution, chart-seam-torture, smudgePickupFuzz, smudge-engine.property, architecture-smudge-union-allocation. They guard numerics, so CI must keep them; a local publish need not wait 4 minutes for them.
4. **Shard what stays**: not needed on one machine if 1 to 3 land. Expected gate: about 1.5 to 3 minutes of test time instead of about 19.
5. **Make the gate report all failures, not the first**: run with `--bail=0`, print the failing file list on the last line of the publish log. Today the wrapper prints only "the push gate failed with exit 1", so each cycle hides the next failure.

## Guardrails

- Whatever the gate skips must still run in CI on the published SHA; a skipped test is a decision with a CI owner, not a deletion.
- The skip list is a checked-in file with a test that fails if a listed path no longer exists, and a test that fails if a file over a time budget is in neither list. No citation by line number.
- Do not reduce coverage floors or touch the e2e shards here.

## Not in this plan

Pool and worker counts, shard rebalancing and heavy-slot locking belong to the parallelism work in progress. Re-measure after it lands before choosing the exact slow list.

## Measuring again

Download the unit blobs of a pinned run (`gh run download <run> -n unit-blob-...`), merge with `vitest --merge-reports=<dir> --reporter=json`, and sum `endTime - startTime` per file.
