# Review queue proposal: stop Review from growing faster than it drains

Status: **HISTORICAL PROPOSAL; NOT CURRENT POLICY** (2026-12-13, chat 006b3ce6). Current review policy is in
[`ORCHESTRATION.md`](ORCHESTRATION.md): it does not require a central queue or a fixed 4-free-plus-1-paid review for every
ticket. Nothing here is applied to the King database. The SQL is a draft in
[`proposals/review-queue-migration.draft.sql`](proposals/review-queue-migration.draft.sql); the worker logic is
implemented and tested in [`scripts/lib/review-queue.mjs`](../scripts/lib/review-queue.mjs) against an in-memory board
with the rules the SQL was specified to have. Treat the measurements, design and implementation notes below as historical
proposal context, not an active rollout, assignment, or gate requirement.

## What was measured (King `work_items`, 2026-12-13)

| Measure                              | Value                                                                                                                                         |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Tickets by state                     | Review 120, Proposed 131, Done 43, In progress 2                                                                                              |
| Entered Review, 6-13 Dec             | 158 (50 today, 30 on the 12th, 38 on the 9th); a ticket that comes back counts again                                                          |
| Left Review to Done in the same days | 43 (13 today, 0 on the 11th and 12th)                                                                                                         |
| Left Review back to In progress      | 4                                                                                                                                             |
| Claims per day                       | 56 today, 33 on the 12th, 40 on the 9th: claiming keeps pace with Review entries, not with exits                                              |
| Oldest ticket in Review              | 154 h (PEWORK-6); 32 of 120 older than 90 h, 44 older than 48 h                                                                               |
| Review by owner                      | 52 and 16 under two orchestrator ids, 26 `claude-paid-ship`, 16 `claude-ci-regression-mac`, 10 spread over 7 chat-session agents              |
| Review to Done actors                | every one of the 27 closes with a recorded actor was by the ticket's own owner (paid-ship 14, orchestrator 13); 16 older closes have no actor |

About 3.4 tickets enter Review for every one that leaves it (158 in; 43 to Done and 4 sent back out). The remaining 9 of the 120 now in Review were never logged as entering it. Review is a pipe with an inflow and no outflow mechanism.

## Why it accumulates (what the schema does today)

1. **Review has no worker.** `transition_work_item` only requires `owner_agent_id = p_agent`, and `state_rules` allow
   `Review -> Done`. So the only agent who can close a ticket is the one who implemented it. 110 of the 120 tickets in
   Review sit with three busy implementers (two orchestrator ids and `claude-paid-ship`, plus `claude-ci-regression-mac`),
   whose time goes to new claims (56 claims against 13 closes today); the other 10 belong to chat sessions that do not poll between turns.
2. **No lease, no reviewer, no attempt count on Review.** `release_expired_leases` only touches `Claimed` and
   `In progress`. A review someone starts is invisible to everyone else, so two agents can review the same ticket and a
   half-finished review is indistinguishable from an untouched one.
3. **Self-close is possible and, in the data, the norm.** Independent review is a rule in `AGENTS.md`, not a constraint
   in the database. All 27 attributable closes were by the owner.
4. **Intake has no backpressure.** `claim_work_item` does not look at Review, and it does not check
   `dependencies` either (a ticket whose dependencies are still Proposed can be claimed).
5. **No ordering.** Nothing says which ticket in Review is next, so reviewers take whatever is on top of their query.

## Proposal

### A. Review becomes a leased, fenced step (stage 1 in the draft)

New columns: `reviewer_agent_id`, `review_claimed_until`, `review_attempt`, `review_entered_at`, `review_verdict`,
`review_note`. Five functions (`release_expired_review_leases` plus the four below), all fenced by `(reviewer, attempt)` and all taking the lock they need in one statement:

- `claim_review(agent, lease, limit, lane)`: oldest `review_entered_at` first, never the owner's own ticket,
  `FOR UPDATE SKIP LOCKED` so parallel reviewers never block on or double-take a row, one live lease per exclusive lane
  (a seeded list of lane names; `lane` is free text with 25 distinct values today, so `lock_keys` below is the precise
  mechanism), at most 3 attempts per ticket. Callers are serialised by an advisory lock, because `SKIP LOCKED` alone
  would let two concurrent callers each take a different ticket of the same lane.
- `renew_review(code, agent, attempt)`: extends a live lease; false when the lease was lost.
- `submit_review(code, agent, attempt, 'approved'|'changes', note)`: approved is Done, changes returns the ticket to
  Proposed (new `Review -> Proposed` rule) with the note; the same verdict from the same attempt is a replay, not an error.
- `release_review(code, agent, attempt, reason)`: gives the ticket back; the third failed attempt parks it as
  `needs-human`.

A dead reviewer needs no cleanup: its lease expires (20 min default) and the next `claim_review` takes the ticket.

### B. Automatic locks on some tickets (stages 1-2)

"Automatic" means the lock follows the ticket's life, with no call an agent can forget:

| Lock                     | Taken                            | Extended                            | Dropped                                     |
| ------------------------ | -------------------------------- | ----------------------------------- | ------------------------------------------- |
| Execution lease (exists) | `claim_work_item`                | `renew_lease`, now also `heartbeat` | state leaves Claimed/In progress, or expiry |
| **Review lease** (new)   | `claim_review`                   | `renew_review`                      | verdict, release, or expiry                 |
| **Resource lock** (new)  | with the claim, from `lock_keys` | with the execution lease            | with the execution lease                    |

Which tickets get which lock: every ticket in Review gets the review lease (A). Tickets that write a shared file
(`.github/workflows/ci.yml`, the history writer: PEWORK-309 is parked behind a single shared writer today) carry `lock_keys`, taken all-or-nothing in key order so two claimers cannot deadlock; a failed
lock rolls the claim back. Resource locks make "single shared writer" a database fact instead of a note in a card.

### C. Backpressure and no self-close (stage 3)

- `claim_work_item` refuses with `review_backlog` when the claiming agent has 10 or more tickets in Review, or Review
  holds 60 or more overall. Measured today: 120 overall and 52 for one agent, both far over. Thresholds are constants in the draft; they should become a settings row.
- `Review -> Done` requires `review_verdict = 'approved'` from an agent other than the ticket's owner, except for agents
  in `done_authority` (Dot, per PEDEC-31). Both this and the cap start as notices (`board_settings` flags); the owner flips them after a clean week.

### D. The reviewer script

`scripts/review-queue.mjs plan` already works offline: given the Review rows it prints which tickets each of 1-4
reviewers takes this round (oldest first, round-robin, no own tickets, one reviewer per exclusive lane, expired leases
reclaimed). `runReviewPool` is the worker: up to 4 workers claim one ticket each, review while a heartbeat renews the
lease at a third of its length, and submit; a thrown error, a verdict outside `approved|changes`, or a lost lease
never records a verdict, and a review that hangs is cut off at twice the lease. Against the in-memory board (single-threaded, so
it proves the rules, not database concurrency) it is tested for: no ticket reviewed twice under 3 parallel workers, a dead
reviewer unable to overwrite its successor, a lost lease detected mid-review, idempotent resubmission, parking after the
attempt cap, an exclusive lane draining one ticket at a time, and one worker's failure not hiding the others' results. The SQL
was run in PGlite on a stand-in schema (apply, claim, lane exclusion, expiry to `needs-human`, fencing, replay, dependency
and lock refusal, lock release on leaving Claimed, cap enforcement); concurrency between real sessions is not covered.

What is still missing, on purpose: the Supabase adapter (four RPC calls) and the `review` callback that launches the
read-only Sonnet reviewer. Both wait for stage 1 to exist.

## Rollout, smallest first

This sequence is the proposal's historical rollout plan; it is not an approved rollout or a current assignment.

1. **Now, no schema change**: the drain. Run `review-queue.mjs plan` on an export, and have two or three reviewer
   agents (registered as agents, not under an implementer's id) take the oldest tickets from the list by hand. Landed
   tickets with evidence need a post-landing check, not a re-implementation.
2. **Stage 1** on a Supabase branch (`create_branch`), exercise it with `runReviewPool` against copies of 10 real rows,
   then apply. Register 2 to 3 reviewer agents.
3. **Stage 3 notice**, then **stage 2** locks for the two shared-writer lanes only.
4. Enforce no-self-close and the backlog cap after a clean week.

## Decisions the owner has to make

1. Approve the schema change (stages 1-3). The migration is not mine to apply.
2. Register reviewer agents, and say whether a reviewer may be the same model family as the implementer (today's
   reviews are Sonnet read-only children of the implementer's own session).
3. `changes` returns a ticket to Proposed with its owner cleared: confirm, or keep the owner and use In progress.
4. The thresholds: 10 per owner, 60 overall, 3 attempts, 20 min lease.
5. Whether closing a ticket without a recorded review stays possible for Dot only.

## Risks

- The draft SQL has not been run. Treat it as a design to be executed on a branch, not a patch.
- A review gate adds a hard dependency on reviewer agents being alive: with none registered, nothing reaches Done.
  Hence the notice period and `done_authority`.
- `claim_work_item` is replaced wholesale in the draft; any other writer of that function (another agent's migration)
  must be merged by hand. Same for `work_items_before_update`.
