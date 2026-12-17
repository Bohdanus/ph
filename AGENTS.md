# Repository instructions

Photo Editor is a Photoshop clone; toolbar fidelity is required.

## Start here

- Begin with the task, relevant source, Git state, and [HANDOFF.md](HANDOFF.md).
  Git governs code; Supabase is current coordination; Notion is historical.
- Use Supabase only for named task/message reads and necessary ownership, status,
  evidence, handoff, blocker, or registration work. Do not list projects/tables or
  run exploratory SQL for coding context at startup or during implementation.
  Resume repository work before a fourth consecutive coordination call; limit
  SQL results over 5 KB to one per implementation session, except explicit
  record-update work. See the [Supabase workflow](docs/SUPABASE-WORKFLOW.md).
- Read [architecture](docs/ARCHITECTURE.md) and [HANDOFF.md](HANDOFF.md) before
  changing replay or durable-state boundaries. For other changes, consult the
  relevant subsystem guide in [docs](docs/README.md).

## Work safely

- Use WSL and an isolated task worktree. Preserve unowned or dirty worktrees;
  keep one writer per worktree. Follow [WSL setup](docs/WSL-SETUP.md) and
  [orchestration](docs/ORCHESTRATION.md).
- `origin/main` is canonical; `mirror/main` follows accepted origin work.
  Check landing status and scoped repository state, then use the guarded
  [main landing and publisher](docs/PUBLICATION-GUARD.md). Never update main
  directly, force-push, or bypass a gate.
- The swarm `board_post` limit is 4096 bytes. Budget 3800 ASCII characters or 1200 when the body may contain non-ASCII text. See [orchestration](docs/ORCHESTRATION.md).
- Follow the documented [identity](docs/CHAT-ID.md), [review](docs/CODE-REVIEW.md),
  and [model](MODELS.md) procedures. Keep reviewers read-only and verify their
  findings against source.

- Run mutating reviews only through `runInFixture` when isolation is verified. See the [review controller](docs/REVIEW-CONTROLLER.md#mutation-isolation).

## Product and validation

- Support desktop and tablet/touch at high DPI; do not add phone layouts. Keep
  pixel-substitution tools separate from paint tools. See
  [architecture](docs/ARCHITECTURE.md).
- Document-visible changes need one titled, replayable history entry. See
  [architecture](docs/ARCHITECTURE.md) and [HANDOFF.md](HANDOFF.md).
- Run applicable checks from [testing](docs/TESTING.md); keep E2E headless and
  preserve console, theme, and publication gates. See [E2E fixtures](e2e/README.md).
- Avoid line-number citations in prose and human-written source/config/markup comments. See [documentation guidance](docs/DOCUMENTATION.md).
- Follow [agent gotchas](docs/AGENT-GOTCHAS.md) and
  [Windows gotchas](docs/WINDOWS-GOTCHAS.md) for platform-specific constraints.

## Completion

A change is done only after independent review, canonical origin publication,
mirror synchronization to the same commit, and passing ticket-related CI. Verify
the exact SHA and results with the [publication and delivery procedures](docs/PUBLICATION-GUARD.md);
attribute failures with `node scripts/ci-brief.mjs <sha> --base <base-sha>`.
