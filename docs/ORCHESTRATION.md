# Orchestration: worktrees, the swarm board, and the worktree list

How concurrent agents stay out of each other's way. `AGENTS.md` keeps the
short form — create a worktree, one root agent per worktree, claim what you
touch — and this file is the detail behind it.

## Choosing the delivery route

There are two routes (PEDEC-54). Choose by how much testing it takes to be confident and by
what a mistake would cost, not by lines, files or test counts. Both end in the guarded
publisher, and both use only focused tests locally.

| The change                                                                                                                                   | Route                                   | Before delivery                                              | Broad run                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------ | ------------------------------------------- |
| Bounded, understood, disjoint and low-risk, such as a one-tool pixel fix or a docs fix                                                       | Guarded local landing; a PR is optional | Focused tests, and independent review of the exact candidate | Hosted `main` CI, after publication         |
| A broad refactor; history, replay, state, resource ownership, persistence, security, architecture, bundled assets, CI or gates; or any doubt | Dedicated PR against mirror `main`      | Focused tests, and independent review of the exact candidate | Hosted PR CI, full pipeline, before publish |

- Reuse an open PR of the same scope. A draft may be pushed early to keep work safe; do not push
  unfinished iterations only to churn CI.
- Record each PR as draft or ready, with the reason. Once an exact head is complete and reviewed,
  whoever holds its custody marks it ready and confirms that a CI run covers that head, without
  waiting for the result. An incomplete or root-held PR stays draft; a stacked one names its parent
  and is published in order or as one exact combined candidate.
- Implementation is Done under [Completion](../AGENTS.md#completion). Do not wait or poll for review
  or the pipeline: record the exact PR and take the next eligible task.
- Before publishing a PR, verify the run's head, base and tested merge tree, its job inventory and
  results, and the tree that will actually land. A red or incomplete required check is not safe.
- A merge made on GitHub changes only the mirror and is not delivery. The publisher's candidate
  contains the reviewed PR head on top of current `origin/main`.
- A change that keeps waiting in the local landing or test queue moves to the PR route.
- If local publication cannot proceed, keep the candidate branch and hand it off with its exact
  head, or open a PR. A changed ticket status is not publication.
- Named native, activation and dependency gates stay. Work that depends on a change waits for its
  verified publication on `origin` and `mirror`.

## Repository authority and sync direction

`origin` (`drguz69/lightshopy.com`) is the canonical master repository; its live
`origin/main` is the source of truth for accepted code. `mirror`
(`Bohdanus/ph`) is secondary. It is the collaboration and compute repository
used to communicate with Sonnet, and must be kept current with accepted origin
work. The mirror can carry proposed Sonnet changes, but those changes become
canonical only after review and landing on origin.

The repository also calls the designated local `main` worktree a “read-only
mirror” because it is a protected checkout used by the landing machinery. That
local checkout is not the GitHub `mirror` remote. The local `main` ref is an
integration mechanism; it does not outrank `origin/main`.

### Reconcile and publish

1. Fetch both remotes and read their live `main` SHAs (`git ls-remote origin
refs/heads/main` and `git ls-remote mirror refs/heads/main`). Never infer
   remote state from tracking refs alone.
2. Base new accepted work on current `origin/main`. Take it by the
   [route it needs](#choosing-the-delivery-route): a small confident change lands
   locally using the pinned landing procedure below; a larger or risky one passes
   its PR checks first. Then publish the accepted commit to
   `origin/main` first. Verify the live origin SHA before updating the mirror.
3. Advance `mirror/main` to the exact accepted `origin/main` SHA with an
   explicit refspec and a normal fast-forward push. Do not force-push. If
   `mirror/main` is not an ancestor of `origin/main`, stop and audit every
   mirror-only commit. Bring selected work into an origin-based task branch,
   review and validate it, land and push it to origin, then fast-forward the
   mirror. Preserve unselected mirror-only commits on their refs until their
   disposition is recorded.
4. Repeat this synchronization after each accepted origin `main` update and
   before asking Sonnet to continue from the mirror. A mirror E2E result is
   evidence about the exact tested mirror SHA, not a substitute for source
   repository CI or an origin landing.

For an in-flight snapshot and later queued landings, follow the [worked handoff](PAIN-POINTS-REMEDIATION-PLAN.md#publication-handoff-for-a-pinned-snapshot).

For publication after the reviewed local landing, use
`node scripts/publish-main.mjs --sha <full-reviewed-commit-sha>`. The command
reads both live remote tips, fetches and verifies those exact tips, and refuses if
origin is not an ancestor of the reviewed commit or mirror contains history
that is not already in origin. It pushes the supplied commit SHA to
`origin/main` first, verifies the live ref, then pushes that same SHA to
`mirror/main` and verifies both receipts. Each push uses an explicit
`<sha>:refs/heads/main` refspec with no force option. A concurrent update is
rejected by Git's fast-forward rule. If origin succeeds but mirror changes before
its push, the command reports the partial result and
leaves the mirror untouched. Audit the new mirror tip and rerun with the
accepted origin SHA; never force-push to resolve the divergence.

Network operations use a temporary Git repository with URL rewrite configuration
excluded. The source checkout's pre-push hook still runs with its original
working directory and environment. A missing hook blocks the push. Transport
settings for SSH, HTTP and credential helpers are carried into the temporary
process. Fetched objects are imported into the source repository for ancestry
checks, and temporary publication refs are removed after the check.

If the remotes diverge, compare their live tips, merge base, unique commits,
and tree changes before acting. Preserve both histories in an origin-based
candidate when the unique work is accepted. Do not reset local `main`, overwrite
either remote, or treat a locally clean checkout as proof that the GitHub
remotes agree.

This document's `task`, `agent_manager`, and Kilo database instructions describe
Kilo Code. Codex uses different delegation tools and configuration; see
[`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md) for Codex-specific workflows.

The operational landing procedure is selected by
`npm run main:landing -- status --json`. While it reports `mode: legacy`, follow
the legacy landing and recovery sections in this document. `ORCHESTRATION-V2.md`
is a proposed target design; its presence, scripts, or test evidence do not make
CAS mode active. Use the v2 procedure only after the runtime mode and its rollout
gates confirm activation.

## Find the trap you are in

This file is over a thousand lines and **97 of 3,244 sessions — 3.0% — have ever opened it
with a real read**, so reading it front to back is not a strategy and arriving at the right
section by scrolling is not either. Start from the symptom. Every row is a trap that has
actually cost time in this repository, and the right-hand column is the paragraph that will
save you the next one.

| You are                                                             | Go to                                                                                                          |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| about to commit in the main checkout                                | [The rule is enforced at the commit, not by the reader](#the-rule-is-enforced-at-the-commit-not-by-the-reader) |
| about to `git add -A`, or the index holds changes you did not stage | [Worktrees](#worktrees), the two staging bullets                                                               |
| about to remove a worktree or a branch                              | [Removal goes through one program](#removal-goes-through-one-program)                                          |
| being refused by `npm run dispose`                                  | [Removal goes through one program](#removal-goes-through-one-program)                                          |
| landing a branch, or resolving a merge                              | [Worktrees](#worktrees), the `merge-takeover-guard` limits                                                     |
| holding a file lock, or losing one                                  | [Resource locking and releasing](#resource-locking-and-releasing)                                              |
| putting work on the board                                           | [The swarm board](#the-swarm-board)                                                                            |
| refused by `swarm resolve` or `swarm close`                         | [The swarm board](#the-swarm-board), the sequence table                                                        |
| wondering which model or provider a subagent ran on                 | [Which provider did a subagent run on?](#which-provider-did-a-subagent-run-on)                                 |
| inheriting a stalled or dead session's work                         | [Unexpected agent recovery](#unexpected-agent-recovery)                                                        |
| Git reports broken `.git` or worktree metadata                      | [Recovering Git metadata](#recovering-git-metadata)                                                            |
| reading a worktree list                                             | [The list of worktrees: `WORKTREES.json`](#the-list-of-worktrees-worktreesjson)                                |
| starting a Photoshop or algorithmic change                          | [Research before implementation](#research-before-implementation)                                              |
| running an overnight task to completion                             | [The task lifecycle](#the-task-lifecycle)                                                                      |
| finding a branch with no worktree                                   | [Branches nobody holds](#branches-nobody-holds)                                                                |
| delegating from Codex                                               | [`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md)                                                             |

**Most of the rules below were written after the incident that motivated them**, so
"documented but still violated" is usually the wrong diagnosis — the rule did not exist yet.
The two genuine compliance failures against auto-injected `AGENTS.md` needed programs as well
as paragraphs. Releasing a claim now preserves live file locks held by other identities; the
separate self-close identity limitation remains known and unfixed because board identities are
unauthenticated strings.

## The task lifecycle

Normal: `researching -> implementing -> reviewing -> syncing -> gated -> landed -> released`.
Exceptions: `blocked`, `unproven`, `obsolete`; each records evidence and a next action. “Done”
means released or explicitly handed off, never merely “the chat stopped”. Record branch, worktree,
commit, validation, and next action at each phase in the task note or swarm log.

### Research before implementation

For Photoshop behavior, UX, or non-trivial algorithms, use live `websearch` before code. Open and
prefer current Adobe/primary sources, verify load-bearing claims with two sources when possible,
and record URL, version, claim status (`sourced`, `inferred`, `override`, `Unverified`) in the
research note or handoff. Resolve source conflicts by version; local code describes this app, not
Photoshop. See [`docs/TOOLS-RESEARCH-BRIEF.md`](TOOLS-RESEARCH-BRIEF.md).
For Supabase-backed project coordination, follow [`SUPABASE-WORKFLOW.md`](SUPABASE-WORKFLOW.md); verify
repository and Git state directly before acting on a task or recording it as complete. Read
relevant agent handoffs and reviews, disposition their material findings against current
repository evidence, and route verified changes through the normal worktree, review, test, and
landing lifecycle. Supabase work-item status is not proof of integration or authorization.

Every brief names **Goal, Owner, Worktree, Paths, Dependencies, Proof,** and **Handoff**. Reviewers
receive the contract and diff, not the writer’s rationale; they never edit. Keep a
user-requested review, audit, or summary in the root when its evidence fits one
direct read or follows a single continuous trace; do not split it by labels or
subsystems just to fan out. For implementation reviews, the default is one bounded,
read-only local subagent in the implementing session; scale review depth to the
change's risk and contract. For A/B changes, adjust review depth to risk; run the
focused tests required by the change. C-risk changes require a trusted
independent non-author review plus the affected integration evidence. Parallelize only independent scopes with distinct coverage;
do not impose two reviewers or a central review queue by default.

### Autonomous and overnight runs

- Create and verify the worktree before fan-out; claim files before editing. One writer owns each
  file and a reviewer is read-only.
- Work in acceptance slices and record commit, validation, and remaining risk. A running command,
  old inventory, or last chat message is not a checkpoint.
- Stop only with a validated review-ready commit or an evidence-backed handoff. Crashed dirty work
  is preserved before releasing claims, merging, or removing anything.
- For the PR route, push the branch and open or update its PR; do not land it locally. For the
  local route, sync `main` into the branch, rerun gates, and land only from a clean current checkout. Recheck
  diff, status, scoped `repo:state --for-landing`, liveness, and `git cherry` immediately before
  landing; use the full `repo:state` report when examining or disposing of worktrees.

### Subagent result handling

- Split broad research into bounded, non-overlapping tasks with explicit evidence scopes and
  deliverables. Ask each task for concise evidence, the scope checked, and an explicit findings or
  no-findings conclusion; the coordinator verifies and reconciles the results.
- A host-reported error, missing or empty output, or truncated response is inconclusive, not a
  successful no-findings result. Inspect the host-reported completion or error state and any
  available complete output before relying on the result. A non-empty response that does not
  address its assigned evidence scope is also inconclusive for that scope.
- Record the status and evidence actually returned. Do not infer a cause or a general failure rate
  from one incident. A no-findings answer should identify what it checked so its scope can be
  verified.
- Keep host-managed subagent results from `agent_manager` distinct from text-only
  `scripts/free-model-pool.mjs` completions. The completion runner validates complete, non-empty
  output and applies its documented route behavior. `scripts/free-subagent-launcher.mjs` returns
  the host result and does not automatically retry the task. Its task payload has no `maxTokens` or
  timeout field, so completion-runner token and timeout settings are not a numeric budget for
  host-managed tasks.
- If follow-up is warranted, dispatch a narrower, non-overlapping task only after confirming that
  the earlier task has stopped and checking current route eligibility. Do not duplicate in-flight
  work or repeat an unchanged brief as an assumed recovery strategy.

### Tool limits

`main-worktree-guard` is post-write; worktrees must exist before fan-out. Swarm leases renew on
swarm commands, not during long waits. Inventory omits branch-only refs; `branches:orphan` reports
but does not decide them. Prepare clean feature merges in their task worktree with
`git merge --no-commit --no-ff <sha>`, then record them with `git commit`; the direct
self-committing merge hook cannot identify the incoming commit and refuses it. On `main`, use
the owner-tracked landing wrapper and supply reviewed parent and tree pins. Pins are review
evidence, not a
cryptographic approval token. Fast-forwards and `git merge --squash -X ours` bypass the blocking
hooks.

## Worktrees

### Current task worktree and landing commands

- Start in an isolated task worktree with `npm run task:start -- <slug> [--base main] [--host kilo|codex|copilot] [--deps none|ci] [--json]`. Use `--adopt <path>` for a host-created registered worktree. Continue only from the absolute worktree path the command prints.
- Before claiming a ticket, run `node scripts/ticket-prior-work.mjs PEWORK-<n> [--ticket-file <path>]` to list remote and local branches and commits that already exist for it; it is read-only and always exits 0, so read its result line.
- Reusing a worktree's owner record is allowed only when the requested host and native chat ID match exactly; conflicting ownership fails closed.
- Make tracked edits and run npm/Git commands only in `.kilo/worktrees/`. Provisioning verifies the designated main checkout and freezes it as a read-only mirror. Do not edit files or resolve conflicts in main.
- Check `npm run main:landing -- status --json` and the scoped `npm run repo:state -- --for-landing <branch>` before landing. Land only with `npm run main:landing -- land --main-sha ... --incoming-sha ... --tree-sha ... --branch ... --chat ...`; never run `git merge`, fast-forward, squash, or `update-ref` on main directly.
- If the global roster is unreadable or would traverse a damaged unrelated checkout, use `npm run repo:state -- --for-landing <branch> --source-worktree <absolute-source-root> --json`. This is a read-only selected-path diagnostic: it checks the exact source branch/worktree and registered main in the same repository without enumerating siblings. Its `coverage: "selected-only"` does not attest to any other checkout or globally unique branch placement. A selected checkout that cannot be read, has conflicting operation state, or fails main registration/status/freeze verification still refuses. Pass the original reviewed pins to the existing landing wrapper; this diagnostic is not landing or publication authority. When the selected main itself cannot be used, follow the publication recovery guidance rather than deleting metadata or bypassing the gate. It refuses to run while a Git routing variable (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, the object-store and `GIT_CONFIG*` overrides) is set, because such a variable can point Git at a different index than the selected checkout's: unset it and run again.
- The default landing mode remains `legacy` while CAS shadow results accumulate. Do not select `cas` until at least 10 consecutive `shadow-ok` results and no I1-I10 failure. During this transition the pinned legacy wrapper temporarily thaws main for its reviewed operation, refreezes it when Git is clean, and leaves failed merge state writable for recovery. CAS landings update the main ref atomically and converge the mirror afterward.
- During a mirror heal, ignored paths that may collide with the target tree are checked using case- and Unicode-normalized candidates, then verified against filesystem identity before archiving. Git may report an ignored directory instead of its contents, so descendant checks query only target-tracked paths; unrelated ignored siblings are not archived. Colliding data is archived and hash-checked before being moved aside; convergence then uses a non-forcing checkout that refuses to overwrite a newly created ignored path. A failed checkout leaves the recovery marker and archive for inspection, and retries refuse any newly appeared collision until it is manually preserved. If a target file would replace an ignored directory, convergence fails closed so local descendants remain in place. Distinct names on case-sensitive filesystems remain ignored; ambiguous symbolic-link aliases fail closed rather than entering the archive.
- Use the host's base-branch picker for host-created worktrees; it is not shared across Kilo, Codex, and Copilot. Do not relocate or move existing worktrees as part of ordinary task setup.
- Do not hand-edit `.git`, `gitdir`, or `commondir`; damaged metadata uses [Recovering Git metadata](ORCHESTRATION.md#recovering-git-metadata). Before every Git mutation, verify `pwd`, `--show-toplevel`, `--git-dir`, and `--git-common-dir`.
- Commits require a `Chat: <native-session-id>` trailer and main landings require `Branch: <source-branch>`. Resolve the chat ID using [docs/CHAT-ID.md](CHAT-ID.md); never guess.
- Use [docs/ORCHESTRATION-V2.md](ORCHESTRATION-V2.md) for the proposed orchestration design and its staged rollout. The legacy procedure in this document remains the operational contract while status reports `legacy`.

**HARD RULE: 100% of work that changes a tracked file is done in its own
worktree under `.kilo/worktrees/`, on its own branch. The main worktree is for
reading and merging only.** There is no percentage carve-out and no "it's only a
comment" exception. The exceptions that remain are not a judgement call: a
read-only investigation that changes nothing, a single-line doc fix **the
operator explicitly asked for on `main`**, and a hotfix the operator asked for on
`main` by name.

- **Before editing tracked files, run `git rev-parse --show-toplevel`.** It is
  the only thing that distinguishes "I am in my worktree" from "I believe I am in
  my worktree". `main`'s checkout path is not proof — an Agent Manager worktree
  session, a `cd` in a previous tool call, or a session started in the root
  checkout and driven into a task worktree all leave you somewhere other than
  where you think.
- **A `task` subagent inherits the caller's working directory, so the worktree has
  to exist before the fan-out and not after it.** `task` creates no session and no
  worktree, and `agent_manager`'s `mode: 'local'` deliberately runs in the caller's
  directory too. A root chat that fans out from `main` is therefore running N
  writers in `main`, and no `kilo.jsonc` permission can prevent it: tool
  permissions match a path glob and have no term for the working directory, so
  `src/foo.ts` is the same pattern in `main` and in `.kilo/worktrees/task`.
  Measured 2026-09-30 against the session database: **1398 `task` subagents ran
  with the main checkout as their directory in seven days**, and 22 Agent Manager
  `mode: 'local'` sessions were editing it in parallel. **Put the worktree path in
  the brief**, because a subagent's cwd only affects relative `bash` — its `edit`
  and `write` calls take absolute paths, so a brief that names the worktree is the
  thing that actually moves the work, and a brief that does not is a fan-out into
  whichever checkout the root chat happens to sit in.
- **One task = one worktree and one branch**, created **before** the first edit.
  Lowercase prefix (`fix/`, `feat/`, `e2e/`, `cleanup/`, `audit/`), for example:
  `git worktree add -b fix/task "$MAIN/.kilo/worktrees/task"`, where `$MAIN` is the main
  checkout's absolute path as [`../AGENTS.md`](../AGENTS.md) under **Worktree FIRST** derives it.
  Use the absolute path — a relative one nests the worktree inside whichever checkout you are
  standing in. A second worktree for the same task is a fork you reconcile by hand.
- **One writer per worktree; readers may share it.** A root-level agent is one a
  human started as a Kilo chat. Two of them never _write_ the same worktree, and
  one does not take over a worktree another is writing in. **Read-only agents may
  share a worktree freely** — inspecting, reviewing and auditing a worktree
  somebody else is working in is the common case and is safe. A reader must
  mutate nothing: no commit, `checkout`, `reset`, `npm install`, or worktree
  removal. Subagents are different again: a fan-out launched by one root agent
  works inside _that_ root's worktree and splits by file, which is the whole
  reason `task` exists.
  **The board cannot enforce this, and the reason matters.** Board identity is the
  git branch (the `agentId` derivation in `resolveIdentity()`, `identity.mjs`), and `holdFiles`
  refuses only a _foreign_ lock,
  so two writers in one worktree are the same agent to the board: both holds are
  granted, and the file reads as uncontended. It is a discipline, not a lock.
  When two writers do collide in one worktree, neither sees it in the board — the
  symptom is a merge conflict or clobbered index, not a refusal.
- **Already compliant if the session you are running in IS a worktree** — an
  Agent Manager worktree session, or any checkout under `.kilo/worktrees/`. Never
  nest a second worktree inside one.
- **A doc-only change is not an exemption.** A comment correction, a stale
  citation, a new `AGENTS.md` paragraph — every one is a tracked-file change and
  takes a worktree. Regenerating `WORKTREES.json` is the one exception, because
  it is untracked.

### The rule is enforced at the commit, not by the reader

`scripts/main-worktree-guard.mjs` runs from `.husky/pre-commit` and refuses to
record an ordinary commit made from either the primary Git checkout or the
designated `main` worktree. The primary checkout stays protected even if it has a
task branch checked out; pinned landings are allowed only in the designated
`main` worktree. It names the worktree recipe and the
one override, so a refusal is a redirect rather than an obstacle: an agent that
meets a bare "no" commits anyway, from the same checkout, on a branch nobody made.
It is a program rather than another paragraph for the two reasons above — a
permission cannot see the working directory, and Kilo has no lifecycle hook that
could veto a write before it happens. The commit is the last moment the damage is
still free to undo, and the one moment git itself guarantees to run code in.
Ordering is load-bearing: it runs before `gate:commit` because that gate is
lint-staged plus `tsc -b` plus a build, and lint-staged rewrites staged files with
`--fix` before the commit is ever called illegitimate.

The hook installer records the designated main worktree's private Git directory
and root path in shared local Git config (`ph.mainWorktreeGitDir` and
`ph.mainWorktreePath`). It also stores a random identity marker in that private
Git directory. The matching marker keeps the same checkout protected if its
`HEAD` is detached or switched during a hook, while a new worktree does not
inherit protection if Git reuses the old path-derived admin directory. If the
private directory changes, the saved path still protects a detached checkout
there; it does not transfer protection to a feature branch that reuses the path.
A hook install while `main` is checked out seeds an identity marker for older
registrations that recorded only the path and private Git directory. A first
install fails when `main` is detached and no saved identity exists. The path
also lets an older linked worktree run the designated checkout's current final
message guard while its own hook file is missing, but only while the saved path
still has the recorded private directory and matching marker; a reused path
cannot supply that guard. Pinned landings and the hotfix override still require
`refs/heads/main` to be checked out. The final `commit-msg` gate requires exactly
one non-empty `Chat:` trailer on every commit after `prepare-commit-msg` has had
a chance to edit the message.

What it does **not** do is stop the write. It runs after the edit, so a session
that writes into `main` and never commits is not stopped by it. It converts "71
rogue commits nobody can attribute" into "a dirty tree the next `git status`
names" — the write side is the process rule above, and the guard is the floor
under it.

A separate merge-hook rule applies in every worktree: prepare clean feature merges with
`git merge --no-commit --no-ff <full-sha>` and record them with `git commit`.
The `pre-merge-commit` hook unconditionally refuses direct self-committing merges;
prepare them with `--no-commit` so the next hook can inspect `MERGE_HEAD`. Feature merges may omit the five
landing pins; a merge into `main` uses the owner-tracked wrapper and requires them. If a direct merge is refused,
check whether Git left `MERGE_HEAD` and abort only that exact attempt before
retrying through the documented prepared-merge flow. Land a main candidate with
`npm run main:landing -- land ...`; the wrapper calls `commit-reviewed-landing.mjs` after taking
an owner lease. Land one candidate at a time; octopus merges
are refused because their multiple incoming commits cannot be checked against a
single candidate SHA.

The shared `pre-commit` dispatcher records the merge parent and index tree in the
worktree's private Git directory after the worktree's own checks and lint-staged
rewrites finish. The final message guard checks that record after
`prepare-commit-msg`, so a hook that removes both `MERGE_HEAD` and `MERGE_MSG`
cannot turn a prepared feature merge into an ordinary commit. It also requires
the final index tree to match the tree pre-commit approved; a message hook cannot
stage a different merge resolution after the takeover check. After an aborted
merge, the next pre-commit clears the record only when the index has returned to
the original `HEAD` tree and no `AUTO_MERGE` marker remains; otherwise, restore
or inspect that worktree before committing. If the abort is confirmed but staged
changes keep the old record from clearing, preserve the working-tree contents,
run `git reset --mixed HEAD` to unstage the index without changing those contents, then run
`node scripts/commit-reviewed-landing-message-guard.mjs --discard-abandoned-prepared-merge`.
That resets only the index; restage the intended changes after the record is
discarded. Re-running the command after a successful discard is a no-op. The
command refuses while merge markers remain or when `HEAD` is not
the recorded parent. A leftover `MERGE_MSG` alone does not block an ordinary
commit after a clean abort. If a prepared merge was already
committed but its cleanup hook did not run, the next pre-commit clears the record
only when `HEAD` is a two-parent commit with the exact recorded parent order and
result tree, and neither `MERGE_HEAD` nor `AUTO_MERGE` remains. This check is
independent of later staged changes; the new commit still goes through its ordinary
checks. It also validates the completed merge's trailers: saved Branch and Chat pins
for a pinned landing, or exactly one non-empty Chat trailer on a feature worktree.
A retry that omits pin environment keeps the recorded pins. A main-worktree record
without saved landing pins stays blocked. A different commit with the same tree or a
commit with invalid trailers does not satisfy the recorded merge and remains blocked.
The merge record begins when the `pre-commit` dispatcher runs. If an operator
runs `git merge --quit` before that first snapshot, Git removes the merge state
while leaving the staged result; the guard cannot recover the discarded parent
from the later ordinary commit. `post-merge` does not run for `--no-commit`, so
it cannot close this pre-snapshot gap. Treat `--quit` as abandoning the prepared
merge and reset or restore the index before making another commit. After the
first snapshot, marker removal is detected and the commit is refused.

Three things stay allowed, each deliberately:

- **A pinned landing.** Use `npm run main:landing -- land ...` with the reviewed parent,
  candidate, tree, source branch, and chat pins. The wrapper prepares the clean merge in `main`,
  takes the exclusive owner lease, refreshes shared hook dispatchers, and commits from the reviewed
  private index snapshot. The hooks still compare `HEAD`, Git's actual `MERGE_HEAD`, the staged
  result tree, and the snapshot marker against the reviewed pins. The marker helps detect accidental
  alternate-index use; a same-user caller can deliberately construct it, so it is not an
  authentication boundary. The helper requires matching `Branch:` and `Chat:` trailers and checks
  that the source branch still resolves to the reviewed incoming SHA. Fast-forward and squash
  merges bypass this blocking check and are not the harvest landing path.
- **An operator hotfix the operator asked for on `main` by name** —
  `ALLOW_MAIN_COMMIT=1`, and only the exact value `1`, because a truthiness test
  would read `ALLOW_MAIN_COMMIT=0` as permission and turn a spelling that looks
  like a denial into a bypass. The commit still requires its `Chat:` trailer.
- **A repository the guard cannot place.** Detection fails open and policy fails
  closed, because they are different questions: a git that will not answer is a
  broken environment, not a decision, and blocking there would trade a real gate
  for a phantom one.

### Main landing ownership and deadlock recovery

Use `npm run main:landing -- status` before a main landing. The command reports the owner branch,
chat ID, script, owner/child PIDs, current step, lease, age, and any unowned Git operation. All
reviewed main landings go through `npm run main:landing -- land ...`; the exclusive lease lives in
the common Git directory and remains when a failed wrapper leaves Git state behind. The wrapper
refreshes shared hook dispatchers before it commits. A pinned landing commit without a current
lease is refused by the commit helper and message guard.

Pass the exact host-native chat ID described by [`CHAT-ID.md`](CHAT-ID.md) to both `land` and
`takeover`. The wrapper validates the Kilo, Codex, and Copilot ID shapes before acquiring or
transferring a lease, so timestamps and descriptive labels cannot be recorded as owners. Shape
validation does not identify the session; resolve the current chat through its host before running
the command.

A detached watcher posts a shared swarm note when the lease reaches 15 minutes and four hours.
At 15 minutes, every other agent should mention the blocker in its own current chat and continue
unrelated work. It must not wait for the landing owner or modify the occupied worktree.

There is one automatic exception to the four-hour recovery path: a landing lease may encounter an
orphan `AUTO_MERGE` in the designated main checkout after the commit guard refuses the reviewed
landing. If the only reported operation is `AUTO_MERGE`, the marker names a valid tree, and the same
main SHA plus marker tree remain continuously observable for 15 minutes, the detached watcher
revalidates the pinned candidate and waits for the landing wrapper and its recorded Git child to
stop. It then creates a unique replacement under `.kilo/worktrees` with `git worktree add --force
<path> main`, installs the hooks there, rechecks all pins, and retries the same reviewed landing.
`main:landing status` reports the observation and replacement path. This does not unlink the marker,
clean files or the index, remove the old worktree, or bypass the commit guards; the damaged checkout
and its Git administrative directory remain untouched for a later sweep. A changed marker or main
SHA restarts the 15-minute observation. Other operation markers, an invalid marker, changed candidate
pins, or an owner/child process that is live or cannot be proven stopped do not qualify.
The watcher runs the reviewed candidate's hook installer with the replacement path explicitly selected;
ordinary hook installs with duplicate `main` checkouts preserve the saved designated-main identity.
If the designated main path changes outside the active lease, the automatic failover stops and
preserves the owner record for review. If replacement creation fails before any new worktree exists,
the watcher restores the original owner and starts a fresh 15-minute observation. Once a replacement
path exists, automatic creation is one-shot; a hook or landing failure preserves the lease and paths
for the four-hour recovery process rather than creating competing main checkouts.

### Blocked landing left by a dead owner (clean `MERGE_HEAD`, paid recovery)

A landing owner that died after `git merge --no-commit` leaves a prepared merge in the designated
main checkout. Until now only the exact orphan `AUTO_MERGE` recovered without the four-hour
takeover. The recoverable shapes are now two, and who may act is split:

| State on main                                                                                                                                                                          | Window                                                                    | Who acts                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact orphan `AUTO_MERGE` (existing)                                                                                                                                                   | 15 continuous minutes unattended; 15 or 5 minutes under `recover-blocked` | The detached watcher, unattended, exactly as before on the 15-minute window; or a paid actor with `recover-blocked`, which may use the fast window |
| Clean prepared `MERGE_HEAD` whose `HEAD`, `MERGE_HEAD` and index tree equal the lease `mainSha`/`incomingSha`/`treeSha`, no conflicts, no unstaged tracked changes, no untracked files | 15 minutes, or 5 minutes (fast window)                                    | Only a paid, confirmed actor with `recover-blocked`; the watcher and free agents observe and report                                                |
| Conflicted merge, dirty tracked or untracked files, pin mismatch, octopus merge, any other operation                                                                                   | never                                                                     | Nobody automatically: reported with the exact state; use the four-hour takeover path                                                               |

Detection is read only and safe for any agent. `status` and every refused landing attempt (and the
detached watcher on each poll) record the observation of a clean `MERGE_HEAD` on the lease with the
same continuity rule as `AUTO_MERGE`: the signature `mainSha:incomingSha:treeSha` must be unchanged
and the previous observation no older than 90 seconds, otherwise the window restarts. Recorded times
that are unreadable, out of order or later than the clock (a rollback or a damaged record) never count:
neither recovery is eligible on them and the next observation restarts the window. The same
callers post one loud board note per signature per 10 minutes once a recovery is possible. It names
the one command below. Free agents must not run it. A report-only state also posts one note, but only
after the owner is proven stopped, and it names no recovery command.

The fast 5-minute window applies only when ALL of these hold; any partial proof keeps 15 minutes:

- the recorded owner pid is not running and the lease recorded its process start token;
- the recorded child, if any, is proven stopped;
- the owner's own heartbeat (`ownerHeartbeatAt`, not the watcher's refresh of `heartbeatAt`) has not
  been renewed for at least two heartbeat periods (60 seconds);
- a landing attempt was refused because of this lease within the last 10 minutes and AFTER the
  owner's last heartbeat (`landingBlockedAt` newer than `ownerHeartbeatAt`; written by a refused
  `land`, including the CAS refusal for an existing lease directory, at most once per minute).

The fast window is used only by the confirmed `recover-blocked` command, for both recoverable shapes.
The unattended `AUTO_MERGE` watcher failover stays on the default 15-minute window.

Observation by `status`, a refused landing or the watcher writes to the lease (the blocked marker,
the merge-head observation, the note-rate record) ONLY when the recorded owner pid is proven dead.
Against a live or unknown owner they are pure reads, so they never contend with the owner's
heartbeat; the owner's heartbeat and lease updates also retry a busy owner-control lock briefly
(5 tries, 20 ms apart) before failing.

A paid agent that has checked the owner process tree clears the blocker with one command:

```sh
MODEL='<the model this agent runs on>'
npm run main:landing -- recover-blocked --token "$LEASE" \
  --chat "$CHAT_ID" --model "$MODEL" \
  --confirm-owner-stopped --confirm-paid-actor
```

The attestation mirrors `takeover`: a native chat ID (see `CHAT-ID.md`), the model the agent runs on
(any paid model, Haiku included) and, when its provider has one, `--reasoning`, plus the
confirmation flags. They are self-attested policy, not enforcement: nothing authenticates
the host or the model, so the launcher must really be a paid, confirmed agent. The chat, model and
reasoning are recorded on the lease and printed in the receipt. Like the four-hour alert, the board
notes do not print these arguments as a copy-paste default. The command works without waiting for four hours. It refuses (changing
nothing) unless the lease is a landing lease with complete pins, the owner and child are proven
stopped, main holds exactly one of the recoverable states above, the observation for the SAME
signature satisfies the 15-minute or fast window, and `assertReviewedPins` passes. It then archives
the owner record, creates a unique replacement under `.kilo/worktrees` with `git worktree add --force`,
installs hooks there, re-verifies every pin in the replacement, runs the pinned landing there and
releases the lease. The damaged checkout, its index, markers and Git administrative directory are
never modified; both checkouts are preserved. It prints a receipt (what was found, what was created,
how to roll back). A second run after success finds no lease and exits 0 without doing anything. If
creation fails before a worktree exists, the original lease is restored and the command may be
retried, and the owner heartbeat the claim wrote is rolled back so the attempt does not look like a
sign of life from the dead owner; after a replacement exists a failure keeps the lease (the
recovery process was the live owner then, so its heartbeat stays) and both paths for the four-hour
path, and no second replacement is created.

If the recovery lands the reviewed commit and then cannot finish (typically the replacement checkout
cannot be made read-only again), it reports `LANDED as <sha>`, exits non-zero and keeps the lease, and
`status` shows the same commit. Do not repeat the recovery or the landing. Fix the reported cause, then
run `release-stale` for that lease from the replacement and `npm run main:freeze`, in that order
(`main:freeze` refuses while the lease exists).

The ordinary `land` path behaves the same way when the reviewed commit is on `refs/heads/main` and only
refreezing the designated main checkout failed: it reports `LANDED as <sha>`, exits non-zero, keeps the
lease (`status` shows the commit) and says not to run the landing again. The fix is the same two steps,
run from the designated main checkout. If Git is read and main is still at the reviewed tip, nothing
landed and the lease is released as before. If main cannot be read back after the refreeze failed, or
its tip is neither the reviewed tip nor exactly the landing commit, the landing action had returned, so
main may have moved: the lease is kept and marked `landingUnverified`, the command says so and prints
the `git show` check to run and the values to compare, `status` and `recover-blocked` say the same, and
nothing automatic recovers, retries or releases it. Run that check, then use the same two steps (and
retry the landing only if main is still at the reviewed tip).

The same holds for every step after the landing action returned (not only the refreeze), and for the
`recover-blocked` and watcher-replacement paths: when Git cannot say whether the landing is on main,
the lease is kept and marked `landingUnverified` rather than reported as a plain failure. The watcher
also never releases a lease on the grounds that an orphan AUTO_MERGE cleared while the lander it names
is still running, because a landing that has just committed looks exactly like that.

Every owner-confirmed way of ending or taking over such a lease repeats what the lease records.
`release-stale`, the four-hour takeover and the recovery `release` print it (a landed commit, or a landing Git
could not confirm), `release-stale` and the takeover also put it in their board note, and each says what comes
next: `npm run main:freeze`, and for an unconfirmed landing a check that `refs/heads/main` is still the reviewed tip
(nothing landed) or that its parents and tree read as the pinned values (it landed), with the values spelled out,
before any new landing. `status` names the action that works: `release-stale` for a landing lease, `release` once
the lease was taken over (`release-stale` refuses a recovery lease). The 15-minute board alert for such a lease
adds the record to its usual "do not wait or take over". The four-hour alert, instead of offering the paid
recovery agent below, tells the reader not to run `recover-blocked` (and, for an unconfirmed landing, not to repeat
the landing before main has been checked) and to finish with `release-stale` and `main:freeze`. A takeover is
needed only when a recorded PID was reused by an unrelated process; it carries the record to the recovery lease.
A prepared merge seen on such a lease is reported and noted as report only, never as recoverable, because
`recover-blocked` refuses the lease. A lease that records no landing gets the same words as before.

If the orphan marker clears before the threshold and main is clean, the watcher releases the landing
lease and tells the operator to retry the same pinned landing, unless the lease records a landing
(a landed commit, or an unverified one) by the time it is released: the release re-reads the lease under
the owner-control lock and leaves such a lease in place with no retry note. The same re-read leaves a
lease in place while the lander it names, or the child it started, is still running, because a landing
that has just committed looks exactly like a cleared orphan; the watcher keeps looking and releases it
once the lander has stopped. If it changes into any other dirty or unmerged state, retain the lease and
use the four-hour recovery path below.

When `land` arms this wait, it prints `landing pending` and exits with code 75; this is not a
successful landing. Code 75 is returned only after the detached watcher reads the matching lease
and acknowledges readiness; watcher startup failure retains the lease and returns an error instead
of reporting pending. The watcher refreshes the owner heartbeat while polling but is not supervised
after readiness; if that heartbeat stops advancing, use the four-hour recovery procedure rather
than assuming the pinned retry will run. Do not run post-merge parent/tree checks until
`main:landing status` shows the lease released and the pinned merge is present in `main`.

If the operator confirms the owner process tree has stopped and `main:landing status` reports a
clean main checkout with no Git operation, the operator can release the abandoned reservation
immediately. `release-stale` archives the owner record and refuses to run if main is dirty or has
operation markers:

```sh
npm run main:landing -- release-stale --token "$LEASE" --confirm-owner-stopped
```

If `status` reports a lease directory with no owner record, the landing process may have stopped
between creating the directory and writing its owner file. After confirming the full holder process
tree has stopped, use this guarded command only when `status` also shows clean `main` with no Git
operation. It archives the directory, and refuses if an owner record or unexpected files appeared;
it does not resolve or discard Git state:

```sh
npm run main:landing -- release-incomplete \
  --confirm-holder-stopped \
  --confirm-no-other-recovery
```

If `status` reports an owner-control lock left by a stopped recovery command, first confirm its
recorded process is stopped and that no other recovery command is running. Then clear only that
coordination file with the guarded command below; this does not release the landing lease or
change Git state. Do not use it to clear the owner lease directory:

```sh
npm run main:landing -- clear-control-lock \
  --confirm-control-process-stopped \
  --confirm-no-other-recovery
```

For dirty or unmerged state other than the exact orphan `AUTO_MERGE` case above, keep the lease and
use the four-hour recovery path unless the operator personally takes responsibility for an earlier
preservation and recovery.

At four hours, an agent that sees the alert must check the owning chat's structured host liveness
and the full holder process tree without opening transcripts. The reported PIDs are direct
processes, not proof that every descendant has exited. If the chat is confirmed dead and the
landing process tree has stopped, launch a paid recovery subagent, on any paid model (not for a lease that records a landing:
see above, it is ended with `release-stale` after the checks described there). This is
the user-authorized paid recovery exception; research and routine reviews remain free-first. The
`takeover` command records a new recovery lease only after the agent supplies the confirmations
(`--confirm-owner-stopped`, `--confirm-chat-dead` and `--confirm-paid-actor`) and the old lease token. A live owner or child PID can be overridden only with its separate
`--confirm-owner-pid-reused` or `--confirm-child-pid-reused` flag after verifying that PID belongs to
an unrelated process and the full landing process tree is stopped. The model and PID-reuse flags
are assertions, not host authentication; the agent launcher must actually
be a paid, confirmed agent: a free agent only observes and reports. Create and verify a dedicated recovery task worktree before launching it, and
give it the absolute path, old lease token, and a recovery-only write set. Resolve the new chat ID
with the current host's instructions in `docs/CHAT-ID.md`.

Before takeover, run `npm run repo:state` and `npm run main:landing -- status --json`. Confirm the
same lease and owner are still reported, main has only the exact orphan `AUTO_MERGE` marker with no
unmerged paths, the owner chat is dead, and the full landing-holder process tree is stopped. Preserve
unrelated repository findings; use the scoped landing report before the eventual landing.

From the recovery agent's task worktree, set `OLD_LEASE` to the exact `leaseId` from status,
`RECOVERY_BRANCH` to the branch checked out in that task worktree, and `RECOVERY_CHAT_ID` to the agent's
verified host-native ID from `docs/CHAT-ID.md`. If a recorded owner/child PID exists but is proven to
belong to an unrelated process, add only the matching PID-reuse confirmation flag after verifying
the holder tree stopped. Replace the two quoted placeholders with the verified values; do not run
them literally. Then claim the lease with:

```sh
OLD_LEASE='<verified leaseId from status>'
RECOVERY_BRANCH="$(git branch --show-current)"
RECOVERY_CHAT_ID='<verified native session ID from docs/CHAT-ID.md>'
RECOVERY_MODEL='<the model this agent runs on>'
export RECOVERY_BRANCH RECOVERY_CHAT_ID RECOVERY_MODEL
npm run main:landing -- takeover \
  --token "$OLD_LEASE" \
  --branch "$RECOVERY_BRANCH" \
  --chat "$RECOVERY_CHAT_ID" \
  --model "$RECOVERY_MODEL" \
  --confirm-owner-stopped \
  --confirm-chat-dead \
  --confirm-paid-actor
```

The takeover changes no Git files, refs, index, or operation markers. Verify that status now names
the paid recovery agent, its recovery branch, and the native chat ID. Preserve the old worktree and its administrative
Git directory. Do not reuse `OLD_LEASE` as the new lease token. The
preferred recovery is to establish a new clean main landing worktree while leaving the occupied
worktree untouched:

```sh
# Continue in the same shell from the verified recovery task worktree. This derives a unique absolute path.
# If the registered main path is C:/..., use Git for Windows and Windows Node even when the task
# worktree is opened through /mnt/c. For native Linux clones, use WSL Git and Node.
set -e
git worktree list --porcelain
pwd -P
git rev-parse --show-toplevel
git rev-parse --git-dir --git-common-dir
RECOVERY_TASK="$(pwd -P)"
REPO_ROOT="$(git rev-parse --show-toplevel)"
RECOVERY_BRANCH="$(git branch --show-current)"
export RECOVERY_BRANCH RECOVERY_CHAT_ID
NEW_MAIN="$REPO_ROOT/.kilo/worktrees/landing-main-recovery-$(node -e 'process.stdout.write(require("node:crypto").randomUUID())')"
test ! -e "$NEW_MAIN" || { echo "choose a unique NEW_MAIN path" >&2; exit 1; }
git worktree add --force "$NEW_MAIN" main
test "$(git -C "$NEW_MAIN" symbolic-ref --short HEAD)" = main
cd "$NEW_MAIN"
export KILO_MAIN_LANDING_RECOVERY_PATH="$NEW_MAIN"
node "$RECOVERY_TASK/scripts/install-git-hooks.js"
git rev-parse --show-toplevel
git rev-parse --git-dir --git-common-dir
git status --short
npm run main:landing -- status --json
NEW_LEASE="$(npm run --silent main:landing -- status --json | node -e 'const s=JSON.parse(require("node:fs").readFileSync(0,"utf8")); if (!s.occupied || !s.leaseId || s.owner?.script !== "paid recovery agent" || s.owner?.branch !== process.env.RECOVERY_BRANCH || s.owner?.chatId !== process.env.RECOVERY_CHAT_ID) process.exit(1); process.stdout.write(s.leaseId);')"
test -n "$NEW_LEASE"
```

`--force` deliberately allows the same `main` branch to remain checked out in the old worktree
([Git worktree documentation](https://git-scm.com/docs/git-worktree)).
Use it only after confirming the old holder is stopped and preserving its dirty files, index, and
Git admin directory; keep that old worktree untouched as the recovery source. Run the recovery task
worktree's hook installer with `KILO_MAIN_LANDING_RECOVERY_PATH` set to the replacement path.
Without this explicit selection, hook installation preserves the saved designation when duplicate
`main` worktrees exist. Verify that `main:landing status` reports the replacement path, `main`, and
a clean Git state before releasing the new lease with
`npm run main:landing -- release --token "$NEW_LEASE"`. If a command fails before release succeeds,
leave the recovery lease and both worktrees intact; rerun status and continue from its recorded state.
Do not reset, dispose, or release before the replacement is verified clean. The new lease invalidates
the old token in both the commit helper and final message guard. Releasing the recovery lease does not approve the
old candidate pins: if `main` or the candidate moved, fetch current `origin/main`, sync it into the
candidate worktree, review and rerun the required gates against the new base, then begin a new pinned
landing with the refreshed main SHA, candidate SHA, and merge-tree SHA. Do not retry stale pins. Do
not remove or prune the old worktree as part of this takeover. If a clean replacement is not viable,
copy every dirty and untracked file
plus the exact operation metadata into a dedicated recovery worktree before any cleaning or
resolution, then resume through the normal reviewed landing flow. Never use `git stash` or
reset/abort an operation whose owner or state is unclear.

### Landing

> Transition note: this section describes the owner-tracked legacy landing protocol, which remains active while `main:landing status` reports `mode: legacy`. `docs/ORCHESTRATION-V2.md` is the target design. Do not switch the default to CAS until 10 consecutive shadow matches and no I1-I10 failure. During this soak, the pinned wrapper temporarily thaws and refreezes a clean main mirror; if Git state is left in progress, it remains writable for the documented recovery path.

- **The main worktree is a landing, not a negotiation.** A branch merges into
  `main` only after `main` has already been merged or rebased **into the branch,
  in the branch's own worktree**, and the gates re-run there. The merge into
  `main` is then a mechanical two-parent commit with nothing to decide. The
  owner-tracked wrapper prepares it with `--no-commit --no-ff` so its actual `MERGE_HEAD` can be checked. Merging a
  stale branch straight into `main` puts the conflicts in a
  shared checkout where every other session is committing.
- **A harvest must pin both merge parents, its tree, source branch, and chat.** Before review
  and gates, record the exact `main` SHA, candidate SHA/tree, source branch, and chat ID. Pass
  those pins to `npm run main:landing -- land ...` as shown in
  `.skills/worktree-merge-harvest.md` §Step 6. The source branch must still resolve to the reviewed
  candidate SHA. Pins are review evidence, not a cryptographic approval token; reflog text is not
  used to identify the incoming side. A board claim coordinates paths but is not a main-ref lock.
- **The landing checkout must be clean before the merge starts.** Run `npm run main:landing -- status`;
  any path you do not own is a hard stop. Do not stage, stash,
  reset, abort, or resolve another session's work to make the landing appear clean. Report the
  holder in your current chat and continue unrelated work; do not wait or edit `MAIN`.
- The landing wrapper refreshes shared hook dispatchers after preparing the merge and before the
  landing commit. If a non-main linked worktree has not synced the tracked hook yet, the shared
  dispatcher still requires exactly one non-empty `Chat:` trailer; it skips only the main landing
  checks and fails closed on `main`.
- **Never resolve a conflict in the main worktree**, and never repair one there
  with `reset --hard`, `checkout --ours`/`--theirs`, `hash-object`, or
  `update-index`. The first two destroy another session's uncommitted work; the
  last two write an index entry no later `git status` reconciles. If a merge
  conflicts in `main`, preserve the owner lease and state, then follow the main landing recovery
  procedure; never let a second session abort an operation whose state may belong to another agent.
- **Do not use `git merge --squash -X ours` or equivalent history-dropping merges.**
  Fast-forwards and this squash shape bypass the takeover hooks; the latter can
  produce no commit or `MERGE_HEAD`, so there is no event for the guard to inspect.
  Use the normal reviewed merge path, or stop and compare both sides explicitly
  in the branch worktree before choosing a non-standard history shape.
- **Never `git stash`.** It is a shared, unordered stack in the common git dir,
  so `git stash pop` in one worktree can pop another agent's stash — and the
  failure is silent in a way that is worse than a lost entry: `git stash push` on
  a CLEAN tree prints nothing, exits 0, and creates **no entry at all**, so the
  `pop` that follows takes `stash@{0}`, which is whoever pushed last. Use a
  worktree or a branch; work set aside on its own throwaway branch holds nothing but
  your own files.
- **Stage only your own paths, everywhere.** The main worktree is not stable
  while you work — other sessions commit into it concurrently. Re-read `git
status` and `git diff` before staging.
- **An index that was ALREADY foreign is the harder half, and nothing here or in
  `AGENTS.md` covered it.** The two bullets above are about your own `git add`. This
  is about arriving at a staged tree you did not stage. `git diff --cached` is the only
  evidence that exists — there is no "who staged this" and no way to ask. Four sessions hit
  exactly this between 2026-09-29 and 2026-10-01: _"the index now has both my changes and the
  other session's changes staged"_, _"The index was staged by something else — my last check
  showed unstaged"_, and twelve files went ` M` → `M ` between two consecutive `git status`
  calls in one of them. **All four probed `.git/index.lock` and all four found nothing**,
  because an in-flight commit holds it only for the seconds it takes and a finished one leaves
  no trace at all. So the repository cannot distinguish the two states, and the procedure is
  the whole of the answer:
  1. **`git diff --cached --stat` before every `git add`**, not after. Once your own paths are
     staged, an intruder is indistinguishable from your own work.
  2. **Never `git add -A` in a checkout other sessions use.** Name your paths.
  3. **A `git commit -a` is worse**, because it sweeps the whole working tree rather than the
     index and gives you no pause in which to look.
  4. If `git status` shows a staged path you do not recognise, **leave it staged**, commit only
     your paths with `git commit -- <paths>`, and report it. Unstaging somebody else's staged
     work destroys the only copy of their intent that exists.
- **`git add -A` in a worktree is not a neutral staging step when the root
  checkout is dirty.** The root is a _different checkout_ of a _different HEAD_,
  so a file the branch never touched can be sitting in the worktree's working
  tree with the root's older content, and `-A` commits it as a deliberate
  reverting of whatever main has since done to that file. A merge of
  `feature/polygon-marching-ants` shipped 17 such reverts — `AGENTS.md`,
  `docs/CODE-REVIEW.md`, and every file main had gained in the e2e-own-server
  work, 1,835 lines — and **not one of them was a conflict**, so the merge was
  clean and the revert was invisible in the diff. The tell is a file that gained
  or lost lines for no reason the branch explains.
  **Now enforced, not merely written down.** `scripts/merge-takeover-guard.mjs` runs from
  `pre-commit` (when `MERGE_HEAD` is set, for a conflicted merge being completed or a clean
  merge prepared with `--no-commit`). The `pre-merge-commit` hook unconditionally refuses
  direct clean merges, regardless of `MERGE_HEAD` timing. A detected takeover is refused
  rather than reported. A reviewer only catches the files its brief happened to mention;
  this catches paths where the merge copied one side's content or silently discarded a
  whole-file change. Three
  shapes, none of which produces a conflict marker: the result is the pre-divergence
  content (the `-A` case above), it is the incoming side's file verbatim
  (`checkout --theirs <path>`, or `git merge -X theirs`), or it is THIS side's version of
  a path having dropped the incoming side's content (`git merge -X ours`,
  `git merge -s ours`, or `git checkout --ours <path>` on one path of a conflicted merge).
  The third was a hole rather than a decision: it is the one shape whose result is HEAD's
  own file, so the guard's scan set — paths the merge moved relative to HEAD — was empty by
  construction and `git merge -s ours` reported `clean — 0 path(s) moved by the merge`
  while deleting the branch's commit. `docs/DOCUMENTATION.md`'s one-home rule is why the
  asymmetry survived: `-X theirs` was documented and its inverse was simply never written
  down, so there was nothing to contradict. The incoming-side scan also checks whole-file
  deletions in both directions: it reports an ignored branch deletion, and it reports a
  deletion that removes distinct HEAD content unless resolve-undo records an explicit
  modify/delete choice.

  It finds that shape through a second scan over **the paths the INCOMING side changed**,
  not the paths HEAD changed, and that distinction is load-bearing: `-s ours` applies
  nothing at all, so a branch's added files vanish too, and a scan over HEAD's changes
  finds only the contested subset and reports the rest of a dropped commit as clean.

  Content changes in all three shapes are measured by asking whether a line the losing side
  committed is **absent** from the result, not by counting a diff. Whole-file deletions have
  no lines on the deleted side, so their missing path is counted once. A conflict resolved by
  staging one whole side's blob is still detected; a custom resolution whose blob matches
  neither side is outside this detector. `--numstat` bills a
  moved line as one deletion plus one insertion, so a result that is a superset in content
  but not in line order reads as a loss; measuring content is what makes "this side's
  version won" mean that something was actually dropped. A resolution that is neither
  side's blob is deliberately NOT reported — see the boundary note in the script.

  `git merge -s ours <ref>` is the standard git idiom for recording that a branch was merged
  without taking any of its content. It is legitimate and deliberate, and it is refused here
  like any other silent discard.

  **Its limits, because a gate that claims more than it has is the failure it replaces:**
  git runs no **gating** hook for a **fast-forward**, so that landing shape is uncovered — safe
  by construction, since the branch tip contains main as an ancestor, but uncovered. The
  non-blocking `post-merge` hook still runs and releases only eligible merged worktrees;
  dirty worktrees remain held and are reported. A hook can be skipped by whoever is
  committing, so these gates guard against mistakes, not against intent.

  **Seven original shapes it used to pass, found by adversarial review and measured, not
  reasoned about.** Each was reproduced against the guard as it stood: a real merge in a
  throwaway repository, driven through `findTakeovers` with the real index. All seven
  destroyed committed work and reported success. The historical replay for those seven
  fixes covered every merge on `main` at that time: the same 36 merges were refused before
  and after, with the same kinds and paths. That count predates the whole-file deletion
  checks below and is not a current replay total.

  | Shape                                              | What it destroyed                                   | How it slipped through                                                                                                                                                                                           |
  | -------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | add/add resolved by `-X theirs`                    | main's whole committed file, **no conflict marker** | the shape asked for a base blob, which an add/add has none of, before it would look                                                                                                                              |
  | a modify/delete resolution                         | nothing — it **crashed**                            | the losing side was HEAD's, and HEAD had deleted the path; `main()` catches `GuardError` only, so the hook exited 1 with a stack trace and no verdict                                                            |
  | an added **empty** file under `-s ours`            | the file                                            | it has no non-blank lines, so "no lines lost" answered for a file that no longer existed                                                                                                                         |
  | an added **gitlink** under `-s ours`               | the submodule pointer                               | the gitlink measure read `losing.oid !== resultBlob.oid` behind a `resultBlob &&`, so an absent entry answered zero                                                                                              |
  | a commit that is only **indentation**              | the whole commit                                    | lines were trimmed before comparing, and `npm run format` produces exactly this commit                                                                                                                           |
  | `-s ours` whose result then had a **mode bit** set | the branch's rewrite                                | `headWon()` was documented as exactly `!moved.has(path)`; a mode-only difference makes a path "move" while HEAD's content still won, and three successive proxies for "already judged" each failed to exclude it |
  | suspect blobs past the **batch buffer**            | six large assets                                    | `maxBuffer` was 256 MiB, `execFileSync` threw `ENOBUFS`, and the `catch` returned an empty map — so every measure returned 0. **Fail-open, on the path where the loss is largest**                               |

  Two of these are worth reading twice, because they are different in kind. The crash is the
  worst _failure mode_ in the file: the most common conflict resolution in git produced a stack
  trace and an exit 1 with no verdict, which is precisely the pressure that ends in
  skipping the gate. And the batch buffer is the worst _silently passing_ one, in a repository
  whose subject matter is images — an unread blob measures as no loss, so the largest possible
  silent pass was also the most likely one. Both now refuse, and the second raises rather than
  returning an empty map: an unread blob must never be a zero.

  **A later adversarial pass found a whole-file deletion gap in both directions.** If the
  incoming side deleted a path, `-s ours` could silently preserve HEAD's file and discard the
  committed deletion. Conversely, a result that applied that deletion could erase HEAD's
  distinct post-base edit. The guard counts the first as one lost incoming path and the
  second as one lost HEAD path; resolve-undo evidence preserves the existing exception for
  an explicit modify/delete choice.

  **One shape it still cannot see, and it is not a merge defect.** `git merge --squash -X ours`
  produces a staged tree identical to HEAD's, so `git commit` answers "nothing to commit", there
  is no commit, there is no `MERGE_HEAD`, and neither hook fires — the branch's payload
  disappears with no event to hang a check on. Plain `--squash` is fine and does not need the
  guard: it stages the real merge result. The fix belongs in a `pre-push` check, where a
  branch's own diff against `main` has two sides to compare.

  **It only sees a merge that is being COMMITTED.** A merge or rebase that stops on a
  conflict runs no hook at all, so an operation left open is invisible to it — which is how
  `integration/sweep-land` sat for a day holding a resolved, compiling, silently-reverting
  merge that this guard would have refused the moment anyone ran `git commit`. `npm run
repo:state` is what reports an operation in progress, and it separates the two states that
  share one `action`: unmerged paths mean git still holds every side and nothing has been
  decided, while **none** mean a resolution is staged in no commit, which `git merge --abort`
  discards. Nothing else in the tree can see that state, which is why it is a command and not
  a field.

  **A hand edit to a file git merged CLEANLY, which is a shape with no conflict marker in it
  anywhere.** Counting `remerge CONFLICT` lines does not measure hand-written merge work, and
  the gap is not small: on the history `findHandResolutions` in
  `scripts/merge-takeover-guard.mjs` was measured over, more paths were hand-edited on a merge
  git had already resolved cleanly than were resolved as conflicts. That function's JSDoc holds
  the rules, the figures, and how to re-derive them; the figures move as `main` grows, so they
  are not held here. What it enforces, in three lines:

  - a path changed after a **clean** merge is **reported** with the count of lines git's merged
    result had and the staged result does not. Refusing those would train every agent to skip
    the gate, which is how the three whole-file shapes above were nearly lost once.
  - a **test** file that git's merge produced and the result does not contain is **refused**,
    UNLESS a side's own commit had already deleted it, which includes every `modify/delete`
    conflict — deleting the file there is git's own recommendation and was reviewed where it was
    written. A path that was renamed is reported as a rename, because rename detection on hides
    the erasure and rename detection off refuses a legitimate rename.
  - a merge run with `-X`/`-s` **cannot be detected and cannot cause the refusal**: git records
    a merge's result in its reflog action, not the invocation, so no hook can read the flag; a
    strategy option resolves a hunk and never removes a path, so its cost is report lines.

  The `comm -13` recipe that used to live here is **retired and was wrong twice over**: it
  reported hundreds of innocent paths when run at the only moment it could act (before the
  merge, `main..HEAD` measures the un-merged tree), and it missed the recorded 17-file
  incident, because a file the branch never _changed_ is invisible to a check built on what
  the branch touched. Run the guard, not the recipe.

- **A red `tsc` in the main worktree may be someone else's work in progress, not
  a broken `main`.** The main worktree is shared, so it is routinely holding an
  agent's half-written change: tests that import a symbol their branch has not
  written yet will fail `tsc` while `main` itself is perfectly green. That state
  blocks every commit made from the main worktree, because the commit hook runs
  `gate:verify` there — and the tempting "fix" is to commit the broken files.
  **Do not.** Read `git status --porcelain` first: a path you have not touched is
  not yours to stage, and its type error is not yours to resolve. Check whether
  the _committed_ state is green instead, in a throwaway worktree, and report the
  block:
  ```sh
  # Run from an already verified task worktree under .kilo/worktrees.
  git worktree list --porcelain
  TASK_WORKTREE="$(git rev-parse --show-toplevel)"
  MAIN="<absolute path paired with branch refs/heads/main>"
  BASE_SHA="$(git -C "$MAIN" rev-parse refs/heads/main)"
  # Provision the throwaway checkout through task:start so it is owner-registered and
  # honours the main freeze; never use a raw `git worktree add` for it.
  VERIFY_SLUG="verify-main-$(date +%Y%m%d-%H%M%S)"
  VERIFY="$(cd "$TASK_WORKTREE" && npm run --silent task:start -- "$VERIFY_SLUG" --base main --deps ci --json \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).worktreePath))')"
  VERIFY_SHA="$(git -C "$VERIFY" rev-parse HEAD)"
  test "$VERIFY_SHA" = "$BASE_SHA"
  (cd "$VERIFY" && npm run tsc && npm run build && npm run test -- "<same failing suite>")
  test "$(git -C "$MAIN" rev-parse refs/heads/main)" = "$BASE_SHA"
  # After testing, run each fresh preflight from TASK_WORKTREE; inspect, do not suppress errors.
  (cd "$TASK_WORKTREE" && npm run repo:state)
  (cd "$TASK_WORKTREE" && node scripts/worktree-inventory.mjs)
  (cd "$TASK_WORKTREE" && npm run branches:orphan)
  (cd "$TASK_WORKTREE" && npm run swarm -- status)
  (cd "$TASK_WORKTREE" && npm run swarm -- doctor --dry-run)
  (cd "$TASK_WORKTREE" && npm run dispose -- "$VERIFY" --codex-owner-audit-complete --dry-run)
  (cd "$TASK_WORKTREE" && npm run dispose -- "$VERIFY" --codex-owner-audit-complete)
  ```
  This checks a recorded committed-main snapshot; if `main` moved during the run, repeat from its
  new SHA before calling the result current. The scratch branch and worktree are named and live
  under `.kilo/worktrees`, not `/tmp`. Do not remove them manually. Before actual disposal, prove
  the owning root and every transitive child session are finished, inspect the target's live
  overlay and curated entry, and confirm its Git operation state is clear. An unrelated
  in-progress worktree must remain untouched; an operation or live owner in `VERIFY` is a stop.
  A refusal caused by the current session's `derived-live-writer` signal is expected: leave the
  worktree in place and record cleanup as pending. Never use a detached worktree, a broad
  `verify-*` cleanup, `git worktree remove --force`, or `--no-live-writers` without independent
  evidence that all writers are gone.
  ```

  ```
- **After any interrupted or abandoned merge**, run `git rev-parse -q --verify
MERGE_HEAD` and `git rev-list --parents -n 1 HEAD` before committing. An
  interrupted merge can leave `AUTO_MERGE` and `MERGE_MSG` with no `MERGE_HEAD`,
  and `git commit` then lands a single-parent commit that reads as a resolution.

#### Attempt fence at the compare-and-set (PEWORK-389: built and tested, not yet wired)

A task attempt that King has released or reassigned must not move `main`, even if its shell is still running with a
reviewed candidate. In the PEWORK-340 incident (King events 873 release, 883 second claim, 889 Review) the first attempt's
candidate reached public main while the second attempt held the ticket. `scripts/lib/landing/attempt-fence.mjs` is the
check that would have refused it. It is not a claim RPC, a writer, a dispatcher or a publication gate.

- **Where it plugs in.** `landCas` already awaits `beforeCompareAndSwap({ newCommit, oldCommit })` under the landing lease,
  after the merge commit is built and immediately before `git update-ref refs/heads/main <new> <old>`.
  `createFenceHook(...)` is that hook. A refusal throws, `landCas` reports `cas-error` (exit 2), and the ref is not
  touched. `cas.mjs` is unchanged.
- **What it checks, in this order, each with a stable code.** King readable (`authority-unavailable`, fail closed); the
  snapshot is about this ticket (`ticket-mismatch`); not released (`released`); the attempt is current
  (`stale-attempt`); the claim event the actor pinned is the current claim and its owner still holds it
  (`stale-claim`); the actor is the owner of an `In progress` ticket (`not-owner`), or the owner who moved it into
  `Review` (or a non-owner under a handoff naming owner, actor, attempt and candidate: `review-handoff-unauthorized`);
  any other state (`state-not-landable`); the commit being written has parents `[main, incoming]` and the incoming tip is
  the reviewed candidate (`candidate-mismatch`); the claim's repository root is in main's history (`wrong-repository`);
  no held commit is in `main..incoming` (`held-ancestor`, with each commit named).
- **Identity.** `work_items.attempt` alone is not enough: for 32 of 358 rows it does not equal the number of
  `Proposed -> Claimed` events (legacy and imported rows). A claim is therefore pinned by its attempt and by the id of the
  claim event the actor saw. The actor is a King agent id the caller supplies; it is never inferred from a Git name.
- **Order of one landing.** Git checks first, then exactly one King read (one statement, so the row and its events are one
  snapshot), then the decision, then the ref update, then `confirmAdmission` re-reads King.
- **What is not guaranteed.** A King read followed by a Git ref update is two systems; this is not an atomic check across
  them. The window is the time between the final King read and `update-ref`. If the attempt is released or reassigned
  inside it the landing proceeds and `confirmAdmission` reports `raced-after-admission` (it never reverts anything).
  Closing the window needs the ref update itself to carry a King-side check, which is a schema or grant change and is not
  proposed here. The test `the residual window is real and is reported, not hidden` pins that behaviour.
- **Read only.** `kingSnapshotSql(ticket)` is one `select` over `work_items` and `work_item_events`; the reader takes an
  injected `select`, so no credential or transport is added by this change.
- **Open for the owners of the landing script, King and the review controller (nothing below is decided or wired):**
  1. where `actor`, `attempt` and `claimEventId` come from at landing time (proposal: they travel with the reviewed pins
     next to `KILO_EXPECTED_BRANCH` and `KILO_EXPECTED_CHAT_ID`, written when the attempt is claimed);
  2. which existing read path supplies `select` (the board client `scripts/agent-board.mjs` already talks to King);
  3. the source of the held list (no existing machine-readable hold list was found in the repository; the fence takes a
     list or an async function of full SHAs);
  4. what an `unconfirmed` or `raced` confirmation must do (proposal: print loudly and post one board note, nothing else);
  5. whether the owner may land from `Review` without a handoff (the fence allows it when the owner made the Review move).
- **Tests.** `scripts/__tests__/landing-attempt-fence.test.mjs`: the decision table, the PEWORK-340 events replayed, and the
  real `landCas` against a disposable repository with a fake King and controlled interleaving (no sleeps).

### Four traps that cost real debugging time

- **A worktree used to run no commit gate at all, silently.** `core.hooksPath`
  was `.husky/_` — a directory husky generates during `npm install` and keeps
  untracked — and git resolves a relative `core.hooksPath` against the root of
  the worktree it is running in. Every worktree made by `git worktree add` had no
  `.husky/_`, so git found no hook, ran nothing, and exited 0.
  `core.hooksPath` now points at `<common git dir>/hooks-gate`, which every
  worktree shares, and the tracked `.husky/<hook>` entry points are what run. **If a hook
  ever stops firing, run `git config core.hooksPath` first and assume nothing.**
  Re-install with `npm install` (the `prepare` script).
- **A worktree on an older commit blocks with a specific message, not a mystery
  one.** Its `.husky/pre-commit` still sources husky's generated preamble, which
  only an install in _that_ worktree ever created. Bring the worktree up to date
  (merge or rebase onto main, then `npm install`). It blocks rather than skipping on
  purpose: a gate that cannot run must not let a commit through.
- **`node_modules` is empty or missing in most worktrees.** Node walks up to the
  parent checkout, so `tsc` and `vitest` mostly work anyway — which is exactly
  what makes it misleading. Vite does **not** walk up, so fonts, images and AVIF
  assets from the ancestor checkout 404 in a worktree. Run `npm ci` there before
  debugging an asset that will not load.
- **A symlinked `node_modules` is a shared toolchain, not an isolated install.**
  Its `.bin` entries and packages resolve from the symlink target, while child
  processes still use the worktree as their working directory. Before replacing
  such a link with an install, remove the link itself; do not let an installer
  mutate the target. Tests that write through resolved dependency paths must
  compare physical ownership and must not edit an ancestor checkout's `node_modules`.
  The tools' own caches used to be the common case: vite's `cacheDir` (vitest's results
  cache sits under it), vitest's module cache and the three tsconfigs' buildinfo all
  defaulted to `node_modules/.vite`, `.vitest-cache` and `.tmp`, so every test run or
  `npm run tsc` in any linked worktree wrote into the one tree that belongs to another
  checkout (the shared module cache alone had grown past a gigabyte). They now live in
  the checkout's own gitignored `.vite/` (vite's `cacheDir`, with `vitest-modules/` and
  `tsc/` beneath it, so the dev server's watcher ignores all of it), named by
  `scripts/lib/tool-cache.mjs` and pinned by `scripts/__tests__/tool-cache.test.mjs`,
  which also fails when a fourth vite/vitest config or a fourth tsconfig appears
  anywhere in the repository. vitest and vite clear their own caches when the installed tree changes, so
  nothing else keeps them fresh. The cost is one cold run per checkout and its own cache
  until the worktree is disposed (`.vite` is on the disposal allowlist); a full-suite
  cache is a few tens of megabytes (an estimate extrapolated from a sample of modules, not
  a measurement of a full run). Two residuals are real and stated, not fixed: vite's config
  loader still writes a transient bundle of each config into `node_modules/.vite-temp/`
  while loading it (only `--configLoader runner` avoids that), and the frozen main checkout
  cannot gain a `.vite` of its own. `freezeCheckout` creates it before freezing, as it does
  `.kilo/worktrees`, and never fails a freeze over it, so a main frozen before this change has
  none until its next thaw and freeze, and vitest run there fails naming the path. A new
  tool that caches by default must be told where to put it in the same
  way: this fix is the configs, not the `ph-heavy` wrapper, which only sees the npm
  scripts and not a bare `npx vitest`.
- **Every worktree's dev server wants :5173, and that used to be the reason e2e lied.** A bare
  `npx playwright test` in a worktree attached to whichever server got to :5173 first — another
  checkout — and passed for the wrong reason; `TEST-FLAKES.md` §10 is a mutation campaign that
  reported seven mutations green that way. **That is closed structurally now, and not by a lock:**
  `npm run test:e2e` runs `scripts/e2e-run.mjs`, which starts the run's **own** server on a port
  it picks, and `playwright.config.ts` sets `reuseExistingServer: false` as a literal with no
  environment variable and no field that can turn it on. A run either gets a server it started or
  it is red. `PLAYWRIGHT_REUSE_EXISTING_SERVER` is refused outright; `PLAYWRIGHT_BASE_URL` is
  refused unless the run says `E2E_ALLOW_REMOTE=1`, which it logs.
- `npm run test:e2e` starts its own server and acquires the clone-shared kernel `e2e` then `heavy` slots. Healthy contention waits indefinitely by default; the old timeout-then-proceed behavior is removed. Broken lock machinery runs unprotected with a warning and a run-record entry; `PH_LOCK_MAX_WAIT` is the explicit bounded escape. Raw Playwright calls bypass the queue and warn, so use the wrapper for local suites and gates.

## What git is doing right now

A worktree that is mid-merge, mid-rebase or mid-bisect keeps that state in its own
git directory — `.git/worktrees/<name>/` for a linked worktree, `.git/` for the
primary. **No commit records it, no branch name carries it, and `git status` in the
main checkout cannot see it.** `MERGE-INTEGRITY-AUDIT.md` calls this the whole
hazard class in one place, and it is right: on 2026-10-04 a worktree in this
repository held an eight-path unresolved merge for hours, and the only reason
anybody knew was that a person ran the audit's `find` by hand.

`npm run repo:state` reports it. It is `scripts/repo-state-gate.mjs`, and it reads
git's own markers — `MERGE_HEAD`, `SQUASH_MSG`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
`BISECT_LOG`, `rebase-merge/`, `rebase-apply/` — plus
`git ls-files --unmerged`, which is what separates an unmerged index entry from an
ordinary edit. `git diff --name-only --diff-filter=U` returns the same paths but is not
read-only: it refreshes stat-stale index entries and rewrites the index under
`index.lock`, ignoring `--no-optional-locks`, so a report must not use it.
`--json` prints the same findings for a caller that wants them as data.
For an `AUTO_MERGE` marker without a primary operation marker, the JSON keeps the marker visible
but sets `operation` to `null`; the marker does not establish that an operation is active or which
operation produced it. This shape is used in both `repo:state --json` findings and
`main:landing status --json` operations. Consumers must not infer activity from the array entry.

**It exits non-zero when it could not look, not only when it found something.** A
roster it could not read, or a worktree it could not describe, is reported as
unreadable rather than as clean. `npm run dispose` refuses on exactly those inputs, and
a report that answered them with exit 0 would be the surface a person trusts more.

**Run the full report before you believe the repository is quiet.** The default command exits
non-zero when operation markers, unresolved index paths, or unreadable worktree state need
attention; use it before a sweep, cleanup, or when you need to inspect the whole fleet. An
`AUTO_MERGE`-only finding is labeled as a marker without a primary operation marker, rather than
as an active operation. The marker alone does not prove that an operation is active or stale; it
remains visible and non-zero until its owner reviews it and completes or recovers the worktree.
Use the owner-aware recovery procedure only after establishing that the marker is stale.
The full report's exit status is not a main-landing gate. For a main landing, run
`npm run repo:state -- --for-landing <source-branch>` as the operation-scope check, so an unrelated
branch operation does not become a manual hard stop on an independent landing.

**A non-zero default report is repository-wide, not a command to stop all independent work.**
Read the exact worktree paths and operation markers it reports. Do not run
`--abort`, clear markers, resolve conflicts, or otherwise alter another worktree
without first establishing its owner and following that worktree's recovery
procedure. The `--for-landing` form still reports every finding, but exits non-zero only when
the registered main checkout or the one selected candidate worktree has operation state or cannot
be read, or when the main or candidate worktree is missing or ambiguous. Every other finding stays
visible and untouched whatever its state: an operation in another branch, a detached checkout in a
bisect or rebase, a worktree whose private Git directory or registration cannot be read. Its index and
operation markers are worktree-local, so a damaged sibling does not stop an independent landing. A
candidate that is itself damaged still stops it, and so does a scan that fails as a whole. A zero
exit means only that the operation scope is clear; it does not certify a clean diff,
passing gates, a reviewed candidate, or valid landing pins. The command also
recognizes only the designated-main orphan `AUTO_MERGE` shape as eligible for the pinned
`main:landing` recovery path; that wrapper revalidates the marker and all landing pins. Re-run the
scoped report after the final candidate sync and immediately before each landing attempt. This is a
point-in-time report, not a lease. `main:landing` checks its designated checkout under its exclusive
landing lease and revalidates the reviewed parents, candidate, source branch, and tree.

**It is advisory and is wired into no hook, on purpose.** It costs two git spawns per
worktree, so it scales with the fleet — measured in seconds on a fleet of this
repository's size. That is right for a command a person runs and wrong for a hook, and the
decisive reason is behavioural: a hook would block every push in the repository
because _some other_ worktree is mid-merge, and a gate that punishes the whole swarm
for one session's state gets skipped, after which it protects nothing.

**It reports Git operation markers and unresolved paths, but never WHOSE they are.**
Git does not record that, so `WORKTREES.json` carries a chat-recency signal for them.
Establish the owner before you intervene: the worktree measured above was live, and an
abort would have destroyed a session's in-flight work.

**`MERGE_HEAD` with an index that no longer has unmerged paths is the dangerous
shape, and the report warns about it by name.** Every conflict resolved, nothing
committed. `git commit` lands an unattended resolution; `git merge --abort` throws the
resolution away. Both are one command away, and neither is distinguishable from the
index alone. Decide in that worktree, from inside it — never from the main checkout.

**`npm run dispose` refuses a worktree with operation markers or unresolved state**, because
removing the worktree deletes the state files and there is no reflog entry and
nothing for `git fsck` to recover. It also refuses when it could not read that state,
and when no state was supplied for it at all: an absent signal is not a clear
worktree. The refusal names the command that would discard the work, and it carries
the board claims, locks, agents and sessions `preflight` already holds — because the
operator's first question about a discard command is whether anybody is standing
there.

**A worktree whose directory is gone still counts.** Its git directory usually
survives, and that is where a mid-merge `MERGE_HEAD` lives; `git worktree prune`
deletes it. Both `repo:state` and `dispose` find that directory by matching the
administrative directories' own `gitdir` files rather than by deriving a name from the
worktree path, because git sanitises the name it uses — a leading `.` becomes `-`. So
when `dispose` refuses with `prunable`, **run `npm run repo:state` before pruning.**
The refusal used to say there was "nothing to salvage and no state to verify" and then
recommend the command that destroys it.

**Where there is no command to run, the report says so instead of naming one.**
`git merge --squash` writes no `MERGE_HEAD` and git cannot abandon a squash at all, so
its remedy is nothing rather than a plausible-looking command that fatals.

**An orphan `AUTO_MERGE` has guarded recovery paths, not a guessed abort.** When it is
the only operation marker, the worktree is clean, the index has no unresolved paths,
and the marker names exactly `HEAD^{tree}`, the remaining file can be a stale artifact from a completed
rebase. First identify the current designated main checkout with
`npm run main:landing -- status --json`. Verify its reported `mainPath` is present in
`git worktree list --porcelain`, then verify the checkout's shared Git directory and
designated-main identity. Recovery can intentionally leave a damaged `refs/heads/main`
worktree beside its registered replacement, so selecting the unique branch entry is
not safe. If status cannot name and verify one designated checkout, stop and follow
the Git metadata recovery procedure; do not guess.
A target may be a branch-attached task worktree or a detached linked task worktree.
Recovery must verify the registered designated-main identity and refuse both the
designated main worktree and primary Git checkout, regardless of the target branch.
Detached recovery is allowed only after that registration verifies; unregistered
detached targets remain refused.
Normally invoke the designated checkout's `scripts/recover-stale-auto-merge.mjs` by
absolute path. If that checkout predates a reviewed recovery fix, invoke the exact
reviewed implementation from its task worktree by absolute path instead. In either
case, keep the process working directory at the target worktree root:

```sh
node "<absolute-main-worktree>/scripts/recover-stale-auto-merge.mjs" --expected-head "$(git rev-parse HEAD)"
```

This performs a read-only preflight using the current recovery implementation. Do not
run `npm run repo:state:recover-auto-merge` (or a relative script path) from the target
worktree: its checkout may be stale and execute older recovery code. Only after
independently establishing that the target's owner has stopped may the operator repeat
the absolute-path command with `--apply --confirm-owner-stopped`; it rechecks every
predicate and removes only that worktree's `AUTO_MERGE` file. Use the same absolute
script path and target working directory for matching and divergent preserve modes
below.

Before applying **any** recovery mode, manually verify that the owning root chat and
every descendant have stopped, then recheck the current live-session overlay,
relevant process tree and open files, and board claims/locks for the target worktree
and paths. `--confirm-owner-stopped` is an operator assertion; the recovery command
does not query chat liveness, the process tree, or the board.

These checks are point-in-time checks, not a lock. Keep every editor, watcher, and
other process that could write to the worktree stopped until apply returns. If the
command reports that the worktree changed concurrently, `AUTO_MERGE` has already
been removed and apply is not rolled back. Preserve modes leave the durable recovery
ref in place. In clean mode, the marker tree matched `HEAD^{tree}` before removal;
recheck `HEAD` and preserve the current files/index before taking any further recovery
action.

Dirty work may be preserved when the index still matches `HEAD`, there are no
unresolved paths or other operation markers, and every tracked working file exactly
matches the tree named by `AUTO_MERGE`. Run the read-only preflight with
`--preserve-matching-worktree`. It prints the exact HEAD, marker tree, worktree-status
digest, worktree-content digest, and the recovery ref it will create or verify. The
status digest covers Git's status records. The content digest covers changed tracked
files and non-ignored untracked files identified by Git, including their paths, modes,
file contents, and symlink targets; ignored files are not included. Preserve preflight
fails closed if a path cannot be represented as UTF-8 or is neither a regular file nor
a symlink (for example, a changed submodule directory); inspect and preserve that state
manually. Preflight changes no files or refs. Apply only with the original
`--expected-head` and all three printed worktree values: `--expected-auto-merge-tree`,
`--expected-worktree-status-sha256`, and `--expected-worktree-content-sha256`, plus
`--apply` and `--confirm-owner-stopped`. Before unlinking the marker,
the command creates or verifies the durable tree ref
`refs/recovery/auto-merge/<HEAD>/<TREE>` so the marker tree remains reachable after
recovery. It then unlinks only `AUTO_MERGE`; it does not reset, stage, commit, or alter
tracked or untracked files or the index. Keep the recovery ref as an audit anchor and
review preserved work under the normal landing procedure. An apply that creates the
anchor and then refuses a later recheck leaves that exact tree ref in place; retain it
as an audit anchor. It refuses `main`, staged
changes, conflicts, other operation markers, changed HEAD or pins, malformed markers,
and tracked content that differs from the marker.

If the owner family is proven stopped but tracked edits no longer match the marker
tree, run the read-only preflight with `--preserve-divergent-worktree`. It still
requires the index at `HEAD`, no unresolved paths, no other operation markers, and at
least one unstaged tracked path whose working content differs from both `HEAD` and
`AUTO_MERGE`. A difference on one path from `HEAD` and another from `AUTO_MERGE` is
not enough; untracked-only work is not sufficient. It prints the same pins and records
the count of tracked paths that differ from the marker. After the general owner,
overlay, process, and board checks above, apply only with the original `--expected-head`,
all three printed worktree values (`--expected-auto-merge-tree`,
`--expected-worktree-status-sha256`, and `--expected-worktree-content-sha256`),
`--apply`, and `--confirm-owner-stopped`. As in matching mode,
the command creates or verifies the durable `refs/recovery/auto-merge/<HEAD>/<TREE>`
anchor before removing `AUTO_MERGE`; it does not alter tracked files, untracked files,
or the index. Re-review all preserved work under the normal landing procedure. Do not
use either preserve mode for a live or unresolved merge. Board file claims are
separate: wait for their leases to expire or release them as their owner; Git recovery
never overrides or clears board locks.

For a clean worktree whose orphan marker names a different tree, use
`--preserve-clean-worktree` for the read-only preflight. For staged work with no
unstaged tracked changes, use `--preserve-staged-worktree`. Both modes require the
additional `--expected-index-entries-sha256` pin on apply, alongside the HEAD and
three worktree pins described above. Clean mode requires a marker tree different
from `HEAD^{tree}`. Staged mode requires at least one staged path and anchors the
staged index tree under `refs/recovery/auto-merge-index/<HEAD>/<TREE>` before removing
the marker. Both modes reject hidden index flags and preserve the working files.
Their content pin includes the raw bytes of every tracked file and each
non-ignored untracked file, including files Git considers unchanged after
normalization. This can take longer on large worktrees. Staged recovery derives
the tree from a verified temporary index copy so the original index stays
untouched. Split indexes are refused, and the resulting tree must represent every
pinned index entry. Recovery refs must be direct refs, and inherited Git repository or
index overrides are rejected.
Keep both recovery refs when reviewing staged work. Confirm the owner and its
processes have stopped and check board ownership before applying either mode.

## The list of worktrees: `WORKTREES.json`

`WORKTREES.json` at the canonical checkout root is a generated inventory of every
worktree: its branch, how far it has drifted from `main`, whether that branch is
already landed, what the working tree holds that no commit does, which Kilo
sessions ran there, and which of those are unfinished, blocked or dead. **It is
regenerated, never hand-edited**, and it is the first thing to read before
deleting a worktree or starting one that may already exist. The list does not
belong in prose; regenerate it.

An inventory schema mismatch is a refusal, not a prompt to continue with stale
data. Regenerate `WORKTREES.json` before disposal after an inventory schema change.

**It is UNTRACKED and gitignored, and that is a hard rule, not a convenience.**
Everything in it describes the machine that generated it — session ids, chat
ids, absolute worktree paths, swarm claims, a `generatedAt` timestamp — so a
tracked copy was a diff nobody could review and a conflict two agents could not
resolve: two regenerations five minutes apart collide, and neither side means
anything. `/WORKTREES.json` in `.gitignore` is enforced by
`worktree-inventory.test.mjs`, which fails if the file is tracked or if the rule
is deleted. **Do not commit it and do not re-add it**; a regeneration is
`node scripts/worktree-inventory.mjs` and nothing else. The generator, the
curated table and every finding stay tracked — only the output does not.
There is exactly one canonical location for `WORKTREES.json`: the non-bare
checkout that has `refs/heads/main` registered, resolved via the shared module
`scripts/lib/worktree-inventory/location.mjs` by both the generator
(`worktree-inventory.mjs`) and the disposer (`dispose-worktree.mjs`). When
`main` is a linked worktree the file lives there; when `main` is the primary
checkout it lives at that checkout's root. The repository storage root is a
separate path taken from the first entry in Git's worktree roster (or the bare
repository entry when it is bare); this keeps orphan containment anchored to
the primary checkout even when `main` is linked under `.kilo/worktrees/`, and
works when Git metadata lives outside the checkout or in a submodule. Neither
reader nor writer falls back to a
worktree-local or `cwd`-relative copy: a stale task-local `WORKTREES.json`
is the single most dangerous state in this system, because it authorises a
disposal against a snapshot the generator has never seen. If no `main` worktree
is registered, the primary worktree entry supplies the repository-root fallback.
If that roster is unreadable or a registered `main` path is invalid,
inventory-path resolution fails closed. The disposer refuses a missing canonical
file; the generator writes it there, while `--check` refuses if it is absent.

Unregistered directories receive an additional fail-closed rule: the disposer
may inspect their ownership and contents, but it does not recursively remove
them, even when the preflight is clear. Node's portable path-based removal can
delete a replacement directory if the repository root or target is swapped
after validation. Registered worktrees continue to be removed through Git's
worktree command.

The consequence worth knowing: **a fresh clone has no inventory**, because
nothing regenerates it for you. Generate one before you read a worktree list, and
treat any `WORKTREES.json` you find as a claim about a moment rather than a
shared source of truth.

```bash
node scripts/worktree-inventory.mjs            # regenerate
node scripts/worktree-inventory.mjs --check    # exit 1 if stale OR absent, write nothing
node scripts/worktree-inventory.mjs --quiet    # totals only
```

There is no separate `inventory:verify` npm command. `--check` only verifies whether the
generated snapshot is fresh; it does not replace a live ownership or disposal audit. For current
worktree state, regenerate the inventory and run `npm run repo:state` for any worktree whose Git
operation state matters. For branch-only refs, also run `npm run branches:orphan`. A failed or
unreadable report is not a clean result and must remain a recovery case.
The freshness comparison ignores regenerated timestamps and display-only elapsed chat ages, but
still detects chat-state transitions and changes to the non-age evidence in chat reasons.

The default base resolves the fully qualified `refs/heads/main`, then
`refs/remotes/origin/main`. An explicit short `--base` name that matches more than one ref is
rejected; pass the fully qualified ref to select one.

## Branches nobody holds

The generated `WORKTREES.json` includes local branch refs that have no registered worktree in
`branchOnlyRefs`. It labels each ref as an ancestor, as having unmatched non-merge patches, as
having zero unmatched patches according to `git cherry`, or as unknown. Those are Git observations,
not ownership, provenance, merge intent, or a decision to recover, retire, or defer a branch.

`npm run branches:orphan` remains a read-only companion report with ahead/behind and conflict
information. A failed or unreadable inventory is not an empty branch list. No owner is **unproven**,
not abandoned; search transcripts, changed paths, commit subjects, and relevant source before making
a disposition.

`git cherry` compares non-merge commit patches; it does not prove the branch tip has the same tree
as `main`. In particular, a branch can contain merge commits whose resolution added or removed
content while `git cherry main <branch>` prints no unmatched patches. For a non-ancestor branch,
inspect its parents, `git diff main <branch>`, and the relevant files even when the cherry count is
zero. An ancestor commit is historical evidence, not proof that its behavior is still present in
the current `main` tree: a later commit or merge resolution may have reverted it. Before calling
work landed, inspect the current call sites and behavior in `main`; when a specific implementation
matters, compare the relevant files or tests on both trees. An unknown comparison remains unknown.

The disposer runs guarded `git branch -d` from the identity-verified registered `main` worktree.
Git otherwise prefers a candidate's configured upstream over `HEAD`, which could let an unrelated
branch make an unmerged candidate look safe to delete. A command-scoped config overlay cannot
replace a multivalued `branch.<name>.merge` entry; adding local `main` can leave the unrelated
upstream in effect. The disposer instead overrides `branch.<name>.remote` with a unique,
unconfigured remote name for this command. Git then finds no configured upstream and checks the
candidate against the current `HEAD` of the registered main worktree. Do not force this command
through the repository's common Git directory: linked worktrees share refs, but each has its own
`HEAD`, and the common directory's `HEAD` can belong to an unrelated task branch.

Some local or remote refs preserve an upstream or earlier implementation rather than task work for
the current application. Missing patches alone do not make such a ref a merge candidate. Verify its
provenance and relationship to the current history with `git remote -v`, `git merge-base`, and
file-level review. A rewrite or unrelated history can still be useful as a reference, but its code
must be evaluated against current product behavior before any changes are adapted or merged.

**Read `action` first.** Every record carries one value, and it is the whole
answer — which of the six things it is:

| `action`    | meaning                                                                                         | do this           |
| ----------- | ----------------------------------------------------------------------------------------------- | ----------------- |
| `land`      | clean tree, commits ahead of `main`, merges clean                                               | merge it          |
| `at-risk`   | work on no ref, the merge needs a human, or git says disposable and a curated finding disagrees | save it           |
| `dispose`   | clean and unprotected; ancestor, patch-absorbed, or verified to merge to the exact `main` tree  | use `dispose`     |
| `in-use`    | an agent or a session is active there                                                           | leave it          |
| `keep`      | the main checkout                                                                               | never a candidate |
| `undecided` | cannot be told from what is known                                                               | do not remove     |

**`land` is a point-in-time answer, not a licence.** It is true against the
`mainHead` and the tree state recorded in this file, and is only as fresh as
`generatedAt`. `main` moves, and a branch that merged cleanly stops doing so.
Re-read `dirty` and `mergeConflict` before acting on a `land` you did not generate
yourself — and note that a worktree with **no liveness signal at all**
(`chats.count` 0 and `board.agents` empty) is the one most likely to have changed
since, because nothing here can see that somebody walked away from it.

A clean non-ancestor branch can also have **no net tree change to land**. The inventory records
`mergeResultMatchesBase: true` only when the merge-tree calculation succeeds without conflicts and
returns the exact tree object recorded for `mainHead`. When `mainHead` is an ancestor of the branch,
it is pinned as the merge base explicitly so sync merges carrying it as a non-first parent are
compared against the candidate's actual tree; otherwise Git selects the common base. This is a separate
proof from patch-ID absorption: the branch may contain unique historical commits, but merging its
tip produces the current base tree byte-for-byte. When the tree is clean and no curated or live
protection applies, classify it `dispose`, not `land`. The disposer requires the inventory's
`mainHead` to still match, anchors the branch tip under `refs/keep/disposed/` before removal, and
uses guarded `git branch -D` only for that verified non-ancestor case. It rechecks `main` before
removal and before deleting the branch; if `main` moves, it keeps the worktree or recovery branch.
Do not infer this verdict from an empty path diff, `git cherry`, or a conflict-free merge alone.

Complete patch absorption is a **separate disposal proof**, not a proof that the branch tip tree
equals `main`. When there are no unclassifiable merge commits ahead and every comparable
non-merge commit is patch-id equivalent to the base, the inventory may classify the clean,
unprotected branch as `dispose` even when it is not an ancestor and a merge would not be the right
operation. The disposer anchors the exact branch tip under `refs/keep/disposed/` before its guarded
`git branch -D`, so the removed branch remains recoverable. Treat the generated
`patchEquivalence: absorbed`, `action: dispose`, and `dispose --dry-run` as the evidence for this
route; an empty `git cherry` by itself does not authorize deletion or landing. If `main` moved or
the inventory is stale, regenerate and reclassify first.

**`at-risk` also covers merged, clean worktrees protected by a curated finding.**
If `at-risk` and `mergedIntoMain` are both true, read the protecting entry's
`summary` and `note` before disposing of it. **`land` and `at-risk` are separate:**
`land` is clean and mergeable; `at-risk` requires preservation or human review.

**`mustNotPrune` vetoes `land` and `dispose`.** It records a human claim that the
worktree is not accounted for, and it is for a claim git cannot make about a
**clean** tree. Every such entry must include a note explaining what would be
lost. A merge recommendation is as much a claim about the contents as a prune
recommendation is, so a `land` entry carrying `mustNotPrune: true` is impossible
by construction.

### Removal goes through one program

`dispose` in the table above is not advice. **`scripts/dispose-worktree.mjs` is
the only sanctioned way to remove a worktree and its branch**, and it is a
program rather than a paragraph for the reason `main-worktree-guard.mjs` is: the
agent that needs the rule is mid-task, holding a list of paths, and will not
re-read this file before the destructive command.

It refuses, and says which signal refused, unless all of these hold:

- the inventory's wall-clock `generatedAt` and evaluation time `ownership.asOf` are
  **not in the future and no more than 15 minutes old**, and it calls this
  worktree `action: "dispose"` — or `action: "legacy"`, which permits removing
  the worktree while keeping the branch. `--keep-branch` explicitly allows an
  operator to remove a freshly inventoried `action: "at-risk"` worktree
  while retaining its branch;
- it is not the base branch, even when the repository uses a bare primary
  worktree and checks out the base branch in a linked worktree;
- when recovery leaves multiple registered `main` checkouts, the disposer uses
  the canonical saved identity to select the designated replacement. If that
  identity, path, or common Git directory cannot be verified, disposal refuses;
  never choose the first checkout or remove the retained damaged one by name;
- **no board claim, no board file lock and no live board agent** names it;
- **no Kilo session** has it as its `directory` inside the live window;
- the coordinator has checked the four-hour Codex live overlay immediately before each dry-run and
  again immediately before removal, and searched root/subagent transcripts for the exact worktree
  path, branch, changed files and commit subject, then supplied `--codex-owner-audit-complete` to
  both commands. This assertion does not replace the search; the current-tip UUID `Chat:` family
  check is additional evidence;
- its **working tree is clean** — re-read now, not taken from the inventory
  snapshot, because a verdict generated at 23:38 acted on at 00:44 is the case
  this exists for;
- it holds **no gitignored content that no command rebuilds**. `git status`
  honours `.gitignore`, so a tree holding only a `.env` reports itself clean and
  `git worktree remove` deletes it unconditionally. Build and dependency output
  is exempt by an explicit list — `node_modules/`, `dist/`, `coverage/`,
  `tsconfig.tsbuildinfo` and the rest, each carrying the command that rebuilds it
  — because a real worktree here carries a handful of ignored entries once
  whole directories are collapsed (53 before `--directory`, 66 worktrees and 290
  entries across the repository) and a rule with no
  exceptions refuses every worktree. **The list is the exception; an ignored path
  it does not name counts as work.** `.serena/`, `playwright/.auth`, `*.local`
  and `*.log` are deliberately absent from it.

Any one of those refuses on its own. `in-use` from two independent sources is the
one that matters: `session.directory` records where a chat was **opened**, so its
absence is never evidence of abandonment, and the board's `agents` table is what
covers a chat that was opened in `main` and driven into a task worktree.

**The refusal you will actually hit is about you.** Two of those conditions name no
actor, they name the **caller**: `collectOwnership()` keys every signal on the worktree's
absolute path and never calls `resolveIdentity` — verified, zero references in the program —
so there is no "unless the holder is me" anywhere. Liveness is recency-only over recorded
writes, so the chat that wrote in a worktree is its own live writer for the whole window.
**Run `npm run dispose` on a worktree you have been working in and it refuses itself**, with
text addressed to somebody else: _"only the operator may stop a writing chat"_, _"Held locks
are released by the agent that took them, not taken from it"_, or a `derived-live-writer`
finding naming the chats that wrote inside the live window — which includes yours.

**There is no generic escape from inside the agent.** No `--force` exists — the CLI rejects the flag.
`--keep-branch` is narrower: it only accepts a freshly inventoried `at-risk`
action, archives tracked and untracked edits, clears them only after the
archive succeeds, and keeps the branch ref. It does not override `mustNotPrune`,
unreadable worktree state, ignored content, active ownership or in-progress operations.
`undecided` is never eligible. `--max-age-minutes` is ceiling-clamped to the same 15 minutes the
inventory-freshness check imposes. These options do not change ownership policy: board and session
claims still require the operator to resolve ownership before removal. Measured over the program's own refusal line: **24 sessions on 2026-10-01
and 2026-10-02, 35 to date.** Read it as a statement about the operator, not about the
worktree: the verdict is right — you _were_ writing there — and the remedy belongs to whoever
can stop your session. The half that is wrong is that an agent cannot release its own recorded
ownership, which is a gap in the program and is filed as one.

**The owner's immediate exit is `npm run dispose -- --self [--dry-run] [<worktree-path>]`.** It needs no inventory and
no operator: the worktree must carry the owner record `task:start` wrote, be clean, have no unmerged paths or git
operation marker, and have no other process using it. Run it inside the worktree, or name the path from anywhere. A
lone `AUTO_MERGE` left by a finished cherry-pick, rebase or merge does not block it on a clean tree. The branch is
kept, and uncommitted work is archived to a ref before removal. A shell pipeline started inside the worktree counts as
another process, so run it without `| tail`.

**A signal that could not be read is not an empty signal.** A `git status` that
fails refuses as `dirty-tree-unreadable` rather than leaving the counts at zero,
a board database that is present but unreadable refuses, and a bare name that
is the basename of two worktrees refuses rather than disposing the first match —
git guarantees two worktrees cannot share a _path_, which is not the same thing.
Each of those three was a direction where a failed lookup produced the same
value as a clean answer.

### `derived-live-writer` can refuse the session that is asking

**The refusal most likely to be hit by a reader who did nothing wrong.** `dispose` refuses
`derived-live-writer` when the record's `derivedLive` is true or `writeHistory.derivedChatIds` is
non-empty. `derivedLive` is an **or** of four arms, and only two of them are records of a call
inside the directory:

| arm         | what it actually is                                                   | window                     | names a chat?      |
| ----------- | --------------------------------------------------------------------- | -------------------------- | ------------------ |
| `writeLive` | the write calls inside the worktree                                   | `LIVE_WINDOW_MS`, 30 min   | **yes**            |
| `ioLive`    | recent `shellHistory` for this worktree; excludes `readHistory`       | `RECENT_IO_WINDOW_MS`, 2 h | no                 |
| `chatLive`  | `session.directory` plus `time_updated` — a chat that only _messaged_ | `LIVE_WINDOW_MS`           | no                 |
| `liveAgent` | a board row, not a call history                                       | the board's own            | prints an agent id |

So "a chat ran the gates in there" is only one of the ways in, and the wide arm counts **reads**. A
session arm makes it worse than it looks: `writes.mjs` argues in its own header that attributing a
call to a worktree by the session's directory is wrong in both directions, and this arm then does
exactly that. `classify()` deliberately keeps `derivedLive` beside the suppressed `live` rather than
letting `--no-live-writers` erase its own evidence, and `dispose` reads `derivedLive`, so **the
documented suppression flag does not clear this refusal.**

The refusal message names a chat only when `derivedChatIds` is non-empty — the write arm. **Every
other arm prints "a chat"**, so an anonymous refusal is the normal case, not a sign of something
else.

The ordinary shape of a harvest is: gate the branch inside its worktree, land it, and find the
worktree you just gated cannot be disposed. **Treat that as the tool working, not a flag to find.**
The same `io` signal is the one that caught a worktree with agents editing it an hour earlier
carrying `action: "dispose"` and `prunable: true` with every git fact correct. Land the work, leave
the directory, and **say in the report that the removal is pending** — a harvest that reports its
landing and silently leaves the directory is indistinguishable from one that forgot.

**There is no supported flag that clears this refusal.** `--no-live-writers` suppresses one
inventory signal but deliberately does not erase `derivedLive`, and changing clocks or lease data
to make a worktree appear dead is not recovery. Leave the landed directory in place, record that
removal is pending, and let the owner or a later sweep establish the complete death evidence.

### "0 commits ahead of main" is NOT evidence that a worktree is disposable

This is the single most expensive mistake available in this repository. A branch
created from `main` and never committed to reports **0 ahead**, is **an ancestor
of main**, and can be holding **uncommitted work that exists on no ref at all**.
`git status --porcelain` being non-empty is the only check that sees it. The
generator gives that shape its own status, `uncommitted-only`, and never calls it
prunable.

### What the chat columns do and do not tell you

`WORKTREES.json` has computed `chats.byState` and observed `chats.read` views;
the observed one comes from `scripts/lib/worktree-inventory/chat-audit.data.json`,
where each record carries a `readState` (`struggling`, `blocked`, `abandoned`,
`failed`, `unknown`, `finished`), a `readRisk`, and a `note` — conclusions about
sessions, never their contents, so the file cannot leak what was said. Never
reconcile the two views: disagreement is the finding. `session.directory` is where
a chat opened, not necessarily where it worked; `board.agents` is the second
liveness signal and `in-use` uses either. **An empty `chats.count`, empty
`board.agents`, or old timestamp means unknown, never "nobody worked there".**
Re-check read-derived lists against the live tree before removing a worktree: a
read-derived count is a claim about a moment, which is why `workOnNoRef` carries
`stillOnNoRef`.

`chats.unfinished` holds **six** states (`UNFINISHED_STATES` in `chats.mjs`): `active`,
`abandoned-midflight` (a stale session whose last turn ended on a tool call),
`blocked` (waiting on a human answer), `died-at-birth`, `rejected-credits` and
`orphaned` (the worktree directory no longer exists). `chats.dead` holds the
subset that will never produce anything: `died-at-birth`, `rejected-credits` and
`orphaned`. **Count `rejected-credits` before blaming a branch for making no
progress** — it means a launcher resolved a bare model name onto a paid GPT id
and the subagent died at zero tokens, so the fix is in the caller and there is
nothing to salvage or redo. `active` is never reported abandoned: recency is
checked before the shape of the last turn, because a live machine's most recent
turn always ends in a tool call.

`chats.unverifiedQuestions` lists chats that met a waiting question and then moved on
to a later turn with no recorded answer. They are not `blocked`: check the question
before acting on it.

### Who wrote here, who read it, and who is writing now

`chats` is keyed on `session.directory` and is windowed, so it answers "who was
in this directory recently" and nothing more. The call history answers different
questions, and it is derived from the `part` table instead: the tool, the path it
named, and the time it happened
(`scripts/lib/worktree-inventory/writes.mjs`). It is in **three separate
structures, because they have three different lifetimes**:

| Field          | Tools                                           | Permanent?                     |
| -------------- | ----------------------------------------------- | ------------------------------ |
| `writeHistory` | `edit`, `write`, `apply_patch`, `notebook_edit` | **yes** — this is who built it |
| `readHistory`  | `read`, `grep`, `glob`, `semantic_search`       | **no** — releasable            |
| `shellHistory` | `bash`, `background_process`                    | no — the size of the gap below |

Reading a worktree is interest, not authorship: reviewers, explorers and
debugging agents all read directories they never touched, and a reader list that
only grows stops answering "who is looking at this" while still claiming to.
Keeping readers out of `writeHistory` is what makes the release possible — a
release that preserved writers by filtering a _merged_ list would have to remember
which entries were which, forever. Two lists need no memory.

**Releasing readers is a watermark, not an event.** `--release-reads` (optionally
`=<iso>`) sets `ownership.readsReleasedBefore`; a reader is emitted only when its
last read is newer than that mark. The mark is read back from the existing file
and combined with `Math.max`, so it only ever moves forward — a release cannot
silently undo itself on the next regeneration, and it keeps no record of which
entries it removed. Writers live in a different structure that nothing filters, so
a release cannot reach them. On a run with `--release-reads=2026-09-29` on this
repository: 407 readers became 139, and the 206 writers were unchanged.

**A write is a stronger ownership claim than a message**, so
`writeHistory.derivedChatIds` feeds the `in-use` verdict alongside the session and
board signals. A chat that edited files here twenty minutes ago owns the
directory even if it has been quiet since.

**The write count is not complete, and the file says so.** A shell changes files
with `sed -i`, a heredoc or `>`, and none of that appears in any tool's
arguments — 61,795 commands ran with a workdir inside a worktree on this
repository. `shellHistory.writeCapableCalls` is the size of that gap, not a count
of writes. Likewise `readHistory.unlocatedCalls`: 4% of greps and 66% of globs
record no path because they defaulted to the working directory, and they are
counted rather than dropped. Calls that belong to no known worktree are counted
**per kind** in `dataSources.calls`; a single mixed counter made the write total
meaningless the moment a second kind existed. There is deliberately no `sessions`
field — an earlier version reported every session on the machine, including the
ones that never wrote, under a key that said `writes`.

**A deleted worktree keeps its writers.** The registry loses a removed worktree,
but the `.kilo/worktrees/<name>/` segment survives in the recorded path, so its
history is reported under `goneWorktrees` at the top level rather than being filed
under the main checkout — which is what a prefix match does, because the main
checkout contains every worktree. It has to be a top-level list: the per-worktree
loop only visits worktrees that still exist.

**`ownership` at the top of the document is the liveness answer, and it carries
its own provenance.** `liveWriterCount` of zero is ambiguous between "nobody is
writing" and "every writer is dead", so `suppressed` and `reason` say which.
Generate with `--no-live-writers "<why>"` to declare a hard state — an editor
restart takes every chat with it, and the recency heuristics keep reporting an
owner for half an hour afterwards. The override is auditable rather than silent:
per worktree, `live` is the claim, `derivedLive` is what the signals said, and
`derivedChatIds` names the chats that were overridden. **No `project_id` filter is
applied when reading the session table**, deliberately: scoping to one project
dropped 30 sessions that had made 774 completed writes into this checkout, and a
writer that is absent is the one failure the structure cannot have.

**`landed: true` is a curator's claim**, printed next to git's answer as
`claimedLanded` against `mergedIntoMain`. A test re-derives it from
`git merge-base --is-ancestor` and fails when the two disagree.

**Never put a count in a summary.** `dirty`, `untracked`, `ahead`, `behind` and
`commitsAheadTruncated` are already on every record — describe WHAT a worktree
holds and leave the arithmetic to the generator. **Regenerate `WORKTREES.json`
when you add or remove a worktree**; a stale inventory is worse than none, and
`--check` names the per-worktree fields that drifted. There is no commit step —
the file is untracked — and that is the one thing `--check` no longer does for
you: it can no longer catch a collaborator's regeneration, because there is no
shared file left for a collaborator to regenerate.

## The swarm board

It is called **`swarm`**, and that name is load-bearing. It used to be `board`,
which is the same word Kilo's built-in tool uses for something else entirely, and
the collision cost a real session. **Do not rename it back to `board`, and do not
add `board` as an alias** — an alias passes every behavioural test and restores the
exact confusion this name exists to prevent.

```bash
npm run swarm             # live state: who holds what right now
npm run swarm -- help     # the full command list
npm run swarm -- ready    # the work queue an agent picks from
npm run swarm -- watch    # the event log; --follow to tail it
npm run swarm -- health   # is this board being USED, or only carried?
npm run swarm -- doctor   # release claims from dead worktrees and expired leases
```

There is no `swarm` binary: every command is `npm run swarm -- <command>`. The rest
of this file names subcommands bare for readability.

**There are two boards and they are not the same thing.** Kilo ships a built-in
tool called `board_read`, and it is empty _on purpose_: it carries messages
between one session and the task children it spawned, so outside a fan-out it
reports `messages: []` truthfully and knows nothing about this repository. The
swarm board is one SQLite file that every worktree of this repo shares, and it
is essentially never empty. **A `board_read` result is not evidence that nobody is
working** — it is evidence that no subagent posted.

**It is NOT the handoff documents.** `HANDOFF.md`, `TEST-FLAKES.md` and
`e2e/OPEN_PROBLEMS.md` stay the durable, reviewable record of what is known about
this codebase, written by hand and merged through a pull request. The board
answers the questions prose cannot: what is true _right now_, between concurrent
agents. `swarm import` copies the documents' items onto the board once, keyed on
their own numbering, so re-running files only what is new.

- **Where it lives:** `$(git rev-parse --git-common-dir)/agent-board/board.db` —
  the one path every worktree resolves to. `AGENT_BOARD_DIR` or `--dir` moves it.
  **It is machine-local and gitignored, exactly like `.kilo/`.** Nothing durable
  belongs only there.
- **You are your branch.** The default identity is the git branch, because one
  task is one worktree on one branch, and a branch is the same string across every
  command in that task. `--agent <id>` overrides it. A branch that is RENAMED
  mid-task leaves the old claim under a name nothing can reach (`doctor` will not
  help — the worktree and its lease are both fine), and a detached HEAD is
  identified by commit, so advancing the commit splits one agent into two. Working
  outside a dedicated worktree — on `main`, or detached — pass `--agent` or set
  `AGENT_BOARD_AGENT`, or you and the next agent are the same agent to the board.
  A name containing other characters (anything outside letters, digits and `._/@+-`) is shown as
  the name with `_` in their place plus `~` and a digest, so two such names never share an identity.
  A claim made under the earlier `_`-only form is not transferred; it lapses with its lease.
- **A claim lives while your worktree does — there is no heartbeat to forget.**
  `npm run swarm -- claim ph-12` holds it for 45 minutes, and every later command
  renews it automatically, because your worktree is still on disk. `swarm
heartbeat` still exists and is still correct — it is the only thing that can
  renew for an agent with **no worktree** (working on `main`, or detached).
- **A claim whose worktree is gone is released by the next command from anybody.**
  The board renews your own claim **first** and sweeps **second**, and that order
  is the entire safety argument: renewing first means a working agent's lease is
  never what gets swept, so the sweep can only reclaim a claim whose worktree has
  vanished — which is exactly when reclaiming it is right. Running `doctor` itself
  on every open would hand a 45-minute timer the power to strip a lock off an
  agent mid-edit.
- **`swarm doctor` is EXEMPT from that sweep, and has to be.** It is the explicit,
  authoritative one, and the exemption is what keeps `swarm doctor --dry-run`
  meaningful: it is the command that answers _what is stale right now_, and a loop
  reads it.
- **Past the lease the issue is offered again**, and the takeover is in the event
  log with both agents named. `swarm status` reports; `swarm doctor` releases an
  abandoned claim, including one whose worktree no longer exists.
- **`swarm health` answers "is this thing being used, or only carried?"** It is
  the traffic mix, the locks, live vs expired claims, reclaims so far, live vs
  imported issues, and live findings idle for over six hours.
- **The traffic mix is in TWO UNITS, and adding them is a mistake.** `lock.hold` is
  **one event per command**, `lock.release` is **one event per file**. Read
  `activity.perCommand` and `activity.perFile` as two measures, never as two halves
  of one number, and take the lock count from the `file_locks` table, which is the
  only one of the three that counts the same thing twice. `health`'s `sweeps` is
  _reclaims made_, and reads 0 on a healthy board. **This is a file-lock manager,
  and the issue tracker is the part nobody uses.** Read that before building more
  of the issue tracker.
- **`swarm hold <path>` makes "never two agents on the same file" a refused
  write**, and the refusal names the holder. `swarm check <path>` exits 1 when
  somebody else holds it, so a shell can gate on it. `swarm claim --files a.ts b.ts`
  takes both, and gives back **only the ones it took** if the claim is then
  refused.
- **`check` answers TWO questions, and reading only the first is how three agents
  end up in one file.** `free` means no live **LOCK**. It does not mean nobody's
  business. The line then names **every open issue that references the path**,
  including the ones that reserve nothing — an issue imported from a handoff
  document, or filed with `--files` by an agent whose lease has since run out.
  Read both halves; `held by <agent>` is exit 1, and an issue that is open, claimed
  or deferred is not.
- **A reference NEVER moves that exit code, and that is deliberate rather than
  incidental.** A gate that failed on every file any handoff document has ever
  mentioned would fail on nearly every path in the repository and train every
  agent to pass `--force`. Whether a reference should ever block is the operator's
  call, not a side effect of a query.
- **`issue_files` is the index that makes that answerable, and it is durable.**
  It is written by `new` and by `holdFiles` whether or not a lease is taken, and
  rebuilt from the event log by the v2 → v3 migration, so a board on disk gains
  it without re-importing (the import is idempotent by `origin` and would file
  nothing). Before it, only an issue that reserved **nothing** kept its files solely
  inside an event's `data` JSON; an issue that took a lease was queryable, through
  `issue_locks`, by the agent who held it.
- **`swarm list --files` asks about the PATH, not about the caller.** It used to
  join `file_locks` and require the row to belong to whoever ran it, so the one
  command an agent runs before opening a file could only answer "which of my own
  locks is on this path" — and returned an empty set for every unlocked file,
  which is indistinguishable from a file nobody cares about.
- **The fixer's claim is not its verification.** `swarm resolve` needs the live
  claim; `swarm close` refuses the agent that resolved the issue. Exit code 5 is
  that refusal, **and exit 5 is only that refusal** — one `code: 5` in the program.
  **There is no `--verified-by`**, and that is the point: a flag
  naming somebody else is a name the caller supplies about an agent that is not in
  the room. A reviewer closes an issue by being the reviewer.
- **The sequence is `claim → resolve → close`, and each refusal names the step you
  skipped.** The order is documented nowhere else and the error text is the only
  interface, so it costs three turns to learn:

  | You ran                               | It says                                                                            | Exit |
  | ------------------------------------- | ---------------------------------------------------------------------------------- | ---- |
  | `resolve` with no claim               | `<id> is not claimed; claim it before resolving`                                   | 3    |
  | `resolve` on a peer's claim           | `<id> is claimed by <agent>; only the claim holder resolves it`                    | 3    |
  | `close` on an unresolved issue        | `<id> is open; only a resolved issue can be closed`                                | 3    |
  | `close` as the agent that resolved it | `<agent> resolved <id> and cannot also verify it; verification is somebody else's` | 5    |

  **The one that surprises is the third**: closing an issue nobody claimed reports
  `is open`, not a claiming error, because `closeIssue` checks the status before it checks the
  resolver. Exit 3 there means "not in the right state", never "somebody else has it" — reading
  3 as a contention signal sends you looking for a rival agent that does not exist. Note also
  that `resolve` takes a `--force` that `close` does not, so a claim that cannot be resolved
  can be taken but an issue nobody else will verify cannot be closed by you at all — and
  **typing `swarm close <id> --force` is not an error**: `parseArgs` keeps an unknown bare
  flag as `true` rather than rejecting it, so it is silently ignored and you get the same
  refusal, which reads as the flag having been considered and rejected.

- **Releasing a claim or reopening an issue cannot silently steal another identity's live file
  lock.** Claim release and reopen free locks owned by the caller and keep other live lock rows
  paired with the issue; the CLI reports this partial release with exit 4 and JSON includes
  `files_retained` entries shaped as `{path, agent_id}`, where `path` is the canonical repo-relative
  path. `unlock --force`
  also reports foreign live locks as blocked; a foreign lock with a parseable expired lease can
  be released with force. An unparseable lease stays live. If a holder is confirmed dead while its
  lease is still live, perform recovery under that resource's recorded holder identity only after
  verifying its process tree has stopped. `doctor` includes retained locks in the released-claim
  finding and exits 4 when a stale claim is released but another identity's live lock remains.
  These identity strings are not authentication. Keep one identity for routine commands; for a
  manual recovery, set `AGENT_BOARD_AGENT=<holder>` inline on that command so the override cannot
  leak into later operations.
- **`--agent <id>` is unauthenticated, and it DEFEATS the self-close check.** The
  guard compares the string you pass, not who you are, so `npm run swarm -- close
<id> --agent somebody-else` closes an issue you resolved yourself. **Use `--agent`
  only to speak for a branch you actually are**, and never to close anything.
  Verified: `close` as the resolving agent exits 5; the same `close` with a
  different `--agent` exits 0. **The operator owns the decision on whether to
  close this, so it is filed, not fixed.**
- **`npm run swarm -- note` is how one agent addresses the swarm**; `npm run swarm
-- watch --follow` tails the same log. Every command appends to it, which is the
  replacement for N agents each writing their own account of the same work into a
  document nobody else can see until it is merged.
- **A bare `swarm watch` is a TAIL of the last 200 events, and it says so on a
  `#` line. It used to be the first 200 events of the log, and that cost two
  agents a session.** It read from seq 0, printed one page, and stopped: on a
  576-event board it showed the first seventeen hours and nothing after, so
  every `note` just written was absent from the output. An agent grepping the
  log for its own note text got nothing, concluded the note had not landed, and
  carried on — it had. The same report blamed ANSI colour, and **the output has
  no ESC byte in it anywhere**: `swarm watch | grep -c $'\x1b'` answers 0, so
  "it is coloured" is a diagnosis with nothing behind it and chasing it is the
  second way this wastes a session. `--since 0` now reads forward to the end of
  the log rather than stopping at 200, which is the other half: without it, a
  deliberate full read silently lost everything past the first page. A test
  drives both halves in `scripts/__tests__/agent-board.test.mjs` — a board with
  211 events, a note at the end, and an assertion that the first event is
  _not_ in the bare output.
- **Exit codes are the interface:** 0 ok · 1 usage or error · 2 not found · 3
  claimed or not claimable · 4 file held by another agent · 5 self-verification
  refused.

It is a command, not a gate, and no commit may be blocked on it. Two automatic paths run
`scripts/merge-release.mjs`: `.husky/post-merge` after a completed Git merge, and
`scripts/main-landing.mjs` after a pinned landing commit. The pinned landing prepares its
merge with `--no-commit`, so Git does not invoke `post-merge` for that flow. The script acts
only when the current checkout is on the base branch. For pinned CAS landings, the caller
supplies the exact previous and new base tips; release proceeds only when the new tip is still
the current base and its first parent is exactly the supplied previous tip. A stale or
non-adjacent transition releases nothing. For legacy `post-merge`, it compares `ORIG_HEAD`
with the previous entry in that branch's reflog; if they disagree or either is unavailable,
it reports the transition as unproven and releases nothing. Otherwise it considers only clean
branches newly reachable from the captured base-tip snapshot. It refuses duplicate branch
checkouts because the board keys by branch, and a concurrent later landing cannot widen the
captured snapshot. Ancestry alone is not enough: the branch's reflog must show that it made
its tip, so a worktree created at or fast-forwarded to the new base for its next task keeps
its claim, as does one with an unfinished Git operation or a stash taken on the branch.
Work committed on a detached HEAD and attached with `git checkout -B` is held too: the branch
reflog records only the reset, so that claim must be released by hand or left to its lease.
Board heartbeat age is not evidence that an editor stopped: a chat can
remain open without running a swarm command. The script releases only the merged branch's
own claims and locks, and the board refuses rows owned by another identity. A task checkout
that fast-forwarded from `main`, or a later merge that sees an older landed branch, therefore
cannot sweep unrelated claims. Both automatic callers are non-blocking after the merge is
recorded. Nothing else in `.husky/` reads the board, and nothing runs this hook on worktree
creation or on a chat stopping.

### Resource locking and releasing

The board at `.git/agent-board/board.db` tracks three resources: issue claims
(`claims`), file locks (`file_locks`) and agent presence (`agents`). All are keyed
on `agent_id`, which is the **git branch** — `resolveIdentity` prefers
`AGENT_BOARD_AGENT`, then the branch, and nothing in this repository ever sets
that variable. Two sessions on one branch are one agent to the board and cannot
deny each other a file.

**Liveness is recency only.** `agents.last_pid` and `session_id` do not affect the
liveness verdict. Inventory exposes the first stored `KILO_RUN_ID` as
`firstKiloRunId`, solely as a history correlation clue. Do not assume it is a direct
key in Kilo's `session` table; the run ID can be shared by child agents. The board
keeps only the first Kilo run per branch, so this optional field is not an exhaustive
owner list and never proves a chat family dead. A missing or unresolved ID means
history is unknown and never justifies reclamation. The lookup supplements the full
family walk; re-run the live-session overlay immediately before reclamation.

**Unreadable lease deadlines fail closed.** The claim and lock checks use
`isLiveDeadline`: a parseable future deadline is live, and an unparseable value
is also treated as live because the board cannot prove that it expired. This
keeps `liveClaimOrNull`, `liveLocks`, `swarm check`, and `doctor` from treating
an unknown row as available while another reader treats it as occupied. An
unreadable deadline is not auto-reclaimed: health counts an unreadable claim as
live, and `doctor` does not treat an unreadable deadline as expired. It can
still report a row when separate evidence, such as a missing holder worktree,
makes it reclaimable. The raw `lease_until` and `expires_at` values are available
through `swarm export`, which includes all claim and lock rows. Do not clear a
row just because its deadline is malformed. First preserve its work and verify
the holder's process tree has stopped. Then release each claim or file lock under
its own recorded holder identity. For a claim, use
`AGENT_BOARD_AGENT=<claim-holder> npm run swarm -- release <issue> --reason "malformed deadline"`;
for a file lock, use `AGENT_BOARD_AGENT=<lock-holder> npm run swarm -- unlock <path>`.
A foreign identity cannot force-clear a live or unparseable file lock. The normal
writers still use `msFromNow`; this is a defensive boundary for corrupt or manually
altered database rows, not a supported deadline format.

`swarm doctor --dry-run --json` also returns an `anomalies` list for active
claims and locks with unreadable deadlines. These rows remain reserved because
the deadline alone cannot establish that the holder stopped. A separate
`findings` entry, such as a missing worktree, is independent reclaim evidence;
the dry run does not release anything. A command from the matching branch and
worktree can renew a worktree-scoped malformed lease, replacing its unreadable
deadline with a valid one. Legacy claims with no recorded worktree retain their
existing renewal rule; locks without a worktree cannot be renewed this way.
The dry run lists point-in-time candidates; a later sweep rechecks the lease
generation, so a candidate renewed in between is kept.

A **claim** renews itself while its worktree exists, and `autoSweep` renews
before it sweeps. The limit of that ordering: `doctor` also reclaims on **expiry**,
and renewal only fires when a `swarm` command runs, so it protects an agent that
ran one inside the last half-lease — a long `npm run test` loses the claim to a
peer's next command. Renewal and release must read the **same** row, and now do:
both use the worktree in the claim, not the caller's. Because identity is the
branch, two agents on one branch in different worktrees share an `agent_id`, and
when renewal asked about the caller while `doctor` asked about the row, a live
agent extended a dead colleague's lease and released it in one invocation.

**A file lock renews exactly as a claim does, and its residual limit is much narrower than
"it does not renew".** `renewOwnLocks` extends the caller's own `file_locks` rows and
`autoSweep` calls it before it sweeps, on every command except `doctor` — `help` and
`--version` return before the board is even built. Four things are worth knowing, because each
is a way to hold a lock and lose it:

- **Your branch and worktree only.** Board identity is the branch, so two sessions on one
  branch in different worktrees share an `agent_id`. Lock renewal also matches the recorded
  worktree, preventing one checkout from extending another checkout's locks. Locks without
  a recorded worktree are not renewed because their holder cannot be established. The
  `acquired_at` field is deliberately left alone so the log records when the lock was taken
  rather than when it was last touched.
- **A worktree path must resolve.** `renewOwnLocks` bails when `identity.worktree` is falsy.
  **That is not the `main`-checkout or detached case**, which is what this section claimed for
  years: `resolveIdentity` fills the field from `git rev-parse --show-toplevel`, which succeeds
  in every checkout. `main` renews, and a detached HEAD renews under the identity
  `detached@<short-sha>`. The only caller that gets no renewal is a `swarm` command run
  **outside any git repository at all**. Measured 2026-10-03 across four working directories —
  and the wrong version was copied out of a source comment into this file as fact before anyone
  checked it against the function.
- **Renewal fires only when a `swarm` command runs**, and only for a row already inside the
  half-lease threshold. That threshold is what makes it safe to reason about: a lock is never
  extended before it is half gone, so a stale row cannot be kept alive by a command that has
  nothing to do with the file.
- **The sweep releases the generation it inspected.** Claims and locks are rechecked inside
  their write transaction, and the update matches the inspected owner, worktree, and lease
  timestamps. If another command renewed or replaced a row after the scan, the sweep leaves it
  alone and does not report a release. A stale claim cascade releases only paired locks that are
  independently stale; a live file lock survives even when the claim lease has expired. Each
  standalone lock remains an independent candidate even when its agent also has a stale claim.
  `releaseFiles` still runs without `force`, and the `(path, agent_id)` key allows two rows for one
  path; `doctor` iterates every inspected row rather than the first.

This closes the scan-then-release race between separate board processes. It does not extend the
lease of an agent that stops running `swarm` for half a lease; the owner still needs an activity
signal for work that can run longer than the renewal window.

What is left is the same limit a claim has: an agent that stops running `swarm` for a
half-lease loses its locks, and the fix is an activity signal rather than a longer TTL.
Renewing on worktree presence alone would be the wrong fix — a lock means _an agent is in this
file_, not _this branch owns this directory_. The log shows the pressure this replaced, and the
pressure is the striking number: **1,179 `lock.hold` against 18,992 `lock.deny`** in the live
board's 22,103 events, with 11 renewals. Sixteen denies per held file.

Hand-driven release is careful: `releaseClaim` walks the `issue_locks` pairing
table so a file another live issue needs survives. The board is currently clean —
zero unreleased claims, zero unreleased locks — but that is agents releasing their
own work, not a sweep that could not have leaked.

### The board is cross-session, so a merge can announce itself

The database is global and **nothing in it is scoped to a session**: identity is
the git branch, and the `agents` table's `session_id` column records only the
first Kilo run ID to touch a branch. The generated inventory exposes that value as
`firstKiloRunId` so it can lead to a history lookup, but it is not exhaustive and
does not replace the full family walk or live overlay. A `swarm note` from one
worktree is in the same log every other session's `swarm watch --follow`
tails. That is why these are not optional politeness:

- **Claim before the first edit**, not after: `npm run swarm -- claim <id> --files
<paths you will touch>`, or `npm run swarm -- hold <path>` for a path with no
  issue. Run `npm run swarm -- check <paths>` before you edit anything a brief, a
  handoff, or a sibling subagent names. `check` exits 1 on a path somebody else
  holds, and `claim`/`hold` exit 4; both name the holder. `unlock` exits 4 when
  a foreign live lock remains, and `release` exits 4 when it opens the issue but
  retains another identity's live file lock. `reopen` exits 4 when it reopens an issue but retains
  another identity's live file lock.
- **Claim the merge, not just the files.** A branch that is about to land carries
  a hazard to every path in it, and no file claim expresses that. `npm run swarm
-- note` the branch and the paths _before_ you start resolving.
- **A delivered note is a log write, not a delivery.** There is no recipient
  column, no wake and no activity notice: `note` is broadcast, and `comment <id>`
  needs an issue somebody filed. Put the fact where a running agent will meet it
  anyway — a claimed path it must `check`, and a `swarm note` naming its own files.
- **`board_post` is a different channel and it is not a substitute.** It reaches
  the sessions a fan-out spawned, so a post about work in a worktree usually has
  **no recipient in the room**, and the strings it refuses with are `Board recipient is
not a participant in this board` and `Board messages cannot be sent to yourself`. A reader
  grepping for a documented response shape finds neither, and neither string exists anywhere in
  this repository, because the program is not here — `board_post` is Kilo's built-in, not
  `npm run swarm`. Treat either refusal as the answer: nothing was delivered.
- **The cap is on the FORMATTED message, in BYTES — and "under 4096 characters" is
  the rule that was failing.** `board_post` enforces two limits over two
  different counters. Its argument schema refuses a `body` over 4096 **UTF-16
  units**; `BoardStore.post` then measures `Buffer.byteLength` of
  `JSON.stringify({id, timestamp, from, to, type, body, reply_to})` against
  **4096 bytes**. The envelope costs 191–253 bytes depending on the session ids
  and whether the post is a reply, so a 4090-character body clears the schema and
  is refused a moment later with `Formatted board message exceeds 4096 bytes` —
  37 recorded posts died exactly there, having been written to a limit that did
  not exist. Non-ASCII dies twice over: 1000 emoji are 2000 units and 4000 bytes.
  **A body has about 3840 bytes: 3800 ASCII characters, or 1200 characters if any
  of them may be non-ASCII.** Both figures are measured against the worst
  envelope, reply included.
- **It ends the STEP, not the turn, and the difference is 13%.** Of 134 recorded
  rejections, 117 continued in the same turn — nearly all by retrying shorter —
  and 17 ended it for good: 13 subagents, 9 of those sessions never speaking
  again. The claim that a rejection ends the whole turn stood in this file and in
  `AGENTS.md`, and it was false. An overclaim in the direction that tells an
  agent the failure is unrecoverable is worth as much as the missing number was.
- **So a long finding is a POINTER, and the pointer has a channel with no cap.**
  An issue body is not an event and is not capped (the next subsection says by
  what), the board database lives in the git common directory, so one command
  hands a peer a document of any length from any worktree:

  ```sh
  npm run swarm -- new "short title" --body "$(cat /abs/path/finding.md)"
  ```

  `swarm show <id>` prints that body, so the peer needs no second command. Then
  `board_post` the issue id plus one clause on what it says. Do not compress the
  finding to fit: the repo board refuses rather than truncating for the same
  reason, so a document belongs in a body and a log line stays a log line.

- **An unclaimed path looks free; claim or hold it before editing.** A held file is
  a queue, not a deadlock: do not edit it or wait on the lease. Note the file and
  change, hand it over, or work elsewhere and merge `main` in first.

### A note is a pointer, and every word of it is stored

Three ways prose used to arrive shorter than it was typed, all of them silent, and
all of them now refusals. The shape they share is the reason the board cannot be
used to hold a finding: **a note is a log line, so it is capped, and a cap that
truncates is a lie about what was said.** The repository already wrote this down
for titles — `truncate()` exists because `slice(0, 70)` with no ellipsis produced
a title that read as a finished sentence.

- **`--note`, `--reason` and `--body` take prose, so they take every following
  bare token.** `claim ph-1 --note fixed the thing` used to record `fixed` and
  discard the rest, exit 0, leaving a claim note that read as a complete sentence.
  A quoted value still works, and a later flag still ends the prose.
- **A `--` inside an UNQUOTED note is refused, not split.** `note before --flag
after` used to store `before` and answer `noted — event #12`. Quote the message,
  or end the command with a bare `--` — which is why that is the one documented
  form to type flags first: everything after a `--` is literal, so a `--dir` typed
  after it becomes part of the note.
- **A message over 4096 characters is refused, with the limit and the way out
  named.** `MAX_MESSAGE_CHARS` in `scripts/lib/agent-board/db.mjs` guards
  `addEvent`, the single point every text-carrying event passes through, so a new
  command cannot add a path around it. An issue BODY is not an event and is not
  capped: a body is a document an issue points at, not a log line.

Every one of these refusals was a silent loss first, and each has a test that
fails if the refusal is softened — including the tempting ones, like letting a
trailing `--json` be exempt, which guards nothing and hides
`note x --json trailing words`.

### `ready` ranks in four steps, and the order is the contract

Priority first, because it is the one signal the filer stated on purpose. Then
live before imported: a `HANDOFF.md#31` row is prose the durable record already
owns, while a peer finding is the only thing on this board that exists _because_
two agents were working at once. Then startable before contended, since an issue
another agent is already inside its files cannot be picked up. Then oldest first.
Every run prints `N live · M imported from the handoff documents · K startable
now`, and `--live` drops the imports entirely.

- **`ready` is not a page of the import.** The limit is applied _after_ ranking.
- **The summary line is a human format, and it is not unconditional.** A run that
  finds nothing ready prints `nothing ready: everything open is claimed, blocked,
or closed` and **no counts at all**; `--json` emits `liveCount` / `importedCount`
  / `startableCount` as fields rather than prose. Match on the numbers, not the
  sentence.
- **`startable` means "live AND inside nobody else's files", and the zero case
  does not say which half failed.** Read the `N live` number before believing the
  sentence attached to `K`.
- **Filing an issue with `--files` TAKES those files for the filer.** A filer's own
  lock is deliberately not contention. Take the other agent's lock FIRST.
- **"Contended" and "claimed" are different axes, and both are filters.** `ready`
  drops a claimed issue entirely; `contended` means a _live lock held by an agent
  other than the one running `ready`_, on a path in the issue's file list. An issue
  can be unclaimed and still contended, and the reverse.
- **Provenance is read off the origin grammar**: `<file>.md#<number-or-slug>`. A
  live finding has no origin, or a free-text one. The pattern tolerates a path
  prefix on purpose — a stricter one would read `e2e/OPEN_PROBLEMS.md#p2-…` as
  live, which is the one answer that promotes a mirror to the head of the queue.

## Which provider did a subagent run on?

`AGENTS.md`'s model policy is a pair — a model name and a provider ID — and the
session database records both sides in different places. The call you sent is in
the caller's `part` rows; the model the child ended up on is in `session.model`,
which holds a JSON object, not a bare string:
`{"id":"gpt-6-astra-fast","providerID":"openai","variant":""}`. Two queries, and
they answer different questions.

**The call you sent.** No join, so it cannot lie:

```sh
sqlite3 ~/.local/share/kilo/kilo.db "SELECT coalesce(json_extract(data,'$.state.input.model'),'(none)') AS model, coalesce(json_extract(data,'$.state.input.provider'),'(none)') AS provider, count(*) AS calls FROM part WHERE json_extract(data,'$.tool')='task' GROUP BY 1,2 ORDER BY calls DESC"
```

**The child each call actually spawned.** `part.data`'s output carries the child's
own id in `<task id="ses_…">`, and that is the only attribution that is exact. Read
the resolved model id out as well as the provider: `'kilo'` is the gateway, and the
gateway also serves paid GPTs, so `providerID` alone cannot tell the free case from
the expensive one.

```sh
sqlite3 ~/.local/share/kilo/kilo.db <<'SQL'
WITH calls AS (
  SELECT coalesce(json_extract(data, '$.state.input.model'), '(none)') AS model,
         coalesce(json_extract(data, '$.state.input.provider'), '(none)') AS provider,
         substr(json_extract(data, '$.state.output'),
                instr(json_extract(data, '$.state.output'), '<task id="') + 10) AS tail
  FROM part
  WHERE json_extract(data, '$.tool') = 'task'
    AND json_extract(data, '$.state.output') LIKE '%<task id="ses_%'
)
SELECT calls.model, calls.provider,
       coalesce(json_extract(c.model, '$.providerID'), '(gone)') AS landed_on,
       coalesce(json_extract(c.model, '$.id'), '(gone)')         AS resolved,
       count(*) AS children
FROM calls
LEFT JOIN session c ON c.id = substr(calls.tail, 1, instr(calls.tail, '"') - 1)
GROUP BY 1, 2, 3, 4
ORDER BY children DESC;
SQL
```

Every id in `session` is currently 30 characters, so a hardcoded `substr(…, 30)`
happens to match. Read to the closing quote anyway: a width that is one character
off matches **nothing and raises nothing** — 28 matches 0 of 1,730 children that 30
matches — which reads as "no rows" rather than as a bug. The width is an
undocumented format, and the end-of-tail form costs nothing.

Six ways to get an answer that looks right and is not:

- **`part.session_id` is the CALLER, not the child.** Joining `session.parent_id`
  to it credits every child to every `task` call in the parent's session, so a
  "the correct pair still landed elsewhere" finding appears out of nothing. It is
- **`task` is not exposed to a subagent, so "a subagent launches subagents" is not
  a thing that happens here.** A `task` part sitting in a session that is itself a
  child is a `task` call made _by that child_, recorded against it — and every one
  of them fails: **242** such calls, 240 with `Model tried to call unavailable tool
'task'` and 2 aborted, against a session tree of **518 roots and 2,713 children and
  zero grandchildren**. **Write the fan-out as your own calls.** A brief that delegates
  the delegation is unexecutable, and the agent that wrote it reports back as though it
  had run. The failures are not spread evenly — **82 of them landed on 2026-10-03
  alone** — so this is a live cost, not a historical footnote.
- **`session.model` is the session's CURRENT model.** A child switched later is
  counted at its latest model, not the one it was launched on. Worse, a name the
  provider does not carry can resolve onto a different family entirely:
  `'Google: Gemini 2.5 Flash'` on `kilo` produced a child on
  `cohere/north-mini-code:free`, and `'Cohere: North Mini Code (free)'` + `'kilo'`
  produced one on `google/gemini-2.5-flash`.
- **Do not filter on `state.status = 'completed'`.** The calls that cost money are
  the ones that died — `Add credits to continue, or switch to a free model` is a
  `status = 'error'` row, and a completed-only filter hides every one of them. All
  4 such rows are `error`; there is no `completed` row among them.
- **Do not read `providerID` as a cost.** `providerID = 'kilo'` covers paid and
  free routes, and a model ID with versus without its `:free` suffix can represent
  different pricing. Read the resolved model ID too.
- **Do not read a successful launch as a correct pair.** An off-catalog pair can
  complete on a model nobody named.
- **A `GROUP BY` over `session` alone answers neither question.** It cannot see
  what any call asked for — `session` records no provider, and `session_input`
  records only `prompt`, `delivery` and two sequence numbers — and it mixes in the
  main session and every Agent Manager worktree: 409 of 2,188 sessions have no
  parent.

**Omitting `model` and `provider` inherits the caller's own turn model — measured,
not assumed.** Of the joinable children of calls that passed neither field, 331 of
381 resolved to the caller's current model, including 32 that landed on `openai`
GPTs; every one of those 32 had a caller already on `openai`. The remainder spread
over the gateway's free models. So the hazard of omitting both is not "a provider
nobody chose" — it is "whatever this turn is running on", which is free only if
this turn is. **The provider is inherited separately**: **144** of the children of calls that
passed neither field reached the same `stealth/space-bunny-alpha` through `openrouter` instead
of `kilo`, where 118 reached it correctly. That is `subagent_model` in
`~/.config/kilo/kilo.jsonc` winning the provider while the model stayed put. **Measured
2026-10-03 over the whole store, and it is a floor** — it counts one resolved model id, and
`session.model` records only a session's _current_ model, so a child switched since launch is
counted at its latest one. Reproduce it by adding `WHERE model IS NULL AND provider IS NULL` to
the join above and grouping on the child's `providerID`.

**The calls that cost money are the ones the join above cannot reach — and the
children exist.** A launch that fails on credits emits no `<task id="ses_…">`, so
it is invisible there, yet the child session was still created and its resolved id
is recorded in `session.model`. The error text carries the handle that finds it:

```sh
sqlite3 -readonly ~/.local/share/kilo/kilo.db "SELECT datetime(time_created/1000,'unixepoch'), json_extract(data,'$.state.input.model'), coalesce(json_extract(data,'$.state.input.provider'),'(none)'), json_extract(data,'$.state.error') FROM part WHERE json_extract(data,'$.tool')='task' AND (json_extract(data,'$.state.error') LIKE '%Add credits%' OR json_extract(data,'$.state.error') LIKE '%free-models-per-day%') ORDER BY time_created"
```

**Match both strings, and do not truncate the error.** The two failure modes have different
texts — `Add credits to continue, or switch to a free model` and
`Rate limit exceeded: free-models-per-day-stealth.` — and a query filtering only one of them
measures **4 rows out of 44** while the class it is meant to size is eleven times that. The
truncation is the same mistake one step later: the instruction below is to take the
`task_id="ses_…"` out of the row, and `substr(…, 1, 60)` cuts the handle off before you can
reach it, so the recipe could not be followed with the recipe. Return the whole error and read
the tail. (Extract it at `instr(e,'task_id="')+9`: offsetting on `'task_id="ses_'` and adding
10 silently drops the `ses_` prefix and matches none of the 44.)

…then take the `task_id="ses_…"` out of that row and read `session.model` for it. Measured
2026-10-03: **44 rows, 4 of them `Add credits` and 40 `free-models-per-day`** — the dominant
class is the one a single-string filter misses. **All 44 resolve to a live child session**,
across 43 distinct ids, which is the half the join above cannot reach and the reason this
recipe is worth having; **all 44 are `cost = 0`, 36 at `tokens_input = 0`**, and the eight that
spent tokens are subagents that had already run and hit the limit on a later launch. Read
across the `Add credits` four and both failure modes are visible in one pass: a name the
provider does not
carry (`GPT Luna Latest` on `kilo` — it is `openrouter`'s, and the child resolved
to `~openai/gpt-luna-latest`), and a name it carries but must not serve
(`OpenAI: GPT-6 Sol (new)` on `kilo` — resolved `openai/gpt-6-sol`, paid).

**An off-catalog pair does not have to fail, and that is the dangerous case.**
`'Space Bunny Alpha'` + `'kilo'` is a pair the catalog does not have, and it
completed 90 times out of 90 — resolved to `stealth/space-bunny-alpha`, which is
the model behind the `(new)` name. The resolver fuzzy-matches a name it does not
carry onto whatever fits, so a successful launch proves nothing about what ran. It
fuzzy-matches across families, not merely across spellings: the child of
`'Space Bunny Alpha (new|kilo'` — a truncated name that has no catalog entry at
all — also resolved to `stealth/space-bunny-alpha`. The same leniency is how
`GPT Luna Latest` + `kilo` reached `~openai/gpt-luna-latest`. **`session.model` is
the only record of what actually ran**, which is why a fleet audit reads the
resolved id and never the outcome.

**And an in-catalog pair is not a free pair.** Two calls from the SAME session,
15 seconds apart, differing only in the name's `(free)` marker. Both children were
created; what differs is how far each got:

| call sent                                      | child's resolved id                      | child's tokens (in/out) |
| ---------------------------------------------- | ---------------------------------------- | ----------------------- |
| `'NVIDIA: Nemotron 3 Super'` + `'kilo'`        | `nvidia/nemotron-3-super-120b-a12b`      | 0 / 0                   |
| `'NVIDIA: Nemotron 3 Super (free)'` + `'kilo'` | `nvidia/nemotron-3-super-120b-a12b:free` | 1,485,176 / 63,088      |

Both names are in the catalog on `'kilo'`, and the base id is the same model family
in both rows — only the `:free` suffix differs. The bare one was rejected at
billing with `Add credits to continue` and consumed nothing. The `(free)` one was
not: it ran 1.5M input tokens, and although that call itself later ended
`Upstream idle timeout exceeded`, the error class changed, which is the point —
it got past the credit check. **The gateway marks price in the name — `(free)` in
the catalog, `:free` on the resolved id — and catalog membership says nothing about
it.** `OpenAI: GPT-5 Pro ($$$$)` is the same marker for the expensive end.
Reproduce with:

```sh
sqlite3 -readonly ~/.local/share/kilo/kilo.db "SELECT datetime(time_created/1000,'unixepoch'), json_extract(data,'$.state.input.model'), coalesce(json_extract(data,'$.state.input.provider'),'(none)'), substr(coalesce(json_extract(data,'$.state.error'),'(ok)'),1,45) FROM part WHERE json_extract(data,'$.tool')='task' AND json_extract(data,'$.state.input.model') LIKE '%Nemotron%' ORDER BY time_created"
```

**A model name and a provider are a PAIR, and the catalog decides the pair.** Check
it rather than remember it — `agent_manager_models` takes a query and answers with
each model's providers, and a model with no entry for the provider you want simply
has no such pair:

```sh
# 'Space Bunny Alpha (new)' is on kilo; 'Space Bunny Alpha' (no "(new)") is on openrouter;
# 'GPT Luna Latest' is openrouter-only while 'OpenAI: GPT Luna Latest' is the kilo entry.
```

That asymmetry is the whole hazard. A GPT whose gateway spelling is
`OpenAI: …` and whose openrouter spelling is bare is one typo away from a paid
call that fails on credits, and no rule that only inspects `provider` can see it.

## Unexpected agent recovery

Do not delete a dead agent's worktree or force-release its claim before preserving
its work. Inspect it first:

```bash
git -C <worktree> status --short
git -C <worktree> diff
git -C <worktree> log -1
```

Then preview stale claims and locks with `npm run swarm -- doctor --dry-run`.
`npm run swarm -- doctor` releases claims from missing worktrees, expired leases,
and expired file locks. If the worktree still exists but the session is confirmed
dead in Agent Manager/session state and no process is writing, release its claim
under its recorded holder identity with `AGENT_BOARD_AGENT=<holder> npm run swarm
-- release <issue> --reason "agent died; worktree inspected"`. Do not force-release
a live lease merely because a network-lost session is quiet. If exit 4 reports
retained file locks, verify each holder separately and release each path under
that lock's recorded identity with `AGENT_BOARD_AGENT=<lock-holder> npm run swarm
-- unlock <path>`.

Keep the worktree while salvaging uncommitted changes; never use `git stash`.
After preservation or discard, remove only an accounted-for worktree and refresh
`WORKTREES.json`. Put durable findings in the handoff documents and use `swarm
note` for the recovery event.

## Recovering Git metadata

The `.git` entry at a checkout root may be a directory in the main worktree or a
small `gitdir:` file in a linked worktree. A linked worktree's private admin data
and the common repository metadata are coupled; deleting or rebuilding either
by hand can make every checkout unusable. Never delete or edit `.git`, `gitdir`,
or `commondir` as a recovery technique, and do not set `GIT_DIR`,
`GIT_COMMON_DIR`, or `GIT_WORK_TREE` to guess which repository a command should use.

First stop writers and preserve the repository directory, all worktree
directories, and uncommitted files in an independent, coherent backup or
filesystem snapshot. Include the common Git directory, each checkout's `.git`
entry, worktree admin directories, indexes, refs, and dirty files. Do not snapshot
while a writer is active. A remote push or `git bundle` preserves committed refs
and objects, not dirty files or the worktree registry. Keep the backup untouched.

This is a narrow exception to the normal worktree bootstrap rule in `AGENTS.md`:
if metadata damage makes `git worktree list` unreliable or prevents creating a
task branch, do not try to create one yet. Start with filesystem-only inspection
of `.git` entries and their referenced paths. Once the backup is complete, use
only read-only Git diagnostics from a checkout that still resolves the shared
repository, or from a known-good clone. Set `GIT_OPTIONAL_LOCKS=0` for status
inspection so Git does not refresh optional index data. Record which checkout
and common directory each command resolved. If no checkout resolves the shared
repository, stop and recover from the independent backup or known-good clone.

After the repository is identified, resume the usual task-branch bootstrap as
soon as `git worktree list` is trustworthy. Do not mutate metadata until the
affected checkout and matching admin directory have been compared with the
backup. If the specific repair documented by Git is required before a task
branch can be created, perform only that repair, then immediately list the
worktrees again and create and verify the task branch before ordinary work.

```sh
pwd
git rev-parse --show-toplevel
git rev-parse --git-dir --git-common-dir
GIT_OPTIONAL_LOCKS=0 git --no-optional-locks status --short --branch
git worktree list --porcelain -z
```

Compare the affected checkout path and its existing admin entry with the backup.
Use `git worktree repair` only for a case covered by the Git manual and after
that comparison. Run it from the documented location: with no path argument in
the moved main worktree when the main checkout moved; in the moved linked
worktree when one linked checkout moved; with every new linked-worktree path
from any worktree when several linked checkouts moved; or from main with every
new linked path when both main and linked worktrees moved. Read-only diagnostics
do not modify the main checkout. `git worktree repair` is the sole metadata
mutation allowed in main during recovery; it does not allow file edits or merge
resolution there.
`repair` can restore broken or outdated linking files when the matching
`worktrees/<id>` admin directory exists; it cannot reconstruct a missing common
Git directory or missing admin directory. If either is missing or cannot be
accounted for, stop and restore from the backup or a known-good clone. Do not
construct `.git` metadata by hand. After recovery, run `npm run repo:state` from
a verified task worktree.

Do not run `git worktree prune`, `git worktree remove`, or `git worktree move`
during recovery. They alter the registry or its evidence. After recovery, verify
refs, objects, worktree mappings, and every preserved dirty file before resuming
writers.

The Kilo shell-permission patterns for `rm`, `unlink`, and `git worktree repair`
are a speed bump only: they inspect command text and are not a filesystem
boundary. Scripts, aliases, or an unrecognized spelling can bypass them.

For primary references, see the [Git worktree manual](https://git-scm.com/docs/git-worktree),
which documents `repair`, and the [Git repository layout
manual](https://git-scm.com/docs/gitrepository-layout), which describes private
`worktrees/<id>` admin directories and their `commondir` relationship.

For the project shell-command rules, see Kilo's [Agent Permissions
documentation](https://kilo.ai/docs/customize/agent-permissions), which describes
glob matching and last-match-wins rule order.

On macOS, Time Machine local snapshots can provide another restore source. Apple
says they are saved approximately hourly and kept for 24 hours, but may be
deleted earlier when storage is needed. Confirm that a snapshot is available and
contains the required files before relying on it.
