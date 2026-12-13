# Publication guard (PEWORK-268, PEDEC-21/23/30)

One decision, reached by every supported way of publishing `main`, **before** any expensive check or ref write.
Mirror CI cancels the previous `main` push run when a new push lands, so an unguarded push while CI is busy,
unregistered or unreadable destroys the evidence the previous publication was waiting for.

## Outcomes

| Outcome             | Meaning                                                                              | Exit |
| ------------------- | ------------------------------------------------------------------------------------ | ---- |
| `PUBLISHED`         | This request pushed the candidate (origin first, then mirror, one batch)             | 0    |
| `ALREADY-DELIVERED` | Origin **and** mirror already contain the candidate: no CI read, no gate, no push    | 0    |
| `MIRROR-PENDING`    | Origin has it, the mirror does not: only the mirror leg is pushed (no origin replay) | -    |
| `BUSY`              | Another request holds the publication lease (a duplicate, any candidate)             | 75   |
| `DEFERRED`          | CI busy / prior mirror main unregistered / status unreadable / wait expired          | 75   |
| `RECONCILE`         | Lineage diverged (mirror ahead of origin, candidate not a descendant)                | 1    |

Exit 75 (`EX_TEMPFAIL`) means "nothing was done, new evidence is needed": do **not** retry in a loop and never
bypass. A wait that ends is never permission; only two quiet snapshots in which the prior mirror `main` push
run is **registered** and no `push`/`repository_dispatch` run is active release a publication.

## Entrypoints and what each does

- `scripts/publish-main.mjs --sha <40hex>` (the PEDEC-21 publisher): lease → fresh live refs →
  `ALREADY-DELIVERED` check → lineage assertions → one bounded CI wait → re-read live refs (moved ⇒ start over,
  at most 3 preflights, then `DEFERRED`) → the pinned pushes.
- `scripts/mirror-ff.mjs`: same lease and CI wait before its single mirror push; `noop` (mirror already
  there) never leases or reads CI.
- `.husky/pre-push` → `npm run gate:push` → `scripts/ph-heavy.mjs`: a push that updates `refs/heads/main`
  exports `PH_HEAVY_REQUIRE_PROTECTION=1`. With it `ph-heavy` never "continues unprotected": an unavailable lock,
  an exhausted `PH_LOCK_MAX_WAIT` (default 30 min when protection is required) or a failed process-group
  registration prints `DEFERRED`, exits 75 and never sends `START`, so the gated command starts zero times.
  Pushes of any other ref keep today's behaviour.

## The lease

`scripts/lib/owned-lock.mjs`: a token-owned exclusive file in the git common dir (`ph-publication.lock`),
shared by every worktree of the clone. An empty lock is held for a grace period (a writer is mid-create); a lock
is stale only if it is old **and** its pid is dead; release removes only the lock the caller owns. Same algorithm
as the nightly-hardening run lock (PEWORK-288).

## CI reads

`scripts/lib/ci-push-guard.mjs` (reviewed hardening of the King document 38 candidate; PEMSG-932 v3). Anonymous
HTTPS, no credentials: GitHub allows 60 requests/hour/IP, so one request per poll (default poll 120 s ⇒ 30/h);
a 403/429, a truncated listing (`total_count >= 1000`), a malformed run or any API error is `unavailable`, which
resets the quiet window and is **never** read as idle. The lookback window is 26 h, longer than GitHub's 24 h
queued-run expiry, so a still-queued run cannot hide outside it.

Tunables (tests only): `PH_CI_GUARD_TIMEOUT_MS` (default 30 min), `PH_CI_GUARD_POLL_MS`,
`PH_CI_GUARD_QUIET_MS`.

## Tests (real entrypoints, counters)

- `scripts/__tests__/publication-guard.test.mjs`: the real `publishMain` against disposable bare origin and
  mirror repos whose `pre-receive` hooks count pushes. Covers one batch, already-delivered (zero CI reads, zero
  pushes), origin-only (no origin replay), busy / unregistered / unreadable / malformed CI (zero pushes, refs
  untouched), release after CI goes idle, duplicate concurrent requests (≤1 batch, ≤1 CI validation), origin
  moving during the wait, unrelated candidate.
- `scripts/__tests__/ph-heavy-protection.test.mjs`: the real `ph-heavy.mjs` and real lock with a counting
  command: zero starts when the lock is unavailable or the slot stays busy; controls prove non-publishing runs
  are unchanged; the hook marks only `main` pushes.
- `scripts/__tests__/mirror-ff.test.mjs`, `publish-main.test.mjs`, `ci-push-guard.test.mjs`.

## Not covered (needs the publisher host)

The default `createPublicationGuard` reads `api.github.com`; tests inject the reader. The first real run on the
publisher's host is the integration check. Activation of any scheduled publisher is a separate decision.
