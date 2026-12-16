# Local protection profiles

The default is **strict**. AGENT currently retains the strict gates while the
lightweight agent changes are developed. CI and remote branch protections are
unchanged. Profile settings live in Git metadata and survive installs, branch
switches and restarts.

## Checkout boundaries

An operator-only clone has its own Git common directory. Ordinary feature
commits and pushes can run without agent attribution in that clone. Main
publication remains subject to the approved paired publisher. Normal npm
lifecycle scripts and TypeScript compilation still run.

Shared or registered checkouts retain the managed hooks. This includes a clone
that acquires linked worktrees after setup. A linked checkout shares refs with
its siblings, so it cannot use the standalone operator workflow. Existing
profiles without the main guard must be restored from an operator terminal with
`npm run nohuman` before normal use. Local hooks and environment checks are
workflow safeguards and cannot enforce a security boundary against the same OS
identity.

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
so sibling worktree configuration is preserved.
