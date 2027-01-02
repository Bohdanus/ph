# Orchestration: worktrees, the swarm board, and the worktree list

This is the routine guide: the worker loop, the delivery routes, and one short entry per topic.
Open [ORCHESTRATION-DETAIL.md](ORCHESTRATION-DETAIL.md) only for the case you are in, one section at
a time; where an entry says to read the detail before acting, do so. [`AGENTS.md`](../AGENTS.md)
holds the repository rules. `swarm <command>` means `npm run swarm -- <command>`. The delegation and
session-database details describe Kilo Code; for Codex see
[`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md).

## Worker loop

- **Start** in your own task worktree: `npm run task:start -- <slug>` (`--adopt <path>` for a
  host-created one), then work only from the absolute path it prints. Create it before any fan-out
  and name that path in each subagent brief. Before every Git mutation verify `pwd`,
  `--show-toplevel`, `--git-dir` and `--git-common-dir`. One writer per worktree; readers mutate
  nothing. Preserve dirty or unowned worktrees.
- **Check overlap and liveness:** branches and history, `npm run swarm`, `swarm check <paths>`
  (exit 1: held; also read the open issues it names), and for a ticket
  `node scripts/ticket-prior-work.mjs PEWORK-<n>` (always exits 0, so read its result). No visible
  owner means unproven, not abandoned. Coordinate with owners when work overlaps.
- **Claim before the first edit:** `swarm claim <id> --files <paths>`, or `swarm hold <path>`.
  Exit 4 names the holder: do not edit or wait; hand the change over or work elsewhere.
- **King prerequisites:** code prerequisites count only once published (Done, Review or a merged
  mirror PR does not show it). Confirm them before claiming a named card. Pickup claims before it
  returns the code (until PEWORK-2222 is deployed), so there confirm before editing, and release
  the card, keeping its attempt, if one is unpublished.
- **Read the full card** before changing source: the exact current row through the supported King
  connection, with complete body and evidence, state, owner, attempt, lease and dependencies. A
  pickup summary is not enough. Confirm claim and lease are still this session's, and re-read if
  ownership, attempt or row version changes. If this cannot be verified, stop that ticket and record
  the blocker. See [Supabase workflow](SUPABASE-WORKFLOW.md).
- **Check narrowly:** tests of the changed files, type check, lint, and the browser spec
  (`npm run test:e2e -- <specs>`) when the change is on screen. Never run the whole unit, E2E,
  performance or broad integration suites locally.
- **Commit:** run `git diff --cached --stat` before every `git add`; name your paths; never
  `git add -A` in a shared checkout; never `git stash`. Leave an unknown staged path staged, commit
  yours with `git commit -- <paths>`, and report it. Every commit needs a
  `Chat: <native-session-id>` trailer from [CHAT-ID.md](CHAT-ID.md); never guess the ID. King
  coordination uses this chat's verified registration, which is a different thing.
- **Choose the route** with [the table below](#choosing-the-delivery-route). Unsure means PR.
- **Record the candidate.** PR route: push the exact candidate, open or update its PR against
  mirror `main`, and do not land it locally. Record PR, head, base, tree, focused results, review
  state and limits (what was not run). Local route: no PR is needed; record the exact candidate SHA
  and tree with the same results and limits.
- **Local route only:** sync `main` into the branch and rerun gates. Immediately before landing,
  recheck diff, status, `npm run repo:state -- --for-landing <branch>`, liveness and `git cherry`.
  Land only the exact, independently reviewed candidate, with `npm run main:landing -- land` and its
  pins, never for an attempt that was released or reassigned. Publish with
  `node scripts/publish-main.mjs --sha <full-reviewed-commit-sha>` (`origin`, then `mirror`). Never
  update `main` directly, force-push or bypass a gate. See [guide](PUBLICATION-GUARD.md).
- **Move on.** After recording a PR, release the writer claim (`swarm release <id>`,
  `swarm unlock <path>`, and the King claim) and go to the
  [delivery checkpoint](#delivery-checkpoint). Never wait or poll for review, CI or publication.
- **Done:** the exact PR (local route: candidate) is independently reviewed, material findings are
  resolved or dispositioned, and focused tests pass ([Completion](../AGENTS.md#completion)). Record
  publication and CI separately. Dependent work waits for verified publication on both remotes.
- **Review child:** read-only; it reports and never edits. Run mutation checks only through
  `runInFixture` after verifying [isolation](REVIEW-CONTROLLER.md#mutation-isolation-incident-1538).
- **Reviewing coding agent:** a coding agent that takes over a PR's review fixes its own confirmed
  finding on that PR under an exclusive claim of that head, then another independent review covers
  the change. No routine tool grants that claim yet: without it, record the custody blocker and take
  the next task; never take the branch over by hand.
- **Blocked:** record the blocker, evidence and next action, hand off with the exact head, and take
  the next task. A quiet owner is not permission to take over
  ([recovery](#unexpected-agent-recovery)).

### Delivery checkpoint

At the start, after recording or releasing work, and when blocked, look at both before picking:
eligible implementation, and actionable pull requests (independent review, same-PR repair,
qualified publication). Implementation agents own delivery too (PEDEC-57/58).

- A real product or infrastructure P0 comes first. The root integrator's reservation stays.
- Within one priority, take the pull request work when no implementation is eligible, when
  actionable reviews are at least as many as the available agents, or when the oldest unclaimed
  one has waited over 30 minutes. After two items from one lane, take one from the other if it is
  ageing.
- Actionable means a named PR at an exact head that you may work on now, and never a review of your
  own change. An unfinished, root-held or stacked-parent-pending draft, a blocked item, one that
  only waits for CI or for the authorized publisher, an unknown total and a raw count of `Review` cards are not demand. A finished
  draft explicitly handed off for review is; after that review its authorized custodian marks the
  exact head ready so that full CI covers it, and it is never published while a draft.
- Preparing a publication handoff is delivery work too, and ages within its priority like a review. An
  unknown total does not stop a named item you have verified yourself.
- A qualified candidate (exact head, base and tree independently reviewed, focused tests and any
  required checks passed) goes to publication. Use the guarded route only if this session is already
  authorized for it; otherwise hand that exact candidate to the authorized publisher. A merge on
  GitHub is not delivery.
- Do not poll, interrupt active work or take over another claim. Until the live queue ships
  (PEWORK-2250 and PEWORK-2273), use the read-only queue tools in the
  [Supabase workflow](SUPABASE-WORKFLOW.md) and the manual claim and handoff routes.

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
  whoever holds its custody marks it ready and
  confirms that a CI run covers that head and that it is the full qualifying run, or records
  why none does, without waiting for the result. An incomplete or root-held PR stays draft; a stacked
  one names its parent and is published in order or as one exact combined candidate.
- Implementation is Done under [Completion](../AGENTS.md#completion). Do not wait or poll for review
  or the pipeline: record the exact PR and go to the [delivery checkpoint](#delivery-checkpoint).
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

`origin` is canonical; its live `origin/main` is the truth for accepted code. `mirror` is secondary
and follows accepted origin work. The local `main` checkout and ref are a landing mechanism, not
the GitHub mirror, and never outrank `origin/main`.
[Detail](ORCHESTRATION-DETAIL.md#repository-authority-and-sync-direction)

### Reconcile and publish

`node scripts/publish-main.mjs --sha <full-reviewed-commit-sha>` pushes `origin/main` first, then
the same SHA to `mirror/main`. First fetch both and read their live SHAs with
`git ls-remote <remote> refs/heads/main`, never tracking refs alone. Never force-push or reset. If
`mirror` has commits that `origin` lacks, stop and audit every one, and keep the unselected ones on
their refs until their disposition is recorded.
[Detail](ORCHESTRATION-DETAIL.md#reconcile-and-publish)

## Find the trap you are in

When you meet a refusal or an odd state and do not know which section applies: a table from
symptom to section.
[Detail](ORCHESTRATION-DETAIL.md#find-the-trap-you-are-in)

## The task lifecycle

`researching -> implementing -> reviewing -> syncing -> gated -> landed -> released`, or `blocked`,
`unproven`, `obsolete` with evidence and a next action. Record branch, worktree, commit, validation
and next action at each phase. A stopped chat is not “done”: release or hand off explicitly.
[Detail](ORCHESTRATION-DETAIL.md#the-task-lifecycle)

### Research before implementation

Photoshop behavior, UX or non-trivial algorithms need live `websearch` before code; record sources.
A brief names Goal, Owner, Worktree, Paths, Dependencies, Proof, Handoff. C-risk needs a trusted
non-author review and integration evidence. Work-item status proves no integration or authority.
[Detail](ORCHESTRATION-DETAIL.md#research-before-implementation)

### Autonomous and overnight runs

Claim files before editing; one writer per file; reviewers are read-only. Stop only with a
validated review-ready commit or an evidence-backed handoff. Preserve crashed dirty work before
releasing claims, merging or removing anything.
[Detail](ORCHESTRATION-DETAIL.md#autonomous-and-overnight-runs)

### Subagent result handling

An error, empty, missing, truncated or off-scope result is inconclusive, never “no findings”.
Follow up only after confirming the earlier task stopped, with a narrower brief. Do not repeat an
unchanged brief or duplicate work in flight.
[Detail](ORCHESTRATION-DETAIL.md#subagent-result-handling)

### Tool limits

The main guard runs after the write; leases renew only on `swarm` commands. In a task worktree
prepare feature merges with `git merge --no-commit --no-ff <sha>`, then `git commit`. Fast-forwards
and `git merge --squash -X ours` bypass the blocking hooks; landing pins are evidence, not approval.
[Detail](ORCHESTRATION-DETAIL.md#tool-limits)

## Worktrees

HARD RULE: every tracked-file change is made in its own worktree under `.kilo/worktrees/`, on its
own branch. `main` is for reading and merging. Exceptions: read-only work, a one-line doc fix the
operator asked for on `main`, or a hotfix they asked for there by name.
[Detail](ORCHESTRATION-DETAIL.md#worktrees)

### Current task worktree and landing commands

Start with `npm run task:start`. Before landing check `npm run main:landing -- status --json`; land
only with its `land` action, never `git merge`, fast-forward, squash or `update-ref` on main. Legacy
rules apply while status reports `mode: legacy`.
[Detail](ORCHESTRATION-DETAIL.md#current-task-worktree-and-landing-commands)

### The rule is enforced at the commit, not by the reader

`pre-commit` refuses ordinary commits from the primary or `main` checkout. `ALLOW_MAIN_COMMIT=1`
(exactly `1`; any other value is no override) is only for a hotfix the operator asked for on `main`
by name, and `Chat:` is still required. Read the detail before clearing a stuck or aborted prepared
merge.
[Detail](ORCHESTRATION-DETAIL.md#the-rule-is-enforced-at-the-commit-not-by-the-reader)

### Main landing ownership and deadlock recovery

Never wait for a lease owner or touch its checkout; continue unrelated work. `landing pending`
(exit 75) is not a landing. Read the detail before any release or recovery: it protects another
session's lease, index and merge state.
[Detail](ORCHESTRATION-DETAIL.md#main-landing-ownership-and-deadlock-recovery)

### Blocked landing left by a dead owner (clean `MERGE_HEAD`, paid recovery)

Read the detail before acting. `recover-blocked` and the four-hour `takeover` need a paid,
confirmed actor and a proven-stopped owner (`takeover`: a dead chat too); free agents only report.
After `LANDED as <sha>` never land again; on `landingUnverified` check `main` first. Any partial
proof keeps the 15-minute window. A lease that records a landing is not for `recover-blocked`:
finish it as `status` says (`release-stale`, then `npm run main:freeze`).
[Detail](ORCHESTRATION-DETAIL.md#blocked-landing-left-by-a-dead-owner-clean-merge_head-paid-recovery)

### Landing

Sync `main` into the branch and rerun gates there; pin main SHA, reviewed SHA, tree, branch, chat.
A path you do not own in `main` is a hard stop. Never resolve a conflict there, run `git stash` or
`git merge --squash -X ours`, or reset or abort an operation whose owner or state is unclear.
[Detail](ORCHESTRATION-DETAIL.md#landing)

### Four traps that cost real debugging time

Gate not firing: check `git config core.hooksPath`, then `npm install`. Assets 404: `npm ci`,
removing a symlinked `node_modules` link first so its target is not changed. Run browser tests with
`npm run test:e2e`, not bare Playwright.
[Detail](ORCHESTRATION-DETAIL.md#four-traps-that-cost-real-debugging-time)

## What git is doing right now

`npm run repo:state` reports operations in progress; unreadable is not clean. Never abort, clear or
resolve in another worktree before establishing its owner. Read the detail before acting on a
`MERGE_HEAD` or `AUTO_MERGE` marker: uncommitted resolutions and files are at stake.
[Detail](ORCHESTRATION-DETAIL.md#what-git-is-doing-right-now)

## The list of worktrees: `WORKTREES.json`

Generated by `node scripts/worktree-inventory.mjs` (`--check` tests freshness); never hand-edit or
commit it. Read it before deleting a worktree or starting one that may exist. It describes one
moment, not current ownership.
[Detail](ORCHESTRATION-DETAIL.md#the-list-of-worktrees-worktreesjson)

## Branches nobody holds

No owner is unproven, not abandoned. Zero `git cherry` patches does not prove work is on `main`:
compare diffs and behavior. Read the inventory's `action` first: leave `in-use`, `keep` and
`undecided`; save `at-risk`; re-check `land` before acting on it.
[Detail](ORCHESTRATION-DETAIL.md#branches-nobody-holds)

### Removal goes through one program

Only `npm run dispose` removes a worktree or branch; preserve dirty or unowned ones. Your own clean
`task:start` worktree: `npm run dispose -- --self --dry-run` first. For any other, read the detail
before acting: it protects live owners and unsaved work.
[Detail](ORCHESTRATION-DETAIL.md#removal-goes-through-one-program)

### `derived-live-writer` can refuse the session that is asking

The refusal can come from your own recent writes or shell calls. No flag clears it,
`--no-live-writers` included; never alter clocks or lease data. Leave the directory and report the
removal as pending, unless your own worktree qualifies for `--self` above.
[Detail](ORCHESTRATION-DETAIL.md#derived-live-writer-can-refuse-the-session-that-is-asking)

### "0 commits ahead of main" is NOT evidence that a worktree is disposable

Such a branch can hold uncommitted work that exists on no ref. Check `git status --porcelain`
before treating any worktree as disposable.
[Detail](ORCHESTRATION-DETAIL.md#0-commits-ahead-of-main-is-not-evidence-that-a-worktree-is-disposable)

### What the chat columns do and do not tell you

An empty `chats.count`, empty `board.agents` or an old timestamp means unknown, never “nobody
worked there”. Re-check against the live tree before removing a worktree.
[Detail](ORCHESTRATION-DETAIL.md#what-the-chat-columns-do-and-do-not-tell-you)

### Who wrote here, who read it, and who is writing now

When you need to attribute a worktree: `writeHistory`, `readHistory` and `shellHistory`. Shell
edits are not counted as writes, so no recorded write does not prove that nothing changed.
[Detail](ORCHESTRATION-DETAIL.md#who-wrote-here-who-read-it-and-who-is-writing-now)

## The swarm board

Order is claim, resolve, close, and somebody else closes. Never pass `--agent` for a branch you are
not. Exit codes: 2 not found, 3 claimed or not claimable, 4 file held, 5 self-verification. An
empty `board_read` result is not evidence that nobody is working.
[Detail](ORCHESTRATION-DETAIL.md#the-swarm-board)

### Resource locking and releasing

Leases renew only when you run `swarm`, so long runs can lose them. An unreadable deadline counts
as live. Never clear another's claim or lock until its work is preserved and its processes are
verified stopped; then act under the holder's recorded identity.
[Detail](ORCHESTRATION-DETAIL.md#resource-locking-and-releasing)

### The board is cross-session, so a merge can announce itself

`swarm note` your branch and paths before resolving a merge. `board_post` caps the formatted
message at 4096 bytes: 3800 ASCII characters, or 1200 if any may be non-ASCII. Send longer text with
`swarm new "title" --body "$(cat <file>)"`, then post the id; peers read it with `swarm show <id>`.
[Detail](ORCHESTRATION-DETAIL.md#the-board-is-cross-session-so-a-merge-can-announce-itself)

### A note is a pointer, and every word of it is stored

A message over 4096 characters is refused, not truncated; an issue body is not capped. Quote a
message that contains `--`; everything after a bare `--` is literal.
[Detail](ORCHESTRATION-DETAIL.md#a-note-is-a-pointer-and-every-word-of-it-is-stored)

### `ready` ranks in four steps, and the order is the contract

Priority, then live before imported, then startable before contended, then oldest. Filing with
`--files` takes those files for the filer.
[Detail](ORCHESTRATION-DETAIL.md#ready-ranks-in-four-steps-and-the-order-is-the-contract)

## Which provider did a subagent run on?

Read the child's resolved `session.model`; a successful launch proves nothing. Model and provider
are a catalog pair. The provider does not show cost: look for `(free)` in the catalog name and
`:free` on the resolved ID.
[Detail](ORCHESTRATION-DETAIL.md#which-provider-did-a-subagent-run-on)

## Unexpected agent recovery

Never delete a dead agent's worktree or force-release its claim before preserving its work. Preview
with `swarm doctor --dry-run`. Release a live lease, under its holder's identity, only when the
session is confirmed dead and nothing is writing; quiet is not dead. Never `git stash`.
[Detail](ORCHESTRATION-DETAIL.md#unexpected-agent-recovery)

## Recovering Git metadata

Never delete or hand-edit `.git`, `gitdir` or `commondir`, guess with `GIT_DIR`-style variables, or
prune, remove or move worktrees during recovery. Stop writers and back up first; read the detail
before running anything.
[Detail](ORCHESTRATION-DETAIL.md#recovering-git-metadata)
