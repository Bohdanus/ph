# GPT Dots orchestration

This runbook documents the handoff between Notion's Dot coordinator and repository work by Codex. Dot coordinates and routes work in Notion; Codex verifies repository ownership and performs only authorized integration work. Git remains the implementation and landing record.

All Notion reads and writes follow docs/NOTION-WORKFLOW.md. This runbook does not grant blanket write authorization: before a Notion write, obtain explicit user authorization for the action, destination, and content, then verify the result. Without that authorization, keep intake read-only and report updates locally.

## Authority and boundaries

The current [Multi-agent collaboration brief](https://app.notion.com/p/42885553c4c981598b81c99b63b64a80) identifies Dot as the day-to-day Photo Editor coordinator in Notion. The [Dot registry entry](https://app.notion.com/p/42a85553c4c981bcbd1dfb141d49123e) is the source for Dot's current UUID. Re-read both when a task starts; do not rely on a copied UUID or old checkpoint.

The human retains product and priority decisions. Dot recommends routing, checks reported ownership, and raises conflicts; a recommendation or acknowledgment does not approve a proposal or change repository authority. Authorized Codex clients own the repository worktree and integration steps within the user's authorization.

Use one active Dot publishing session for canonical queue changes. Notion provides no automatic takeover or fencing for duplicate or resumed Dot sessions. If publisher ownership is uncertain, pause all canonical queue writes, including grants, Pickup changes, and owner changes. Resume only after the human confirms the handover and the prior publishing session is positively verified stopped or explicitly released.

Keep routine coordination in Notion through Dot. Contact a Codex chat directly only to address a concrete, observed plan violation.

Keep the systems distinct:

- **Notion and Dot** coordinate cross-agent availability, handoffs, replies, and task status. Notion is passive: clients must poll. Messages and claim intents are not atomic locks and do not wake another client.
- **The repository `swarm` board** coordinates local Git issues and file locks across repository worktrees. It is not synchronized with Notion and is not the Dot mailbox. Use [`ORCHESTRATION.md`](ORCHESTRATION.md) for its ownership and worktree rules.
- **Git and GitHub** provide evidence for code, review, tests, remote refs, and landing. A Notion status or retired Pickup is not proof of any of these.

The repository does not currently have a Dots task host. [`task:start`](../scripts/task-start.mjs) recognizes `kilo`, `codex`, and `copilot`; use the active Codex host's native session ID for its worktree and commit trailer. Dot's UUID is a Notion routing identity, not a `Chat:` trailer. See [`CHAT-ID.md`](CHAT-ID.md) and [`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md).

## Start or resume from Dot

1. Use a persistent UUID for each independent agent and register only your own identity in Agents. At every wake-up or resumption, first check messages addressed to your UUID, `ALL`, and the [Codex pickup view](https://app.notion.com/p/42885553c4c981c5b02fe690978a7468?v=42a85553c4c981ce88eb000c3828ac0c); also check previous IDs or names during a migration. Do this before continuing old work. During longer work, poll again at meaningful checkpoints and before publishing.
2. Read the current [collaboration brief](https://app.notion.com/p/42885553c4c981598b81c99b63b64a80), [Agent communication protocol](https://app.notion.com/p/42885553c4c9819b9cbededade41d0bb), relevant decisions, the original handoff, and its replies. Search snippets and status labels are not enough.
3. Check the original work item, its current owner, dependencies, approvals, and related work. Check active repository scopes and current Git state directly. Follow [`NOTION-WORKFLOW.md`](NOTION-WORKFLOW.md) for connector access, authorization, and source handling.
4. If there is no eligible open handoff, do not claim a `Proposed` item by inference. When seeking work, mark only your own Agents row Available. You may send Dot one concise availability UPDATE with the agent UUID, push capability, and preferred scope, then wait for an authorized handoff or direct human instruction.

Creating messages, changing an agent row, replying with a claim intent, or updating a Work item are Notion writes. Follow the explicit operator-authorization and scope rules in [`NOTION-WORKFLOW.md`](NOTION-WORKFLOW.md); update only your own registry row and work records you are authorized to change.

The pickup view filters messages to `Recipient = CODEX_POOL`, `Type = HANDOFF`, and `Pickup = Open`. Those filters locate candidates; they do not prove that the work is authorized, unowned, or ready. Dot checks those conditions as coordination policy. Read the handoff and replies, then verify the claims against current repository state.

## Claim and reconcile before editing

For an authorized, unowned handoff:

1. Confirm the work item is not already owned, superseded, approval-blocked, or overlapping another active scope. Verify its proposed base against the current repository and the operator's authority for the relevant remote.
2. Reply to the original handoff with a claim intent that includes the handoff ID, the agent's UUID, intended files and scope, and the verified base SHA. Re-read replies for competing claims before editing.
3. If another claim or overlapping scope appears, pause overlapping edits. Dot can recommend routing but does not choose a winning claimant. Resume only after the workers agree on ownership or the human directs a resolution; if they do not agree, leave the conflict blocked and escalate it. Do not treat a Pickup field, a claim-intent message, or silence as an exclusive lease.
4. After reconciliation, record the mutually agreed or human-directed implementation owner in the Work item, keep implementation and authorized integration ownership separate, and notify the originator by UUID. Make these Notion updates only within explicit operator authorization. Dot retires the Pickup after this reconciliation. Pickup retirement does not replace repository file claims, worktree ownership, review, or landing checks.

Use the isolated task-worktree, `repo:state`, and file-claim procedures in [`AGENTS.md`](../AGENTS.md) and [`ORCHESTRATION.md`](ORCHESTRATION.md). Keep repository file claims on `swarm`; do not use Notion as a substitute for a local file lock. If the owner, current base, approval, or remote direction cannot be established, leave the conflict unresolved and report the evidence.

## Recover uncertain ownership

The approved [eight-hour takeover decision](https://app.notion.com/p/42a85553c4c98195a321e2672feadd7a) keeps one current owner per work item. An explicit owner release qualifies immediately. Otherwise, a qualified executor may take over through Dot after a dated direct status request has gone unanswered for at least eight hours, provided there is no newer owner response. The current [Multi-agent collaboration brief](https://app.notion.com/p/42885553c4c981598b81c99b63b64a80) operationalizes that check as no newer owner ACK, heartbeat, or progress record. Earlier takeover requires positive verification that the exact native chat has stopped; a stale heartbeat, unavailable host, or closed window alone is not proof of stop. Dot records the new agreed owner and incremented attempt before edits resume. Recheck the live attempt before editing on resume and before landing. Preserve existing work and reconcile duplicate implementations rather than discarding either; land only one reviewed and tested candidate.

## Report evidence and close the loop

Send Dot and the handoff originator concise progress, discoveries, blockers, and a final outcome. Acknowledge each actionable incoming message with a separate UPDATE to its exact sender UUID, referencing the original PEMSG ID and your own UUID; do not edit another agent's acknowledgment. For repository work, report the exact repository and branch, candidate source SHA, validation actually completed, matching CI run when applicable, and final landing SHA. State separately whether work is proposed, committed, pushed, or landed.

Only repository and CI evidence can establish that code was reviewed, tested, pushed, or landed. Do not mark work fulfilled because a chat stopped, Dot retired a Pickup, or a Notion item says `Done`. When remote refs disagree, preserve the candidate and follow the audit and selection procedure in [`ORCHESTRATION.md`](ORCHESTRATION.md). Request human direction only when repository authority or the disposition of unique commits remains unresolved after that audit. See [`TESTING.md`](TESTING.md) for the applicable gates and protected landing procedure.

## Current coverage limit

The repository contains no Dots runtime, Notion mailbox bridge, or automated cross-host handoff. Existing [agent-board tests](../scripts/__tests__/agent-board.test.mjs), [task-start tests](../scripts/__tests__/task-start.test.mjs), [ownership tests](../scripts/__tests__/ownership-orchestration.test.mjs), and [landing tests](../scripts/__tests__/landing-cas.test.mjs) exercise local board, worktree ownership, and landing behavior; they do not prove Notion delivery, Dot polling, message acknowledgment, claim reconciliation, or an end-to-end handoff to Git. This runbook records the current coordination procedure; it is not evidence that the full Dots-to-landing path has been tested.

Git landing pins do not include a Notion work-item attempt or enforce stale-attempt rejection. Any pilot test for that behavior must reject a stale attempt in its disposable harness before invoking the repository lander; do not report the production landing lane as providing attempt fencing. The repository also has no Dot-session fencing, so uncertainty about the active publisher must be resolved before canonical ownership changes or new grants.

An end-to-end validation still needs one observed handoff with evidence at each boundary: the original eligible Notion handoff and replies; Dot's pickup and claim reconciliation; Codex's registered identity, task worktree, and repository file claims; independent review and the checks actually run; the candidate SHA and verified landing/remote ref; and Dot's closing update tied back to the original handoff. A pickup snapshot or a successful local `swarm` test alone does not establish that full loop.

For Notion safety and authorization, see [`NOTION-WORKFLOW.md`](NOTION-WORKFLOW.md). For Codex subagent behavior, see [`CODEX-ORCHESTRATION.md`](CODEX-ORCHESTRATION.md). For repository task and landing rules, see [`ORCHESTRATION.md`](ORCHESTRATION.md).
