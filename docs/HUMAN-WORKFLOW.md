# Local protection profiles

Use a separate clone on the human machine. An administrator first enables that
machine with the following command on macOS or Linux.

```sh
printf '%s\n' ph-human-machine-v1 | sudo tee /etc/ph-human-machine >/dev/null
sudo chmod 644 /etc/ph-human-machine
```

If the marker is missing, `npm run human` prints these same two commands. In an
operator terminal outside an agent session it also offers to run them for you
with `sudo`, which asks for your own password; answer `n` to run them yourself.
Run `npm run human` in the clone. The root-owned marker is checked when
provisioning and by project scripts. This selects an empty Git hooks directory
for the primary checkout and restores TypeScript's normal launcher. The profile
persists across installs, prepares and branch switches. No terminal or agent
environment check is required. Run `npm run mode -- status` to inspect it.
Removing the marker alone does not restore Git's existing hooks setting; run
`npm run nohuman` in each enabled clone to restore the previous managed hooks
and compiler guard before removing the marker. The default remains strict.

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
