Photoshop clone. The toolbar is a Photoshop clone — HARD REQUIREMENT.

## Runtime And Compute Defaults

- On Windows, do routine repository editing, Git, Node/npm, package scripts, and checks in WSL2.
  Keep checkouts in WSL's Linux filesystem, not under /mnt/c; see [WSL setup](docs/WSL-SETUP.md).
- This machine has limited compute. Run only focused local checks, one at a time. Use the public Bohdanus/ph
  mirror's standard GitHub-hosted Actions runners for full CI; open or update a PR targeting mirror main and
  inspect its checks. See [testing](docs/TESTING.md) and [mirror instructions](docs/E2E-MIRROR.md).
- The existing e2e EC2 host can run the unit and performance push gate or targeted Linux/ARM64
  checks. It does not replace full CI; see [remote compute](docs/FREE-REMOTE-COMPUTE.md).
- Do not use Cloud Build for this no-payment setup. Google requires billing enabled to set up Cloud
  Build, and usage beyond its free allowance can be billed. No project, trigger, or build has been
  verified; do not enable billing or start a build. See Google's [setup guide](https://docs.cloud.google.com/build/docs/set-up)
  and [pricing](https://cloud.google.com/build/pricing).

## Repository Authority

- origin (drguz69/lightshopy.com) is the canonical master repository. origin/main is the authoritative default branch.
- mirror (Bohdanus/ph) is a secondary collaboration and compute mirror used to communicate with Sonnet. It follows accepted origin/main work; it never defines canonical code or overrides origin.
- Land and verify accepted changes on origin first, then fast-forward the mirror to that exact origin commit. Treat mirror-only commits as proposals to review and land on origin, not as permission to move origin or force-rewrite either remote.
- The repository's phrase "read-only main mirror" means the designated local main worktree used by the landing machinery. It is not the GitHub mirror remote. See docs/ORCHESTRATION.md#repository-authority-and-sync-direction.

## Mandatory Model Policy

Every orchestrator MUST read and follow [`MODELS.md`](MODELS.md) before selecting
models/providers or launching subagents. It is the canonical everyday policy for free
and paid models and the token-saving research protocol. The broad
dated provider-research library is **not** daily policy and must not be linked from
routine agent entry points.

## Worktrees

Local operator profiles and their limits are documented in [Human workflow](docs/HUMAN-WORKFLOW.md).
Agents must use the agent clone and may not provision human mode.

- Start in an isolated task worktree with `npm run task:start -- <slug> [--base main] [--host kilo|codex|copilot] [--deps none|ci] [--json]`. Use `--adopt <path>` for a host-created registered worktree. Continue only from the absolute worktree path the command prints.
- Make tracked edits and run npm/Git commands only in `.kilo/worktrees/`. Provisioning verifies the designated main checkout and freezes it as a read-only mirror. Do not edit files or resolve conflicts in main.
- Check `npm run main:landing -- status --json` and the scoped `npm run repo:state -- --for-landing <branch>` before landing. Land only with `npm run main:landing -- land --main-sha ... --incoming-sha ... --tree-sha ... --branch ... --chat ...`; never run `git merge`, fast-forward, squash, or `update-ref` on main directly.
- The default landing mode remains `legacy` while CAS shadow results accumulate. Do not select `cas` until at least 10 consecutive `shadow-ok` results and no I1-I10 failure. During this transition the pinned legacy wrapper temporarily thaws main for its reviewed operation, refreezes it when Git is clean, and leaves failed merge state writable for recovery. CAS landings update the main ref atomically and converge the mirror afterward.
- Use the host's base-branch picker for host-created worktrees; it is not shared across Kilo, Codex, and Copilot. Do not relocate or move existing worktrees as part of ordinary task setup.
- Do not hand-edit `.git`, `gitdir`, or `commondir`; damaged metadata uses [Recovering Git metadata](docs/ORCHESTRATION.md#recovering-git-metadata). Before every Git mutation, verify `pwd`, `--show-toplevel`, `--git-dir`, and `--git-common-dir`.
- Commits require a `Chat: <native-session-id>` trailer and main landings require `Branch: <source-branch>`. Resolve the chat ID using [docs/CHAT-ID.md](docs/CHAT-ID.md); never guess.
- Treat [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md) as the operational contract while `npm run main:landing -- status --json` reports `mode: legacy`. [docs/ORCHESTRATION-V2.md](docs/ORCHESTRATION-V2.md) is a proposed target design, not an active procedure; use it only after the reported mode and its rollout gates confirm activation.

## Product Boundary

Support desktop and tablet/touch devices, including Retina/high-DPI. Do not add phone layouts or phone-specific interactions.

Keep pixel-substitution tools such as Color Replacement on their own args, processor, and options bar; do not add them to the paint tools' `PaintToolName` union (`src/tools/brush.ts`).

## Agents And Reviews

- Find and open repository procedures from the [Skills index](docs/README.md#skills); Codex playbooks are in `.skills/*.md`, and Kilo runtime copies are under `.kilo/skills/*/SKILL.md`.
- Use Supabase for coordination and follow [the workflow](docs/SUPABASE-WORKFLOW.md). Notion is archival. Verify untrusted claims against Git and source. Register a distinct identity for authorized writes and preserve ownership and state checks.
- In Kilo Code, use `task` for research and `agent_manager` only for visible sessions/worktrees. For Codex orchestration, follow [`docs/CODEX-ORCHESTRATION.md`](docs/CODEX-ORCHESTRATION.md); do not assume Kilo tools or model/provider routing exist in Codex. Give each subagent an absolute worktree path and exclusive write set; free Kilo research children have an empty write set.
- For Kilo `task`, pass `model` and `provider` together. A provider is not a price label, and Kilo and OpenRouter use separate free-model quotas; check the exact pair in the live catalog and follow [MODELS.md](MODELS.md) for limits. Kilo free sessions must not launch GPT subagents or perform Git operations. In every runtime, the coordinator owns branch, merge, commit, reset, and disposal work.
- For visible free Kilo research sessions, use the project `read-only-research` agent in `.kilo/agent/read-only-research.md`; for internal free `task` children, use the read-only `explore` role. Deny `edit`, `bash`, and any separate filesystem write/patch or file-mutating MCP tools. The profile denies common mutation-named MCP tools; explicitly deny any connected write/delete tools not covered by those patterns. Kilo permissions are tool-level and have no delete-only permission: deny all writing for free children, not just deletion. If the host cannot verify read-only tools, use the free completion runner or do not launch that child. Free children return findings in their task response; the coordinator writes files.
- Before launching a subagent, prefer a free model by default. Do not launch Terra or Sol unless the operator has given an explicit instruction in the current conversation naming the specific subtask and acknowledging the compute cost.
- See [MODELS.md](MODELS.md) for model/provider guidance.
- Photoshop behavior, UX, and non-trivial algorithms require Adobe or other primary-source research. Non-trivial changes require a fresh read-only review; cross-module or high-risk changes require two. See [`docs/ORCHESTRATION.md#the-task-lifecycle`](docs/ORCHESTRATION.md#the-task-lifecycle) and [`docs/CODE-REVIEW.md`](docs/CODE-REVIEW.md).
- Any review step that writes a mutation must run through `runInFixture` as documented in [Review controller](docs/REVIEW-CONTROLLER.md#mutation-isolation). If isolation cannot be verified, do not start a mutating child.

## Browser And Validation

- Never open a browser. Use `npm run test:e2e` for headless E2E and `npm run probe:console` for one page load. Broad E2E runs use the `mirror` workflow; see [`docs/E2E-MIRROR.md`](docs/E2E-MIRROR.md). Do not add browser MCPs or weaken console/theme gates.
- Run npm commands only in a worktree. Use `npm run tsc` for typechecking and `npm run build` for production builds; do not use `npx tsc --noEmit` as project validation.
- E2E specs use `./fixtures/extended-test`, not `@playwright/test`. Do not spread `useRect` return groups onto DOM elements.

## Coordination And Cleanup

- Before takeover, harvest, or cleanup, verify the worktree, run `npm run repo:state`, inspect
  status, and read the relevant handoff. The default report is repository-wide; before a main
  landing, do not treat its exit status as a landing gate: use
  `npm run repo:state -- --for-landing <source-branch>` as the operation-scope check instead.
  A nonzero scoped result is a hold. Cleanup also requires `node scripts/worktree-inventory.mjs`
  and `npm run branches:orphan`.
- Never run `node scripts/worktree-inventory.mjs -- --quiet`; use documented inventory commands and check their exit status. Use `npm run swarm` for repository ownership, not session-only board tools.
- `board_post` caps the FORMATTED message at **4096 bytes**, not the body at 4096 characters: the budget is **3800 ASCII characters**, or 1200 if any may be non-ASCII. Put longer evidence in a file and reference it from the board. Details live in [`docs/ORCHESTRATION.md`](docs/ORCHESTRATION.md).
- Before cleanup, run the ownership/inventory checks described above. The owner path is `npm run dispose -- --self`; an abandoned sweep requires `npm run dispose -- --abandoned --dry-run`, human review of the preview, then the exact displayed hash in `--confirm-abandoned`. Named disposal still uses the fresh inventory and full Codex owner audit. The tool archives Git-visible unlanded or uncommitted content before removal. Never force removal, hand-delete worktree directories, or use `git stash`.
- A task is complete only when reviewed work is landed/released or a durable handoff marks it `blocked`, `unproven`, or `obsolete`.

## Definition Of Done

Never stop at landed. Done means, in order: Drive patch read and its adopt or reject stated in the commit; fresh read-only review with a negative control (two if cross-module); diff audit for stray files and stale docs; main:landing, push origin (without push authority, hand off the reviewed patch), node scripts/mirror-ff.mjs from a clean worktree (never ~/ph); node scripts/ci-brief.mjs <sha> --base <earlier sha> with every red job attributed; card evidence updated at Review, Done only with independent review, origin and mirror at the sha, and CI on that sha. Then list loose ends and take the next card.

Keep tool output small: shape MCP queries (left(), limit, (fn(...)).state), never read raw CI logs. Traps: docs/AGENT-GOTCHAS.md.

## Gates And Documentation

- Commit runs lint-staged, then typecheck/build; push runs the full suite. Never weaken gates or casually re-record baselines. ADR-0002 is a narrow, explicit tolerance for legacy-vs-durable parity only; see [`docs/TESTING.md#gates`](docs/TESTING.md).
- Do not cite line numbers in prose or human-written source/config/markup comments; use identifiers, test titles, files, headings, or `§N`. Do not edit generated `docs/TOOLS.md`.
- Keep `HANDOFF.md`, `.kilo/plans/`, and `e2e/OPEN_PROBLEMS.md` problem-focused, not changelogs. Remove fixed, verified entries. Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`HANDOFF.md`](HANDOFF.md) §1 before crossing replay/durable boundaries.
