# Local protection profiles

The default is **strict**. AGENT currently retains the strict gates while the
lightweight agent changes are developed. CI and remote branch protections are
unchanged. Profile settings live in Git metadata and survive installs, branch
switches and restarts.

## Human mode (any checkout)

From an ordinary operator terminal in any checkout, including the primary
repository and any linked worktree, run:

```sh
npm run human
npm run mode -- status
npm ci
npm run build
```

Human mode disables every Git hook for that checkout only. It points the
worktree-scoped `core.hooksPath` at an empty directory (`<git-dir>/ph-no-hooks`)
and records the previous profile and hooks path in
`<git-dir>/ph-protection-profile.json`. On the primary checkout with linked
worktrees, only the primary checkout is affected; siblings keep their strict
profiles. Ordinary commits and feature-branch pushes work without a Chat
trailer, and direct pushes to main are allowed in human mode; reviewed
publication still goes through the designated paired publisher. Normal npm
lifecycle scripts and TypeScript compilation still run.

`npm run nohuman` restores protections: the recorded previous profile and hooks
path, or the shared gate in strict mode when the checkout had no explicit
profile. On a linked worktree converted from linked to human, `nohuman` restores
the profile that existed before the opt-out (normally strict). Select a strict
profile explicitly with `npm run mode -- strict` or `agent`.

Human mode does not require a standalone clone, a custom-hook-free checkout, or
the absence of agent main registration. `npm run human` is allowed on any
checkout, including a registered main; linked opt-outs (`mode -- linked` /
`strict`) still refuse the designated main, and `task:start` refuses to
provision from a human-designated main. Linked task worktrees can opt into
human individually. Local hooks and environment checks are workflow
safeguards, not a security boundary against a process with the same OS identity.

Checkouts created with the previous standalone human profile keep their older
hooks (including the old direct-main push guard) until you run
`npm run nohuman` and then `npm run human`; the new per-checkout profile
disables every hook.

## Linked agent worktree

From an operator terminal in the specific linked task worktree:

```sh
npm run mode -- linked pre-commit pre-push
npm run mode -- status
npm run mode -- strict
```

Select either or both validation hooks. The private hook directory lives in the
worktree's Git directory, and Git selects it through worktree-scoped config.
Commit-message attribution, merge checks, post-merge bookkeeping and the shared
main-ref guard remain active. A merge still runs the original pre-commit guard,
and a push containing a main ref still runs the original pre-push gate. The
designated main and the primary shared checkout cannot opt out. Existing custom
hooks and nonstandard Git layouts require manual review.
Tracked Husky validation scripts are checked at provisioning and on each
opted-out hook invocation. Changes to those scripts require reviewing and
updating the managed hashes before an opt-out can be used.

Restoring strict reinstates the previous hooks path and profile. The Git
`extensions.worktreeConfig` setting can remain enabled after linked provisioning
so sibling worktree configuration is preserved. The legacy `nohooks` command
remains a separate per-install opt-out, superseded by the persistent human
profile for this workflow.
