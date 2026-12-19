# Review controller (legacy optional tooling; PEWORK-355 prototype)

This document describes optional, local review-packet tooling and a historical ticket-eligibility evaluator. It is not the
current review policy, a required queue, or a CI, hook, publisher, or protected-landing gate. Current review policy is in
[`ORCHESTRATION.md`](ORCHESTRATION.md): ordinary A/B work defaults to one bounded local read-only review with depth matched to
risk; C-risk work requires a trusted independent non-author review and the affected integration evidence.

When explicitly run, one process on one named host turns queued **review packets** into accepted, attributable verdicts
using up to 16 concurrent free reviewer slots. It is optional tooling related to
[`REVIEW-QUEUE-PROPOSAL.md`](REVIEW-QUEUE-PROPOSAL.md); the database lease design there is a proposal and needs separate
owner approval. The ticket CLI can evaluate its historical 4-free-plus-1-paid rule, but the controller and publisher do
not apply that cross-packet eligibility check. Nothing here writes a ticket's state.

## Parts

| File                                  | Role                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `scripts/lib/review-packet.mjs`       | packet key, chunking, prompt, mechanical verdict acceptance (verbatim anchors), author exclusion, chunk merge                  |
| `scripts/lib/review-journal.mjs`      | controller lock (O_EXCL), fsynced NDJSON journal, packet state machine, generation fence, aging, supersede                     |
| `scripts/lib/review-controller.mjs`   | slots, per-route circuit breakers, adaptive concurrency, free-route guard, canary, failure and parking rules                   |
| `scripts/lib/review-pool-adapter.mjs` | one tool-free call through `free-review-batch`'s `runJob` / `spawnPoolProcess` (reuses the pool's cost guard)                  |
| `scripts/lib/review-publisher.mjs`    | receipt format, look-first / post / read-back publishing, King SQL rendering, checkpoint metrics                               |
| `scripts/lib/review-cli.mjs`          | `enqueue`, `enqueue-ticket`, `status`, `ticket-status`, `run`, `publish`, `record-published`, `paid-brief`, `submit`, `ingest` |
| `scripts/lib/review-ticket.mjs`       | optional CLI evaluator: historical 4-free + 1-paid rule, blockers per slot, interval overlaps                                  |
| `scripts/lib/review-inbox.mjs`        | how a paid verdict, an adjudication or an imported earlier review reaches the journal (single writer)                          |
| `scripts/lib/review-store.mjs`        | packet files, re-checked against key and digest on every read                                                                  |
| `scripts/lib/mutation-fixture.mjs`    | the disposable independent clone a mutating review step runs in, verified before every start (below)                           |
| `scripts/review-queue.mjs`            | entry point; `plan` is the original read-only planner, unchanged                                                               |

## Why these rules

- **Source of truth is the local journal**, not King. King messages are published receipts. A receipt is about one packet
  generation, so it is posted with `post_message_once` on the key `rvq1:<packetId>:g<gen>` (independent of the verdict): two
  callers, a retry or a crash between the post and the journal write converge on one row. Whatever row King returns (an
  existing one, the atomic post's, the read-back) is accepted only if the WHOLE message matches: sender, recipient, kind,
  subject, work item and the full body (candidate, digest, generation, verdict). Receipts posted before the key existed are
  found by their first line `rvq-key: <packetId>:g<gen>:<VERDICT>` and reused only on the same full match. No row posts; one
  matching row is reused; a differing row or several rows are a diagnostic with no guessed winner. The PEMSG code is recorded
  in the journal only after that verification. `publish` prints the statements (`find`, `post`, `rule`); each returns an
  `exact` flag computed on the server, and `record-published` is run only as `rule` says.
- **Generation fence.** Every dispatch writes `intent` (generation g) before the call. Only generation g's result is accepted;
  an older generation's result is journaled as `stale-result` and changes nothing. A restart abandons in-flight work and
  requeues it as g+1; a crash loop (3 restarts) or two infrastructure failures park the packet with the reason.
- **A packet verdict is scoped evidence.** PASS needs three checks that each quote the packet verbatim; a PASS that cannot
  is rejected, not downgraded. A truncated packet can only be INCONCLUSIVE. This tool reports and publishes evidence for
  one packet generation; it does not determine the current risk-based review depth or integration requirements. Only the
  owner (or Dot's PEDEC-31 route) moves the ticket.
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

## Legacy optional ticket evaluator: four free reviewers and one paid reviewer

The 13 Dec 2026 design required every ticket under review to get its own **four independent free reviews (F1 to F4) and
one independent paid review (P1)**, all of the same pinned candidate. `enqueue-ticket` can still create that legacy F1–F4/P1
packet set; only the explicit `ticket-status` command evaluates the fixed 4+1 eligibility rule. Neither command expresses
current policy. The rule is not consulted by the packet controller, receipt publisher, CI, hooks, or protected landing.
The following details describe that optional legacy CLI behavior, not requirements for current work.

`enqueue-ticket --spec ticket.json` queues the five slot packets of one ticket review. They share the ticket key
(`code|attempt|candidate|rvq-1|code-review`) and differ only by the `|slot=Fn` suffix, so each slot has its own id,
generation, lease, journal entries, receipt (`rvq-key`) and idempotency; the five slots of one ticket never supersede each
other, and a new candidate or attempt supersedes all five.

- **Free slots** run in the controller like any packet, at the same time (`concurrency >= 4`), and several tickets run side by
  side. Each slot is a separate model call with its own session id (`<agent>/e<epoch>/<packet>/g<gen>`). Slots of one ticket
  are given different models while another usable model exists; a shared model is used only when nothing else is left. Each
  slot gets the same material and the ticket's acceptance text, plus a different emphasis (F1 correctness, F2 regressions
  and edge cases, F3 architecture and integration, F4 tests), and each still gives an overall verdict. A free slot that
  answers BLOCKED or INCONCLUSIVE is not an acceptance: it is voided and run again (a new generation, at most twice by
  itself); after that `retry --id <slot id>` voids it again. A PASS or CHANGES is never voided, only replaced by a new
  candidate or changed material.
- **The paid slot is never claimed by the free controller.** `paid-brief --id <P1 id>` prints the brief; a separate reviewer
  session can write its answer with `submit --kind paid-verdict`, and the controller ingests it. The optional legacy protocol
  expects a paid, independent session, but the code checks non-free cost-class/provenance and contributor separation; it does
  not require Sonnet identity or establish that a current review-policy requirement has been met. The answer must echo the
  paid tag and the candidate, and every PASS check
  must quote the packet verbatim, exactly as for a free reviewer; session, model, provider and start and end times are
  recorded; the interval must be in the past and under a day. A model that looks free cannot fill the paid slot, and a paid
  answer that is not PASS or CHANGES is refused without using up the slot. Initial verdicts are independent: no reviewer is
  shown another's verdict before its own.
- **Adjudication.** After its own verdict the same paid session may rule on each material free finding
  (`adjudication-brief --id <P1 id>` prints the brief, with its own tag): `false-positive`, `confirmed` or `unverifiable`.
  A finding is material unless the reviewer itself rated it `low`; an unknown or missing severity is material. Only a
  `false-positive` ruling resolves a finding, `confirmed` is final for the candidate, and a ruling counts only for the exact
  verdict generation and the exact finding text it was given on. Changed material, authors or contributors void the slots'
  verdicts, rulings and provenance.
- **Import (reuse).** `submit --kind import` records an earlier independent review of the exact same candidate into an empty
  slot. The submitter brings the King receipt (`PEMSG-n`) and its body: the sha256 of the body must be the stated digest,
  the body must name the ticket and the candidate, and one receipt fills one slot only. The recorded checks must quote this
  packet verbatim (the same rules as a live answer), the cost class must match the slot (a free import needs a free-looking
  route, a paid one must not look free), and the packet must not be truncated. An earlier review that did not record its
  quotes cannot be imported and is run again. Imports are marked as imported in the receipt and listed by `ticket-status`
  so whoever closes the ticket can re-check them; they go through the same gate as a live review. Nothing is carried over
  to a different candidate.
- **`ticket-status`** applies the optional legacy CLI rule. A ticket is `eligible` only when there are four qualifying free verdicts, one
  qualifying paid verdict, and no blocker. A free verdict qualifies only if it is PASS or CHANGES, covers the whole packet,
  is bound to the packet digest, came from a resolved route that looks free with cost class `free`, is not of the author
  family, and (for PASS) has three anchored checks; neither kind may carry findings on a PASS or lack one on CHANGES. Every
  counted verdict, free or paid or imported, must come from a session that is not a recorded contributor (`contributors`
  in the spec, compared after trimming, lowercasing and removing a `chat:` or `session:` prefix; an empty list blocks, since
  independence could not be checked). The paid one qualifies only with paid cost-class provenance, the pinned candidate and
  a non-truncated packet. `--expect PEWORK-n=<candidate>[@attempt]` says what the board holds as current: without it a
  ticket is blocked as `candidate-unchecked`. Only the `code-review` gate is shown unless `--purpose` says otherwise.
  Blockers are named: `candidate-unchecked`, `free-slots`, `paid-slot`, `same-session`, `stale-candidate`,
  `stale-attempt`, `unresolved-dissent`, `confirmed-defect`, `paid-changes`. 3 free + 1 paid, 4 free + 0 paid, one session in two slots, an implementer reviewing its
  own work, an unpriced model in a free slot, a stale candidate and unresolved dissent are all blocked, and the reviews of
  ticket A never count for ticket B. **Eligible means the review requirement is met. It is not Done**: publication, CI,
  browser/GPU evidence and the owner's lawful transition (PEDEC-31) are separate, and nothing here moves a ticket.
- **Capacity.** Free slots are bounded by `--concurrency` and the 16-slot cap; the paid lane is bounded by how many independent
  paid sessions can run, which is the bottleneck to measure. No paid fallback exists: a free slot that cannot run stays queued
  or parked with its reason, and a missing paid slot is reported as the named `paid-slot` blocker.

## Running

The commands below are optional tooling examples. In particular, `enqueue-ticket` creates the historical five-slot packet set;
`ticket-status` runs its 4-free-plus-1-paid eligibility evaluator. Do not use that result as the current review-policy or
landing decision.

```bash
# 1. add packets (spec: code, attempt, candidate sha, material or materialFile, authors[])
node scripts/review-queue.mjs enqueue --dir ~/.ph-review-queue/ctl --spec packet.json --priority 1
# 2. see the order without calling any model
node scripts/review-queue.mjs run --dir ~/.ph-review-queue/ctl --routes kilo:upstage/solar-mini-4-5-free --concurrency 4 --dry-run
# 3. run live (one controller per directory; a second start is refused)
node scripts/review-queue.mjs run --dir ~/.ph-review-queue/ctl --routes kilo:upstage/solar-mini-4-5-free --concurrency 4 --live
# 3b. add --canary canary.json (a packet spec plus "token") to disable any route that cannot find the planted defect
# 3c. optional legacy ticket evaluation: five slots (F1-F4 free, P1 paid); spec adds acceptance and contributors[] (required)
node scripts/review-queue.mjs collect --code PEWORK-274 --out ticket.json --acceptance-file acceptance.txt   # spec from git
node scripts/review-queue.mjs enqueue-ticket --dir ~/.ph-review-queue/ctl --spec ticket.json
node scripts/review-queue.mjs ticket-status --dir ~/.ph-review-queue/ctl --expect PEWORK-274=<candidate sha>@1
node scripts/review-queue.mjs retry --dir ~/.ph-review-queue/ctl --id <free slot id>   # void a BLOCKED/INCONCLUSIVE slot
node scripts/review-queue.mjs adjudication-brief --dir ~/.ph-review-queue/ctl --id <P1 packet id>
node scripts/review-queue.mjs paid-brief --dir ~/.ph-review-queue/ctl --id <P1 packet id>
node scripts/review-queue.mjs submit --dir ~/.ph-review-queue/ctl --kind paid-verdict --file paid-answer.json
# 4. print the King statements for accepted verdicts, run them, then record the PEMSG code
node scripts/review-queue.mjs publish --dir ~/.ph-review-queue/ctl --agent <uuid> --to <uuid>
node scripts/review-queue.mjs record-published --dir ~/.ph-review-queue/ctl --id <packetId> --gen 1 --pemsg PEMSG-n
node scripts/review-queue.mjs status --dir ~/.ph-review-queue/ctl
node scripts/review-queue.mjs unpark --dir ~/.ph-review-queue/ctl --id <packetId>   # owner decision: retry a parked packet
```

Exit codes: 0 done, 1 error, 2 usage, 3 aborted (a route that does not look free), 4 stopped with packets waiting behind
open breakers. Keep the directory outside the repository and private (0700).

`collect` builds the spec from git: the candidate is the newest commit on the ref whose subject (or `Ticket:` trailer) names
the ticket, the material is the net diff of the files those commits touched (read with literal pathspecs and NUL-separated
names, so no file can be hidden by its name), authors come from `Co-Authored-By` trailers and from a model-named git
account, and contributors from `Chat:` trailers and the git accounts. When anything is not in the material (too many
commits, too many files, too many bytes) the spec says `bounded` and every slot packet is truncated: no reviewer can PASS it.

## Mutation isolation (incident 1538)

Run focused mutation commands through `runInFixture`, which uses the process supervisor and Linux sandbox.
For other focused commands, use `node scripts/supervise-test.mjs 120000 -- npm exec vitest run <test>`.
The deadline is in milliseconds. The supervisor starts a process group, sends TERM and then KILL
when necessary, and checks for remaining live members. A timeout exits with 124. Commands that
leave their process group deliberately cannot be contained by this mechanism. On Windows run
through WSL. The supervisor bounds captured output and does not limit memory allocation. The Linux fixture also uses
a PID namespace so detached descendants cannot outlive the sandbox.

A reviewer once applied a mutant after its scratch setup had failed, and the command ran in the real repository (three
designation keys and a marker changed). A temp-directory prefix does not prevent that. `scripts/lib/mutation-fixture.mjs`
does: any step that must write (a mutant, a build, a test that leaves files) runs through `runInFixture`, which re-verifies
the fixture first and starts nothing if it cannot.

- **Made here, owned here.** `prepareFixture` creates its own scratch root (`mkdtemp`, mode 0700, never inside a repository)
  and an independent `git clone --no-hardlinks` of a full 40-character commit, detached. Setup that fails removes what it
  made and throws `FixtureRefusal`; there is no fallback directory and no retry in the caller's working directory.
- **Refused, with a stable `code`:** a path that resolves outside the root (a prefix-sharing sibling, a symlink or junction,
  a dangling link; the root and the repo are compared by realpath, not by string prefix), a linked worktree (`.git` is a
  file or carries `commondir`), shared object alternates, the production common directory itself or the same directory under
  another name (device and inode), a root that is or sits inside a production work tree, Git answering with another git
  dir, common dir or top level, a remote, hooks that are not an empty directory inside the root, and local config that can
  start a program or reach out (`core.worktree`, `core.fsmonitor`, `core.sshCommand`, `include`, aliases, filter drivers,
  credential helpers, `url.*.insteadOf`).
- **No inherited routing.** Fixture children receive a small environment with system and global Git
  config off, prompts off, and Git protocols disabled. Each start has an explicit absolute `cwd`
  inside the clone and an argv array. Setup permits the local file transport only.
- **OS containment.** Linux/WSL uses bubblewrap. During setup the source worktree and common Git
  directory are read-only. During mutation they are absent from the sandbox, and only the clone
  and fixture home are writable. Network access is denied. Linux requires /usr/bin/bwrap with
  working user namespaces. Other platforms and unavailable sandboxes fail closed. The Linux isolation suite
  reports its positive checks as skipped when the sandbox cannot start and verifies refusal on that host.
- **Mount checks.** Linux checks mount roots for aliases of protected paths and runtime files.
  It refuses nested mounts in a production repository or fixture, including before cleanup.
  A privileged actor changing mounts concurrently remains outside the process isolation boundary.
- **Tested only on disposable repositories.** `scripts/__tests__/mutation-fixture.test.mjs` builds a source, a sentinel that
  stands for the real checkout (hashed byte for byte before and after) and the fixtures; failed or unverifiable setups
  must start zero mutating children and leave the sentinel identical, and a healthy fixture must still run its mutation.
  No probe in it touches a real checkout.
- **Not covered.** This is the verifier and launcher, not a runner: the controller's reviewers are tool-free and never
  mutate, so nothing in the controller calls it yet. Any future mutating step must use the fixture.
  The tests exercise Linux/WSL containment and POSIX links. Windows runs are skipped and native
  mutation is refused outside Linux/WSL until equivalent containment is verified on those hosts.

## Known limits

- The paid reviewer is a separate session by construction, not a verified identity: its session, model and provider are what
  the submitter reports, and the receipt says so. Anyone who can write to the inbox directory can submit as anyone; the
  checks make a forged answer expensive (tag, candidate, verbatim quotes, receipt body digest) and a replay impossible, not
  impossible to fake. Free "sessions" are fresh single model calls, as everywhere else here.
- When the optional legacy evaluator is used, its four free slots need four distinct sessions, not four distinct models: with
  one route configured all four may be the same model. `ticket-status` reports `distinctFreeModels` so the diversity actually
  achieved is visible; it is a measure, not a gate.
- `ticket-status` shows the free findings to whoever runs it, so initial-verdict independence is a process rule for the paid
  reviewer (it is given the brief, not the status), not something the tool can enforce.
- Free reviewers are tool-free and see only the packet. A defect that needs the repository around the change is for the paid
  reviewer, who may read and run code; a free reviewer must never turn missing context into a defect or a PASS.
- One host. The journal is a local file; a second machine needs the Phase B database leases. Lock takeover uses a guard
  file, so two starters racing for a dead controller's lock may both be refused once; starting again succeeds.
- Free reviewers see one 9 KB slice at a time, so slice-boundary "truncated" complaints still occur; the prompt tells them to
  ignore them and receipts flag them. A packet receipt is not a ticket close or a substitute for the current risk-based
  review and integration requirements.
- The dry run shows order and waves only; author conflicts and breakers are decided when a packet is claimed.
- Anyone able to post to King can still deny a receipt by posting a message under its identity first. It is no longer silently
  adopted: the publisher refuses a row that is not exactly the expected message, names the fields that differ and records
  nothing, so the packet stays unpublished until a person resolves it. King posts are attributable, and the receipt is
  evidence, not authority.
- The free pool's own cost guard is the authority on zero cost; the controller's `:free` check is a second lock, not a measurement.

## Rollback

Stop starting the controller. The journal and packet files stay as evidence; the manual review workflow is unaffected.
