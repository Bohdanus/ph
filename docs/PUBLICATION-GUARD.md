# Publication guard (PEWORK-268/410, PEDEC-23/30/43)

**Start here.** Every row also needs the paragraphs between this table and [Outcomes](#outcomes): who may publish, and the
exact pinned workflow that lets a push skip the hosted-CI wait. Then read the row that matches what you are doing, not the
whole file.

| You are                                        | Read                                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Publishing                                     | [Publishing: one command](#publishing-one-command-one-gate-two-remotes), [Outcomes](#outcomes)                           |
| Preparing a candidate                          | [Preparing a candidate](#preparing-a-candidate-what-repeatedly-costs-a-gate-run-or-a-red-ci)                             |
| Stopped by BUSY, DEFERRED or a partial outcome | [The lease](#the-lease), [CI reads](#ci-reads), [Waiting for a delivery](#waiting-for-a-delivery-opt-in-never-publishes) |
| Working from a damaged worktree                | [Continuing delivery](#continuing-delivery-when-a-worktree-is-damaged-pework-202)                                        |
| Checking what was delivered                    | [Delivery receipt](#delivery-receipt-pework-390-read-only)                                                               |

This guide covers how `main` is published. Whether a change first lands locally or goes through a
pull request with hosted checks is [chosen by test effort and
risk](ORCHESTRATION.md#choosing-the-delivery-route); both routes publish through the process here.
For a PR, record its number, head, base and tree, the hosted run and its job results, and the
published commit.

PEDEC-43 supersedes PEDEC-21: one paid model, regardless of provider, may act as the sole publisher for canonical `origin/main` and normal `mirror/main` through the existing protected process. Other sessions may prepare/review and hand off; no other session merges or pushes either main. Every publication still follows the guard below.

One decision, reached by every supported way of publishing `main`, **before** any expensive check or ref write.
A new push must not destroy the CI evidence of the previous publication. The publisher skips its pre-push hosted-CI
registration wait only when the candidate contains one of the exact reviewed pairs of workflow directory tree and
`ci.yml` Git blob, at regular-file path `.github/workflows/ci.yml`:

| Workflow tree                              | `ci.yml` blob                              | Reviewed for                                  |
| ------------------------------------------ | ------------------------------------------ | --------------------------------------------- |
| `df60e6a817c76a36ced854d0caf740264ff25645` | `ffd2185bd4098f0ae47864558fffd3015196a761` | per-commit `main` runs                        |
| `1a67f8a768b1c7228e1fbb38dededa27edace8ae` | `9053fbc6be49278021407c6590b6b8d24ba43128` | the same, with draft pull requests kept cheap |

A tree is accepted only with its own blob. This pins every
workflow file because GitHub concurrency groups can be shared across workflows. It writes a versioned local precondition
receipt bound to both object IDs; the pre-push hook checks those candidate tree entries and receipt again for each leg. This is a local publication precondition, not a CI registration or success
claim. Every other, missing, unreadable or changed workflow keeps the full hosted-CI registration and idle wait. The
pinned workflow gives every `main` push its own concurrency group, so successive runs may overlap and share hosted
runner limits with pull requests.

## Outcomes

| Outcome             | Meaning                                                                                        | Exit |
| ------------------- | ---------------------------------------------------------------------------------------------- | ---- |
| `PUBLISHED`         | Both push destinations answered with the candidate                                             | 0    |
| `ALREADY-DELIVERED` | Origin **and** mirror already contain the candidate: no CI read, no gate, no push              | 0    |
| `MIRROR-PENDING`    | Origin has it and the mirror is not confirmed; marked `[PARTIAL]` or `[UNKNOWN]`               | 75   |
| `BUSY`              | Another request holds the publication lease (a duplicate, any candidate)                       | 75   |
| `DEFERRED`          | Required CI wait not proven, gate deferred, unusable proof, moved remote, or origin unreadable | 75   |
| `RECONCILE`         | The mirror has the candidate and origin does not                                               | 1    |
| `TMP-SPACE-LOW`     | A checked temp directory has under 1 GiB free: refused before a gate would run                 | 73   |

With the opt-in `--until-delivered` (see "Waiting for a delivery") `ALREADY-DELIVERED`, `MIRROR-PENDING`,
`RECONCILE` and `BUSY` speak about the caller's **landing commit**, not the candidate: the candidate is never
published by that wait, and a `BUSY` that ends the wait says "wait budget ... ended" in its reason.

A `DEFERRED` for a full CI wait says which state it ended in. When the GitHub API was rate-limited it says
when the limit resets (or that this is unknown) and how long the wait lasted, rounded down, and an immediate
defer says so instead of claiming the whole wait budget; the reason holds only those numbers and the state word,
never a provider message.

Exit 75 (`EX_TEMPFAIL`) means "not delivered, new evidence is needed": do **not** retry in a loop and never
bypass. For an unqualified workflow, a wait ending is never permission; two snapshots must prove the prior mirror
`main` run is registered and show no active `push`/`repository_dispatch` run. The exact pinned workflow tree
uses its versioned local precondition instead; that receipt never means hosted CI is registered or passed.

Exit 73 (`EX_CANTCREAT`) is the temp-space preflight (`scripts/lib/tmp-space-preflight.mjs`). It checks free space on
`os.tmpdir()` and on `TMPDIR` when that is set; `/tmp` is checked too only when `TMPDIR` is unset or empty, so pointing
`TMPDIR` at a real disk is a working remedy. A directory whose `statfs` call fails (missing, permission error, no
support) never blocks; one that answers without usable block counts fails closed with its own "could not be
determined" reason. With under 1 GiB free (`TMP_SPACE_FLOOR_BYTES`) `publish-main` refuses with a one-line reason, and
it asks twice: first before the lease and any wait, then again right before a gate would run (after the lease and
after any wait, because the disk can fill meanwhile). The refusal protects a gate run and never turns a no-op into a
failure: a candidate already contained in both remotes (with `--until-delivered`, a landing commit that is) is still
`ALREADY-DELIVERED` (0), and a candidate with a publication proof recorded for that exact commit may continue; the proof is not re-validated by this early check, so a stale or unusable proof is refused later, at the gate, with the same exit 73.
The early check settles this with a best-effort look at the live tips (it fetches objects and creates then deletes a local temporary ref) (confirmed at both push endpoints) and the proof;
any doubt means the refusal. Free space or point `TMPDIR` at a real disk and rerun; only `PH_PUBLISH_TMP_FLOOR_BYTES`
(bytes) lowers the floor, for a host that knowingly runs with a small temp area. Put big copies (the Kilo or Codex history
database) under `/var/tmp`, not `/tmp`, and keep `TMPDIR` on a real disk when `/tmp` is small. `gate-push` is not covered by
this preflight; it runs inside a publication that already passed it. Tests that call `publishMain` inject a healthy
`tmpSpace` dependency (or set `PH_PUBLISH_TMP_FLOOR_BYTES=0` for a child process), so they do not depend on the host's disk.

## Git graph used for publication

Publication ancestry and commit resolution use the stored Git objects with replacement
refs and legacy grafts disabled. Local `refs/replace` and `info/grafts` therefore
cannot establish delivery or authorize a fast-forward. The source checkout and its
Git executable remain trusted. This check does not protect against modification of
the repository, the publisher, or its proof files by a local writer.

## Publishing: one command, one gate, two remotes

```sh
node scripts/publish-main.mjs --sha <40hex>   # from a clean task worktree whose HEAD is that commit
```

1. Take the lease; resolve exactly one push URL per remote and read both live tips from those destinations. Fetch
   their objects from the same URLs. Refuse multiple URLs or further URL rewriting before any gate or push. Both
   legs must be ordinary fast-forwards. A candidate that merges a diverged origin and mirror qualifies. A mirror
   commit that is in neither origin nor the candidate refuses.
2. Run the publication gate (`npm run gate:push` with `PH_HEAVY_REQUIRE_PROTECTION=1`: `test:meta`, `tsc`,
   `build`, `test:smoke`) **once**, before the first ref write, on a checkout that is clean and at
   the candidate both before and after. Record the proof (`ph-publication-batch.json` in the git common dir): commit,
   tree, both starting tips, digests of both push destinations, gate definition, environment and time.
3. For the exact pinned workflow tree, prepare its versioned local precondition without contacting hosted CI.
   Every other workflow uses one bounded CI wait. Then re-read the live tips; a remote that moved after the gate
   stops the publication.
4. Push origin, then mirror. Each push names its batch in `PH_PUBLICATION_BATCH`; the pre-push hook checks that name
   against the proof, the running lease holder, the pushed commit, the destination and the expected old tip. The
   variable grants nothing by itself. The hook requires an in-flight leg plus either a real CI-ready proof from this
   invocation's wait or an exact versioned precondition receipt; it rechecks the origin push endpoint before allowing
   the mirror leg.
5. Read both **push** endpoints back. Only then is it `PUBLISHED`.

**Half delivery.** If origin succeeds and the mirror does not, rerun the same command with the same SHA. While the
proof holds (same commit, tree, destinations and gate, less than two hours old, origin containing the candidate and mirror
at its starting tip or the candidate) only the missing mirror leg is pushed, with no second gate. A delivered leg
that has moved back, or an unknown attempt now at its starting tip, stops the run without pushes. The proof is
retained so repeated invocations cannot replay the leg. Audit the remote and prior publication before retiring
that proof. A confirmed failure at the starting tip can be retried. An expired proof can be replaced after a full
gate while the original destinations still confirm origin delivery and the mirror remains at its starting tip or
the candidate. The original proof stays active if the gate fails or the destinations change. A different candidate
cannot replace an unresolved proof by switching to other URLs.
Each attempted push is recorded as unknown before Git starts. Only an explicit per-ref rejection in Git's
porcelain output permits retry at the old tip. A transport failure can follow an accepted update and reset, so
an old tip alone cannot establish rejection. An unresolved proof also blocks replacement by a different candidate.

## Waiting for a delivery (opt-in, never publishes)

Several agents race for the one lease, and the winner publishes everything on local `main`, so a loser's own commit is
often delivered by the winner. A loser that would rather wait than rebuild a merge candidate on a moving `main` asks for it:

```sh
node scripts/publish-main.mjs --sha <candidate> --until-delivered <landing-sha> [--wait-sec N]
```

- `<landing-sha>` is the full SHA of the `main` commit whose delivery you care about; `--sha` stays the candidate you
  would publish. `--wait-sec` is whole seconds from 1 to 7200 (default 1800), is refused without `--until-delivered`,
  and the poll interval is 60 s. Without these flags nothing changes.
- Both SHAs must exist in this repository, and that is checked first: a typo fails at once, not after the wait.
- Before the first lease attempt, and so again after every `BUSY`, both live push-endpoint tips are read fresh and their
  objects fetched (the same path the publication uses). Landing contained in **both**: `ALREADY-DELIVERED` (exit 0)
  with no lease, gate, push or CI read, and the candidate is not published. Only in origin: `MIRROR-PENDING` (75); only in
  the mirror: `RECONCILE` (1). Both return at once, without waiting for the other leg (the mirror leg is the normal
  publication). In neither: try the lease. `BUSY`: pause and repeat until the budget ends, then `BUSY` (75).
- Winning the lease reads both tips **again**, because a publisher may have delivered the landing commit between the
  last read and the win (the lease makes the tips stable). The same verdict applies: delivered in both,
  `ALREADY-DELIVERED`; origin only, `MIRROR-PENDING`; mirror only, `RECONCILE`, each with the lease released and no gate or
  push. Only when the landing commit is still in neither does the normal publication of `--sha` run exactly as above,
  including its own ancestry refusal. The lease is released on every return that does not publish.
- A tip that cannot be read, or a delivery its push endpoint does not confirm, is never read as delivered and never as
  permission: that round takes no lease (or, under a won lease, gives it back) and is retried at the next poll; if it
  persists to the end of the budget the result is `DEFERRED` (75).
- The wait sits outside the lease and only retries acquisition. It never gates, pushes or polls CI by itself, so the
  lease, the publication gate, the CI guard, the ancestry rules, the pre-push proof and every exit code are unchanged. It is
  bounded by the clock and by a pause count derived from the budget (at most 120), so it cannot run forever.

## Preparing a candidate (what repeatedly costs a gate run or a red CI)

The publisher refuses before the gate when `origin/main` is not an ancestor of the candidate ("origin/main is not an ancestor of
the reviewed commit"): another agent published since your local `main` last merged. Cheap recipe, in a clean task worktree
created from local `main` (`npm run task:start -- publish-<date> --deps ci --chat <chat> --json`; `--deps ci` gives a real
`node_modules`, a symlinked one is fine for specs but not for the gate's build):

```sh
git fetch origin main && git merge --no-ff --no-commit origin/main   # resolve conflicts, then commit "Merge origin/main into local main for publication"
npx tsc -b && node scripts/publish-main.mjs --sha "$(git rev-parse HEAD)"
```

The commit gate runs no unit test, the publication gate's only tests are the meta and smoke ones, and hosted CI runs the full
suite: on the pull request for the PR route, on `main` after publication for a small local landing. Run only the tests
for what you changed, and these two, which have failed a gate after otherwise green commits:

- `npm run docs:tools` when a tool description or note changed (`docs/TOOLS.md` is generated and compared byte for byte);
- `npx vitest --run scripts/__tests__/test-write-boundaries.test.mjs` when a script test was added or gained subprocess/filesystem
  calls (every script test must be classified there).

After `PUBLISHED`, land the same task branch onto local `main` so the next landing starts from the published tip.

## Continuing delivery when a worktree is damaged (PEWORK-202)

A damaged unrelated worktree is a diagnostic/recovery obligation, never a reason
to stop an independently valid candidate from being published. The same applies
to a missing, dirty or stuck designated main: preserve it and route delivery
through a healthy checkout. Bypass the broken checkout, **not** the reviewed
candidate, main ref protection, publication proof or paired endpoint checks.
Any paid agent may perform Git recovery under the existing custody rules;
free agents report findings and may write scratch output only.

| Condition                                                                                      | Shortest safe route                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sibling operation or unreadable metadata; selected source and main are healthy                 | Existing scoped repository-state check, then pinned landing. If the roster itself cannot be read, use the directed selected-path diagnostic when available (PEWORK-1583).              |
| Exact reviewed landing already exists and a clean task snapshot is available                   | Publish that exact SHA from the snapshot with the normal publisher. Do not retry the merge or wait for unrelated checkout cleanup (PEWORK-1512).                                       |
| Exact reviewed landing exists but no usable snapshot can be provisioned                        | Import that commit into a clean independent clone and create a clean task snapshot from the pin (PEWORK-1584/1585).                                                                    |
| Candidate is reviewed but not yet landed; designated main cannot safely accept it              | Import the original candidate branch into a clean independent clone from canonical main; use the existing pinned/owner-fenced landing, then the ordinary publisher (PEWORK-1584/1586). |
| Exact commit/tree is unavailable from a healthy checkout, approved remote, or preserved bundle | Keep all available evidence, report the missing object/receipt and recover it. Do not reconstruct a guessed candidate or overwrite unowned work.                                       |

### Independent-clone recovery, using existing commands

This is a manual autonomous recovery route for the current publisher, not a
claim that the automatic fallback is implemented. Follow the verified fresh-clone
procedure in [WSL setup](WSL-SETUP.md)
(or the equivalent native filesystem procedure on macOS). Do not use the broken
clone as an object alternate, copy its Git directory, or borrow its index/hooks.
For a candidate that has not landed yet, the WSL setup guide also has the
`recovery-land` handoff, which checks these pins before the ordinary lander.
Separate clones have separate publication locks: keep the current paid sole
publisher, or perform the existing authorized handoff/takeover. The one-hour
ownership inactivity rule is unchanged. Before changing publisher custody,
reconcile any outstanding origin/mirror leg and its receipt; an old remote tip
alone does not prove a previously unknown push was rejected.

1. In a clean native shell, remove inherited Git routing overrides. Create a new
   independent clone of the approved canonical origin, with `main` checked out,
   and configure the approved mirror. Use `git clone --no-local --no-hardlinks`
   for a local transport; never `--shared`. Verify root, private/common Git
   directory, absence of alternates, canonical/mirror push destinations and live
   main tips using the fresh-clone runbook. Do not touch the old clone.
2. Recover the exact reviewed candidate via an already-published non-main ref
   on an approved remote, or a separately preserved verified Git bundle. If
   the source checkout still works but the commit is local-only, a paid owner can
   preserve it on an ordinary feature/recovery branch or in a bundle. This is
   candidate custody, not canonical publication. A bundle preserves committed
   objects, not local index/working-tree edits.
3. For an approved named source branch available on a configured remote, fetch
   the exact branch into the fresh clone (never into `main` and never force).
   Set these variables from the exact review/King receipt; do not infer pins
   from the latest branch tip.

   ```sh
   # CANDIDATE_REMOTE is the approved configured origin or mirror.
   # SOURCE_BRANCH is the original non-main branch; SHA and TREE are full reviewed pins.
   (
     set -eu
     case "$CANDIDATE_REMOTE" in origin|mirror) ;; *) exit 1 ;; esac
     test "$SOURCE_BRANCH" != main
     git check-ref-format "refs/heads/$SOURCE_BRANCH"
     git fetch --no-tags "$CANDIDATE_REMOTE" "refs/heads/$SOURCE_BRANCH:refs/heads/$SOURCE_BRANCH"
     test "$(git rev-parse --verify "refs/heads/$SOURCE_BRANCH^{commit}")" = "$SHA"
     test "$(git rev-parse --verify --end-of-options "$SHA^{tree}")" = "$TREE"
   )
   ```

   Stop on any failed command or comparison. Use the actual stored Git object
   graph, not replacement refs or grafts. If the original review base differs
   from live canonical main for an unlanded candidate, sync and re-review in the
   clean clone; do not reuse stale landing pins.

4. Initialize the fresh clone's normal hooks/dependencies from its verified
   canonical checkout as in WSL setup. For an **already-landed** reviewed SHA,
   provision a clean task snapshot via the existing `task:start` command:

   ```sh
   npm run --silent task:start -- <unique-slug> --base "$SHA" --deps ci --host <actual-host> --chat <native-id> --json
   # Switch to the exact worktreePath from the successful receipt.
   (
     set -eu
     test "$(git rev-parse --verify HEAD)" = "$SHA"
     test "$(git rev-parse --verify 'HEAD^{tree}')" = "$TREE"
     status=$(git status --porcelain)
     test -z "$status"
     node scripts/publish-main.mjs --sha "$SHA"
   )
   ```

   Verify clean HEAD and tree equal the reviewed commit before invoking the
   publisher. The full commit/tree, the live paired endpoints, and the existing
   protection proof still govern success. A stale base or unresolved previous
   publication is handled by the existing publisher; never force a remote ref.

5. For a **not-yet-landed** candidate, preserve the original reviewed source
   branch, not a newly invented branch/claim identity. In the new clone, check
   that branch out in a new managed linked worktree and adopt it with the
   existing `task:start -- --adopt <absolute-path>` procedure under the valid
   native identity. Use the ordinary scoped state check and existing
   `main:landing land` with exact reviewed main/incoming/tree/branch/chat pins
   (and the required ticket attempt fence). The new clean main can now accept
   the ordinary guarded landing. Publish its resulting exact commit from a
   clean task snapshot as above. If a valid claim or exact pin cannot be
   established, do not manufacture one; preserve the candidate for the existing
   owner/handoff/re-review flow.
6. Read both approved push endpoints back and record the actual outcome in King.
   A partial/unknown leg is not Done. Keep branch/PR delivery and other valid
   work moving; schedule backlog/old-worktree recovery separately. Do not
   delete, reset, prune, or re-register the damaged old fleet as part of this
   publication.

The cold-clone preparation (PEWORK-1584), already-landed publication (1585), and
unlanded fenced landing (1586) are separately testable automation packages.
Do not gate the existing smaller PE202 fixes on all three. No new publisher,
cross-clone lock, takeover heuristic, or alternate main update mechanism is
introduced by this procedure.

## Entrypoints and what each does

- `scripts/publish-main.mjs`: the only way to publish `main`.
- `scripts/mirror-ff.mjs`: compatibility command for the mirror leg. It checks the push endpoints and returns
  immediately if the mirror is already at the target. Any push goes through `publish-main` under the lease.
  Origin must contain the target and remain at the tip checked by the publisher.
- `.husky/pre-push`: a push that updates `refs/heads/main` of origin or mirror (by name or URL) is verified against
  the proof or **refused before any gate**. Every other push keeps the ordinary stamp-or-gate behaviour; for a `main`
  of some other remote the hook still exports `PH_HEAVY_REQUIRE_PROTECTION=1`, and with it `ph-heavy` never
  "continues unprotected": an unavailable lock, an exhausted `PH_LOCK_MAX_WAIT` (default 30 min) or a failed
  process-group registration prints `DEFERRED` and exits 75 with zero starts.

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
- The publisher resolves `git remote get-url --push --all origin` for every operation. The single push URL serves
  reads, fetches and pushes, including when the fetch URL differs. `pushurl` and URL rewrites count. The mirror
  transport is never modified.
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
- The outcome line is followed by the origin push transport report, including the keepalive decision for reads and
  fetches of the push URL. The report never contains the command itself.

Relation to the gate install: `scripts/install-git-hooks.js` (`scripts/lib/ssh-keepalive.mjs`, a separate change) writes a
repo-local `core.sshCommand` of `ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=40` when none is configured. The
two compose: where that value is present the publisher finds both options in the effective command, adds nothing and
reports `already-configured`; where it is not (a fresh clone, a custom command) the publisher's own 15/6 applies.

Known limits: an earlier `ServerAliveInterval=0` in the same command still wins over the appended option (OpenSSH uses
the first value given); it is now REPORTED as ineffective rather than hidden, not repaired, because rewriting arbitrary
command text is exactly what the policy refuses to do. The publisher uses the push URL for all live reads and object fetches, including checks between the legs. It
refuses multiple push URLs even if their tips agree, since a single push could partially succeed. It rechecks the
configured destinations before each push and after the CI wait.

The gate no longer runs inside the origin push (PEWORK-410): the pre-push hook only verifies the proof, so the
connection is not left idle for the length of the suite.

## Delivery receipt (PEWORK-390, read only)

"Delivered" is none of: landed on local main, an uploaded patch, a mirror-only sighting, or a CI job on another SHA.
`node scripts/delivery-receipt.mjs --ticket PEWORK-n --candidate <full sha> [--attempt n] [--github OWNER/REPO --run ID
--require "<job name or workflow file>" --workflow ci.yml --event push --branch main]` prints, for one candidate, what each endpoint (local main, origin, mirror) was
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
- `--workflow` (the workflow file, `ci.yml` or `.github/workflows/ci.yml`; the run title is never used), `--event` and
  `--branch` name the run that counts. A pass in a different workflow, event or branch is reported as such, never as a
  pass. With a branch expectation, truncated run or job inventories are unverified even when a returned row passed.
  Malformed inventories and mismatched run identities are unavailable; repeated job names cannot be chosen arbitrarily.
  Job reads use the attempt named by the run detail, not whichever attempt becomes latest during collection.
- It never fetches, so a remote tip whose objects this clone does not have cannot be related to the candidate and is
  reported `unverified`, not guessed; fetch first when that matters.
- The completion analyzer records failed, cancelled and timed-out CI runs, but no automatic watcher identifies an
  exact-SHA run that never starts or remains queued. The reconciliation workflow is manual-dispatch only. After
  publication, use the separate `pre-push mirror/main` SHA printed by `publish-main` or `mirror-ff` with the
  successful result and the published candidate SHA as two `delivery-receipt` invocations with `--github Bohdanus/ph
--require ci.yml --workflow ci.yml --event push --branch main`. Confirm `ci.access` is `direct`, `truncated` is false, each
  `testedSha` matches its requested SHA,
  and the required result is `passed`. Malformed/incomplete listings and rate limits never count as a pass. Missing, pending, failed or
  unavailable CI is an observation to hand off separately and never changes the publisher's already-reported delivery
  outcome.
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
  moving during the wait, unrelated candidate, and the opt-in `--until-delivered` wait against the real lease
  (delivered by the holder meanwhile, delivered in the instant the lease is won, lease freed, budget ended: zero gate and zero push of ours unless the lease is won and the landing commit is still undelivered under it).
- `scripts/__tests__/ph-heavy-protection.test.mjs`: the real `ph-heavy.mjs` and real lock with a counting
  command: zero starts when the lock is unavailable or the slot stays busy, or when process-group registration is
  refused or its identity is missing (a module hook forces `registerGroup` to fail in the real lock); controls prove
  non-publishing runs are unchanged; the hook marks only `main` pushes.
- `scripts/__tests__/publish-main-ssh.test.mjs`: the real `publishMain` and real Git against disposable bare repos
  reached through scp-style SSH URLs and a stub `ssh` on PATH that logs its argv and can drop the connection before or
  after the ref update or fail reads (POSIX only). Covers the argv of every origin and mirror call, a configured
  command and `core.sshCommand`, a `GIT_SSH` wrapper, non-SSH origin, push URL versus fetch URL, `insteadOf`, a drop
  before and after the update, an unreadable origin after the push (unknown: deferred, one push, no mirror push) and the
  rerun that follows. `ssh-origin-keepalive.test.mjs` is the policy on every platform.
- `scripts/__tests__/publication-batch.test.mjs`: one gate for the pair, with the real hook, real lease, two bare
  remotes and a counted `gate:push`: exact pinned-workflow precondition, real-hook receipt tampering, partial resume
  without replay, altered-workflow wait, failing gate, concurrent request, direct push refused, refused and
  lost-reply mirror leg, expired proof, changed destination, moved remote, merged histories.
- `scripts/__tests__/mirror-ff.test.mjs`, `publish-main.test.mjs` (the unit harness; it moves each of origin and mirror
  in turn during the CI wait to pin the re-read of both tips), `ci-push-guard.test.mjs`.

## Known limits (recorded by the independent review, not hidden)

- The hook is the one tracked in the worktree that pushes: a checkout older than PEWORK-410 still has the old hook,
  and `--no-verify` skips any hook (the dispatcher no longer honours `HUSKY=0`, see `scripts/__tests__/hook-dispatcher.test.mjs`).
  The proof is a convenience between cooperating processes, not a security boundary. Two clones publishing at once are still not serialised.
- The lease is per clone (git common dir). A killed publisher's lease is released at once (dead pid); a live holder is
  never displaced. PID reuse by an unrelated live process would hold it until that process exits.
- A GitHub re-run of an old main run keeps its original `created_at`, so one older than the lookback window is invisible.
- If the mirror main is ever updated without a `push` workflow run (`[skip ci]`), an unqualified candidate's
  pre-push wait stays `DEFERRED` (fail closed). The exact pinned workflow tree skips that wait, so its missing or
  pending run must be reported separately through the post-push evidence route above.
- An ambient `PH_HEAVY_HELD=1` in the pushing shell is believed by an unprotected run unless the whole-suite rule applies to its label (`test`, `test:e2e:unit`, `test:e2e:unit:coverage`; docs/TESTING.md, whole-suite exclusion). A protected run (`PH_HEAVY_REQUIRE_PROTECTION=1`) believes it only when a live slot holder is an ancestor process, also in CI. A platform without slots can prove nothing, so such a run is DEFERRED. A branch push's `gate:push` takes no slot at all.
- The keepalive covers origin in `publish-main.mjs` only.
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
