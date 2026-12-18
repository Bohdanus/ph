# PEWORK-355 review controller: 13 Dec snapshot of Opus advice and open items

Snapshot date: 13 Dec 2026, read from King around 22:30 UTC. This is historical evidence, not live status or an active instruction: recheck current code, board state, and `docs/ORCHESTRATION.md` before relying on any gate, owner request, bug status, or ref listed here. PEDEC-38 later superseded the fixed 4+1 review rule. Written so the advice survives outside chat transcripts. Not a King message: King writes were blocked for this session, so this file is the propagation path.

## Source

An Opus advisor, run read-only on 13 Dec 2026 (about 19:24 UTC), produced a decision memo on parallel review machinery. The full memo sits in the orchestrating chat's transcript. This file keeps the points that still matter and marks what has since changed.

## Design points from the advice

1. **Architecture.** Phase A is one controller on one named host. It keeps a local append-only journal and takes an exclusive lock file. Workers are slots inside the controller, not claiming processes. King-backed state (Phase B) needs owner approval and runs in shadow mode first.
2. **King is not the lock.** `post_message` has no dedupe key, so idempotent receipts must be "look first, then post". `messages` is append-only, which makes it a public journal, not a mutex. Only a ticket's owner can transition it, so no controller or reviewer closes work.
3. **Packets.** A packet key is ticket, attempt, candidate tree SHA, contract revision and purpose. Each run carries a generation fence. Results from older generations are kept as evidence and never accepted. A restart abandons in-flight calls and requeues them. A new candidate SHA voids earlier PASS verdicts.
4. **Verdicts.** Use PASS, CHANGES, BLOCKED and INCONCLUSIVE. Mechanical checks: every anchor must be a verbatim substring of the packet, PASS needs at least three anchored checks and no findings, truncation forces INCONCLUSIVE, and the route cost must be exactly zero on an allowlisted model.
5. **Historical closure recipe (superseded).** This memo proposed a free PASS on the current packet, a paid ratification, a same-head CI receipt, and the owner's transition for every ticket. Current review depth follows PEDEC-38; current publication evidence is governed by the applicable publication gate.
6. **Remove.** Exclusive-lane logic in the review path, the cap of four reviewers (replace with a configured bound of 1 to 16), any state change inside `submitReview`, and further extension of the draft SQL.
7. **Silent-failure controls.** A canary packet with a planted defect in every run. A rejected CHANGES or BLOCKED answer must never turn into PASS on retry. Parked and failed items are reported by reason, never dropped. Track PASS-awaiting-close age.

## What the 13 Dec readback said at the time (King, 22:02 to 22:28 UTC)

- **Owner rule (historical at the time).** Each ticket needed four free reviews plus one independent paid review (PEMSG-1183, 1184). This fixed 4+1 requirement was later superseded by PEDEC-38; see the current risk-based policy in `docs/ORCHESTRATION.md`.
- **Acceptance.** Supervised review drain is authorized, but acceptance stays manual (PEMSG-1234).
- **P0 hold as of this snapshot.** A reviewer reported that fabricated import receipts made eligibility true with no reviews and a NaN attempt bypassed checks (PEMSG-1226, 1227). The recommendation at the time was to keep the acceptance gate off pending independent attestation verification; revalidate current code and owner disposition before treating that hold as active.
- **Reviewer defects reported open at snapshot time** (PEMSG-1228, 1229):
  - Journal: `#append` ignores the `writeSync` result and bumps the sequence first, so a short write leaves a fragment that breaks the next start. **Still present on main at the time of this check.** The fix is to loop on short writes, truncate on failure and roll the sequence back.
  - Journal: operator enqueue and unpark fail while a controller holds the lock, and each controller kill counts toward the restart limit. Lock takeover judges staleness by age only.
  - Packet: anchors need distinct lines, not distinct text, so one repeated anchor can satisfy the three-check rule.
  - Packet: a CHANGES or BLOCKED answer rejected as malformed can be retried into PASS.
- **Owner requests recorded as open at snapshot time** (PEMSG-1203, 1215, 1216, 1217): show a real four-free plus one-paid panel on one ticket, nominate the controller host, and provide canonical and mirror refs for the landed commit. Recheck before treating these requests as current.
- **Publication.** The landed commit `f793b6a3d` is an ancestor of `origin/main` and of the mirror in local refs. King records that the planner could not verify this independently.

## Owner decisions requested at snapshot time

Phase B (King-backed board), any concurrency or lease cap, changes-to-Proposed clearing, and running the controller from the Dot cycle.
