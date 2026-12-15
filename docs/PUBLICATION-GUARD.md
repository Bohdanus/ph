# Publication guard (PEWORK-268, PEDEC-21/23/30)

One decision, reached by every supported way of publishing `main`, **before** any expensive check or ref write.
Mirror CI cancels the previous `main` push run when a new push lands, so an unguarded push while CI is busy,
unregistered or unreadable destroys the evidence the previous publication was waiting for.

## Outcomes

| Outcome             | Meaning                                                                                 | Exit |
| ------------------- | --------------------------------------------------------------------------------------- | ---- |
| `PUBLISHED`         | This request pushed the candidate (origin first, then mirror, one batch)                | 0    |
| `ALREADY-DELIVERED` | Origin **and** mirror already contain the candidate: no CI read, no gate, no push       | 0    |
| `MIRROR-PENDING`    | Origin has it, the mirror push failed or was deferred: rerun pushes only the mirror leg | 75   |
| `BUSY`              | Another request holds the publication lease (a duplicate, any candidate)                | 75   |
| `DEFERRED`          | CI busy / prior mirror main unregistered / status unreadable / wait expired             | 75   |
| `RECONCILE`         | Lineage diverged (mirror ahead of origin, candidate not a descendant)                   | 1    |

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
shared by every worktree of THIS clone (a second clone on the same machine has its own lease; the publisher is expected to use one). An empty lock is held for a grace period (a writer is mid-create); a lock
is stale only if it is old **and** its pid is dead; release removes only the lock the caller owns. Same algorithm
as the nightly-hardening run lock (PEWORK-288).

## CI reads

`scripts/lib/ci-push-guard.mjs` (reviewed hardening of the King document 38 candidate; PEMSG-932 v3). Anonymous
HTTPS, no credentials: GitHub allows 60 requests/hour/IP, so one request per poll (default poll 180 s ⇒ 20/h; 40/h while the prior push run is older than the lookback window and not yet seen);
a 403/429, a truncated listing (`total_count >= 1000`), a malformed run or any API error is `unavailable`, which
resets the quiet window and is **never** read as idle. The lookback window is 26 h, longer than GitHub's 24 h
queued-run expiry, so a still-queued run cannot hide outside it.

Tunables (tests only): `PH_CI_GUARD_TIMEOUT_MS` (default 30 min), `PH_CI_GUARD_POLL_MS`,
`PH_CI_GUARD_QUIET_MS`.

## The origin transport: SSH keepalives (owner P0, 14 Dec 2026)

`publish-main.mjs` runs every origin SSH operation (`ls-remote`, `fetch`, `push`) with
`-o ServerAliveInterval=15 -o ServerAliveCountMax=6` appended to the SSH command Git would run anyway
(`GIT_SSH_COMMAND`, else `core.sshCommand`, else plain `ssh`; the same precedence as Git). Policy and parsing are in
`scripts/lib/ssh-origin-keepalive.mjs`; the invocation's environment is the only thing that changes, so no user or global
Git/SSH configuration is read for writing, let alone modified. A dead peer is given up on after 15 x 7 = 105 s; an idle
but live connection is never closed by this policy.

- Preserved, because the configured command is only ever extended at its end: the ssh binary, `-i` identity, `-F` config
  file, `ProxyCommand`/`ProxyJump`, host-key options, host aliases, `GIT_SSH_VARIANT`.
- Left exactly as configured, with the reason in the report: a `GIT_SSH` wrapper program, a command whose program is not
  OpenSSH `ssh`/`ssh.exe`, a variant other than `ssh`/`auto`, a command a shell would not simply extend (separators,
  redirects, comments, subshells, an unterminated quote), an empty command, and every non-SSH URL (https, git, file,
  local path, `scheme::` remote helper, and on Windows only a drive letter). What counts as SSH is Git's own rule, probed
  against `git ls-remote`: `ssh://`, `git+ssh://`, `ssh+git://` (lower case only), or no scheme and a colon before any
  slash, so `host:path`, `git@host::p` and `C:/x` (off Windows) are SSH and a leading `-` never is.
- A `ServerAliveInterval`/`ServerAliveCountMax` the command ITSELF sets with a top-level `-o` is kept; only the missing
  one is added (an option inside a quoted `ProxyCommand` is another ssh and does not count). The append is verbatim, so
  no byte of an original word, such as a trailing escaped blank, is lost. An `ssh_config` value is overridden for this
  one invocation (a command-line `-o` wins in OpenSSH).
- The URLs that decide are the ones Git uses for that operation: `git remote get-url --push --all origin` for the push
  (every push URL counts, since a push goes to all of them; `pushurl` and `insteadOf` count) and
  `git remote get-url --all origin` for the reads. The mirror is never touched.
- Recorded failure text is cut to 4096 characters before any pattern runs, stripped of escape sequences and control
  characters, and has URL userinfo, Authorization headers, Bearer values, GitHub tokens and `name=value` secrets
  (`GITHUB_TOKEN=`, `client_secret:`, `"password":"x"`, `--password x`) replaced. It is conservative: prose such as
  `secret: x` is redacted too.
- Whether the keepalive is IN FORCE is judged, never assumed, and judged WITHOUT RUNNING ANYTHING. OpenSSH keeps the first
  value it is given for an option, and `-o` options on the command line come before every configuration file; so the first
  `ServerAliveInterval` and `ServerAliveCountMax` among the command's own `-o` options decide what ssh uses, whatever a
  `Host` or `Match` block says, and an earlier `-o ServerAliveInterval=0` in the same command beats the appended value.
  The publisher reads that off the command text (`commandLineKeepalive`) and reports `effective on the command line
(15s x 6)`, `INEFFECTIVE on the command line (interval 0s, count 6): an earlier -o wins`, or `effectiveness unverified`
  when the command line does not settle it (a value such as `15s`, a destination or an unknown flag before both options, a
  command a shell would not simply extend). Ineffective is reported, not blocking: refusing to publish would not make it
  safer, and rewriting arbitrary command text is what the policy refuses to do. No process is started to judge: an
  `ssh -G` preflight was tried and refused (PEMSG-1832), because ssh evaluates a configured `Match exec` for `-G`, which
  would run the user's own commands an extra time (once per operation and endpoint, each just before the connection that
  would run them anyway). Real `ssh -G` is used only by the TESTS, as the oracle that the reading above is true: against an
  ssh_config that contradicts the command on purpose, it never disagrees with the reading over the table and 150
  generated command lines.
- On a drop the origin ref is read back once, from the exact PUSH endpoint(s) (`git remote get-url --push --all origin`,
  each URL read with `ls-remote`; never the fetch URL), and decides: accepted (carry on to the mirror, no second push), unchanged
  or moved (the existing errors, now with the sanitized Git text and the phase), or unreadable: `DEFERRED` (exit 75) with
  the pushes that ran, `origin: null` and the phase `origin-readback-after-push`. No retry happens inside the command; a
  rerun reads the live tips first, so an accepted origin update is never replayed.
- The outcome line is followed by `ssh keepalive, origin: read applied (...); push applied (...; on default)` or the
  reason it was not applied. The transport report never contains the command itself.

Relation to the gate install: `scripts/install-git-hooks.js` (`scripts/lib/ssh-keepalive.mjs`, a separate change) writes a
repo-local `core.sshCommand` of `ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=40` when none is configured. The
two compose: where that value is present the publisher finds both options in the effective command, adds nothing and
reports `already-configured`; where it is not (a fresh clone, a custom command) the publisher's own 15/6 applies.

Known limits: an earlier `ServerAliveInterval=0` in the same command still wins over the appended option (OpenSSH uses
the first value given); it is now REPORTED as ineffective rather than hidden, not repaired, because rewriting arbitrary
command text is exactly what the policy refuses to do. The readback after a SUCCESSFUL push, and the checks before the
mirror leg, still read origin's fetch URL; only the readback after a failed push uses the push endpoints. Endpoints that
disagree after a drop are a split result and defer.

The idle disconnect through the pre-push gate is a hypothesis (the connection is opened before `gate:push` runs, see
AGENT-GOTCHAS), not a verified cause: record the first sanitized failure text and phase from a real run before closing.

## Delivery receipt (PEWORK-390, read only)

"Delivered" is none of: landed on local main, an uploaded patch, a mirror-only sighting, or a CI job on another SHA.
`node scripts/delivery-receipt.mjs --ticket PEWORK-n --candidate <full sha> [--attempt n] [--github OWNER/REPO --run ID
--require "<job name or workflow file>" --workflow ci.yml --event push]` prints, for one candidate, what each endpoint (local main, origin, mirror) was
observed to hold and when, and for each required name the strongest result with its run, attempt and tested revision.

- Endpoint states: `at-candidate`, `contains-candidate` (a different tip that contains it: a superseding fast-forward,
  reported as such and never as the candidate itself), `behind`, `diverged`, `held`, `partial`, `unverified` (ancestry
  or the revision could not be established), `unverified-private` (not visible to this observer) and `not-observed`.
  Only the first two count as reached. An unknown is never turned into a pass or a failure.
- Delivery is `delivered` only when origin and mirror both reached it; otherwise `local-only`, `origin-only`,
  `mirror-only`, `not-delivered` or `unverified` (which endpoint is named).
- A named result is `passed` only from a run whose tested revision is the candidate or contains it. A pass on any other
  revision is `wrong-sha`. `failed`, `cancelled`, `pending`, `skipped`, `missing`, `unverified` (a truncated run list
  cannot show absence; a revision that cannot be related to the candidate) and `unavailable` (CI metadata not visible;
  attach an attributable restricted-origin receipt, marked as such, via `--observations`) are reported as they are.
  A required job that passed inside a red run says so.
- Several runs on one revision: the best evidence still wins (a pass is a real pass of that run), but when a NEWER run of
  the very same revision failed the same name, the result carries `newerFailedRun`, the receipt lists it under `warnings`
  (`newer-failed-run`) and the text rendering prints `WARNING`. `proof` does not change; the reader decides what a
  flaky revision is worth. Only a failure counts (not a cancelled or pending run), only on the same tested revision, and
  run ids are compared as numbers.
- `--github` on a repository this observer cannot read (404, private, no `gh`, no authentication, a run that is not
  visible, a response that is not JSON) still prints the receipt: every required name is `unavailable`, `ci.access` is
  `unavailable` and `ci.unavailableReason` holds one short sanitized line (control characters removed, token-shaped text
  redacted, at most 200 characters). Runs read before the failure are dropped on purpose: a list that stopped half way
  would read as "no run carries this result".
- `--workflow` (the workflow file, `ci.yml` or `.github/workflows/ci.yml`; the run title is never used) and `--event`
  name the run that counts: a pass in a run of another workflow or event is `wrong-workflow` or `wrong-event`, with the
  run shown, and is never a pass.
- It never fetches, so a remote tip whose objects this clone does not have cannot be related to the candidate and is
  reported `unverified`, not guessed; fetch first when that matters.
- `proof` is `delivered-and-proven`, `incomplete` (with every missing obligation and who acts next) or
  `no-required-result-named`.
- It only runs `git rev-parse`, `git ls-remote` and `git merge-base --is-ancestor`, and `gh api` GETs. It never
  fetches, pushes, reruns, polls or moves a card, it is not a gate, and its exit code does not depend on the result.
  The sole publisher and the observer owners keep their own paths; this is a report beside them.
- `--observations file.json` replays recorded endpoint observations, an ancestry table and CI runs with no git and no
  gh (the offline fixture the tests use).
- Code: `scripts/lib/delivery-receipt.mjs` (the decision table, no I/O), `scripts/delivery-receipt.mjs` (collectors and
  CLI), `scripts/__tests__/delivery-receipt.test.mjs`.

## Tests (real entrypoints, counters)

- `scripts/__tests__/publication-guard.test.mjs`: the real `publishMain` against disposable bare origin and
  mirror repos whose `pre-receive` hooks count pushes. Covers one batch, already-delivered (zero CI reads, zero
  pushes), origin-only (no origin replay), busy / unregistered / unreadable / malformed CI (zero pushes, refs
  untouched), release after CI goes idle, duplicate concurrent requests (≤1 batch, ≤1 CI validation), origin
  moving during the wait, unrelated candidate.
- `scripts/__tests__/ph-heavy-protection.test.mjs`: the real `ph-heavy.mjs` and real lock with a counting
  command: zero starts when the lock is unavailable or the slot stays busy; controls prove non-publishing runs
  are unchanged; the hook marks only `main` pushes.
- `scripts/__tests__/publish-main-ssh.test.mjs`: the real `publishMain` and real Git against disposable bare repos
  reached through scp-style SSH URLs and a stub `ssh` on PATH that logs its argv and can drop the connection before or
  after the ref update or fail reads (POSIX only). Covers the argv of every origin and mirror call, a configured
  command and `core.sshCommand`, a `GIT_SSH` wrapper, non-SSH origin, push URL versus fetch URL, `insteadOf`, a drop
  before and after the update, an unreadable origin after the push (unknown: deferred, one push, no mirror push) and the
  rerun that follows. `ssh-origin-keepalive.test.mjs` is the policy on every platform.
- `scripts/__tests__/mirror-ff.test.mjs`, `publish-main.test.mjs`, `ci-push-guard.test.mjs`.

## Known limits (recorded by the independent review, not hidden)

- A raw `git push origin main` / `git push mirror main` is **not** supported and gets no CI decision or lease: the
  pre-push hook only requires the protected heavy slot. Publication must go through `publish-main.mjs` /
  `mirror-ff.mjs`. Making the hook consult the lease needs a hand-off token so the publisher does not deadlock on its
  own lease: a follow-up.
- `publish-main` pushes with the real hooks, so the first leg runs `gate:push`; the second leg reuses that pass when its
  commit has the same tree and the pass stamp is still fresh (`docs/TESTING.md`, "The push gate is not run twice for one
  tree"), and otherwise runs it too. The CI decision is taken once before the first push; the second leg can start later. A deferred mirror leg returns `MIRROR-PENDING` (exit 75), never a silent
  split.
- The lease is per clone (git common dir). A killed publisher's lease is released at once (dead pid); a live holder is
  never displaced. PID reuse by an unrelated live process would hold it until that process exits.
- A GitHub re-run of an old main run keeps its original `created_at`, so one older than the lookback window is invisible.
- If the mirror main is ever updated without a `push` workflow run (`[skip ci]`), registration never appears and the
  guard stays `DEFERRED` (fail closed) until an owner decides.
- An ambient `PH_HEAVY_HELD=1` in the pushing shell makes `ph-heavy` reuse an unverified slot, except on the whole-suite labels (`gate:push`, `test`, `test:e2e:unit`, `test:e2e:unit:coverage`): there it is believed only if a live `suite` holder is an ancestor process (docs/TESTING.md, whole-suite exclusion).
- `mirror-ff --remote <other>` still reads the CI of the hard-coded mirror repository.
- The keepalive covers `publish-main.mjs` only. `mirror-ff.mjs` still sets `GIT_SSH_COMMAND` to a fixed
  `ssh -o ServerAliveInterval=30`, which replaces a configured `core.sshCommand`/`GIT_SSH`; it is the mirror's own tool
  and was left alone. A failed readback after the MIRROR push still throws instead of deferring.
- **Windows cannot publish main, by design.** The heavy slot (`scripts/lib/ph-lock`) is a perl/fcntl keeper for linux and
  darwin only; on win32 `acquire` reports `unsupported platform win32`. Work that does not require protection still runs
  unprotected there, exactly as before; a main publication (`PH_HEAVY_REQUIRE_PROTECTION=1`) is `DEFERRED` (exit 75, zero
  starts), which is the intended fail-closed outcome, not a defect. The hosted Windows failures of PEWORK-268 (CI #365,
  three `ph-heavy-protection` tests) were tests that assumed a real holder; they are now skipped where the facility does
  not exist, and a simulated-win32 test proves the deferral on every platform.
- **What the Windows runner does and does not show for the SSH policy.** `publish-main-ssh.test.mjs` (the stub `ssh`, the
  real publisher over SSH remotes, and the real-OpenSSH oracle) is POSIX-only. Its Windows skips are declared one per
  `describe` and counted in `e2e-timeout-contract.test.mjs`, so a new skip cannot appear unannounced; a skipped test is
  not Windows evidence. What does run on Windows is the pure keepalive module test and the publisher unit test. No part of
  the SSH policy has been exercised end to end on native Windows, and none is claimed.

## Not covered (needs the publisher host)

The default `createPublicationGuard` reads `api.github.com`; tests inject the reader. The first real run on the
publisher's host is the integration check. Activation of any scheduled publisher is a separate decision.
