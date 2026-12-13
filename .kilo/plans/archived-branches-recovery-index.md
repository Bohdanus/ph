# Archived branches with unreviewed patches

Recovery index, generated 2026-12-13 after the stale-worktree disposal. Worktrees were removed with `npm run dispose`;
their commits are retained as `refs/archive/<date>/<branch>` (snapshot of uncommitted work) or `refs/keep/disposed/<branch>`.
830 distinct archived branches; 212 carry patches that `git cherry origin/main` does not find on main.
The other 618 are merged or patch-equivalent and need nothing.

## Problem

Useful work may sit in these refs without an owner. The overlap test is a heuristic: a patch that landed squashed or
edited still counts as unique, and a branch that was superseded by a different implementation conflicts with main
instead of matching it. Nothing here has been content-reviewed; the 2026-12-13 salvage pass reviewed only the
recent branches (see King PEWORK-233).

## How to review one

```bash
git log --oneline origin/main..<ref>     # unique commits
git diff --stat $(git merge-base origin/main <ref>) <ref>
git merge-tree --write-tree origin/main <ref>   # conflicts against current main
git branch <name> <ref>                         # restore it, then use a task worktree
```

Land reviewed work only through `npm run main:landing`, and record the verdict on PEWORK-233.

## Branches, newest tip first

| Tip | Patches | Files | Branch | Ref kind | Subject |
|---|---|---|---|---|---|
| 2026-12-13 | 26 | 9 | `task/history-disabled-blank-root-e2e-20261029` | archive | Archive working state for task/history-disabled-blank-root-e2e-20261029 (2026- |
| 2026-12-13 | 25 | 48 | `docs/chat-search-routing-20261030` | archive | Archive working state for docs/chat-search-routing-20261030 (2026-12-13T12:16: |
| 2026-12-13 | 21 | 42 | `doc/free-models-concurrent-work-issue` | archive | Archive working state for doc/free-models-concurrent-work-issue (2026-12-13T12 |
| 2026-12-13 | 17 | 34 | `task/overnight-crop-history-20261030` | archive | Archive working state for task/overnight-crop-history-20261030 (2026-12-13T12: |
| 2026-12-13 | 16 | 95 | `task/overnight-hardening-origin-20261105` | archive | Archive working state for task/overnight-hardening-origin-20261105 (2026-12-13 |
| 2026-12-13 | 15 | 166 | `task/e2e-hardening-next-20261105` | archive | Archive working state for task/e2e-hardening-next-20261105 (2026-12-13T12:12:1 |
| 2026-12-13 | 13 | 9 | `task/small-caps-reopen-20261106` | archive | Archive working state for task/small-caps-reopen-20261106 (2026-12-13T12:11:49 |
| 2026-12-13 | 12 | 14 | `task/e2e-hardening-main-sync-audit-20261030` | archive | Archive working state for task/e2e-hardening-main-sync-audit-20261030 (2026-12 |
| 2026-12-13 | 11 | 14 | `fix/pull-main-merge-20261029` | archive | Archive working state for fix/pull-main-merge-20261029 (2026-12-13T12:18:21.41 |
| 2026-12-13 | 10 | 30 | `docs/groq-docs-audit-20261030` | archive | Archive working state for docs/groq-docs-audit-20261030 (2026-12-13T12:17:32.9 |
| 2026-12-13 | 10 | 21 | `fix/e2e-cron-20261106` | archive | Archive working state for fix/e2e-cron-20261106 (2026-12-13T12:11:22.918Z) |
| 2026-12-13 | 10 | 31 | `research/lost-work-deleted-before-merge` | archive | Archive working state for research/lost-work-deleted-before-merge (2026-12-13T |
| 2026-12-13 | 10 | 30 | `task/codex-stale-sweep-20261030` | archive | Archive working state for task/codex-stale-sweep-20261030 (2026-12-13T12:17:19 |
| 2026-12-13 | 10 | 65 | `task/overnight-stale-salvage-20261030` | archive | Archive working state for task/overnight-stale-salvage-20261030 (2026-12-13T12 |
| 2026-12-13 | 9 | 23 | `feat/chat-search-script` | archive | Archive working state for feat/chat-search-script (2026-12-13T12:16:27.972Z) |
| 2026-12-13 | 9 | 24 | `fix/feature1-chat-search-20261030` | archive | Archive working state for fix/feature1-chat-search-20261030 (2026-12-13T12:16: |
| 2026-12-13 | 9 | 20 | `fix/kilo-429-rotation` | archive | Archive working state for fix/kilo-429-rotation (2026-12-13T12:16:55.172Z) |
| 2026-12-13 | 9 | 23 | `task/free-chat-search-script-20261030` | archive | Archive working state for task/free-chat-search-script-20261030 (2026-12-13T12 |
| 2026-12-13 | 9 | 28 | `task/test-unit-hardening-20261029` | archive | Archive working state for task/test-unit-hardening-20261029 (2026-12-13T12:17: |
| 2026-12-13 | 8 | 8 | `fix/small-caps-compositor-retry-20261107` | archive | Archive working state for fix/small-caps-compositor-retry-20261107 (2026-12-13 |
| 2026-12-13 | 8 | 49 | `task/e2e-hardening-fresh-20261109` | archive | Archive working state for task/e2e-hardening-fresh-20261109 (2026-12-13T12:04: |
| 2026-12-13 | 8 | 49 | `test/e2e-committed-text-proof-20261110` | archive | Archive working state for test/e2e-committed-text-proof-20261110 (2026-12-13T1 |
| 2026-12-13 | 7 | 16 | `docs/paragraph-overflow-handoff-20261028` | archive | Archive working state for docs/paragraph-overflow-handoff-20261028 (2026-12-13 |
| 2026-12-13 | 7 | 22 | `e2e-hardening-20261029` | archive | Archive working state for e2e-hardening-20261029 (2026-12-13T12:18:25.508Z) |
| 2026-12-13 | 7 | 32 | `task/salvage-origin-linux-snapshot-ci-20261105` | archive | Archive working state for task/salvage-origin-linux-snapshot-ci-20261105 (2026 |
| 2026-12-13 | 7 | 7 | `task/small-caps-parity-harvest-20261107` | archive | Archive working state for task/small-caps-parity-harvest-20261107 (2026-12-13T |
| 2026-12-13 | 6 | 20 | `fix/free-model-sweep-arm-20261029` | archive | Archive working state for fix/free-model-sweep-arm-20261029 (2026-12-13T12:18: |
| 2026-12-13 | 6 | 5 | `fix/overnight-hardening-20261110` | archive | Archive working state for fix/overnight-hardening-20261110 (2026-12-13T12:03:5 |
| 2026-12-13 | 6 | 5 | `task/codex-vscode-chat-search-20261101` | archive | Archive working state for task/codex-vscode-chat-search-20261101 (2026-12-13T1 |
| 2026-12-13 | 6 | 3 | `task/daily-stale-harvest-retry-20261115` | archive | Archive working state for task/daily-stale-harvest-retry-20261115 (2026-12-13T |
| 2026-12-13 | 6 | 51 | `task/overnight-salvage-hardening-20261105` | archive | Archive working state for task/overnight-salvage-hardening-20261105 (2026-12-1 |
| 2026-12-13 | 6 | 17 | `task/stale-workfollowup-audit-20261107` | archive | Archive working state for task/stale-workfollowup-audit-20261107 (2026-12-13T1 |
| 2026-12-13 | 5 | 38 | `fix/e2e-cron-20261114` | archive | Archive working state for fix/e2e-cron-20261114 (2026-12-13T11:49:35.101Z) |
| 2026-12-13 | 5 | 32 | `task/orchestration-machinery-e269-20261116` | archive | Archive working state for task/orchestration-machinery-e269-20261116 (2026-12- |
| 2026-12-13 | 5 | 33 | `task/stale-work-followup-20261107` | archive | Archive working state for task/stale-work-followup-20261107 (2026-12-13T12:06: |
| 2026-12-13 | 5 | 8 | `task/tool-docs-salvage-current-20261110` | archive | Archive working state for task/tool-docs-salvage-current-20261110 (2026-12-13T |
| 2026-12-13 | 4 | 4 | `audit/orchestrator-takeover-20261102` | archive | Archive working state for audit/orchestrator-takeover-20261102 (2026-12-13T12: |
| 2026-12-13 | 4 | 3 | `audit/pipeline-continuation-20261111` | archive | Archive working state for audit/pipeline-continuation-20261111 (2026-12-13T12: |
| 2026-12-13 | 4 | 0 | `salvage/systemic-marquee-20261117` | archive | Archive working state for salvage/systemic-marquee-20261117 (2026-12-13T11:44: |
| 2026-12-13 | 4 | 8 | `task/daily-harvest-sync-20261115-run2` | archive | Archive working state for task/daily-harvest-sync-20261115-run2 (2026-12-13T11 |
| 2026-12-13 | 4 | 10 | `task/history-migration-ph93-latest-main-20261115` | archive | Archive working state for task/history-migration-ph93-latest-main-20261115 (20 |
| 2026-12-13 | 3 | 3 | `fix/ci-root-causes` | archive | Archive working state for fix/ci-root-causes (2026-12-13T11:33:39.700Z) |
| 2026-12-13 | 3 | 7 | `fix/opencode-free-compute-20261107-1036` | archive | Archive working state for fix/opencode-free-compute-20261107-1036 (2026-12-13T |
| 2026-12-13 | 3 | 3 | `task/daily-harvest-finalize-20261122` | archive | Archive working state for task/daily-harvest-finalize-20261122 (2026-12-13T12: |
| 2026-12-13 | 3 | 3 | `task/daily-harvest-land-20261122` | archive | Archive working state for task/daily-harvest-land-20261122 (2026-12-13T12:30:0 |
| 2026-12-13 | 3 | 8 | `task/e2e-hardening-chat-harvest-20261107` | archive | Archive working state for task/e2e-hardening-chat-harvest-20261107 (2026-12-13 |
| 2026-12-13 | 3 | 3 | `task/gpt-dots-orchestration-origin-ci-fix-20261202` | archive | Archive working state for task/gpt-dots-orchestration-origin-ci-fix-20261202 ( |
| 2026-12-13 | 3 | 7 | `task/groq-key-rotation-20261104` | archive | Archive working state for task/groq-key-rotation-20261104 (2026-12-13T12:13:42 |
| 2026-12-13 | 3 | 24 | `task/linux-e2e-wip-snapshot-20261104` | archive | Archive working state for task/linux-e2e-wip-snapshot-20261104 (2026-12-13T12: |
| 2026-12-13 | 3 | 5 | `task/restore-win-platform-gate-20261202-20261202` | archive | Archive working state for task/restore-win-platform-gate-20261202-20261202 (20 |
| 2026-12-13 | 3 | 4 | `task/script-suite-failure-audit-20261114` | archive | Archive working state for task/script-suite-failure-audit-20261114 (2026-12-13 |
| 2026-12-13 | 3 | 9 | `task/stale-workfollowup-latest-main-20261107` | archive | Archive working state for task/stale-workfollowup-latest-main-20261107 (2026-1 |
| 2026-12-13 | 3 | 2 | `task/systemic-hardening-20261111-codex` | archive | Archive working state for task/systemic-hardening-20261111-codex (2026-12-13T1 |
| 2026-12-13 | 2 | 4 | `audit/free-model-routing-hardening-20261102` | archive | Archive working state for audit/free-model-routing-hardening-20261102 (2026-12 |
| 2026-12-13 | 2 | 5 | `audit/pipeline-high-signal-20261104` | archive | Archive working state for audit/pipeline-high-signal-20261104 (2026-12-13T12:1 |
| 2026-12-13 | 2 | 1 | `audit/workspace-recovery-20261104` | archive | Archive working state for audit/workspace-recovery-20261104 (2026-12-13T12:13: |
| 2026-12-13 | 2 | 7 | `docs/photoshop-docs-hardening-20261030` | archive | Archive working state for docs/photoshop-docs-hardening-20261030 (2026-12-13T1 |
| 2026-12-13 | 2 | 16 | `fix/e2e-cron-20261117` | archive | Archive working state for fix/e2e-cron-20261117 (2026-12-13T11:48:45.349Z) |
| 2026-12-13 | 2 | 4 | `fix/opencode-free-limit-source-exhaustion-20261108` | archive | Archive working state for fix/opencode-free-limit-source-exhaustion-20261108 ( |
| 2026-12-13 | 2 | 10 | `fix/skills-hardening-review-20261110` | archive | Archive working state for fix/skills-hardening-review-20261110 (2026-12-13T12: |
| 2026-12-13 | 2 | 5 | `fix/small-caps-compositor-status-20261107` | archive | Archive working state for fix/small-caps-compositor-status-20261107 (2026-12-1 |
| 2026-12-13 | 2 | 15 | `salvage/e2e-tool-spec-salvage-20261030` | archive | Archive working state for salvage/e2e-tool-spec-salvage-20261030 (2026-12-13T1 |
| 2026-12-13 | 2 | 16 | `task/agent-handoff-clean-20261201-20261201` | archive | Archive working state for task/agent-handoff-clean-20261201-20261201 (2026-12- |
| 2026-12-13 | 2 | 16 | `task/agent-handoff-final-20261201-20261201` | archive | Archive working state for task/agent-handoff-final-20261201-20261201 (2026-12- |
| 2026-12-13 | 2 | 1 | `task/daily-salvage-hardening-20261114-codex` | archive | Archive working state for task/daily-salvage-hardening-20261114-codex (2026-12 |
| 2026-12-13 | 2 | 1 | `task/daily-salvage-hardening-20261117` | archive | Archive working state for task/daily-salvage-hardening-20261117 (2026-12-13T11 |
| 2026-12-13 | 2 | 4 | `task/daily-salvage-next-20261115` | archive | Archive working state for task/daily-salvage-next-20261115 (2026-12-13T11:53:4 |
| 2026-12-13 | 2 | 1 | `task/daily-stale-harvest-20261115` | archive | Archive working state for task/daily-stale-harvest-20261115 (2026-12-13T12:30: |
| 2026-12-13 | 2 | 1 | `task/documented-hardening-next-20261114` | archive | Archive working state for task/documented-hardening-next-20261114 (2026-12-13T |
| 2026-12-13 | 2 | 32 | `task/e2e-cron-harvest-review-20261125` | archive | Archive working state for task/e2e-cron-harvest-review-20261125 (2026-12-13T11 |
| 2026-12-13 | 2 | 3 | `task/fix-e2e-platform-scope-20261202-20261202` | archive | Archive working state for task/fix-e2e-platform-scope-20261202-20261202 (2026- |
| 2026-12-13 | 2 | 18 | `task/free-model-policy-salvage-20261109-1238` | archive | Archive working state for task/free-model-policy-salvage-20261109-1238 (2026-1 |
| 2026-12-13 | 2 | 2 | `task/free-model-validator-groq-keys-20261102` | archive | Archive working state for task/free-model-validator-groq-keys-20261102 (2026-1 |
| 2026-12-13 | 2 | 4 | `task/free-subagent-revalidation-20261117` | archive | Archive working state for task/free-subagent-revalidation-20261117 (2026-12-13 |
| 2026-12-13 | 2 | 2 | `task/gpt-dots-orchestration-docs-only-20261202` | archive | Archive working state for task/gpt-dots-orchestration-docs-only-20261202 (2026 |
| 2026-12-13 | 2 | 2 | `task/gpt-dots-orchestration-origin-20261202` | archive | Archive working state for task/gpt-dots-orchestration-origin-20261202 (2026-12 |
| 2026-12-13 | 2 | 15 | `task/handoff-139-doc-archive-20261031` | archive | Archive working state for task/handoff-139-doc-archive-20261031 (2026-12-13T12 |
| 2026-12-13 | 2 | 17 | `task/handoff-140-google-tag-optin-20261101` | archive | Archive working state for task/handoff-140-google-tag-optin-20261101 (2026-12- |
| 2026-12-13 | 2 | 23 | `task/history-migration-raster-quarter-turn-20261122` | archive | Archive working state for task/history-migration-raster-quarter-turn-20261122  |
| 2026-12-13 | 2 | 13 | `task/linux-e2e-current-main-20261104` | archive | Archive working state for task/linux-e2e-current-main-20261104 (2026-12-13T12: |
| 2026-12-13 | 2 | 1 | `task/main-recovery-task-start-20261205` | archive | Archive working state for task/main-recovery-task-start-20261205 (2026-12-13T1 |
| 2026-12-13 | 2 | 6 | `task/nohooks-optout-20261204` | archive | Archive working state for task/nohooks-optout-20261204 (2026-12-13T12:29:43.16 |
| 2026-12-13 | 2 | 6 | `task/nohooks-optout-retry-20261204` | archive | Archive working state for task/nohooks-optout-retry-20261204 (2026-12-13T12:29 |
| 2026-12-13 | 2 | 17 | `task/origin-main-reconciliation-20261202` | archive | Archive working state for task/origin-main-reconciliation-20261202 (2026-12-13 |
| 2026-12-13 | 2 | 29 | `task/repair-ci-orchestration-20261201-20261201` | archive | Archive working state for task/repair-ci-orchestration-20261201-20261201 (2026 |
| 2026-12-13 | 2 | 2 | `task/secret-redaction-regression-20261107` | archive | Archive working state for task/secret-redaction-regression-20261107 (2026-12-1 |
| 2026-12-13 | 2 | 25 | `task/skills-hardening-stale-salvage-20261203-20261203` | archive | Archive working state for task/skills-hardening-stale-salvage-20261203-2026120 |
| 2026-12-13 | 2 | 4 | `task/stale-archive-board-lock-fix-20261122` | archive | Archive working state for task/stale-archive-board-lock-fix-20261122 (2026-12- |
| 2026-12-13 | 2 | 4 | `task/stale-archive-board-lock-landing-20261123` | archive | Archive working state for task/stale-archive-board-lock-landing-20261123 (2026 |
| 2026-12-13 | 2 | 3 | `task/stale-auto-merge-harvest-20261111-codex` | archive | Archive working state for task/stale-auto-merge-harvest-20261111-codex (2026-1 |
| 2026-12-13 | 2 | 8 | `task/stale-auto-merge-harvest-20261112-codex` | archive | Archive working state for task/stale-auto-merge-harvest-20261112-codex (2026-1 |
| 2026-12-13 | 2 | 41 | `task/test-unit-hardening-20261106` | archive | Archive working state for task/test-unit-hardening-20261106 (2026-12-13T12:05: |
| 2026-12-13 | 2 | 17 | `task/toolbar-first-paint-fit-salvage-20261106` | archive | Archive working state for task/toolbar-first-paint-fit-salvage-20261106 (2026- |
| 2026-12-13 | 2 | 3 | `task/unit-test-hardening-20261115` | archive | Archive working state for task/unit-test-hardening-20261115 (2026-12-13T11:53: |
| 2026-12-13 | 2 | 5 | `task/unit-test-hardening-20261127` | archive | Archive working state for task/unit-test-hardening-20261127 (2026-12-13T11:34: |
| 2026-12-13 | 2 | 1 | `task/windows-platform-ci-path-aliases-20261202` | archive | Archive working state for task/windows-platform-ci-path-aliases-20261202 (2026 |
| 2026-12-13 | 1 | 10 | `audit/orchestration-machinery-20261127` | archive | Archive working state for audit/orchestration-machinery-20261127 (2026-12-13T1 |
| 2026-12-13 | 1 | 1 | `audit/overnight-hardening-20261106` | archive | Archive working state for audit/overnight-hardening-20261106 (2026-12-13T12:11 |
| 2026-12-13 | 1 | 4 | `docs/hardening-photoshop-tools-20261107` | archive | Archive working state for docs/hardening-photoshop-tools-20261107 (2026-12-13T |
| 2026-12-13 | 1 | 4 | `e2e-hardening-strat-20261102` | archive | Archive working state for e2e-hardening-strat-20261102 (2026-12-13T12:13:22.37 |
| 2026-12-13 | 1 | 4 | `e2e-hardening-wave2-20261102` | archive | Archive working state for e2e-hardening-wave2-20261102 (2026-12-13T12:13:46.66 |
| 2026-12-13 | 1 | 5 | `fix/e2e-hardening-20261203` | archive | Archive working state for fix/e2e-hardening-20261203 (2026-12-13T12:53:16.037Z |
| 2026-12-13 | 1 | 0 | `fix/e2e-hardening-merge` | archive | Archive working state for fix/e2e-hardening-merge (2026-12-13T11:45:16.743Z) |
| 2026-12-13 | 1 | 3 | `fix/feature1-chat-search-tests-2` | archive | Archive working state for fix/feature1-chat-search-tests-2 (2026-12-13T12:15:3 |
| 2026-12-13 | 1 | 2 | `fix/feature2-free-chat-search` | archive | Archive working state for fix/feature2-free-chat-search (2026-12-13T12:16:44.3 |
| 2026-12-13 | 1 | 3 | `fix/feature3-free-web-research-2` | archive | Archive working state for fix/feature3-free-web-research-2 (2026-12-13T12:15:4 |
| 2026-12-13 | 1 | 2 | `fix/feature4-enhanced-chat-search` | archive | Archive working state for fix/feature4-enhanced-chat-search (2026-12-13T12:16: |
| 2026-12-13 | 1 | 2 | `fix/handoff-priorities-20261031` | archive | Archive working state for fix/handoff-priorities-20261031 (2026-12-13T12:16:06 |
| 2026-12-13 | 1 | 2 | `fix/mjs-lint-gate` | archive | Archive working state for fix/mjs-lint-gate (2026-12-13T12:15:53.155Z) |
| 2026-12-13 | 1 | 9 | `fix/model-first-free-routing-20261112` | archive | Archive working state for fix/model-first-free-routing-20261112 (2026-12-13T12 |
| 2026-12-13 | 1 | 3 | `fix/opencode-multiple-error-quota-20261109` | archive | Archive working state for fix/opencode-multiple-error-quota-20261109 (2026-12- |
| 2026-12-13 | 1 | 5 | `fix/orchestration-audit-valid-issues-20261109` | archive | Archive working state for fix/orchestration-audit-valid-issues-20261109 (2026- |
| 2026-12-13 | 1 | 2 | `fix/orchestration-findings-20261112` | archive | Archive working state for fix/orchestration-findings-20261112 (2026-12-13T11:5 |
| 2026-12-13 | 1 | 7 | `fix/pipeline-skill-low-cost-20261122` | archive | Archive working state for fix/pipeline-skill-low-cost-20261122 (2026-12-13T11: |
| 2026-12-13 | 1 | 2 | `fix/skills-readme-update` | archive | Archive working state for fix/skills-readme-update (2026-12-13T12:15:05.528Z) |
| 2026-12-13 | 1 | 9 | `fix/small-caps-compositor-status-20261106` | archive | Archive working state for fix/small-caps-compositor-status-20261106 (2026-12-1 |
| 2026-12-13 | 1 | 2 | `research/photoshop-ux-drift-20261119` | archive | Archive working state for research/photoshop-ux-drift-20261119 (2026-12-13T11: |
| 2026-12-13 | 1 | 3 | `review/fix-feature3-free-web-research-rigorous` | archive | Archive working state for review/fix-feature3-free-web-research-rigorous (2026 |
| 2026-12-13 | 1 | 6 | `salvage/hidpi-overlay-clear-20261110` | archive | Archive working state for salvage/hidpi-overlay-clear-20261110 (2026-12-13T12: |
| 2026-12-13 | 1 | 3 | `salvage/windows-platform-ci-20261112` | archive | Archive working state for salvage/windows-platform-ci-20261112 (2026-12-13T12: |
| 2026-12-13 | 1 | 8 | `task/ci-failure-analyzer-20261203` | archive | Archive working state for task/ci-failure-analyzer-20261203 (2026-12-13T12:51: |
| 2026-12-13 | 1 | 5 | `task/conversation-loose-ends-20261106` | archive | Archive working state for task/conversation-loose-ends-20261106 (2026-12-13T12 |
| 2026-12-13 | 1 | 16 | `task/crop-replacement-cleanup-20261205-20261205` | archive | Archive working state for task/crop-replacement-cleanup-20261205-20261205 (202 |
| 2026-12-13 | 1 | 8 | `task/docs-photoshop-hardening-20261107` | archive | Archive working state for task/docs-photoshop-hardening-20261107 (2026-12-13T1 |
| 2026-12-13 | 1 | 4 | `task/docs-stale-audit-20261107` | archive | Archive working state for task/docs-stale-audit-20261107 (2026-12-13T12:14:49. |
| 2026-12-13 | 1 | 1 | `task/draw-preview-rebuild-investigation-20261111` | archive | Archive working state for task/draw-preview-rebuild-investigation-20261111 (20 |
| 2026-12-13 | 1 | 0 | `task/e2e-hardening-review-sync-20261124` | archive | Archive working state for task/e2e-hardening-review-sync-20261124 (2026-12-13T |
| 2026-12-13 | 1 | 1 | `task/e2e-hidpi-roundtrip-review-fix-20261124` | archive | Archive working state for task/e2e-hidpi-roundtrip-review-fix-20261124 (2026-1 |
| 2026-12-13 | 1 | 15 | `task/e2e-history-investigation-20261124` | archive | Archive working state for task/e2e-history-investigation-20261124 (2026-12-13T |
| 2026-12-13 | 1 | 1 | `task/e2e-psd-export-review-20261201-20261201` | archive | Archive working state for task/e2e-psd-export-review-20261201-20261201 (2026-1 |
| 2026-12-13 | 1 | 4 | `task/e2e-timeout-inventory-20261122` | archive | Archive working state for task/e2e-timeout-inventory-20261122 (2026-12-13T11:4 |
| 2026-12-13 | 1 | 3 | `task/ec2-unit-test-offload-20261122` | archive | Archive working state for task/ec2-unit-test-offload-20261122 (2026-12-13T11:4 |
| 2026-12-13 | 1 | 8 | `task/free-model-pool-final-landing-v2-20261110` | archive | Archive working state for task/free-model-pool-final-landing-v2-20261110 (2026 |
| 2026-12-13 | 1 | 2 | `task/free-model-pool-landing-20261110` | archive | Archive working state for task/free-model-pool-landing-20261110 (2026-12-13T12 |
| 2026-12-13 | 1 | 12 | `task/history-migration-continuation-20261121` | archive | Archive working state for task/history-migration-continuation-20261121 (2026-1 |
| 2026-12-13 | 1 | 17 | `task/history-migration-continuation-20261123` | archive | Archive working state for task/history-migration-continuation-20261123 (2026-1 |
| 2026-12-13 | 1 | 3 | `task/history-migration-reconcile-20261114` | archive | Archive working state for task/history-migration-reconcile-20261114 (2026-12-1 |
| 2026-12-13 | 1 | 4 | `task/history-migration-rigorous-20261115` | archive | Archive working state for task/history-migration-rigorous-20261115 (2026-12-13 |
| 2026-12-13 | 1 | 68 | `task/history-text-source-lifecycle-20261114` | archive | Archive working state for task/history-text-source-lifecycle-20261114 (2026-12 |
| 2026-12-13 | 1 | 75 | `task/icon-replacement-20261126` | archive | Archive working state for task/icon-replacement-20261126 (2026-12-13T11:37:25. |
| 2026-12-13 | 1 | 3 | `task/lineheight-keyboard-accessibility-20261107` | archive | Archive working state for task/lineheight-keyboard-accessibility-20261107 (202 |
| 2026-12-13 | 1 | 3 | `task/linux-e2e-harvest-20261102` | archive | Archive working state for task/linux-e2e-harvest-20261102 (2026-12-13T12:14:55 |
| 2026-12-13 | 1 | 40 | `task/loose-end-salvage-20261204-20261204` | archive | Archive working state for task/loose-end-salvage-20261204-20261204 (2026-12-13 |
| 2026-12-13 | 1 | 38 | `task/main-recovery-resilience-20261204` | archive | Archive working state for task/main-recovery-resilience-20261204 (2026-12-13T1 |
| 2026-12-13 | 1 | 2 | `task/model-quarantine-gemma-20261107` | archive | Archive working state for task/model-quarantine-gemma-20261107 (2026-12-13T12: |
| 2026-12-13 | 1 | 4 | `task/open-problem-research-20261107` | archive | Archive working state for task/open-problem-research-20261107 (2026-12-13T12:0 |
| 2026-12-13 | 1 | 1 | `task/origin-branch-salvage-20261115-codex` | archive | Archive working state for task/origin-branch-salvage-20261115-codex (2026-12-1 |
| 2026-12-13 | 1 | 29 | `task/origin-main-sync-20261127` | archive | Archive working state for task/origin-main-sync-20261127 (2026-12-13T11:44:05. |
| 2026-12-13 | 1 | 17 | `task/reclaim-stale-worktrees-20261029` | archive | Archive working state for task/reclaim-stale-worktrees-20261029 (2026-12-13T12 |
| 2026-12-13 | 1 | 3 | `task/release-entry-level-critical-20261127` | archive | Archive working state for task/release-entry-level-critical-20261127 (2026-12- |
| 2026-12-13 | 1 | 4 | `task/root-dirty-history-tests-20261104` | archive | Archive working state for task/root-dirty-history-tests-20261104 (2026-12-13T1 |
| 2026-12-13 | 1 | 7 | `task/root-test-salvage-20261202-20261202` | archive | Archive working state for task/root-test-salvage-20261202-20261202 (2026-12-13 |
| 2026-12-13 | 1 | 6 | `task/salvage-research-20261110-01a1b332` | archive | Archive working state for task/salvage-research-20261110-01a1b332 (2026-12-13T |
| 2026-12-13 | 1 | 1 | `task/salvage-sweep-20261111-codex` | archive | Archive working state for task/salvage-sweep-20261111-codex (2026-12-13T12:02: |
| 2026-12-13 | 1 | 12 | `task/salvage-sweep-continuation-20261111` | archive | Archive working state for task/salvage-sweep-continuation-20261111 (2026-12-13 |
| 2026-12-13 | 1 | 34 | `task/salvage-systemic-continue-20261110` | archive | Archive working state for task/salvage-systemic-continue-20261110 (2026-12-13T |
| 2026-12-13 | 1 | 25 | `task/salvage-systemic-continue-current-main-20261110` | archive | Archive working state for task/salvage-systemic-continue-current-main-20261110 |
| 2026-12-13 | 1 | 6 | `task/skills-hardening-review-20261117` | archive | Archive working state for task/skills-hardening-review-20261117 (2026-12-13T11 |
| 2026-12-13 | 1 | 8 | `task/stale-auto-merge-harvest-current-20261112` | archive | Archive working state for task/stale-auto-merge-harvest-current-20261112 (2026 |
| 2026-12-13 | 1 | 8 | `task/stale-auto-merge-harvest-main-a495-20261112` | archive | Archive working state for task/stale-auto-merge-harvest-main-a495-20261112 (20 |
| 2026-12-13 | 1 | 8 | `task/stale-auto-merge-harvest-main-ad47-20261112` | archive | Archive working state for task/stale-auto-merge-harvest-main-ad47-20261112 (20 |
| 2026-12-13 | 1 | 4 | `task/stale-harvest-continuation-20261116` | archive | Archive working state for task/stale-harvest-continuation-20261116 (2026-12-13 |
| 2026-12-13 | 1 | 2 | `task/stale-roi-followup-20261121` | archive | Archive working state for task/stale-roi-followup-20261121 (2026-12-13T11:47:2 |
| 2026-12-13 | 1 | 14 | `task/stale-root-wip-salvage-20261105` | archive | Archive working state for task/stale-root-wip-salvage-20261105 (2026-12-13T12: |
| 2026-12-13 | 1 | 39 | `task/stale-sweep-current-20261108` | archive | Archive working state for task/stale-sweep-current-20261108 (2026-12-13T12:05: |
| 2026-12-13 | 1 | 26 | `task/stale-sweep-systemic-20261110-codex2` | archive | Archive working state for task/stale-sweep-systemic-20261110-codex2 (2026-12-1 |
| 2026-12-13 | 1 | 33 | `task/stale-sweep-systemic-20261110-codex3` | archive | Archive working state for task/stale-sweep-systemic-20261110-codex3 (2026-12-1 |
| 2026-12-13 | 1 | 5 | `task/systemic-loose-end-remediation-20261204` | archive | Archive working state for task/systemic-loose-end-remediation-20261204 (2026-1 |
| 2026-12-13 | 1 | 28 | `task/test-hardening-20261202` | archive | Archive working state for task/test-hardening-20261202 (2026-12-13T12:54:29.77 |
| 2026-12-13 | 1 | 14 | `task/toolbar-first-paint-fit-20261104` | archive | Archive working state for task/toolbar-first-paint-fit-20261104 (2026-12-13T12 |
| 2026-12-13 | 1 | 23 | `task/unit-test-hardening-20261113` | archive | Archive working state for task/unit-test-hardening-20261113 (2026-12-13T11:59: |
| 2026-12-13 | 1 | 62 | `task/unit-test-hardening-20261119` | archive | Archive working state for task/unit-test-hardening-20261119 (2026-12-13T11:48: |
| 2026-12-13 | 1 | 19 | `task/unit-test-hardening-20261122` | archive | Archive working state for task/unit-test-hardening-20261122 (2026-12-13T12:30: |
| 2026-12-13 | 1 | 2 | `task/unit-test-hardening-20261202` | archive | Archive working state for task/unit-test-hardening-20261202 (2026-12-13T12:55: |
| 2026-12-13 | 1 | 0 | `task/unit-test-hardening-review-20261114` | archive | Archive working state for task/unit-test-hardening-review-20261114 (2026-12-13 |
| 2026-12-13 | 1 | 1 | `task/unmerged-test-hardening-review-20261120` | archive | Archive working state for task/unmerged-test-hardening-review-20261120 (2026-1 |
| 2026-12-13 | 1 | 1 | `task/win-e2e-clean-20261122` | archive | Archive working state for task/win-e2e-clean-20261122 (2026-12-13T11:46:09.982 |
| 2026-12-13 | 1 | 6 | `test/e2e-hardening-20261110` | archive | Archive working state for test/e2e-hardening-20261110 (2026-12-13T12:04:20.239 |
| 2026-12-13 | 1 | 5 | `test/unit-hardening-20261101` | archive | Archive working state for test/unit-hardening-20261101 (2026-12-13T12:14:40.30 |
| 2026-12-13 | 1 | 1 | `verify/history-paint-main-20261122` | archive | Archive working state for verify/history-paint-main-20261122 (2026-12-13T11:46 |
| 2026-12-03 | 1 | 2 | `mirror/dependabot/npm_and_yarn/minor-and-patch-a47d5585ba` | archive | deps: bump the minor-and-patch group across 1 directory with 22 updates |
| 2026-12-03 | 1 | 2 | `origin/dependabot/npm_and_yarn/minor-and-patch-a47d5585ba` | archive | deps: bump the minor-and-patch group across 1 directory with 22 updates |
| 2026-12-02 | 2 | 15 | `fix/e2e-cron-20261127` | archive | Archive working state for fix/e2e-cron-20261127 (2026-12-02T18:22:23.939Z) |
| 2026-12-02 | 2 | 13 | `salvage-test-hardening-20261130` | archive | Archive working state for salvage-test-hardening-20261130 (2026-12-02T18:34:54 |
| 2026-12-02 | 1 | 20 | `task/ci-pipeline-land-20261104` | archive | Archive working state for task/ci-pipeline-land-20261104 (2026-12-02T09:38:03. |
| 2026-12-02 | 1 | 2 | `task/worktree-salvage-disposal-20261115` | archive | Archive working state for task/worktree-salvage-disposal-20261115 (2026-12-02T |
| 2026-12-02 | 1 | 3 | `mirror/dependabot/github_actions/actions/checkout-7` | archive | ci: bump actions/checkout from 4 to 7 |
| 2026-12-02 | 1 | 2 | `mirror/dependabot/github_actions/actions/download-artifact-8` | archive | ci: bump actions/download-artifact from 4 to 8 |
| 2026-12-02 | 1 | 4 | `mirror/dependabot/github_actions/actions/setup-node-6` | archive | ci: bump actions/setup-node from 4 to 6 |
| 2026-12-02 | 1 | 3 | `mirror/dependabot/github_actions/actions/upload-artifact-7` | archive | ci: bump actions/upload-artifact from 4 to 7 |
| 2026-12-02 | 1 | 2 | `mirror/dependabot/npm_and_yarn/pixelmatch-8.0.0` | archive | deps: bump pixelmatch from 7.2.0 to 8.0.0 |
| 2026-12-02 | 1 | 3 | `origin/dependabot/github_actions/actions/checkout-7` | archive | ci: bump actions/checkout from 4 to 7 |
| 2026-12-02 | 1 | 2 | `origin/dependabot/github_actions/actions/download-artifact-8` | archive | ci: bump actions/download-artifact from 4 to 8 |
| 2026-12-02 | 1 | 4 | `origin/dependabot/github_actions/actions/setup-node-6` | archive | ci: bump actions/setup-node from 4 to 6 |
| 2026-12-02 | 1 | 3 | `origin/dependabot/github_actions/actions/upload-artifact-7` | archive | ci: bump actions/upload-artifact from 4 to 7 |
| 2026-12-02 | 1 | 2 | `origin/dependabot/npm_and_yarn/pixelmatch-8.0.0` | archive | deps: bump pixelmatch from 7.2.0 to 8.0.0 |
| 2026-12-01 | 2 | 9 | `task/agent-handoff-review-20261201` | archive | Archive working state for task/agent-handoff-review-20261201 (2026-12-01T17:30 |
| 2026-12-01 | 2 | 23 | `task/stale-marquee-archive-20261122` | archive | Archive working state for task/stale-marquee-archive-20261122 (2026-12-01T17:2 |
| 2026-12-01 | 2 | 8 | `task/stale-marquee-archive-20261122-20261201172257-8ff1f8` | archive | Archive working state for task/stale-marquee-archive-20261122 (2026-12-01T17:2 |
| 2026-12-01 | 2 | 29 | `task/unblock-ahp-landing-20261201-1510-20261201` | archive | Archive working state for task/unblock-ahp-landing-20261201-1510-20261201 (202 |
| 2026-12-01 | 2 | 28 | `task/unblock-ahp-resync-20261201-20261201` | archive | Archive working state for task/unblock-ahp-resync-20261201-20261201 (2026-12-0 |
| 2026-12-01 | 1 | 6 | `doc-hardening-photoshop-tools-20261130` | archive | Archive working state for doc-hardening-photoshop-tools-20261130 (2026-12-01T1 |
| 2026-12-01 | 1 | 66 | `task/origin-main-sync-20261122` | archive | Archive working state for task/origin-main-sync-20261122 (2026-12-01T17:21:54. |
| 2026-12-01 | 1 | 29 | `task-unblock-ahp-landing-20261201-1510-20261201` | keep | Merge main and restore CI push gate |
| 2026-12-01 | 1 | 28 | `task-unblock-ahp-resync-20261201-20261201` | keep | Merge main and restore CI push gate |
| 2026-11-29 | 1 | 15 | `fix-e2e-cron-20261127` | keep | test: rigorous E2E hardening - HiDPI coordinate reconciliation, premultiplied  |
| 2026-11-26 | 3 | 0 | `salvage-systemic-marquee-20261117` | keep | Drop unsupported marquee centering assertion |
| 2026-11-24 | 1 | 32 | `fix-e2e-cron-20261123` | keep | merge: sync main into e2e-cron-20261123 |
| 2026-11-01 | 1 | 2 | `fix/read-only-research-laguna-bug` | archive | fix: read-only-research subagent hardcoded to deprecated Laguna model |
| 2026-10-29 | 2 | 0 | `docs-active-backlog-handoff-20261028` | keep | docs: retire obsolete active backlog checkpoint |
| 2026-10-27 | 2 | 1 | `task-harden-stale-reclaim-20261027` | keep | docs(worktrees): clarify session summary caveat |
| 2026-10-27 | 2 | 1 | `task-harden-stale-reclaim-20261027-g0527a1853` | keep | docs(worktrees): clarify session summary caveat |
