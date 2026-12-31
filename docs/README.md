# Documents

The map. Every tracked document in this repository, the one job it has, and which
document wins when two of them disagree.

The rule is [`DOCUMENTATION.md`](DOCUMENTATION.md). This page is the index.

## Read this first

|                                                                              |                                                                                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [`DOCUMENTATION.md`](DOCUMENTATION.md)                                       | The precedence ladder, the override rule, the single-home rule, platform limits, lifecycle |
| [`OVERRIDES.md`](OVERRIDES.md)                                               | Operator-only register of decisions to depart from Photoshop. **Agents never write here**  |
| [`FEATURES.md`](FEATURES.md)                                                 | What the app can and cannot do, system-wide, against Photoshop                             |
| [`DEVICE-SUPPORT.md`](DEVICE-SUPPORT.md)                                     | Supported desktop/tablet/Retina boundary; handheld phones are out of scope                 |
| [`ARCHITECTURE.md`](ARCHITECTURE.md)                                         | What the code is and how it fits together                                                  |
| [`HISTORY-MIGRATION.md`](HISTORY-MIGRATION.md)                               | Durable-history requirements, sequencing, and operator gates                               |
| [`HISTORY-MIGRATION-NEXT.md`](HISTORY-MIGRATION-NEXT.md)                     | Restart guide: current status contract, loose ends, and next migration sequence            |
| [`HISTORY-MIGRATION-AUDIT-20261107.md`](HISTORY-MIGRATION-AUDIT-20261107.md) | Point-in-time audit of durable-history migration gates and open parity evidence            |
| [`ADOBE-LAYERS-HISTORY.md`](ADOBE-LAYERS-HISTORY.md)                         | Fetched Adobe evidence and processed Layers/History panel summary                          |

The ladder is **operator → Adobe → this repository → judgement**, and the rule belongs to
[`DOCUMENTATION.md`](DOCUMENTATION.md). `AGENTS.md` carries the short form for agents; this page
deliberately carries none of it.

## Contract

| Document                                               | Its one job                                                                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [`PHOTOSHOP-UX.md`](PHOTOSHOP-UX.md)                   | The Tools rail is a clone of Photoshop's Tools panel — the requirement, and the open violations of it            |
| [`TOOLS.md`](TOOLS.md)                                 | The per-tool specification. **Generated** — do not edit; run `npm run docs:tools`                                |
| [`TOOLS-INVENTORY.md`](TOOLS-INVENTORY.md)             | The Adobe Tools-panel tools the rail does **not** have — the complement of `TOOLS.md`, keyed to Adobe's identity |
| [`LAYERS-PANEL.md`](LAYERS-PANEL.md)                   | The Layers panel's requirements and status                                                                       |
| [`LAYER-CREATION-MATRIX.md`](LAYER-CREATION-MATRIX.md) | Per tool and command: what the app does to layers today, against Adobe, with classification and test ids         |
| [`CROP-UX.md`](CROP-UX.md)                             | Crop behavior against Photoshop and the app's retained-pixel recovery contract                                   |
| [`TOOLS-TOO-HARD.md`](TOOLS-TOO-HARD.md)               | Capabilities deliberately not built, so nobody re-audits them                                                    |
| [`ENTRY-LEVEL-WORKFLOWS.md`](ENTRY-LEVEL-WORKFLOWS.md) | Entry-level user scenarios and their executable E2E evidence                                                     |

The ten per-family research notes live outside this directory, one per tool family:
`src/tools/descriptions/selection.notes.md`, `src/tools/descriptions/paint.notes.md`,
`src/tools/descriptions/focus.notes.md`, `src/tools/descriptions/shape.notes.md`,
`src/tools/descriptions/pen.notes.md`, `src/tools/descriptions/type-crop.notes.md`,
`src/tools/descriptions/transform.notes.md`, `src/tools/descriptions/eyedropper-draw.notes.md`,
`src/tools/descriptions/patch.notes.md`, and `src/tools/descriptions/view.notes.md`. They carry
the per-family research notes and the claims `TOOLS.md` deliberately could not source.

And one requirements document outside this directory:
`src/components/ToolbarsRight/Text/TEXT_TOOL_REQUIREMENTS.md`, the Type tool's requirements, in the
same shape as [`LAYERS-PANEL.md`](LAYERS-PANEL.md).

## System

| Document                                                                     | Its one job                                                                   |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [`FEATURES.md`](FEATURES.md)                                                 | Capability inventory against Photoshop, including what the platform cannot do |
| [`ARCHITECTURE.md`](ARCHITECTURE.md)                                         | The store, the layer model, both history systems, rendering, file I/O         |
| [`HISTORY-MIGRATION.md`](HISTORY-MIGRATION.md)                               | The durable-history migration contract and cutover sequence                   |
| [`HISTORY-MIGRATION-AUDIT-20261107.md`](HISTORY-MIGRATION-AUDIT-20261107.md) | Dated audit of durable-history parity gates and open export findings          |

## Architecture decisions and proposals

| Document                                                                                                                   | Its one job                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`adr/0001-multi-document-and-rendering-refactor-sequence.md`](adr/0001-multi-document-and-rendering-refactor-sequence.md) | Proposed sequencing for multi-document support and future rendering work during the history migration            |
| [`MULTI-DOCUMENT-SESSION.md`](MULTI-DOCUMENT-SESSION.md)                                                                   | Proposed `DocumentSession` lifecycle, state split and slice order for opening several images at once             |
| [`DOCUMENT-OPEN-ROUTES.md`](DOCUMENT-OPEN-ROUTES.md)                                                                       | Census of every route that opens or replaces the document, with the open-race findings                           |
| [`PSD-IMPORT-LOSSES.md`](PSD-IMPORT-LOSSES.md)                                                                             | What a PSD import loses, the warning for each loss, and the losses that are silent                               |
| [`PSD-METADATA-QUALIFICATION.md`](PSD-METADATA-QUALIFICATION.md)                                                           | PSD ICC, resolution, Background and independent protection fixture evidence and native capture plan              |
| [`EMBEDDED-SOURCE-QUALIFICATION.md`](EMBEDDED-SOURCE-QUALIFICATION.md)                                                     | Embedded source identity, revision and custody design fixtures; native capture and architecture gates            |
| [`adr/0002-everyday-parity-bar.md`](adr/0002-everyday-parity-bar.md)                                                       | Accepted pixel-difference budget for legacy-vs-durable navigation and export parity                              |
| [`adr/0003-entry-mid-scope.md`](adr/0003-entry-mid-scope.md)                                                               | Accepted entry- and mid-level migration scope, with pro features explicitly deferred                             |
| [`adr/0004-filter-system-hardening.md`](adr/0004-filter-system-hardening.md)                                               | Proposed filter-system hardening, with the PEWORK-153 audit of its claims                                        |
| [`adr/0005-filter-execution-model.md`](adr/0005-filter-execution-model.md)                                                 | Proposed filter execution model (PEWORK-242): measured preview, apply and undo cost, WebGL2 plus checkpoints     |
| [`adr/0006-layer-topology-and-isolated-groups.md`](adr/0006-layer-topology-and-isolated-groups.md)                         | Proposed layer topology (PEWORK-114): node identity, isolated groups, masks, refusals, integration handoff       |
| [`adr/0007-clipping-and-pass-through.md`](adr/0007-clipping-and-pass-through.md)                                           | Proposed clipping runs and pass-through groups (PEWORK-116): topology 1.1, formulas, refusals, PSD table         |
| [`adr/0008-ai-model-download-consent.md`](adr/0008-ai-model-download-consent.md)                                           | Proposed AI model download consent (PEWORK-1025): set manifest, 500,000-byte rule, consent key, session, handoff |
| [`adr/0009-face-selection-poc.md`](adr/0009-face-selection-poc.md)                                                         | Proposed Face Selection PoC (PEWORK-1026): face-oval preview, detector contract, undoable apply, not wired       |
| [`adr/0010-select-background-poc.md`](adr/0010-select-background-poc.md)                                                   | Proposed Select Background POC (PEWORK-158): 255 - foreground, pinned U2-Netp I/O, eval harness                  |
| [`adr/0011-filters-gpu-contract-and-hardening-programme.md`](adr/0011-filters-gpu-contract-and-hardening-programme.md)     | Filters: GPU-only contract, admission, test tiers and the hardening programme (decisions and owner-left items)   |
| [`adr/0001-opus-review-prompt.md`](adr/0001-opus-review-prompt.md)                                                         | The bounded prompt for an independent review of the proposed architecture decision                               |

## Working practice

| Document                                                                                                   | Its one job                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [WINDOWS-GOTCHAS.md](WINDOWS-GOTCHAS.md)                                                                   | Windows command shims, process cleanup, and Git/WSL path mismatches                                                                                        |
| [`../AGENTS.md`](../AGENTS.md)                                                                             | Rules every agent reads first                                                                                                                              |
| [`../MODELS.md`](../MODELS.md)                                                                             | Everyday model/provider policy, safe routing, budget checks, and token-saving research                                                                     |
| [`ORCHESTRATION.md`](ORCHESTRATION.md)                                                                     | Worktrees, delegation, the swarm board, dead-agent recovery                                                                                                |
| [`ORCHESTRATION-V2.md`](ORCHESTRATION-V2.md)                                                               | Proposed crash-safe landing, serialized heavy work, task provisioning and ownership                                                                        |
| [`GPT-DOTS-ORCHESTRATION.md`](GPT-DOTS-ORCHESTRATION.md)                                                   | GPT Dots routing, durable Supabase records, Codex handoffs, and manual end-to-end validation limits                                                        |
| [`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md)                                                         | Codex subagent tools, context, model routing, cost, and shared-worktree rules                                                                              |
| [`KING-CONTEXT-R0.md`](KING-CONTEXT-R0.md)                                                                 | Deterministic compact Supabase context queries and runtime boundary                                                                                        |
| [`KING-RETRIEVAL-R1.md`](KING-RETRIEVAL-R1.md)                                                             | Scoped indexed retrieval, pinned detail and the trusted runtime boundary                                                                                   |
| [`KING-DISPATCH-VALIDATOR.md`](KING-DISPATCH-VALIDATOR.md)                                                 | Read-only dispatch-eligibility check for King work items: snapshot query, edge kinds, exit codes                                                           |
| [`KING-PICKUP-REPORT.md`](KING-PICKUP-REPORT.md)                                                           | Local report of verified pickup reserve and redacted session usage                                                                                         |
| [`SUPABASE-WORKFLOW.md`](SUPABASE-WORKFLOW.md)                                                             | Supabase coordination authority, identity boundaries, and low-token retrieval workflow                                                                     |
| [`HUMAN-WORKFLOW.md`](HUMAN-WORKFLOW.md)                                                                   | Local protection profiles for standalone human and linked agent checkouts                                                                                  |
| [`AGENT-GOTCHAS.md`](AGENT-GOTCHAS.md)                                                                     | Traps that cost sessions time, and the command that avoids each                                                                                            |
| [`GPU-VERIFICATION.md`](GPU-VERIFICATION.md)                                                               | Real-GPU checks on the Mac through the Browser pane: recipe, gotchas, measured limits, harness                                                             |
| [HUMAN-WORKFLOW.md](HUMAN-WORKFLOW.md)                                                                     | Local operator profiles, limits, and worktree rules                                                                                                        |
| [DISPATCH-ADMISSION-ROLLOUT.md](DISPATCH-ADMISSION-ROLLOUT.md)                                             | Database admission enforcement, rollout and legacy dispositions                                                                                            |
| [LANDING-BLOCKER-RECOVERY.md](LANDING-BLOCKER-RECOVERY.md)                                                 | Designated-main escalation, recovery and ticketed landing fence                                                                                            |
| [TOOL-VISIBILITY.md](TOOL-VISIBILITY.md)                                                                   | Temporary tool visibility controls and their scope                                                                                                         |
| [MACHINERY-RISKS.md](MACHINERY-RISKS.md)                                                                   | Prioritized machinery risks, evidence, and safe recovery steps                                                                                             |
| [`implementation/ph-baseline.md`](implementation/ph-baseline.md)                                           | Dated evidence ledger for the PH programme: refs, merged-but-unwired code, first-wave blockers                                                             |
| [`implementation/ph-brush-pencil-qualification.md`](implementation/ph-brush-pencil-qualification.md)       | Brush/Pencil route audit, independent dab RGBA oracle and native capture matrix (PEWORK-1297)                                                              |
| [`evidence/pework-79/README.md`](evidence/pework-79/README.md)                                             | Report-only closure trial for King reconciliation: field contract and the 15 December fixture                                                              |
| [`evidence/pework-416/README.md`](evidence/pework-416/README.md)                                           | First-run chooser and New Document dialog: headless screenshots, light/dark/tablet                                                                         |
| [`evidence/pework-1432/README.md`](evidence/pework-1432/README.md)                                         | Two photographs opened through the test-only second-photo profile: screenshots and run receipt                                                             |
| [`implementation/ph-defringe-filter.md`](implementation/ph-defringe-filter.md)                             | Reduce Color Fringing (PEWORK-272) under ADR 0011 D9: GPU path, integer algo 1, quality contract, end-to-end spec                                          |
| [`implementation/ph-matting-knn.md`](implementation/ph-matting-knn.md)                                     | Non-local KNN soft anchors for the matting solver (PEWORK-296): loop baseline, model, cost, audit                                                          |
| [`implementation/ph-marquee-mode-qualification.md`](implementation/ph-marquee-mode-qualification.md)       | PEWORK-1304: exact hard-mask fixture, mounted marquee modifier and history evidence, native capture matrix                                                 |
| [`implementation/ph-fade.md`](implementation/ph-fade.md)                                                   | Fade arithmetic (PEWORK-249a): blend-then-mask utility, mode list, rounding, what is not built                                                             |
| [`implementation/ph-tonal-preview-cost.md`](implementation/ph-tonal-preview-cost.md)                       | Measured live-preview cost of the tonal tools and Sponge (PEWORK-397); decision deferred                                                                   |
| [`implementation/ph-decode-entrypoints.md`](implementation/ph-decode-entrypoints.md)                       | Decode audit (PEWORK-211): 8-bit decode sites by open, drop and paste; what a 16-bit file meets                                                            |
| [`implementation/ph-autosave-admission.md`](implementation/ph-autosave-admission.md)                       | Autosave preallocation/settlement contract (PEWORK-1641), existing custody and qualification                                                               |
| [`implementation/ph-color-replacement-memory.md`](implementation/ph-color-replacement-memory.md)           | Color Replacement (PEWORK-1367): typed-array bytes per pixel, the 8,388,608-pixel cap and its console-only refusal                                         |
| [`implementation/ph-shape-stroke-qualification.md`](implementation/ph-shape-stroke-qualification.md)       | Shape stroke envelope fixtures and native qualification plan (PEWORK-1324)                                                                                 |
| [`implementation/ph-gpu-verification-harness.md`](implementation/ph-gpu-verification-harness.md)           | Headless GPU harness (PEWORK-213): launch profiles, tolerance tiers, charts, leak audit, gaps                                                              |
| [`implementation/ph-budget-profiles.md`](implementation/ph-budget-profiles.md)                             | Configured memory budgets, bounded residency, reservations and work scheduling (first slice, no GPU)                                                       |
| [`implementation/ph-history-admission.md`](implementation/ph-history-admission.md)                         | Proposed contract for how new raster results enter the existing history and asset systems                                                                  |
| [`implementation/ph-history-states-qualification.md`](implementation/ph-history-states-qualification.md)   | History States reference (PEWORK-1351): five-edit fixture, native snapshot matrix, replay prefix and asset leases                                          |
| [`implementation/healing-opacity-version-contract.md`](implementation/healing-opacity-version-contract.md) | Healing opacity compatibility proof and proposed versioned stroke contract                                                                                 |
| [`implementation/ph-numerical-contracts.md`](implementation/ph-numerical-contracts.md)                     | Raster and colour contract decisions, existing helper domains, deferred algorithms                                                                         |
| [`implementation/ph-quick-mask-qualification.md`](implementation/ph-quick-mask-qualification.md)           | Quick Mask reference (PEWORK-1355): native fixture matrix, binary/coverage conversion limits and release conditions                                        |
| [`implementation/ph-raster-content-store.md`](implementation/ph-raster-content-store.md)                   | Immutable tile content store: identity, budget, revisions, read sets, codec note                                                                           |
| [`implementation/ph-webgpu-f16-fidelity.md`](implementation/ph-webgpu-f16-fidelity.md)                     | rgba16float bit-fidelity probe, measured per adapter, and the runner each text_11 gate needs                                                               |
| [`implementation/ph-webgpu-prototype-report.md`](implementation/ph-webgpu-prototype-report.md)             | PH-08 WebGPU atlas prototype: slot allocator, epochs, budget; later compositor slices                                                                      |
| [`implementation/ph-webgpu-storage-self-test.md`](implementation/ph-webgpu-storage-self-test.md)           | WebGPU storage-format self-test (PEWORK-212 step C) and measured per-adapter matrices                                                                      |
| [`implementation/ph-worker-capability-report.md`](implementation/ph-worker-capability-report.md)           | PH-07 render-worker prototype: protocol, buffer ownership, failure paths, measured capability report                                                       |
| [`CHAT-ID.md`](CHAT-ID.md)                                                                                 | Resolving the host-native chat ID used in commit trailers                                                                                                  |
| [`NOTION-WORKFLOW.md`](NOTION-WORKFLOW.md)                                                                 | Retired Notion connector guidance retained for historical reference                                                                                        |
| [`KILO.md`](KILO.md)                                                                                       | The agent-facing Kilo config, including the parts no tracked file holds                                                                                    |
| [`CODE-REVIEW.md`](CODE-REVIEW.md)                                                                         | The verbatim prompt and rules for the code review subagent                                                                                                 |
| [`SHARED-SKILLS.md`](SHARED-SKILLS.md)                                                                     | Canonical skill sources, host discovery roots, and generated mirror sync                                                                                   |
| [`TOOLS-RESEARCH-BRIEF.md`](TOOLS-RESEARCH-BRIEF.md)                                                       | The protocol a per-tool-family research agent works under                                                                                                  |
| [`TONAL-ACCUMULATION-MEASUREMENT.md`](TONAL-ACCUMULATION-MEASUREMENT.md)                                   | How to measure Dodge, Burn and Sponge accumulation against Photoshop (PEWORK-165)                                                                          |
| [`TESTING.md`](TESTING.md)                                                                                 | Every gate, what it proves, and what to read when it fails                                                                                                 |
| [`E2E-MIRROR.md`](E2E-MIRROR.md)                                                                           | The `mirror` workflow: broad headless E2E runs and Linux baseline capture                                                                                  |
| [`FREE-REMOTE-COMPUTE.md`](FREE-REMOTE-COMPUTE.md)                                                         | Targeted Linux/ARM64 checks on the project's remote EC2 host                                                                                               |
| [`LESSONS-LEARNED.md`](LESSONS-LEARNED.md)                                                                 | Recurring gotchas with symptom, cause and fix (push gate, fetch refs, docs index, King)                                                                    |
| [`FREE-COMPUTE-OPERATIONS.md`](FREE-COMPUTE-OPERATIONS.md)                                                 | Current free-runner setup, safe credential discovery, and provider-specific checks                                                                         |
| [`NIGHTLY-HARDENING.md`](NIGHTLY-HARDENING.md)                                                             | Bounded manual nightly hardening runner: sentinels, rotating theme, receipts, debt, no-push rules                                                          |
| [`REVIEW-QUEUE-PROPOSAL.md`](REVIEW-QUEUE-PROPOSAL.md)                                                     | Proposal, not applied: review leases, automatic ticket locks, backpressure, reviewer pool                                                                  |
| [`REVIEW-CONTROLLER.md`](REVIEW-CONTROLLER.md)                                                             | Optional legacy review-packet tooling; its fixed 4-free + 1-paid evaluator is not current policy                                                           |
| [`PUBLICATION-GUARD.md`](PUBLICATION-GUARD.md)                                                             | CI-aware main publication guard: outcomes, lease, anonymous CI reads, protected heavy gate                                                                 |
| [`../.kilo/plans/durable-replay-authority.md`](../.kilo/plans/durable-replay-authority.md)                 | The problem-focused implementation plan for the durable replay authority cutover                                                                           |
| [`../.kilo/plans/archived-branches-recovery-index.md`](../.kilo/plans/archived-branches-recovery-index.md) | Archived branches with unreviewed patches: what to recover                                                                                                 |
| [`../README.md`](../README.md)                                                                             | Install, run, test, and the CI jobs — for a new clone                                                                                                      |
| [`WSL-SETUP.md`](WSL-SETUP.md)                                                                             | Set up and run the project inside WSL2 on Windows                                                                                                          |
| [`../e2e/README.md`](../e2e/README.md)                                                                     | The Playwright suite: helpers, conventions, and how to add a spec                                                                                          |
| [`../e2e/MIGRATION-TODO.md`](../e2e/MIGRATION-TODO.md)                                                     | What the history migration left undone, in the e2e suite's own words                                                                                       |
| [`E2E-HARDENING-PLAN.md`](E2E-HARDENING-PLAN.md)                                                           | The e2e hardening campaign: who owns which file, what order, and what not to schedule again                                                                |
| [`PUSH-GATE-SLIMMING-PLAN.md`](PUSH-GATE-SLIMMING-PLAN.md)                                                 | Proposal: what the push gate should run so it stays fast; where the unit-suite time goes and which tests CI alone should own.                              |
| [`PAIN-POINTS-REMEDIATION-PLAN.md`](PAIN-POINTS-REMEDIATION-PLAN.md)                                       | Proposal: remedies for the publishing, CI, board, worktree and documentation-coupling pain points seen on 17 Dec, with what to do first and what to defer. |
| [`CI-ISSUE-DETECTION.md`](../CI-ISSUE-DETECTION.md)                                                        | CI issue detection machinery: config, scripts, and git operations                                                                                          |
| [`CI-ISSUE-DETECTION-PROBLEMS.md`](../CI-ISSUE-DETECTION-PROBLEMS.md)                                      | Open problems in the CI issue detection machinery                                                                                                          |

### Skills

This is the entrypoint for repository procedures. `.skills/<name>.md` is the canonical flat
source; host-discovered copies use `SKILL.md` under the runtime roots listed in
[`SHARED-SKILLS.md`](SHARED-SKILLS.md). Open the discovered skill's runtime `SKILL.md` when a
host has not already loaded it. Current [Codex skill locations](https://learn.chatgpt.com/docs/build-skills)
are `.agents/skills/` in a repository and `~/.agents/skills/` for personal skills. Current
[VS Code Copilot skill locations](https://code.visualstudio.com/docs/agents/reference/agent-skills-reference)
include project `.github/skills/` and `.agents/skills/`, plus personal `~/.copilot/skills/` and
`~/.agents/skills/`. Kilo loads project and user `.agents/skills/` as well as native
`.kilo/skills/`. Tool permission profiles live under `.kilo/agent/`.

The tracked `.skills/` files are canonical for every procedure and its supporting files. Runtime
copies are generated as complete, byte-identical bundles from the canonical source and its declared
assets. Host routing and sync commands are defined in [`SHARED-SKILLS.md`](SHARED-SKILLS.md) and
`scripts/skill-sync-manifest.json`. `AGENTS.md` states repository rules, a skill states a procedure,
and an agent profile defines its tool permissions.

The Kilo-only skills are `e2e-hardening-cron`, `free-model-chat-sweep`,
`overnight-sweep`, `parallel-test-hardening`, and `pipeline-health`; they depend on Kilo's
scheduler, task roles, local store, or worktree conventions. `codex-chat-history`,
`copilot-chat-history`, `kilo-chat-history`, and `claude-code-chat-history` are shared because any
local host may need to inspect another host's local history when that store is accessible.
`copilot-subagent-launch` is Copilot-native. `photoshop-tool-creation` is a Kilo-oriented workflow
with machine-specific path assumptions; the manifest keeps its project copy in `.kilo/skills/`
and its personal copies in the local Codex and Kilo skill roots. Do not publish it through the
cross-host `.agents/skills/` root or to Copilot. Review its path assumptions before installing it
on another machine.
`notion-pool-work` is retained as historical source material and has no runtime destination.

| Skill                                                                                  | Its one job                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`../.skills/agent-chat-archaeology.md`](../.skills/agent-chat-archaeology.md)         | Find prior agent work, reconstruct unfinished decisions, and verify whether later work closed each loose end                                                                                                                                                              |
| [`../.skills/broad-test-improvement.md`](../.skills/broad-test-improvement.md)         | Fix broken tests, raise coverage, and strengthen assertions without touching source code                                                                                                                                                                                  |
| [`../.skills/ci-failure-mitigation.md`](../.skills/ci-failure-mitigation.md)           | Fix non-browser CI failures via subagents, ignoring OS-bound e2e rendering issues                                                                                                                                                                                         |
| [`../.skills/e2e-hardening-cron.md`](../.skills/e2e-hardening-cron.md)                 | Recurring E2E hardening pass: investigates flaky CI runs, classifies failures, applies smallest reproduced fix with regression coverage, lands verified changes. Uses free subagents and context-budget discipline; cron-resumed counterpart to `e2e-hardening-overnight` |
| [`../.skills/e2e-hardening-overnight.md`](../.skills/e2e-hardening-overnight.md)       | Triage flaky Playwright CI runs and harden reproduced cross-platform E2E defects                                                                                                                                                                                          |
| [`../.skills/chat-history-query.md`](../.skills/chat-history-query.md)                 | Locate and query old Kilo and GitHub Copilot Chat sessions from local SQLite, JSONL, and legacy JSON stores                                                                                                                                                               |
| [`../.skills/chat-loose-end-scan.md`](../.skills/chat-loose-end-scan.md)               | Find loose ends in recent top-level Kilo chats — chats that died on a network loss, a token wall or a tool error, and reviews whose findings nobody answered                                                                                                              |
| [`../.skills/codex-chat-history.md`](../.skills/codex-chat-history.md)                 | Locate and query OpenAI Codex CLI session history from local SQLite state database and JSONL rollout files. Read-only, local-first                                                                                                                                        |
| [`../.skills/copilot-chat-history.md`](../.skills/copilot-chat-history.md)             | Locate and query GitHub Copilot Chat panel and Agent sessions from Chronicle, agent-host, and JSONL stores. Read-only, local-first                                                                                                                                        |
| [`../.skills/copilot-subagent-launch.md`](../.skills/copilot-subagent-launch.md)       | Launch and troubleshoot task-scoped subagents in GitHub Copilot Chat for VS Code                                                                                                                                                                                          |
| [`../.skills/claude-desktop.md`](../.skills/claude-desktop.md)                         | Safely inspect Claude Desktop with supported workflows and read-only local access                                                                                                                                                                                         |
| [`../.skills/claude-code-chat-history.md`](../.skills/claude-code-chat-history.md)     | Locate and read Claude Code transcripts (CLI and desktop Code tab), subagent launches and handbacks. Read-only, local-first, redacted                                                                                                                                     |
| [`../.skills/free-model-agent-rotation.md`](../.skills/free-model-agent-rotation.md)   | Route bounded research, text-sweep, and simple review subtasks through currently free model providers without paid fallback                                                                                                                                               |
| [`../.skills/free-model-chat-sweep.md`](../.skills/free-model-chat-sweep.md)           | Review Kilo and Codex history for free-model failure patterns, then apply evidence-backed expiring quarantine actions                                                                                                                                                     |
| [`../.skills/hard-merge.md`](../.skills/hard-merge.md)                                 | Merge two branches with overlapping features, recovering requirements from chat history and arbitrating conflicts against Photoshop                                                                                                                                       |
| [`../.skills/adr-tracking.md`](../.skills/adr-tracking.md)                             | Create, update, and supersede architecture decision records using repository evidence and explicit decision authority                                                                                                                                                     |
| [`../.skills/kilo-chat-history.md`](../.skills/kilo-chat-history.md)                   | Locate and query Kilo chat sessions from local SQLite database and legacy JSON stores. Read-only, local-first                                                                                                                                                             |
| [`../.skills/main-branch-sync.md`](../.skills/main-branch-sync.md)                     | Diagnose local and remote main divergence without bypassing the pinned landing workflow                                                                                                                                                                                   |
| [`../.skills/notion-pool-work.md`](../.skills/notion-pool-work.md)                     | Retired Notion pool skill; use Supabase coordination guidance and verified current work items                                                                                                                                                                             |
| [`../.skills/overnight-sweep.md`](../.skills/overnight-sweep.md)                       | An autonomous, token-conscious pass over documented defects and unfinished work                                                                                                                                                                                           |
| [`../.skills/parallel-test-hardening.md`](../.skills/parallel-test-hardening.md)       | The wave-based workflow for hardening tests with small parallel agents                                                                                                                                                                                                    |
| [`../.skills/pipeline-health.md`](../.skills/pipeline-health.md)                       | Triage and minimally fix failing GitHub Actions pipeline gates with verified-free research; preserve gates and hand off unproven failures                                                                                                                                 |
| [`../.skills/photoshop-tool-creation.md`](../.skills/photoshop-tool-creation.md)       | Build a new Photoshop-faithful tool end to end: research, options bar, implementation, tests, e2e                                                                                                                                                                         |
| [`../.skills/root-checkout-cleanup.md`](../.skills/root-checkout-cleanup.md)           | Safely clean an operator's primary checkout without bypassing worktree or publication protections                                                                                                                                                                         |
| [`../.skills/stale-worktree-reclaim.md`](../.skills/stale-worktree-reclaim.md)         | Find abandoned worktrees, prove the owning session dead, triage into delete/land/defer                                                                                                                                                                                    |
| [`../.skills/worktree-merge-harvest.md`](../.skills/worktree-merge-harvest.md)         | Land work from free worktrees onto `main`, with reviews and gates                                                                                                                                                                                                         |
| [`../.skills/merge-preparation-research.md`](../.skills/merge-preparation-research.md) | Preparational read-only research on a stale worktree before merge: two-wave parallel data dump and deep review, produces a research dossier                                                                                                                               |

## Agent profiles

| Profile                                                                        | Its one job                                                                        |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [`../.kilo/agent/free-completion.md`](../.kilo/agent/free-completion.md)       | Deny every tool for authenticated free-model text completions                      |
| [`../.kilo/agent/read-only-research.md`](../.kilo/agent/read-only-research.md) | Deny file writes, patches, shell, and task delegation to free Kilo research agents |

`e2e/fixtures/README.md` is the Playwright fixture conventions note.

## Open problems

[`../.kilo/plans/history-migration-continuation-20261027.md`](../.kilo/plans/history-migration-continuation-20261027.md)
owns the current-main history-migration implementation slices, restart checkpoint, proof gates,
and remaining unproven work.

Three homes for an open defect, split by what broke. A defect goes in one of them, not in two —
`handoffs/` is not one of them; it records a finished review.

| Document                                                                                                                                           | Its one job                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| [`../HANDOFF.md`](../HANDOFF.md)                                                                                                                   | Open defects in the code                                                                                                               |
| [`../TEST-FLAKES.md`](../TEST-FLAKES.md)                                                                                                           | Intermittent and unreliable test behaviour                                                                                             |
| [`../e2e/OPEN_PROBLEMS.md`](../e2e/OPEN_PROBLEMS.md)                                                                                               | Latent defects in the e2e suite's own code — none fails a current run                                                                  |
| [`handoffs/`](handoffs/)                                                                                                                           | One per branch review-and-merge, named `docs/handoffs/<branch>-<topic>.md`                                                             |
| [`handoffs/PEWORK-153-report.md`](handoffs/PEWORK-153-report.md)                                                                                   | Report for the filter intake: ADR audit, reproduced failures and the Invert slice                                                      |
| [`handoffs/prescreen-triage-20261217.md`](handoffs/prescreen-triage-20261217.md)                                                                   | Triage of the auto-generated Kilo prescreen cards: which removals were intended, which are still missing, and the one real regression. |
| [`handoffs/prescreen-triage-20261217-b.md`](handoffs/prescreen-triage-20261217-b.md)                                                               | Part 2 of the prescreen triage (PEWORK-955 to 1021): 58 replaced, 3 deleted, 5 cosmetic, 1 still missing (982, to PEWORK-944).         |
| [`handoffs/focus-stroke-restore-audit-20261217.md`](handoffs/focus-stroke-restore-audit-20261217.md)                                               | Read-only audit of the lost brush-stroke Blur, Sharpen and Smudge work (PEWORK-944): what to restore or redesign, and the slice plan.  |
| [`handoffs/task-ci-preprocessing-hardening-20261215-review.md`](handoffs/task-ci-preprocessing-hardening-20261215-review.md)                       | CI preprocessing candidate evidence and remaining review and activation checks                                                         |
| [`handoffs/loose-ends-audit-20261210.md`](handoffs/loose-ends-audit-20261210.md)                                                                   | Audit of chat loose ends and systemic findings, with the evidence standard used                                                        |
| [`handoffs/nemotron-disablement-unproven-20261111.md`](handoffs/nemotron-disablement-unproven-20261111.md)                                         | Review record for the Nemotron quarantine and its remaining landing steps                                                              |
| [`handoffs/docs-orchestration-review-gotchas-20261102.md`](handoffs/docs-orchestration-review-gotchas-20261102.md)                                 | Review record for orchestration and code-review guidance                                                                               |
| [`handoffs/task-test-unit-hardening-salvage-20261107-review-and-merge.md`](handoffs/task-test-unit-hardening-salvage-20261107-review-and-merge.md) | Review record and verified landing result for the salvaged unit-test hardening branch                                                  |
| [`handoffs/pework-615-gif-palette-quality-20261217.md`](handoffs/pework-615-gif-palette-quality-20261217.md)                                       | Browser-backed GIF palette quality experiment and limits                                                                               |
| [`../e2e/bench/decoder-qualification.md`](../e2e/bench/decoder-qualification.md)                                                                   | How to run the opt-in PNG decoder qualification benchmark                                                                              |
| [`evidence/pework-319/README.md`](evidence/pework-319/README.md)                                                                                   | Receipts from the PEWORK-319 bounded decoder pilot and their limits                                                                    |
| [`handoffs/pework-355-review-controller-key-points-20261213.md`](handoffs/pework-355-review-controller-key-points-20261213.md)                     | Key points of the PEWORK-355 review-controller decision memo, and what has changed since                                               |

## Not maintained here

Several root-level files and the archive below retain point-in-time reports: investigations of
one tree on one date, or disposition records for documents that were stashed and recovered. They
are **not current** and are not maintained as part of this hierarchy.

| File                                         | What it is                                                                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `../RECOVERY.md`                             | Preserves recovery instructions for an unreviewed inventory patch; do not apply wholesale                                               |
| `archive/AUDIT-STASHED-DOCS.md`              | Disposition record for three recovered stashed documents. Its two `docs/*.md` subjects are itself obsolete                              |
| `archive/FOCUSED-REVIEW-2026-09-28.md`       | A dated four-subsystem review, recorded rather than fixed                                                                               |
| `../HISTORY-MIGRATION-CONFLICT-AUDIT.md`     | The four artifacts the history migration left in conflict, and the checklist for auditing them                                          |
| `HISTORY-MIGRATION-AUDIT-20261107.md`        | Read-only history migration audit at main `659ca8e`; findings are a dated snapshot, not current contract                                |
| `../MERGE-INTEGRITY-AUDIT.md`                | What concurrent-branch work left unresolved: open merges, colliding handoff numbers, gates that miss a class                            |
| `../ORCHESTRATION_GOTCHAS_RESEARCH.md`       | Dated, point-in-time evidence audit of parallel-agent coordination research and safeguards; revalidate before policy changes            |
| `archive/MIGRATION_NEXT_STEPS_SUNDAY.md`     | The history-migration map, audited at `main` @ `f7757cf`                                                                                |
| `archive/CANVAS-RESOLUTION-PLAN.md`          | A retina-resolution investigation and plan, scoped to `fix/canvas-contain-scale`                                                        |
| `PHOTOSHOP-PRODUCTION-READINESS-20261124.md` | Point-in-time reconciliation of the Kilo tools-gap audit against main `29bca7ca`                                                        |
| `MATCH-COLOR.md`                             | Match Color sliced optimal-transport reference (PEWORK-198): algorithm, controls, deviations                                            |
| `briefs/puppet-warp-arap.md`                 | Puppet Warp ARAP brief (PEWORK-189): input model, solver decisions, open questions                                                      |
| `briefs/mesh-warp.md`                        | Mesh Warp brief (PEWORK-216): Bezier net model, backward Newton solver, fold-over vectors, single-generation tolerance, open questions  |
| `briefs/panorama-layout.md`                  | Panorama layout brief (PEWORK-217): rotation model, layout and refusals, projections, memory model, open questions                      |
| `briefs/selection-overlay.md`                | Selection overlay brief (PEWORK-214): exact and estimated ants line, redraw policy, hover contrast, open questions                      |
| `briefs/compositor-schedule.md`              | Compositor schedule brief (PEWORK-209): exact culling, Blend If halo and pass cuts, adjustment fusion errors, bindings, dirty tiles     |
| `briefs/swap-storage.md`                     | Swap storage brief (PEWORK-256): arena growth against quota, lease and sweeper interleavings, RAM fallback sizing, cross-tab headroom   |
| `briefs/model-vault.md`                      | Model vault brief (PEWORK-215): manifest, download lock and interleavings, incremental hashing, eviction plan, license admission        |
| `briefs/history-ownership.md`                | History ownership brief (PEWORK-257): one tile identity, who frees and persists tiles, measured snapshot and hashing cost               |
| `briefs/raster-checkpoint-cache.md`          | Undo checkpoint cache brief (PEWORK-266): content-addressed LRU core, checkpoint policy, history integration contract                   |
| `briefs/lasso-prompt.md`                     | Lasso prompt brief (PEWORK-155): lasso to pole, pockets, mask prior and SAM 2 prompt layout; padded exact distance field                |
| `briefs/roi-select.md`                       | ROI re-encode brief (PEWORK-157): square crop rule, coordinates and logit warp, seam feather, embedding cache and reuse                 |
| `briefs/hover-atlas.md`                      | Hover atlas brief (PEWORK-156): filters, suppression, parents and a two-channel hit map from decoder logits; stale-batch rule           |
| `engine/export-format-decisions.md`          | Export format decisions (PEWORK-160): TIFF 32-bit float, BigTIFF, alpha, CMYK and JPEG XL verdicts with a measured reader matrix        |
| `briefs/color-range.md`                      | Color Range brief (PEWORK-129): Lab and legacy metrics, fuzzy coverage, tiled components, label budget                                  |
| `briefs/live-wire.md`                        | Live-wire brief (PEWORK-131): integer costs, canonical ties, bucket solver, window, cooling, stale key                                  |
| `briefs/graph-cut.md`                        | Graph-cut brief (PEWORK-127): min-cut oracles, warm repair, cost model, exact contraction, flood-fill baseline                          |
| `briefs/patchmatch.md`                       | PatchMatch brief (PEWORK-102): integer NNF reference, valid sources, Jacobi passes, vote weights, mutation classes                      |
| `briefs/review-dossier.md`                   | Review dossier brief (PEWORK-230): offline read-only Git facts, exact paths, holds, semantic digest, 8 KiB summary                      |
| `briefs/filter-invariants.md`                | Filter invariants brief (PEWORK-1030): per-filter oracles and invariants, determinism scan, Gallery catalog from the registry           |
| `briefs/filter-gpu-qualification.md`         | Filter GPU qualification brief (PEWORK-1029): hardware renderer class, surface digest, local receipts, stress receipt mirror            |
| `briefs/flt-gpu-only.md`                     | GPU-only filters brief (PEWORK-1027): typed `needs-gpu` refusal reasons, runner lifecycle and budget, no CPU fallback, e2e handoff      |
| `briefs/filter-run-admission-wiring.md`      | Filter admission wiring brief (PEWORK-1033): dialog and Gallery gates before allocation, budget codes, profile injection                |
| `briefs/filter-gpu-recovery-ux.md`           | GPU recovery UX brief (PEWORK-1036): Filter Gallery menu item follows the GPU lifecycle; a lost refusal re-probes                       |
| `RED-EYE.md`                                 | Region-based red-eye and pet-eye correction reference (PEWORK-197): algorithm, parameters, limits                                       |
| `CONTENT-AWARE-SCALE.md`                     | Content-Aware Scale seam-carving reference brief (PEWORK-191): decisions, limits, open questions                                        |
| `CONTENT-AWARE-FILL.md`                      | Content-Aware Fill generalized PatchMatch reference brief (PEWORK-192): decisions, limits, open questions                               |
| `VECTOR-PATH-RASTER.md`                      | Vector path model, analytic coverage rasterizer and feather reference (PEWORK-194)                                                      |
| `LIQUIFY-FIELD.md`                           | Liquify displacement-field contract, evidence ledger and open questions (PEWORK-188)                                                    |
| `BLUR-GALLERY.md`                            | Blur Gallery CPU reference (PEWORK-195): radius fields, disc gather, highlight boost, limits                                            |
| `HISTORY-BRUSH.md`                           | History Brush research (PEWORK-1353): sources, what the replayed History forces, fixtures and captures still needed                     |
| `HARDENING-HARVEST-HANDOFF-20261017.md`      | Dated handoff for the October 17 hardening sweep; its inventory and worktree dispositions are historical                                |
| File                                         | What it is                                                                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `../RECOVERY.md`                             | Preserves recovery instructions for an unreviewed inventory patch; do not apply wholesale                                               |
| `archive/AUDIT-STASHED-DOCS.md`              | Disposition record for three recovered stashed documents. Its two `docs/*.md` subjects are itself obsolete                              |
| `archive/FOCUSED-REVIEW-2026-09-28.md`       | A dated four-subsystem review, recorded rather than fixed                                                                               |
| `../HISTORY-MIGRATION-CONFLICT-AUDIT.md`     | The four artifacts the history migration left in conflict, and the checklist for auditing them                                          |
| `HISTORY-MIGRATION-AUDIT-20261107.md`        | Read-only history migration audit at main `659ca8e`; findings are a dated snapshot, not current contract                                |
| `../MERGE-INTEGRITY-AUDIT.md`                | What concurrent-branch work left unresolved: open merges, colliding handoff numbers, gates that miss a class                            |
| `../ORCHESTRATION_GOTCHAS_RESEARCH.md`       | Dated, point-in-time evidence audit of parallel-agent coordination research and safeguards; revalidate before policy changes            |
| `archive/MIGRATION_NEXT_STEPS_SUNDAY.md`     | The history-migration map, audited at `main` @ `f7757cf`                                                                                |
| `archive/CANVAS-RESOLUTION-PLAN.md`          | A retina-resolution investigation and plan, scoped to `fix/canvas-contain-scale`                                                        |
| `PHOTOSHOP-PRODUCTION-READINESS-20261124.md` | Point-in-time reconciliation of the Kilo tools-gap audit against main `29bca7ca`                                                        |
| `MATCH-COLOR.md`                             | Match Color sliced optimal-transport reference (PEWORK-198): algorithm, controls, deviations                                            |
| `briefs/puppet-warp-arap.md`                 | Puppet Warp ARAP brief (PEWORK-189): input model, solver decisions, open questions                                                      |
| `briefs/mesh-warp.md`                        | Mesh Warp brief (PEWORK-216): Bezier net model, backward Newton solver, fold-over vectors, single-generation tolerance, open questions  |
| `briefs/panorama-layout.md`                  | Panorama layout brief (PEWORK-217): rotation model, layout and refusals, projections, memory model, open questions                      |
| `briefs/selection-overlay.md`                | Selection overlay brief (PEWORK-214): exact and estimated ants line, redraw policy, hover contrast, open questions                      |
| `briefs/compositor-schedule.md`              | Compositor schedule brief (PEWORK-209): exact culling, Blend If halo and pass cuts, adjustment fusion errors, bindings, dirty tiles     |
| `briefs/swap-storage.md`                     | Swap storage brief (PEWORK-256): arena growth against quota, lease and sweeper interleavings, RAM fallback sizing, cross-tab headroom   |
| `briefs/model-vault.md`                      | Model vault brief (PEWORK-215): manifest, download lock and interleavings, incremental hashing, eviction plan, license admission        |
| `briefs/history-ownership.md`                | History ownership brief (PEWORK-257): one tile identity, who frees and persists tiles, measured snapshot and hashing cost               |
| `briefs/lasso-prompt.md`                     | Lasso prompt brief (PEWORK-155): lasso to pole, pockets, mask prior and SAM 2 prompt layout; padded exact distance field                |
| `briefs/roi-select.md`                       | ROI re-encode brief (PEWORK-157): square crop rule, coordinates and logit warp, seam feather, embedding cache and reuse                 |
| `briefs/hover-atlas.md`                      | Hover atlas brief (PEWORK-156): filters, suppression, parents and a two-channel hit map from decoder logits; stale-batch rule           |
| `engine/export-format-decisions.md`          | Export format decisions (PEWORK-160): TIFF 32-bit float, BigTIFF, alpha, CMYK and JPEG XL verdicts with a measured reader matrix        |
| `briefs/color-range.md`                      | Color Range brief (PEWORK-129): Lab and legacy metrics, fuzzy coverage, tiled components, label budget                                  |
| `briefs/live-wire.md`                        | Live-wire brief (PEWORK-131): integer costs, canonical ties, bucket solver, window, cooling, stale key                                  |
| `briefs/graph-cut.md`                        | Graph-cut brief (PEWORK-127): min-cut oracles, warm repair, cost model, exact contraction, flood-fill baseline                          |
| `briefs/patchmatch.md`                       | PatchMatch brief (PEWORK-102): integer NNF reference, valid sources, Jacobi passes, vote weights, mutation classes                      |
| `briefs/review-dossier.md`                   | Review dossier brief (PEWORK-230): offline read-only Git facts, exact paths, holds, semantic digest, 8 KiB summary                      |
| `RED-EYE.md`                                 | Region-based red-eye and pet-eye correction reference (PEWORK-197): algorithm, parameters, limits                                       |
| `CONTENT-AWARE-SCALE.md`                     | Content-Aware Scale seam-carving reference brief (PEWORK-191): decisions, limits, open questions                                        |
| `VECTOR-PATH-RASTER.md`                      | Vector path model, analytic coverage rasterizer and feather reference (PEWORK-194)                                                      |
| `LIQUIFY-FIELD.md`                           | Liquify displacement-field contract, evidence ledger and open questions (PEWORK-188)                                                    |
| `AUTO-ALIGN-BLEND.md`                        | ECC registration and Laplacian-pyramid fusion reference for Auto-Align/Auto-Blend (PEWORK-193): evidence, not-done list, open questions |
| `HARDENING-HARVEST-HANDOFF-20261017.md`      | Dated handoff for the October 17 hardening sweep; its inventory and worktree dispositions are historical                                |
| File                                         | What it is                                                                                                                              |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------            |
| `../RECOVERY.md`                             | Preserves recovery instructions for an unreviewed inventory patch; do not apply wholesale                                               |
| `archive/AUDIT-STASHED-DOCS.md`              | Disposition record for three recovered stashed documents. Its two `docs/*.md` subjects are itself obsolete                              |
| `archive/FOCUSED-REVIEW-2026-09-28.md`       | A dated four-subsystem review, recorded rather than fixed                                                                               |
| `../HISTORY-MIGRATION-CONFLICT-AUDIT.md`     | The four artifacts the history migration left in conflict, and the checklist for auditing them                                          |
| `HISTORY-MIGRATION-AUDIT-20261107.md`        | Read-only history migration audit at main `659ca8e`; findings are a dated snapshot, not current contract                                |
| `../MERGE-INTEGRITY-AUDIT.md`                | What concurrent-branch work left unresolved: open merges, colliding handoff numbers, gates that miss a class                            |
| `../ORCHESTRATION_GOTCHAS_RESEARCH.md`       | Dated, point-in-time evidence audit of parallel-agent coordination research and safeguards; revalidate before policy changes            |
| `archive/MIGRATION_NEXT_STEPS_SUNDAY.md`     | The history-migration map, audited at `main` @ `f7757cf`                                                                                |
| `archive/CANVAS-RESOLUTION-PLAN.md`          | A retina-resolution investigation and plan, scoped to `fix/canvas-contain-scale`                                                        |
| `PHOTOSHOP-PRODUCTION-READINESS-20261124.md` | Point-in-time reconciliation of the Kilo tools-gap audit against main `29bca7ca`                                                        |
| `MATCH-COLOR.md`                             | Match Color sliced optimal-transport reference (PEWORK-198): algorithm, controls, deviations                                            |
| `briefs/puppet-warp-arap.md`                 | Puppet Warp ARAP brief (PEWORK-189): input model, solver decisions, open questions                                                      |
| `briefs/mesh-warp.md`                        | Mesh Warp brief (PEWORK-216): Bezier net model, backward Newton solver, fold-over vectors, single-generation tolerance, open questions  |
| `briefs/panorama-layout.md`                  | Panorama layout brief (PEWORK-217): rotation model, layout and refusals, projections, memory model, open questions                      |
| `briefs/selection-overlay.md`                | Selection overlay brief (PEWORK-214): exact and estimated ants line, redraw policy, hover contrast, open questions                      |
| `briefs/compositor-schedule.md`              | Compositor schedule brief (PEWORK-209): exact culling, Blend If halo and pass cuts, adjustment fusion errors, bindings, dirty tiles     |
| `briefs/swap-storage.md`                     | Swap storage brief (PEWORK-256): arena growth against quota, lease and sweeper interleavings, RAM fallback sizing, cross-tab headroom   |
| `briefs/model-vault.md`                      | Model vault brief (PEWORK-215): manifest, download lock and interleavings, incremental hashing, eviction plan, license admission        |
| `briefs/history-ownership.md`                | History ownership brief (PEWORK-257): one tile identity, who frees and persists tiles, measured snapshot and hashing cost               |
| `briefs/lasso-prompt.md`                     | Lasso prompt brief (PEWORK-155): lasso to pole, pockets, mask prior and SAM 2 prompt layout; padded exact distance field                |
| `briefs/roi-select.md`                       | ROI re-encode brief (PEWORK-157): square crop rule, coordinates and logit warp, seam feather, embedding cache and reuse                 |
| `briefs/hover-atlas.md`                      | Hover atlas brief (PEWORK-156): filters, suppression, parents and a two-channel hit map from decoder logits; stale-batch rule           |
| `engine/export-format-decisions.md`          | Export format decisions (PEWORK-160): TIFF 32-bit float, BigTIFF, alpha, CMYK and JPEG XL verdicts with a measured reader matrix        |
| `briefs/color-range.md`                      | Color Range brief (PEWORK-129): Lab and legacy metrics, fuzzy coverage, tiled components, label budget                                  |
| `briefs/live-wire.md`                        | Live-wire brief (PEWORK-131): integer costs, canonical ties, bucket solver, window, cooling, stale key                                  |
| `briefs/graph-cut.md`                        | Graph-cut brief (PEWORK-127): min-cut oracles, warm repair, cost model, exact contraction, flood-fill baseline                          |
| `briefs/patchmatch.md`                       | PatchMatch brief (PEWORK-102): integer NNF reference, valid sources, Jacobi passes, vote weights, mutation classes                      |
| `briefs/review-dossier.md`                   | Review dossier brief (PEWORK-230): offline read-only Git facts, exact paths, holds, semantic digest, 8 KiB summary                      |
| `RED-EYE.md`                                 | Region-based red-eye and pet-eye correction reference (PEWORK-197): algorithm, parameters, limits                                       |
| `CONTENT-AWARE-SCALE.md`                     | Content-Aware Scale seam-carving reference brief (PEWORK-191): decisions, limits, open questions                                        |
| `VECTOR-PATH-RASTER.md`                      | Vector path model, analytic coverage rasterizer and feather reference (PEWORK-194)                                                      |
| `LIQUIFY-FIELD.md`                           | Liquify displacement-field contract, evidence ledger and open questions (PEWORK-188)                                                    |
| `PERSPECTIVE-WARP.md`                        | Perspective Warp model and Adaptive Wide Angle prototype brief (PEWORK-190): decisions, limits, open questions                          |
| `HARDENING-HARVEST-HANDOFF-20261017.md`      | Dated handoff for the October 17 hardening sweep; its inventory and worktree dispositions are historical                                |
| File                                         | What it is                                                                                                                              |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------            |
| `../RECOVERY.md`                             | Preserves recovery instructions for an unreviewed inventory patch; do not apply wholesale                                               |
| `archive/AUDIT-STASHED-DOCS.md`              | Disposition record for three recovered stashed documents. Its two `docs/*.md` subjects are itself obsolete                              |
| `archive/FOCUSED-REVIEW-2026-09-28.md`       | A dated four-subsystem review, recorded rather than fixed                                                                               |
| `../HISTORY-MIGRATION-CONFLICT-AUDIT.md`     | The four artifacts the history migration left in conflict, and the checklist for auditing them                                          |
| `HISTORY-MIGRATION-AUDIT-20261107.md`        | Read-only history migration audit at main `659ca8e`; findings are a dated snapshot, not current contract                                |
| `../MERGE-INTEGRITY-AUDIT.md`                | What concurrent-branch work left unresolved: open merges, colliding handoff numbers, gates that miss a class                            |
| `../ORCHESTRATION_GOTCHAS_RESEARCH.md`       | Dated, point-in-time evidence audit of parallel-agent coordination research and safeguards; revalidate before policy changes            |
| `archive/MIGRATION_NEXT_STEPS_SUNDAY.md`     | The history-migration map, audited at `main` @ `f7757cf`                                                                                |
| `archive/CANVAS-RESOLUTION-PLAN.md`          | A retina-resolution investigation and plan, scoped to `fix/canvas-contain-scale`                                                        |
| `PHOTOSHOP-PRODUCTION-READINESS-20261124.md` | Point-in-time reconciliation of the Kilo tools-gap audit against main `29bca7ca`                                                        |
| `MATCH-COLOR.md`                             | Match Color sliced optimal-transport reference (PEWORK-198): algorithm, controls, deviations                                            |
| `briefs/puppet-warp-arap.md`                 | Puppet Warp ARAP brief (PEWORK-189): input model, solver decisions, open questions                                                      |
| `briefs/mesh-warp.md`                        | Mesh Warp brief (PEWORK-216): Bezier net model, backward Newton solver, fold-over vectors, single-generation tolerance, open questions  |
| `briefs/panorama-layout.md`                  | Panorama layout brief (PEWORK-217): rotation model, layout and refusals, projections, memory model, open questions                      |
| `briefs/selection-overlay.md`                | Selection overlay brief (PEWORK-214): exact and estimated ants line, redraw policy, hover contrast, open questions                      |
| `briefs/compositor-schedule.md`              | Compositor schedule brief (PEWORK-209): exact culling, Blend If halo and pass cuts, adjustment fusion errors, bindings, dirty tiles     |
| `briefs/swap-storage.md`                     | Swap storage brief (PEWORK-256): arena growth against quota, lease and sweeper interleavings, RAM fallback sizing, cross-tab headroom   |
| `briefs/model-vault.md`                      | Model vault brief (PEWORK-215): manifest, download lock and interleavings, incremental hashing, eviction plan, license admission        |
| `briefs/history-ownership.md`                | History ownership brief (PEWORK-257): one tile identity, who frees and persists tiles, measured snapshot and hashing cost               |
| `briefs/lasso-prompt.md`                     | Lasso prompt brief (PEWORK-155): lasso to pole, pockets, mask prior and SAM 2 prompt layout; padded exact distance field                |
| `briefs/roi-select.md`                       | ROI re-encode brief (PEWORK-157): square crop rule, coordinates and logit warp, seam feather, embedding cache and reuse                 |
| `briefs/hover-atlas.md`                      | Hover atlas brief (PEWORK-156): filters, suppression, parents and a two-channel hit map from decoder logits; stale-batch rule           |
| `engine/export-format-decisions.md`          | Export format decisions (PEWORK-160): TIFF 32-bit float, BigTIFF, alpha, CMYK and JPEG XL verdicts with a measured reader matrix        |
| `briefs/color-range.md`                      | Color Range brief (PEWORK-129): Lab and legacy metrics, fuzzy coverage, tiled components, label budget                                  |
| `briefs/live-wire.md`                        | Live-wire brief (PEWORK-131): integer costs, canonical ties, bucket solver, window, cooling, stale key                                  |
| `briefs/graph-cut.md`                        | Graph-cut brief (PEWORK-127): min-cut oracles, warm repair, cost model, exact contraction, flood-fill baseline                          |
| `briefs/patchmatch.md`                       | PatchMatch brief (PEWORK-102): integer NNF reference, valid sources, Jacobi passes, vote weights, mutation classes                      |
| `briefs/review-dossier.md`                   | Review dossier brief (PEWORK-230): offline read-only Git facts, exact paths, holds, semantic digest, 8 KiB summary                      |
| `briefs/filter-budget-admission.md`          | Filter budget brief (PEWORK-1028): exact allocation plan, admission gate, stack bound, replay freeze guard, profile qualification       |
| `briefs/tile-archive-extraction.md`          | Tile archive extraction (PEWORK-1518): source crosswalk, bounded Blob reads, transaction completion and caller custody                  |
| `RED-EYE.md`                                 | Region-based red-eye and pet-eye correction reference (PEWORK-197): algorithm, parameters, limits                                       |
| `CONTENT-AWARE-SCALE.md`                     | Content-Aware Scale seam-carving reference brief (PEWORK-191): decisions, limits, open questions                                        |
| `VECTOR-PATH-RASTER.md`                      | Vector path model, analytic coverage rasterizer and feather reference (PEWORK-194)                                                      |
| `LIQUIFY-FIELD.md`                           | Liquify displacement-field contract, evidence ledger and open questions (PEWORK-188)                                                    |
| `WAVELET-DENOISE.md`                         | Frequency separation, SWT denoise and Anscombe CPU reference (PEWORK-104/110/167): coverage and gaps                                    |
| `WIENER-DECONVOLUTION.md`                    | PSF contract, convolution/FFT oracles and global Wiener CPU reference (PEWORK-106): contract, numbers, gaps                             |
| `TV-RL-DECONVOLUTION.md`                     | TV-regularised Richardson-Lucy experiment versus the Wiener reference (PEWORK-106, 25E): formulation, halo, numbers, recommendation     |
| `HARDENING-HARVEST-HANDOFF-20261017.md`      | Dated handoff for the October 17 hardening sweep; its inventory and worktree dispositions are historical                                |

`scripts/lib/worktree-inventory/curated.mjs` no longer carries `ref:` entries
pointing to `TEST_ISSUES.md` (they were replaced with `AUDIT-STASHED-DOCS.md` refs
in bea9ab29). `archive/AUDIT-STASHED-DOCS.md` cross-references the original
`TEST_ISSUES.md` sections by name.

Do not hand-maintain a count of how many files mention them here. That number was
in this sentence once, was wrong within a day, and `git grep` is the answer when
you need it.

A document earns a place in this directory by describing the system as it is. An
investigation describes the system as it was on one day, which stops being true
the moment it lands.

## Two paths are frozen

Moving these breaks a test, not just a link:

- **`docs/TOOLS.md`** — the `OUTPUT` constant in
  `scripts/generate-tool-docs.mjs`, and the
  `it('writes docs/TOOLS.md exactly as the generator produces it')` case in
  `scripts/__tests__/tool-descriptions.test.mjs` asserts the file is byte-equal
  to the generator's output.
- **`HANDOFF.md`**, **`TEST-FLAKES.md`**, **`e2e/OPEN_PROBLEMS.md`** — the three
  keys of `SCOPE_BY_FILE` in `scripts/lib/agent-board/handoff-import.mjs`, which
  routes work onto the swarm board by document. They are the registry, not a
  convention.

`AGENTS.md` stays at the repository root for the same reason: it is read from disk
by `scripts/__tests__/agents-citations.test.mjs`.

## Where a new fact goes

Do not add a second home for it. If none of the documents above owns it, it is a
new document's job to — and that document goes in this directory, gets a row in
this table, and states its one job in its first paragraph.

Otherwise it is a line in an existing document, and [`DOCUMENTATION.md`](DOCUMENTATION.md)'s
routing table says which one.
