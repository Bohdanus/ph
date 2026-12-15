# Local protection profiles

The default is **strict**. AGENT currently retains the strict gates while the
lightweight agent changes are developed. CI and remote branch protections are
unchanged. Profile settings live in Git metadata and survive installs, branch
switches and restarts.

## Standalone human clone

Create a separate clone outside the agent repository and its worktrees. Before
the first install, from an ordinary operator terminal, run:

```sh
node scripts/protection-profile.mjs human
node scripts/protection-profile.mjs status
npm ci
npm run build
```

Once dependencies are installed, `npm run mode -- status` also reports the
profile. The human profile skips agent hooks and main registration during
prepare. Normal npm lifecycle scripts and TypeScript compilation still run.
Use ordinary Git commits and feature-branch pushes without a Chat trailer.
A human-specific pre-push hook refuses direct pushes to main. Hand the exact
candidate to the designated publisher in the agent clone for paired publication.

Human mode requires a standalone clone with no existing custom hooks or agent
main registration. Do not add linked worktrees to that clone. Agent task
provisioning refuses it. Local hooks and environment checks are workflow
safeguards, not a security boundary against a process with the same OS identity.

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
designated main and primary shared checkout cannot opt out. Existing custom
hooks and nonstandard Git layouts require manual review.
Tracked Husky validation scripts are checked at provisioning and on each
opted-out hook invocation. Changes to those scripts require reviewing and
updating the managed hashes before an opt-out can be used.

Restoring strict reinstates the previous hooks path and profile. The Git
`extensions.worktreeConfig` setting can remain enabled after linked provisioning
so sibling worktree configuration is preserved. The legacy `nohooks` command
is a separate per-install opt-out for standalone clones and is superseded by
the persistent human profile for this workflow.
