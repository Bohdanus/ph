# Shared skills: sources, destinations, and sync

## Source of truth

`.skills/<name>.md` is the canonical instruction file. Any files under
`.skills/<name>/` are supporting assets and are part of the same bundle. The
`scripts/skill-sync-manifest.json` classifies every canonical skill by host
group and declares every supporting asset. The sync command fails if a source
skill or asset is missing from that manifest.

The host groups follow their discovery roots:

| Group                                  | Repository copies                                                                     | User copies                           |
| -------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------- |
| Shared across Codex, Copilot, and Kilo | `.agents/skills/`                                                                     | `~/.agents/skills/`                   |
| Copilot-native                         | `.github/skills/`                                                                     | `~/.copilot/skills/`                  |
| Kilo only                              | `.kilo/skills/`                                                                       | `~/.kilo/skills/`                     |
| Codex only                             | none; keep the skill in the canonical source until project discovery can exclude Kilo | `~/.codex/skills/`                    |
| Codex and Kilo native                  | `.kilo/skills/`                                                                       | `~/.codex/skills/`, `~/.kilo/skills/` |
| Retired                                | none                                                                                  | none                                  |

Codex scans repository and user `.agents/skills` locations. VS Code's built-in
Codex integration also discovers workspace `.github/skills` files. Copilot
supports `.github/skills`, `.agents/skills`, `~/.copilot/skills`, and
`~/.agents/skills`. Kilo loads project and user `.agents/skills` by default as
compatibility locations, as well as its native `.kilo/skills` roots. The
current desktop runtime also exposes `~/.codex/skills` in its loaded skill
catalog; that local root is used only for Codex-specific personal skills.
Kilo compatibility loading can be disabled with `KILO_DISABLE_EXTERNAL_SKILLS`; when
that setting is active, Kilo will not discover the shared `.agents/skills` copies.
This sync tool does not change host settings, so check the Kilo configuration before
depending on a shared skill being visible there.

Put a skill intended for all three hosts in `.agents/skills` once. Do not copy
the same shared name into `.github/skills` or `.kilo/skills`: hosts can load
multiple supported roots with host-specific precedence or selection behavior,
and Kilo loads compatibility skills alongside native ones. Duplicate names can
therefore create precedence or selection ambiguity.
Use `.github/skills` for Copilot-native project skills, noting that VS Code's
embedded Codex integration can see them too. Use `.kilo/skills` for Kilo-only
project skills. A project Codex-only skill has no documented exclusive root
because `.agents` is also visible to Kilo and VS Code Codex also reads
`.github`; keep such skills out of project mirrors. Retired entries remain in
`.skills/` as historical documentation but are not installed into any runtime
root.

The Codex, Copilot, Kilo, and Claude Code history guides are shared because a
local agent may need to inspect another host's transcript store; use them only
when the current host can access that local store. The loose-end scanner is
shared for the same reason and requires the Kilo database plus its declared
Python helper/test assets. `free-model-agent-rotation` is shared because its
route policy and local runner are host-neutral; its Kilo-specific guidance is
scoped to Kilo sessions. Kilo cron, recurring-sweep, and pipeline skills remain
Kilo-only because they require Kilo scheduling, task, or worktree features.
`photoshop-tool-creation` uses Kilo-specific task, session, and history workflows,
so it stays out of the cross-host `.agents` root and Copilot. Its single canonical
source is installed in the native Kilo project root and both declared Codex and
Kilo user roots. The `copilot-subagent-launch` guide is installed in
`.github` and `~/.copilot` for the Copilot-native workflow. The retired
Notion-pool skill remains in the canonical tree to explain the old workflow,
but is not synchronized.

Official location references:

- [Codex skills](https://learn.chatgpt.com/docs/build-skills)
- [GitHub Copilot agent skills](https://docs.github.com/en/copilot/concepts/customizations/agent-skills)
- [VS Code Agent Skills reference](https://code.visualstudio.com/docs/agents/reference/agent-skills-reference)
- [Kilo skills](https://kilo.ai/docs/customize/skills)

## Commands

| Command                     | Effect                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `npm run skills:check`      | Verify all declared project copies and report known skills in unsupported project roots.       |
| `npm run skills:sync`       | Synchronize project copies only.                                                               |
| `npm run skills:check:user` | Verify project copies plus declared user copies, and report known skills in unsupported roots. |
| `npm run skills:sync:user`  | Synchronize project copies and declared user copies after preflight.                           |

The `:user` commands add the declared user roots to the normal project scope;
they are not user-only commands. This keeps project and installed copies in one
preflighted synchronization pass. Use `skills:check` or `skills:sync` when you
want project roots only.

The sync script preflights every source and destination before writing and
serializes checks and syncs across worktrees using a per-user lock. It rejects
symlink paths and non-file targets, writes each file through a temporary file
followed by rename, and preserves drifted project and user entrypoints by
default. A disk error can still leave some files updated; rerun the check and
then the same sync command to converge. A project-copy refresh requires one
selected skill:

```bash
npm run skills:sync -- --skill chat-history-query --overwrite-project-drift
```

If a user copy needs an intentional refresh, compare it with the canonical
source and run one skill at a time:

```bash
npm run skills:sync:user -- --skill copilot-chat-history --overwrite-user-drift
```

The command does not delete copies in unsupported roots or unlisted local
skills. A check reports known skills in the wrong roots so those copies can be
reviewed before any removal. This is deliberate: old user copies may have
supporting files or local edits that are not represented in `.skills/`.

## Maintenance

Skill content must not contain repository-relative Markdown links: the source
file is flat, while runtime copies live two directories below a project or home
root. Refer to repository files as root-relative inline-code paths (for example,
`docs/ORCHESTRATION.md`) or use an absolute external URL. Relative files within a
skill bundle must be declared in the manifest and copied with the entrypoint.

When adding or changing a skill:

1. Edit the canonical `.skills` source and all supporting files there.
2. Set its host group and exact asset list in `scripts/skill-sync-manifest.json`.
3. Run `npm run skills:sync` and the focused `npm run skills:check`.
4. Review the generated destination diff, especially any host-specific copy.
5. Run `npm run skills:check:user` to inspect installed copies; update them only
   after confirming each drift is safe to replace.

Do not hand-edit generated runtime mirrors. The byte-comparison test checks
them against canonical sources, and the manifest inventory test prevents a new
skill or supporting file from silently escaping synchronization.
