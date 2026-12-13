# Review controller (PEWORK-355, Phase A, no schema)

One process on one named host turns queued **review packets** into accepted, attributable verdicts using up to 16
concurrent free reviewer slots. It is the operational half of [REVIEW-QUEUE-PROPOSAL.md](REVIEW-QUEUE-PROPOSAL.md); the
database lease design there is Phase B and needs separate owner approval. Nothing here writes a ticket's state.

## Parts

| File                                  | Role                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `scripts/lib/review-packet.mjs`       | packet key, chunking, prompt, mechanical verdict acceptance (verbatim anchors), author exclusion, chunk merge |
| `scripts/lib/review-journal.mjs`      | controller lock (O_EXCL), fsynced NDJSON journal, packet state machine, generation fence, aging, supersede    |
| `scripts/lib/review-controller.mjs`   | slots, per-route circuit breakers, adaptive concurrency, free-route guard, canary, failure and parking rules  |
| `scripts/lib/review-pool-adapter.mjs` | one tool-free call through `free-review-batch`'s `runJob` / `spawnPoolProcess` (reuses the pool's cost guard) |
| `scripts/lib/review-publisher.mjs`    | receipt format, look-first / post / read-back publishing, King SQL rendering, checkpoint metrics              |
| `scripts/lib/review-cli.mjs`          | `enqueue`, `status`, `run --dry-run \| --live`, `publish`, `record-published`                                 |
| `scripts/review-queue.mjs`            | entry point; `plan` is the original read-only planner, unchanged                                              |

## Why these rules

- **Source of truth is the local journal**, not King. King messages are published receipts. `post_message` has no dedupe key,
  so a receipt carries `rvq-key: <packetId>:g<gen>:<VERDICT>` on its first line: look for it, post if absent, read it back,
  then record the PEMSG code. A crash anywhere in that sequence ends in at most one post.
- **Generation fence.** Every dispatch writes `intent` (generation g) before the call. Only generation g's result is accepted;
  an older generation's result is journaled as `stale-result` and changes nothing. A restart abandons in-flight work and
  requeues it as g+1; a crash loop (3 restarts) or two infrastructure failures park the packet with the reason.
- **A free verdict is triage.** PASS needs three checks that each quote the packet verbatim; a PASS that cannot is rejected,
  not downgraded. A truncated packet can only be INCONCLUSIVE. The mandatory Sonnet ratification and a CI receipt for the
  same head still apply, and only the owner (or Dot's PEDEC-31 route) moves the ticket.
- **No paid routes.** The pool refuses anything not exactly zero-cost; the controller additionally refuses an answer whose
  resolved route does not look free and stops that route for the run. A model of the author's family is never the reviewer.
- **Answers are tied to what the reviewer was shown.** Each chunk gets a marker derived from the packet digest, which the
  material cannot contain; only a JSON object that echoes it counts as the answer, so verdict-shaped JSON quoted from the
  diff is ignored, and the frame cannot be closed from inside the diff. Anchors must be distinct, carry real characters,
  and sit inside ONE line of the chunk (cosmetic diff markers and whitespace runs are ignored; diff header lines do not
  count, and each anchor must come from a different line). Only the last 32 KB of an answer is scanned, so a garbled
  answer cannot stall the slots.
- **Authors are required.** A packet without a named author is `needs-provenance`; the model-family map treats aliases and
  siblings of one vendor as one family (`opus`, `sonnet-5-5` and `anthropic/claude-x` are all Anthropic).
- **Failures are classified, not retried blindly.** A rate limit requeues without counting toward parking and opens that
  route's breaker; a timeout, malformed answer or crash counts, twice parks the packet with the reason, and
  `unpark --id` is the explicit way back. Rate-limit text that never goes away still parks after 5 requeues. A hung
  reviewer is abandoned at a deadline longer than the pool's own hard kill (36 minutes), so no child outlives its slot.
- **A per-route breaker** stops all slots from hammering a provider that said 429; the run reports `blockedByBreakers`
  and the queue stays durable. A canary packet with a planted defect disables any route that rubber-stamps it.

## Running

```bash
# 1. add packets (spec: code, attempt, candidate sha, material or materialFile, authors[])
node scripts/review-queue.mjs enqueue --dir ~/.ph-review-queue/ctl --spec packet.json --priority 1
# 2. see the order without calling any model
node scripts/review-queue.mjs run --dir ~/.ph-review-queue/ctl --routes openrouter:nvidia/nemotron-3-ultra-550b-a55b:free --concurrency 4 --dry-run
# 3. run live (one controller per directory; a second start is refused)
node scripts/review-queue.mjs run --dir ~/.ph-review-queue/ctl --routes openrouter:nvidia/nemotron-3-ultra-550b-a55b:free --concurrency 4 --live
# 3b. add --canary canary.json (a packet spec plus "token") to disable any route that cannot find the planted defect
# 4. print the King statements for accepted verdicts, run them, then record the PEMSG code
node scripts/review-queue.mjs publish --dir ~/.ph-review-queue/ctl --agent <uuid> --to <uuid>
node scripts/review-queue.mjs record-published --dir ~/.ph-review-queue/ctl --id <packetId> --gen 1 --pemsg PEMSG-n
node scripts/review-queue.mjs status --dir ~/.ph-review-queue/ctl
node scripts/review-queue.mjs unpark --dir ~/.ph-review-queue/ctl --id <packetId>   # owner decision: retry a parked packet
```

Exit codes: 0 done, 1 error, 2 usage, 3 aborted (a route that does not look free), 4 stopped with packets waiting behind
open breakers. Keep the directory outside the repository and private (0700).

## Known limits

- One host. The journal is a local file; a second machine needs the Phase B database leases. Lock takeover uses a guard
  file, so two starters racing for a dead controller's lock may both be refused once; starting again succeeds.
- Free reviewers see one 9 KB slice at a time, so slice-boundary "truncated" complaints still occur; the prompt tells them to
  ignore them and receipts flag them. A free verdict is triage for the Sonnet gate, never a close.
- The dry run shows order and waves only; author conflicts and breakers are decided when a packet is claimed.
- A receipt is found by its first body line, so anyone able to post to King can suppress a receipt by posting that line;
  King posts are attributable, and the receipt is evidence, not authority.
- The free pool's own cost guard is the authority on zero cost; the controller's `:free` check is a second lock, not a measurement.

## Rollback

Stop starting the controller. The journal and packet files stay as evidence; the manual review workflow is unaffected.
