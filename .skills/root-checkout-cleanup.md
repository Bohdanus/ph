---
name: root-checkout-cleanup
description: Attribute and preserve accidental work in the shared repository root checkout; clean only through a reviewed exact-path helper, and stop read-only when that helper is unavailable.
---

# Root checkout cleanup

Use this procedure when asked to recover or clear accidental changes in the
shared primary checkout at the repository root. The root checkout is not the
designated `main` worktree and is not a task worktree. This procedure does not
authorize landing changes or synchronizing remotes.

## Verify the cleanup helper exists

Before using any capture, plan, fingerprint, or apply command below, verify in
the current checkout that `scripts/root-checkout-cleanup.mjs` exists and that
`package.json` defines `root:cleanup` to invoke it. Both must be present and
match this procedure. If either is missing, incomplete, or differs from the
reviewed implementation, stop after read-only inventory. Do not substitute
ad-hoc Git or filesystem commands for the missing helper; report that safe
root cleanup is unavailable until its exact-path tooling receives a separate
implementation and review. A skill copy does not install or imply that tool.

## Non-negotiable boundary

- Never use the root as the working directory or directly read or mutate its
  files. `worktree-inventory` may inspect root status; exact file capture and
  mutation must use `scripts/root-checkout-cleanup.mjs`, invoked through
  `npm run root:cleanup` from a registered task worktree. That script may use
  exact-path Git and file operations internally; this exception does not
  authorize ad hoc `git -C`, shell, or filesystem operations against the root.
- The tool cannot discover Copilot, Kilo, Codex, or other live writers. The
  operator must inspect current session state and the complete relevant
  parent/child family, ask active writers to pause, and record a fresh
  `writerReview` in the exact plan. An active writer, an in-progress operation,
  or uncertain ownership blocks apply.
- Before cleanup, run `node scripts/worktree-inventory.mjs` and
  `npm run branches:orphan` from an authorized task worktree. Run
  `npm run repo:state` there for the repository-wide report. These reports
  establish repository state; they do not authorize mutation or replace an
  exact capture of root file contents.
- Do not run `git restore .`, `git reset --hard`, `git clean -fd`, `git stash`,
  `git checkout --`, `git add -A`, or `HUSKY=0` against the root. A previous
  broad restore-and-clean operation left useful changes unaccounted for.
- Use an isolated task worktree under `.kilo/worktrees/` for tracked edits,
  tests, commits, and any Git mutation. Start it through
  `npm run task:start`; verify its absolute path and Git metadata before acting.
- Do not confuse cleaning the root with changing its branch, landing work, or
  making local or remote refs match.

## 1. Freeze writers before capturing state

1. From an authorized task worktree, use the approved inventory tool to record
   the root path, branch, `HEAD`, and status. Include staged, unstaged,
   untracked, and relevant ignored paths; do not assume the root is on `main`.
2. Identify current Copilot, Kilo, Codex, and other known writers whose tools
   may target the root or any candidate path. Check live session state and the
   complete relevant parent/child family. An unrelated active worktree is not
   by itself a blocker. A chat's opening directory, recent timestamp, or final
   summary alone does not prove which files it wrote or that a relevant writer
   has stopped.
3. Ask active writers to pause changes to the root and report their exact
   worktree, paths, and pending operations. Do not interrupt an operation
   already in progress. If a writer, child, or process is active or unresolved,
   stop cleanup and leave the root unchanged.

## 2. Capture an exact, stable inventory

After writers have paused, capture from the task worktree to an archive outside
the repository:

```sh
npm run root:cleanup -- capture --out <absolute-archive-directory>
```

Add `--include-ignored <exact-path>` only for a specific ignored file that has
been reviewed as neither sensitive nor regenerable. Ignored content is never
cleaned by this tool. The capture records the root branch/`HEAD`, status,
separate staged and unstaged binary diffs, per-path index entries, file bytes,
symlink targets, modes, and SHA-256 hashes. It rechecks status and hashes
before publishing the capture. If the root changes, the capture fails and
must be repeated after writers stop.

Create a plan from the capture:

```sh
npm run root:cleanup -- plan --capture <archive-directory> --out <plan.json>
```

Review every path and fill the plan's explicit action, disposition, evidence,
writer review, and approval attestation. The tool cannot authenticate user
consent or the writer-review claims; do not treat editable plan metadata as
proof. The only supported actions are restoring a
captured modified tracked file to the captured `HEAD`, removing a captured
untracked file/symlink, or leaving a captured ignored file untouched. The tool
rejects directories, conflicts, renames, deletions, unsupported statuses,
unsafe paths, and known secret/cache/build paths instead of guessing.
Cleanup actions currently run only on POSIX systems with Python 3 and
descriptor-relative no-follow deletion support; on Windows, the tool fails
closed before changing any root path.

After the path actions are final, obtain the approval digest:

```sh
npm run root:cleanup -- fingerprint --plan <plan.json>
```

The user approval must name that digest. The writer review must identify the
root, branch, and `HEAD`, list all relevant sessions with `rootWriteState` of
`none` or `paused`, and be no more than 15 minutes old when applied. The plan
records these fields:

```json
{
  "writerReview": {
    "complete": true,
    "checkedBy": "operator",
    "checkedAt": "UTC timestamp",
    "root": "captured root path",
    "rootBranch": "captured branch",
    "rootHead": "captured commit",
    "sessions": [{ "id": "session URI", "rootWriteState": "paused" }]
  },
  "approval": {
    "userApproved": true,
    "approvedBy": "user",
    "approvedAt": "UTC timestamp",
    "pathsSha256": "fingerprint command output"
  }
}
```

These are recorded operator attestations, not automatic session-liveness or
user-consent proof.

Keep the capture outside the shared root. Do not include credentials, `.env`
files, tokens, caches, `node_modules`, or other sensitive or regenerable data
in a repository archive. Preserve symlink targets and executable modes when
they are part of the work. Repository-wide inventory reports are not a
substitute for this exact capture.

## 3. Attribute and evaluate every path

For each staged, unstaged, untracked, or relevant ignored path:

1. Search local Copilot, Kilo, and Codex history by exact path, feature terms,
   and branch/worktree names. Read the original request, the actual write
   tool inputs, the final result, and the complete child-session family.
2. Distinguish the session's recorded working directory from the absolute
   path its tools actually changed. A task prompt naming a worktree is not
   proof that a relative write landed there.
3. Compare the exact contents with current `main`, `origin`, `mirror`, and
   existing local/remote branches. Check both commits and dirty file contents;
   a branch tip does not preserve uncommitted changes.
4. Review the change against its original requirement. For code, run focused
   tests from a separate task worktree. Do not treat generated reports,
   unverified claims, or a passing test count as proof that the work is useful.
5. Assign one explicit disposition: land, rework, archive, discard with
   explicit user approval, or blocked/unproven. Record the owner, evidence,
   hash, validation, and next action for each path.

For ADRs, use `.skills/adr-tracking.md`: verify decision authority and status,
preserve supersession history, and update `docs/README.md`. `docs/adr/` is the
canonical repository location. Do not move files from outside the repository
or put audit reports in the ADR directory without an explicit destination and
classification.

## 4. Preserve before deciding or clearing

- Salvage code in a dedicated task branch based on a verified current base.
  Transplant only reviewed paths; do not reuse the dirty root as the candidate
  worktree and never stage unrelated files.
- Validate the exact candidate tree, run its focused gates, and use the normal
  independent review and pinned landing process when the change is eligible
  for `main`.
- If useful work is not ready to land, preserve its exact content and
  provenance in a durable, approved archive. Keep rejected or uncertain work
  separate from production code. If the archive location is unclear, ask
  before moving files.
- Verify the preserved bytes against the original hashes. A transcript or
  commit preserves intent or committed content; it is not a substitute for an
  exact copy of uncommitted files.

## 5. Clear only the approved manifest

Do not clear anything until all writers are stopped, every path has an owner
or an explicit unproven status, all useful content is durably preserved, and
the user-approved plan names the exact paths and their dispositions.

Apply only that plan from the authorized task worktree:

```sh
npm run root:cleanup -- apply --plan <plan.json> --confirm <branch>@<head> --approve <sha256>
```

Supply the exact digest the user approved. The command requires it again in
addition to the plan's fresh writer review, path-list approval digest, exact
captured root branch/`HEAD`, and unchanged status and file hashes.
It restores only listed tracked modifications and removes only listed
untracked files/symlinks through the descriptor-relative no-follow helper
after verifying their archived copies. It never uses
a directory-wide restore, wildcard, or `git clean`. Ignored data remains
untouched. It does not move the root branch or change any remote ref.

Finally, read-only verify the root branch and `HEAD` are unchanged, the approved
paths are clean, and every preserved hash matches. If another writer changed
the root during cleanup, stop and repeat the ownership and capture steps.

## Report

Report the initial root branch and `HEAD`, each path's owner and disposition,
the archive/worktree/commit location and hash, validation results, final root
status, and every unresolved owner or decision. A non-clean or uncertain root
is a blocked handoff, not a successful cleanup.
