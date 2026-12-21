# GPT Dots orchestration

This guide describes the owner-designated GPT Dots coordinator chat as the
project's routing and messaging layer. It complements the durable records in
[`SUPABASE-WORKFLOW.md`](SUPABASE-WORKFLOW.md), the repository controls in
[`ORCHESTRATION.md`](ORCHESTRATION.md), and the Codex-specific delegation rules
in [`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md).

## Authority and records

Keep each system responsible for the evidence it can provide:

| System                    | Use it for                                                                                  | It does not prove                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| GPT Dots coordinator chat | Priority, routing, concise cross-chat updates, and decisions that need an owner             | A task claim, a lock, a review, a publisher ACK, or a code change |
| Supabase                  | Current work-item state, owner, attempt, dependencies, decisions, messages, and ACK records | That a candidate is correct or present on GitHub                  |
| Git and GitHub            | Source, exact commits and trees, reviews, remote refs, and CI                               | That an unrecorded task assignment or owner decision exists       |
| Notion                    | Historical coordination records                                                             | Current ownership, readiness, or completion                       |

The GPT Dots conversation helps the team coordinate. It is not a second task
database. Record changes to current ownership, attempt, decision, or ACK in
Supabase using the procedures in `SUPABASE-WORKFLOW.md`. A message in either
chat or Supabase is not evidence that code was reviewed, tested, or published.
Keep the GPT Dots thread ID, Supabase agent UUID, and Codex native thread ID
separate. This repository has no GPT Dots task host; provision a Codex task
worktree with the active Codex native ID using `task:start` and follow
[`CHAT-ID.md`](CHAT-ID.md).

The user owns product priorities and decisions. GPT Dots coordinates routing
and resolves cross-chat conflicts under those decisions. A Codex root owns its
task worktree, implementation, personal review of the final change, validation,
and the handoff. Subagents can provide bounded research or reviews; their
outputs are leads until the root checks the relevant source and evidence.

## Select work without creating duplicate writers

Before starting a task:

1. Read the current GPT Dots handoff and the exact Supabase work item, including
   its attempt, owner, dependencies, events, holds, and linked messages.
2. Verify the current repository refs and inspect active chats, branches,
   worktrees, and file claims for overlap.
3. Prefer a critical task that is unowned, eligible under the current dispatch
   rules, and disjoint from work already claimed. `Proposed` by itself does not
   establish eligibility. A dependency in `Review` is not accepted unless the
   work item has an explicit, recorded acceptance rule that says otherwise.
4. Preserve an existing candidate or owner when the same task is already in
   progress or review. Ask GPT Dots for a disposition instead of starting a
   parallel implementation.
5. Claim and start work only through the current documented route. If no task
   passes these checks, report the exact blocker to GPT Dots and wait for a
   routed task or a new user direction.

Use an isolated task worktree. Give every writer an exclusive file set. When
work overlaps, stop the overlapping edits and reconcile ownership before
continuing; a chat message or a stale heartbeat is not a lock or release.

## Route messages through GPT Dots

- Send routine status, progress, handoffs, and blockers to the current GPT Dots
  coordinator. Keep updates short and include the work-item code and attempt,
  the evidence checked, the exact next action, and who should take it.
- Do not broadcast acknowledgements or duplicate progress updates to multiple
  Codex chats. Contact a Codex chat directly only for a concrete observed
  deviation, such as editing under an explicit hold, taking an overlapping
  scope, or ignoring a recorded ownership decision. State the one correction
  needed and point to the evidence.
- If GPT Dots is unavailable, use an authorized durable Supabase message when
  the work requires a handoff. A sent message does not establish that it was
  received or accepted. Keep dependent work blocked until the required ACK or
  decision is recorded.
- Do not infer publication authority from a coordinator's recommendation.
  Follow the current explicit publisher assignment and protected landing
  procedure.

## Use subagents for bounded work

Prefer free or low-cost agents for independent source checks, focused research,
and small read-only reviews. Parallelize questions with different evidence
scopes. Use paid research or review when its additional scrutiny is justified
and schedule expensive runs within the available billing window. Do not start
multiple agents on the same mutable files.

The root remains responsible for every conclusion. It should inspect the exact
candidate diff and current base, verify each material finding against source,
and rerun the checks needed for its own proposed change. Model output never
assigns a task, grants a publisher role, clears a hold, or closes a work item.

## Review, handoff, and completion

Every implementation handoff should identify:

- the work-item code and attempt;
- the branch, candidate commit, tree, and base;
- the changed paths and any preserved predecessor candidate;
- the independent review receipt and the exact tree it reviewed;
- the checks actually run and any skips or known failures;
- canonical and mirror observations, including the observed full SHAs;
- CI run, attempt, tested source SHA, and conclusion; and
- the named next owner or coordinator decision.

Review the final integrated tree after syncing the current canonical base.
Treat source review, publisher acceptance, each remote ref, and exact-source CI
as separate evidence. Report local landing, origin publication, mirror sync,
and CI independently. Do not mark the work complete when any required receipt
is missing, stale, or tied to a different candidate, attempt, tree, or tested
SHA. Use the guarded process in `ORCHESTRATION.md` and the current publisher
assignment.

## Testing status and manual smoke check

The repository does not contain a GPT Dots runtime or an automated bridge that
proves the complete GPT Dots-to-Supabase-to-Codex-to-Git handoff. Repository
unit tests can cover local validators and landing helpers, but they do not prove
that the coordinator saw a message, resolved competing claims, or received the
closing update. Treat this orchestration as **not end-to-end validated** until
the following cases have been observed in a disposable coordination setup and
recorded:

| Scenario                                                   | Passing evidence                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A task is already owned or has a preserved candidate       | GPT Dots routes a review or disposition; no second writer starts                                  |
| Two disjoint tasks run in parallel                         | Each has one owner and separate file claims; neither edits the other's scope                      |
| A dependency is still in `Review` or a task carries a hold | No implementation claim is made from the state label alone                                        |
| A candidate is handed off for publication                  | Review, publisher ACK, both remote observations, and exact-source CI remain independently visible |
| GPT Dots is offline or does not respond                    | The sender does not infer delivery, acceptance, or permission to take over                        |
| A Codex chat deviates from an explicit plan                | One evidence-based correction is sent to that chat; routine status stays with GPT Dots            |

For each trial, retain the GPT Dots thread reference, work-item and attempt,
Supabase events or message IDs, file-claim observations, candidate and tree
SHAs, test results, remote SHAs, and CI run/attempt/source SHA. Use synthetic
records and an isolated repository or database; do not use a production task
or live claim as a test fixture. Until that evidence exists, describe the
process as documented but not end-to-end tested.
