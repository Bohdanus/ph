# Local protection profiles

## Agent commits

In a linked `task/` worktree with a matching recorded Codex session, ordinary commits
run structural checks and staged lint. Citation and feature merge loss findings are
warnings. The commit hook adds the verified `Chat` trailer if absent and rejects a
conflicting one. Other hosts need a verified session integration; without one,
or with an explicit strict profile,
the full commit gate remains active. Run `npm run gate:commit` for the full gate
on demand. Resolve the host ID using [CHAT-ID.md](CHAT-ID.md); never invent one.

Feature merges may commit normally in the verified task worktree. Review the
result for lost work: the warning does not establish semantic correctness. Main
landings still require the protected workflow and exact reviewed pins. The main
ref and publication guards remain active.

Use a separate clone on the human machine and run `npm run human` in it from
your own terminal. No administrator step is needed: there is no machine marker
and no sudo. The command only refuses when its environment shows an agent
session (a variable beginning `CODEX_`, `KILO_`, `COPILOT_` or `CLAUDE_CODE_`,
or `CLAUDECODE`), so an automated session cannot switch hooks off for a clone;
run it in a terminal that is not inside one. This selects an empty Git hooks
directory for the primary checkout and restores TypeScript's normal launcher.
The profile persists across installs, prepares and branch switches. Run
`npm run mode -- status` to inspect it. Run `npm run nohuman` to restore the
managed hooks and compiler guard. The default remains strict.

The setting lives in this clone's Git configuration. A conditional include
matches its primary Git directory only. Linked worktrees keep the shared managed
hooks, including main-ref protection. `npm run human` refuses linked checkouts
and clones already containing linked worktrees. Keep the human clone separate
from agent worktrees and use the agent clone for automated work. If a linked
worktree is created manually afterward, its hooks remain managed, but its refs
are shared with the hook-free primary checkout. Remove that arrangement and
use a separate clone for agent work. Existing custom
hook configurations require review before changing them.

A hook-free clone can change its own local refs and push using its credentials.
Local Git hooks cannot prevent a same-user bypass. Keep required CI, protected
branches and restricted publication credentials enabled on the remotes. Other
machines retain their own Git configuration and managed hooks.

## Linked agent worktree

For a limited validation opt-out in a linked task worktree:

```sh
npm run mode -- linked pre-commit pre-push
npm run mode -- status
npm run mode -- strict
```

Select either or both validation hooks. Commit-message attribution, merge checks,
post-merge bookkeeping and the shared main-ref guard remain active. A merge still
runs the original pre-commit guard, and a push containing a main ref still runs
the original pre-push gate. The designated main and primary shared checkout cannot
use this linked opt-out. Tracked Husky validation scripts are checked at
provisioning and on each opted-out hook invocation. Changes require reviewing
and updating the managed hashes. Git's `extensions.worktreeConfig` setting can
remain enabled after restoration to preserve sibling configuration.
