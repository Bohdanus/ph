# Project machinery risks

Source review dated 15 December 2026, against local main `e02e8de91c5e1739760fc2f4a992b71d538529ba`.
This register covers agent coordination, landing, publication and test execution. Priority reflects potential impact and
exposure. P1 needs an owner and a mitigation plan. P2 needs tracking and a response procedure. No incident is claimed
from a source-level possibility alone. Recheck live state before acting on any recovery advice.

## P1 — Ownership can change before a landing

The default landing mode is legacy. The ticketed CAS path can use the attempt fence through an approved runtime adapter.
The default path remains unfenced until the runtime requires tickets and supplies that adapter. A released or reassigned
attempt can therefore retain a reviewed candidate and land it after ownership changes. The PEWORK-340 incident is
recorded in [the landing design](ORCHESTRATION-DETAIL.md#attempt-fence-at-the-compare-and-set-pework-389-built-and-tested-not-yet-wired).
The [fence](../scripts/lib/landing/attempt-fence.mjs) also documents a residual race between a King read and Git's ref
update, even when wired.

- Before landing, verify the live owner, attempt, claim event, reviewed candidate and held ancestry. Stop and hand off
  if any are unknown or changed.
- Have the landing and coordination owners decide how to carry those pins into the active path and surface a failed
  post-landing confirmation. A genuinely atomic guarantee requires coordination at the ref-write authority.
- Do not automatically revert a raced landing. Preserve the commit and event evidence and escalate to the publisher.

## P1 — Dispatch validation and claim are separate operations

The live `claim_work_item` function updates a Proposed row and increments its attempt. The repository includes an
[unapplied admission migration](DISPATCH-ADMISSION-ROLLOUT.md) that checks eligibility under a database lock. Its body does not check the
dispatch validator's dependency and evidence rules. The live update trigger checks legal state transitions and records
events. The [validator](KING-DISPATCH-VALIDATOR.md) reads a snapshot and cannot reserve it. A caller that skips the
validator, or a dependency that changes after validation, can claim work that is not eligible. The fenced transition
checks owner and attempt for later transitions, but does not close this dispatch gap.

- Recheck eligibility immediately after claiming and before implementation or landing. If it changed, preserve the
  evidence and ask the coordination owner to reconcile the claim.
- Have the database and dispatch owners design an atomic eligibility check or versioned reservation covering the
  dependency snapshot. Verify the allowed callers and all transition paths before changing grants or functions.

## P1 — Publication can split across remotes

[`publish-main.mjs`](../scripts/publish-main.mjs) pushes origin and mirror separately. A failure or another writer
between the pushes can leave origin ahead, or leave the result of a push unknown. The publisher has readback and
`MIRROR-PENDING` handling. Its lease is local to one Git common directory, and the raw push hook does not enforce the
publisher's lease or CI decision. See [the publication guard](PUBLICATION-GUARD.md).

- Read the actual push endpoints and both live refs. Review any divergent history. The authorized publisher can retry
  the same accepted SHA through the publisher, which checks current tips before pushing.
- Never force-push to repair a split. For multi-clone use, evaluate a shared publication lease and an enforceable
  handoff to the push hook. Retain one publication owner until that is in place.

## P1 — A blocked designated checkout can stop every landing

The landing wrapper requires a clean designated checkout and checks Git operation markers. A failed legacy merge can
leave a writable checkout for owner-tracked recovery. A marker alone does not establish a live operation, and a clean
status alone does not establish that no process owns the checkout. The wrapper deliberately leaves unresolved state
available for recovery. See [the landing protocol](ORCHESTRATION.md) and [the worktree guidance](AGENT-GOTCHAS.md).

- The wrapper now records local, deduplicated escalation evidence. Escalate a blocked main with its exact path, HEAD, status, operation markers and owner evidence. Use the documented
  status and recovery path; preserve foreign or unproven operations and dirty work.
- Track time blocked and the responsible owner. Exercise recovery on disposable repositories and investigate repeated
  blockers before changing automatic cleanup. Do not remove markers or reset a shared checkout by guesswork.

## P1 — Test supervision has a limited containment boundary

The [supervisor](../scripts/lib/supervised-test.mjs) sends signals to the process group it creates and reports whether
that group drained. A descendant can leave the group, and an uncatchable supervisor kill can prevent cleanup.
There is no memory quota. The [mutation fixture](../scripts/lib/mutation-fixture.mjs) verifies an independent clone
before each command; a process with the user's permissions can still reach other paths. Commands run outside this
opt-in launcher receive none of its supervision. See [the documented limits](REVIEW-CONTROLLER.md).

- Use the supervised fixture for mutating checks, inspect timeout and drain results, and investigate surviving processes
  by PID, parent, start time and command before terminating them.
- **Housekeeping check (PEWORK-1438).** One agent per host runs `node scripts/process-housekeeping.mjs` at a task
  boundary, after a timeout, or about hourly in a long session. It is read-only and never signals. It lists Node
  processes that stayed busy across several samples, with pid and start token, parent, group, age, sampled CPU,
  redacted command, working directory and live descendants. Parent pid 1, high CPU, age, the name `node`, a missing
  heartbeat or an expired claim never prove a process is abandoned, and a zombie uses no CPU. A process is marked
  `abandoned-owned` only when an exact receipt (`--receipt`, a JSON array of `{ pid, startToken, ticket, attempt,
launcher }`) names the pid **and** the start token it had, the working directory is in this repository, the parent is
  gone and nothing live runs under it. Everything else is `preserve-report` under the abandoned-process check.
  Browsers, editors, dev servers and other agents are excluded.
- **Abandoned-process revalidation.** Save the `--json` output, then run `--revalidate <file> --pid <pid>` immediately
  before acting on an `abandoned-owned` result. It refuses if the pid, start token, command, parent or group changed, if
  the process is gone, or if abandoned ownership is no longer proven. A person acting on that result may send TERM to
  the verified pid. The helper is diagnosis-only on native Windows. WSL uses the command inside the distribution.
- **Sustained Photo Editor Node.js CPU use (PEWORK-1491).** A paid agent must promptly terminate a positively identified
  Photo Editor Node.js process when it has been running for **more than 90 minutes** and is **sustaining more than 50%
  CPU**. This applies even when the originating agent is alive. Notify the owner when practical and proceed without
  waiting for acknowledgment. Confirm the project and process role from the command, working directory or task receipt,
  and use repeated short observations and CPU-time progression to distinguish sustained use from a single spike. The
  read-only helper's verdict classifies abandoned processes. A live owner can yield `preserve-report` and still meet
  this separate owner-authorized CPU rule. Free agents may gather and report evidence only.
- **Single-process termination.** Identify the pid and start identity, assess the impact on the current invocation, and
  revalidate the same identity and project attribution immediately before signaling. On POSIX, send TERM to that
  specific pid, wait a bounded time and revalidate again before any escalation. On native Windows, use a supported
  identity-safe single-process method or report that termination could not be verified and performed safely. Preserve
  and report ambiguous or unrelated processes. Avoid name-based or group termination and leave locks alone. Confirm
  termination and record the before and after, reason and signal, plus the sanitized initiating command or ticket
  when known. The one-hour task ownership takeover rule continues to apply separately.
- Evaluate OS-level containment and resource budgets for untrusted or expensive commands. On Windows the supervisor
  requires WSL. Never treat a successful receipt as proof that an escaped process was contained.

## P2 — Review receipts can overstate independence

The [review controller](REVIEW-CONTROLLER.md) checks candidate pins and receipts, but the paid reviewer's identity is
reported by the submitter. Multiple free slots may use one model, and the paid reviewer can see free findings in
`ticket-status`. A tool-free reviewer has only the packet.

- Give the paid reviewer the brief first, record its initial verdict independently, and inspect model diversity and
  candidate identity before closing. Recheck concrete findings in the repository. Treat missing context as unresolved.
- Consider stronger identity attestation and separate access to initial findings if the process requires enforcement.

## P2 — CI registration or protection can defer publication

The publication guard makes one bounded CI decision before the first push. Missing registration, unavailable CI or
unsupported protection can defer the operation. A missing workflow run after a mirror update can keep the guard
blocked. Windows cannot acquire the protected publication slot. See [the guard's limits](PUBLICATION-GUARD.md).

- Inspect live workflow registration, SHA, and the guard's outcome. Use the supported host and the documented
  publisher path. Escalate persistent missing registration to the publication owner.
- Keep the bounded wait and distinguish an expected deferral from a failed check. Avoid repeated pushes or full-suite
  reruns while the underlying condition is unchanged.
