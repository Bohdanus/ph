---
name: main-branch-sync
description: Diagnose local and remote main divergence in this repository without bypassing its pinned landing workflow.
---

# Main Branch Sync

Use this procedure when `main`, a remote-tracking `main`, or a configured upstream
appears stale or out of sync. Diagnose first; do not assume remote names, repository
identity, or the cause from a successful `git pull`.

## Authority and safety

- Follow `AGENTS.md`, `docs/ORCHESTRATION.md`, and the current-task-worktree and
  landing rules. The staged design and rollout are in `docs/ORCHESTRATION-V2.md`.
- Create a task worktree with `npm run task:start` first. Continue only from the
  absolute worktree path it prints; run subsequent npm and Git commands there.
- Before Git operations, verify `pwd`, `git rev-parse --show-toplevel`,
  `git rev-parse --git-dir`, and `git rev-parse --git-common-dir`. Do not work around
  an unexpected path or damaged metadata.
- In this repository, `main` is a protected, frozen landing mirror. Never directly
  merge, fast-forward, reset, check out, or force-update a `main` ref. Never remove a
  worktree just to make a sync command succeed.
- Do not push a `main` ref to resolve suspected divergence. Normal remote publication
  after a reviewed landing is a separate, explicitly authorized operation; follow the
  repository's publishing procedure and its full pre-push gate in `docs/TESTING.md`.
  This diagnostic procedure does not itself authorize or perform a push.
- A repository-local landing and a GitHub remote synchronization are different
  operations. `main:landing` lands a reviewed task branch; it is not a general
  `origin/main`/`mirror/main` reconciliation tool.

## Diagnose without changing refs

Run these from the verified task worktree and preserve the output:

```sh
git status --short --branch
git worktree list --porcelain
git branch -vv
git remote -v
git config --get-regexp '^branch\..*\.(remote|merge)$'
```

Identify separately:

- The current checkout's `HEAD` and branch.
- The local branch ref, such as `refs/heads/main`.
- Each remote-tracking ref, such as `refs/remotes/<remote>/main`.
- The current branch's configured upstream, if any.
- The intended repository and remote, verified from actual configuration rather than
  names such as `origin`, `mirror`, or an old chat transcript.

`git pull` reports whether the current branch can integrate its configured upstream;
it does not prove that the branch tracks the intended repository's `main`. Likewise,
equal remote-tracking refs only show that the locally recorded refs are equal; they
do not prove that either ref is current on its server.

A branch is normally checked out in at most one worktree, but documented recovery
can deliberately create duplicate `main` checkouts. If `git worktree list` shows
duplicate or surprising branch ownership, follow the repository's recovery procedure
and preserve every checkout. Treat the records as evidence to investigate, not proof
that duplicate worktrees caused a remote-ref mismatch. Do not repair worktree
metadata or remove checkouts as part of diagnosis.

After confirming the intended remote and obtaining authorization to contact it, a
fetch may update remote-tracking refs. Record the fetched refs and compare only
verified names. A history comparison such as
`git log --oneline --left-right <local-ref>...<verified-remote-ref>` is read-only.
If remotes are missing, ambiguous, point to different repositories, or disagree in
ways that need a push or ref rewrite, stop and request an explicit operator decision.
Do not infer which remote is authoritative from its name, branch age, or commit count.

## Refresh a task branch when main moves

If reviewed pins become stale because `main` advanced, refresh the candidate in its
own task worktree, never in the designated `main` checkout:

1. Verify the configured remote and its repository identity. The landing procedure
   uses `origin/main`; follow `docs/ORCHESTRATION.md` if the observed remote differs
   or the remote is ambiguous.
2. Fetch the current `origin/main` only after confirming the intended remote. Merge
   or rebase that revision into the candidate branch in its task worktree, following
   `worktree-merge-harvest` and the current landing instructions.
3. Resolve conflicts in the candidate worktree, review the resulting diff, rerun
   required gates, and compute fresh landing pins.
4. Start a new pinned landing with those refreshed values. Never retry old pins.

If the mismatch is between two server-side remotes, or the authoritative remote is
unclear, stop instead of choosing a direction or pushing one remote over another.

## Landing reviewed task work

For a task branch intended for this repository's `main`:

1. Re-read the current landing procedure in `AGENTS.md` and `docs/ORCHESTRATION.md`.
2. From the task worktree, inspect `npm run main:landing -- status --json`.
3. Check `npm run repo:state -- --for-landing <branch>`. A nonzero scoped result is a
   hold; preserve unrelated findings and do not treat the repository-wide report as
   the landing-scope gate.
4. Review the exact incoming commit, diff, and tree. Resolve the host-native chat ID
   using `docs/CHAT-ID.md`; never guess it.
5. Land only with `npm run main:landing -- land --main-sha ... --incoming-sha ...
--tree-sha ... --branch ... --chat ...`, using the reviewed pins required by the
   current procedure. Do not select a landing mode manually: follow the live status
   and documented rollout threshold.

If the concern is specifically that the server-side `main` differs from local
remote-tracking refs, stop before landing or pushing. Preserve the observed refs and
ask the operator to identify the authoritative remote and approved reconciliation
procedure. Do not use a task landing to silently rewrite remote history.

## Report

State the verified checkout path, local branch and `HEAD`, configured upstream,
remote names and URLs (redact credentials), compared ref SHAs, commands run, and the
remaining decision or next safe action. Distinguish stale tracking information from a
stale local branch; do not claim a root cause until the evidence establishes it.
