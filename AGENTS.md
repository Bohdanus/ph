# Repository instructions

Preserve toolbar fidelity.

## Start here

- Start with the task, source, Git state and [HANDOFF.md](HANDOFF.md). Git governs code; Supabase is current coordination; Notion is historical.
- Use Supabase only for explicit, task-scoped coordination: named work-item/message reads, normal claim/start and ownership checks, status/evidence, handoffs/blockers and agent registration. Never list projects or tables or run exploratory SQL to start or implement work. Request only needed rows and fields. See [Supabase workflow](docs/SUPABASE-WORKFLOW.md); these scope limits override broader connector wording in that guide.
- For durable state/replay, read [architecture](docs/ARCHITECTURE.md) and HANDOFF; otherwise use [docs index](docs/README.md).

## Workflow

- Use WSL and an isolated task worktree; preserve dirty/unowned worktrees. See [WSL setup](docs/WSL-SETUP.md)
  and [orchestration](docs/ORCHESTRATION.md).
- `origin/main` is canonical; `mirror/main` follows. Use guarded [landing](docs/ORCHESTRATION.md#landing)
  and [publication](docs/PUBLICATION-GUARD.md); never update main directly, force-push or bypass a gate.
- Keep `board_post` under 4096 bytes; budget 3800 ASCII characters or 1200 if non-ASCII.
- Follow [review](docs/CODE-REVIEW.md), [identity](docs/CHAT-ID.md), [models](MODELS.md),
  [mutation isolation](docs/REVIEW-CONTROLLER.md), [shared skills](docs/SHARED-SKILLS.md),
  [agent gotchas](docs/AGENT-GOTCHAS.md) and [Windows gotchas](docs/WINDOWS-GOTCHAS.md).

## Product and validation

- For checks and authored text, see [testing](docs/TESTING.md), [E2E fixtures](e2e/README.md) and
  [documentation guidance](docs/DOCUMENTATION.md).
- Avoid line-number citations in prose and human-written source/config/markup comments; see
  [documentation guidance](docs/DOCUMENTATION.md).

## Completion

- Done requires independent review, origin publication, mirror at the same commit and passing
  ticket-related CI; verify exact SHAs via [publication guidance](docs/PUBLICATION-GUARD.md).
