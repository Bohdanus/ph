# Orchestration v2: crash-safe landing, fair heavy-resource queue, worktree provisioning and ownership

**Status:** Proposed, not the live landing procedure. Check `npm run main:landing -- status --json`; while it reports `mode: legacy`, follow `docs/ORCHESTRATION.md` for operations.
**Historical baseline:** `bohdanus/ph` at `df8a37f2` (2026-11-27). This is not the canonical repository baseline. Re-verify every decision, file, and identifier against current `origin/main`; line numbers are deliberately absent (repo rule).
**Audience:** implementation agents. Each work package in §9 is self-contained and can be handed to one agent.
**Supersedes:** the recommendation "do not add a merge queue … or generic runtime-provisioning scripts" in `ORCHESTRATION_GOTCHAS_RESEARCH.md` (2026-11-10). That audit predates the evidence in §3 and §2.

---

## 0. How to use this document

1. Read §1 (decisions), §2 (diagnosis) and §4 (principles). They explain _why_ the work packages look the way they do.
2. Pick a work package from §9. Respect its dependencies (§10 gives the order and which packages can run in parallel).
3. Every package lists acceptance tests. **A package is not done until its fault-injection tests (§8) pass.** Reasoning about crash safety is not accepted as evidence in this repository; the previous month of troubleshooting shows why.
4. Items marked **UNVERIFIED** are assumptions that a spike (§11) must confirm before the dependent code is written. Do not skip spikes.

### Repository constraints that will fail your build if ignored

| Test (all under `scripts/__tests__/`)       | What it enforces                                                                                                                               | What you must do                                                                                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orchestration-command-references.test.mjs` | Every `npm run <script>` mentioned in `AGENTS.md`, `docs/ORCHESTRATION.md`, `docs/TESTING.md` must be a script defined in `package.json`.      | Add the `package.json` script in the same change as any doc mention. Remove doc mentions when you delete a script.                                        |
| `test-write-boundaries.test.mjs`            | Every test file that writes to the filesystem, opens a database or spawns a process must have a reviewed entry (`scope` + `patterns`).         | Add an entry for each new test file you create that spawns or writes. Scope must say that it uses temp directories only.                                  |
| `suite-budgets.test.mjs`                    | Spawn-heavy suites must declare a per-file `vi.setConfig({ testTimeout })`, and the value is pinned.                                           | Declare a budget in each new spawn-heavy test file and pin it where that test says.                                                                       |
| `docs-index.test.mjs`                       | Every tracked `*.md` must be listed in the `docs/README.md` index.                                                                             | Add this document and any new doc to the index in the same commit.                                                                                        |
| `e2e-run.test.mjs`                          | Pins the _current_ queue semantics, including "STARTS ANYWAY when another run holds the sentinel for too long" and "reclaims … gone" behavior. | WP3 deliberately **reverses** several of these. Replace them with the new contract (§6.1); do not delete coverage without replacing it. Say so in the PR. |

Other standing rules (from `AGENTS.md`) that apply to every package: work only in a task worktree under `.kilo/worktrees/`; never weaken a gate; never use `--no-verify`; commits need a `Chat:` trailer; no line numbers in prose or comments.

---

## 1. Decisions

| #      | Decision                                                                                                                                                                                                                                                                                                                                       | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **D1** | **Supported platforms for orchestration: macOS and Linux (WSL2 with the checkout on the Linux filesystem).** Windows-native becomes unsupported and is guarded (WP0). The operator will move the remaining Windows worktrees to WSL (about one hour; checklist in Appendix C).                                                                 | The repo already documents that PIDs and paths are not comparable across Windows/WSL runtimes (`docs/WINDOWS-GOTCHAS.md`). A Unix-only target lets us rely on kernel-released locks and process groups instead of PID guessing. macOS has never had a memory problem; the tight machine is Windows, where WSL is the intended direction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **D2** | **The e2e / heavy-command lock never makes a run fail, and never gives up waiting while the queue is healthy.** Healthy queue → wait your turn. Lock machinery broken (no perl, unwritable lock dir, unsupported filesystem) → run **unprotected**, loudly, and record it. The current "wait 10 minutes, then run anyway" behavior is removed. | Operator: "e2e gate must not block". Interpreted as: the lock must not become a failure mode of a merge gate (`TEST-FLAKES.md §10` records that failure and warns "Do not reintroduce that": an earlier version exited 4 when it could not get the lock). It must still serialize, because two concurrent e2e runs is the bug being fixed. **This design never exits non-zero because of the lock**, which honors that warning. It does reverse one other sentence in §10, that a run which "cannot get it — queue full, board unreachable, lease malformed — says so and starts anyway": a _full_ queue now waits; only a _broken_ one runs unprotected. If the operator instead wants a bounded wait, set `PH_LOCK_MAX_WAIT` (§6.1; default unlimited); the cost is that an e2e run then overlaps a long-running holder by choice. |
| **D3** | **Landing = atomic compare-and-swap on `refs/heads/main`.** No merge is ever performed in a shared worktree. Phase 1 keeps today's invariant exactly: the landed tree equals the reviewed tree, pinned to the exact `main` SHA. Automatic re-merge when `main` has moved is deferred (WP6) until there is data.                                | The operator has no appetite for relaxing review invariants and a month of hardening the current design did not stop the failures. Removing the shared mutable resource is the structural fix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **D4** | This document supersedes the 2026-11-10 "keep the existing workflow" recommendation.                                                                                                                                                                                                                                                           | See §2 RC5 and §3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **D5** | `main` stays checked out in one worktree, but that worktree becomes a **frozen, read-only mirror** that only the lander updates. Task worktrees stay under `.kilo/worktrees/`.                                                                                                                                                                 | Smallest change that makes wrong-directory writes fail at write time. Moving worktrees would touch nearly every doc and skill.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **D6** | **Recovery is automatic, idempotent and non-destructive.** The paid "Luna recovery agent" exception is retired once WP1 has soaked. Humans see only genuine merge conflicts.                                                                                                                                                                   | A recovery procedure that depends on an agent noticing an alert is itself a failure mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **D7** | **Programs over paragraphs.** Any rule in `AGENTS.md` / `docs/ORCHESTRATION.md` that can be enforced by a tool must be, and the prose is then deleted.                                                                                                                                                                                         | `ORCHESTRATION.md` is about 2,070 lines; the repo's own measurement is that 97 of 3,244 sessions (3.0%) ever opened it with a real read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **D8** | Agents on one machine are **cooperative, not adversarial.** Ownership tokens and freeze bits prevent accidents; they are not security boundaries.                                                                                                                                                                                              | Same-user processes can always bypass same-user controls. Do not spend complexity pretending otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

---

## 2. Diagnosis

Four user-reported problems share five root causes.

| Root cause                                                                                                                                                                                                                                                                                                                                                               | Shows up as                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| **RC1. The shared `main` worktree is used as the merge engine.** `main-landing.mjs` prepares the merge (`--no-commit --no-ff`) inside it, so a death mid-merge leaves `AUTO_MERGE` / `MERGE_HEAD` / a lease in a place every agent shares.                                                                                                                               | Problem 1 (hanging `AUTO_MERGE`, orphan leases)                  |
| **RC2. Mechanisms are advisory and give up.** The e2e lock times out after 10 minutes and proceeds; any board error proceeds; `CI=<anything>` skips it.                                                                                                                                                                                                                  | Problem 2                                                        |
| **RC3. Liveness is inferred, not enforced.** Bare `process.kill(pid, 0)`; chat recency; transcripts; `agents.last_pid` is written and never read.                                                                                                                                                                                                                        | Problems 1, 2, 4 (orphans, stolen locks, undisposable worktrees) |
| **RC4. Rules exist without a provisioning primitive.** No script creates a worktree; the main-worktree guard runs at commit time, after the damage (it says so in its own header).                                                                                                                                                                                       | Problem 3                                                        |
| **RC5. Recovery machinery grows without bound.** `main-landing.mjs` (2,287 lines), `merge-takeover-guard.mjs` (1,208), `main-worktree-guard.mjs` (531), `recover-stale-auto-merge.mjs` (437), `git-operation-state.mjs` (793), plus about 1,280 lines of alert tests. It changed by about 450 lines in the days between my two snapshots, almost all recovery hardening. | Month of troubleshooting without convergence                     |

A second structural cost sits in the landing procedure itself. The pins include `main`'s SHA, so **every landing makes every other ready candidate stale**; each must re-sync, re-review and re-run the full gates (including e2e). Landings are bursty: 412 first-parent merges in the fetched history, 26 on 2026-11-11, and 12 to 22 per day through mid-November. Under burst, work is redone repeatedly and agents are tempted to cut corners.

---

## 3. Evidence

All figures come from the repository's own documents or from commands run against the baseline SHA. Items marked (doc) were not re-derived.

### 3.1 Landing

- Landing runs in the designated main worktree: `land` in `scripts/main-landing.mjs` prepares the merge there, then `scripts/commit-reviewed-landing.mjs` commits from a private index snapshot. Hooks: `pre-merge-commit` refuses every direct merge; `post-merge` runs the claim release (`scripts/merge-release.mjs`).
- A lease directory (`LOCK_DIR` under the git common dir, `owner.json`, `owner-control.lock`, `alert-failures.log` + its own lock) tracks the owner. A detached watcher (`startWatcher`, `watch`) retries after 30 continuous minutes of the exact orphan-`AUTO_MERGE` marker by creating a replacement main worktree (`createReplacementMainWorktree`). Other cases need a human or the paid Luna agent (`takeover`, `release-stale`, `release-incomplete`, `clear-control-lock`).
- The docs record the gaps: fast-forward runs no blocking hook; `merge --squash -X ours` fires no event; a hook can be skipped by the committer; "the board is not a main-ref lock"; the watcher is unsupervised after readiness; `--confirm-owner-stopped` is an assertion that is never checked.
- Unrelated `AUTO_MERGE` worktrees accumulated: five on 2026-11-11, six on 2026-11-15 (doc).

### 3.2 e2e overlap (verified in `scripts/e2e-run/lock.mjs` and `index.mjs`)

Thirteen ways two e2e runs overlap on one machine. Their dispositions are in Appendix A. The four that matter most:

1. **Wait timeout then proceed.** `SwarmLock.acquire` returns `{acquired:false, reason:'contended'}` after `E2E_LOCK_TIMEOUT` (default 10 min) and the run goes ahead. A full suite is longer than that, so overlap is the expected outcome with three or more agents.
2. **`Boolean(env.CI)`** in `run()`. `CI=0` and `CI=false` skip the lock and the port allocation, and `playwright.config.ts` then switches to Playwright's CPU-based worker default and 2 retries (more RAM). `vitest.config.ts` uses `CI === 'true'`; the two disagree.
3. **Hard-killed wrapper.** The Playwright child is `detached` on POSIX; only SIGINT/SIGTERM are forwarded. After SIGKILL/SIGHUP/OOM, Playwright, Vite and Chrome survive while `isHolderAlive` (`process.kill(pid, 0)`) reports the holder dead, so the next run starts on top of the orphan.
4. **Any board error proceeds.** Exit codes other than 0 and 4 from `agent-board.mjs hold` return `reason:'unavailable'`. A failed lease renewal stops the timer for good with no retry.

Also unprotected by any lock: `npm run tsc` (`tsc -b`), `build`, `test` (vitest, 4 jsdom workers), `test:e2e:unit`, `gate:commit` (lint-staged, tsc, build; runs on every commit), `gate:push` (full vitest, then a second vitest for `test:performance`), `probe:console` (launches Chrome), `test:e2e:raw`. **The realistic RAM picture is N agents each running tsc, build, vitest and e2e at overlapping times, not N e2e runs.** Per-command memory is not measured anywhere in the repo (spike S3).

The board lives at `<git-common-dir>/agent-board/board.db` (SQLite, WAL), so it is shared by worktrees of one clone, not by separate clones.

### 3.3 Root-checkout writes

- No script runs `git worktree add` (HANDOFF §153 states this; I confirmed `scripts/` contains none). Worktree creation is prose in `AGENTS.md`.
- `scripts/main-worktree-guard.mjs` refuses commits in main/primary worktrees but states in its header: "It runs AFTER the edit, not before it."
- `kilo.jsonc` permissions match path globs and have no working-directory term (repo's own claim; spike S5 re-checks it).
- Measured by the repo on 2026-09-30 (doc): 1,398 `task` subagents rooted in the main checkout in 7 days, plus 22 Agent Manager `mode: 'local'` sessions editing it; 71 unattributable commits on main.

### 3.4 Ownership and disposal

- Board identity is the git branch. `agents.last_pid` and `agents.session_id` exist in the schema and are never read. `--agent` is an unauthenticated string.
- Liveness of a chat is inferred from `time_updated`, `session.directory` and message counts (`.skills/stale-worktree-reclaim.md`). A root read 3.4 h old had a last real message 21 h old and produced 22 stale candidates (doc).
- `dispose` can refuse the very session that asks (`derived-live-writer`; 35 sessions as of the docs). At-risk worktrees have no "reviewed, keep nothing" disposition.
- 43 directories under `.kilo/worktrees`, 31 with `.git` pointers to missing admin directories (2026-11-14, doc).

---

## 4. Design principles

- **P1. Remove shared mutable state instead of recovering it.** If a crash can leave a shared resource half-changed, the design is wrong. Mutations of shared state are single atomic operations (one ref update); everything else is private and disposable.
- **P2. Liveness is kernel-enforced.** Use file locks and process groups that the kernel releases or kills on death. Never decide "dead" from a bare PID probe, a timeout, or a transcript. Unknown never means dead.
- **P3. Every recovery action is idempotent and non-destructive.** Re-running it is always safe; anything it overwrites is first preserved under `refs/archive/…`.
- **P4. Failure is loud and recorded.** Any degraded mode prints one clear line and writes a machine-readable record. Silent fallthrough is a bug.
- **P5. The lock must not become a failure mode (D2).** Waiting is allowed; failing because of the lock is not.
- **P6. Tools, not prose (D7).** If a rule matters, a program enforces it at the earliest possible moment (write time beats commit time).
- **P7. Prove crash safety by killing things.** Every state-changing path has a named fault-injection point and a test that SIGKILLs the process there (§8).

---

## 5. Target architecture

```
 operator / host (Kilo, Codex, Copilot)
        │  npm run task:start -- <slug>   (or --adopt <host-created worktree>)
        ▼
 ┌──────────────────────────┐        writes: <worktree gitdir>/ph-owner.json, ph-activity
 │ task worktree            │◄────── hooks installed, base verified, path printed as JSON
 │ .kilo/worktrees/<slug>   │
 └───────────┬──────────────┘
             │  agent edits, runs gates:  npm run tsc|build|test|test:e2e
             │        └── every heavy command → ph-lock (class heavy / e2e)  [WP3]
             │  sync main into candidate, review, pin (unchanged)
             ▼
   npm run main:landing -- land --main-sha … --incoming-sha … --tree-sha … --branch … --chat …
             │
             ▼   (one short process; no shared worktree touched until step 9)
   1 verify pins  2 merge-tree  3 guard (findTakeovers)  4 commit-tree  5 reference-transaction token
   6 ──► git update-ref refs/heads/main NEW OLD     ◄── THE ONLY SHARED-STATE MUTATION (atomic CAS)
   7 converge main checkout (thaw → read-tree -m -u OLD NEW → freeze)   idempotent, healable
   8 merge-release (claims)   9 report
             ▼
   main worktree = read-only mirror [WP2]           refs/heads/main protected by reference-transaction hook [WP1d]
```

New components: `scripts/lib/ph-lock/` (WP3), `scripts/task-start.mjs`, `scripts/main-freeze.mjs`, `scripts/assert-worktree.mjs` (WP2), `scripts/lib/landing/` (WP1), `scripts/lib/ownership/` (WP4), `scripts/lib/platform.mjs` (WP0). Retired after soak (WP5): the lease directory, watcher, takeover family, `recover-stale-auto-merge.mjs`.

---

## 6. Component specifications

### 6.1 `ph-lock`: kernel-released queue for e2e and heavy commands (WP3)

**Goal.** At most one e2e suite at a time on a machine; bounded concurrency for other heavy commands; fair order; no stale lock ever; orphaned process trees are killed, not abandoned.

**Primitive.** `flock(2)` held by a tiny perl "keeper" process. Node has no flock, and perl ships by default on macOS and Ubuntu (UNVERIFIED on the operator's WSL image; spike S6 confirms `perl -MFcntl -e1` works there and inside each host's sandbox). The kernel releases the lock on any death of the keeper.

**Location.** The `suite`, `e2e` and `heavy` classes guard machine resources (CPU, RAM, the browser), so they are taken in TWO places, always in this order: the clone slot in `<git-common-dir>/ph-locks/` first, then the machine slot in `~/.ph-locks` (override `PH_MACHINE_LOCK_DIR`). Every actor of one clone therefore still meets on the clone slot, including a worktree on older code or a sandbox that cannot write the machine directory (those take the clone slot only), and the machine slot adds exclusion against other clones. The machine directory must be a real directory owned by the user and not writable by others, or it is skipped with a logged line; a failed check is retried on the next acquisition. The machine heavy pool is capped at the RAM-derived count whatever `PH_HEAVY_SLOTS` says. The `land` class guards one repository's `main` and uses the clone directory only. `PH_LOCK_SCOPE=clone` skips the machine slot. `PH_LOCK_DIR` overrides everything (one directory, all classes; the tests use it). `listHolders` reads both directories and creates nothing.

**Max-hold with several slots.** A keeper's max-hold watchdog starts when its slot is held; for a caller that still queues for more slots (the machine slot, or the next class of `acquireMany`) it is deferred and armed (`ARM`) only once the LAST slot is held, so queueing is never counted as holding and a waiting caller is never killed by its own lock. One `PH_LOCK_MAX_WAIT` budget covers all slots.

**Unprovable stale holders (Darwin).** Unchanged: a stale holder whose group still exists, or cannot be inspected, and whose identity cannot be proven is never dropped or signalled (a different start token on a live group is refused as well). The refusal now names the blocking record and the live member pids so the orphan can be stopped or the record removed by hand.

**Classes.**

| Class   | Capacity                                                         | Used by                                                                                                                       |
| ------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `e2e`   | 1                                                                | `npm run test:e2e*` via `scripts/e2e-run/`                                                                                    |
| `heavy` | `PH_HEAVY_SLOTS`, default `clamp(floor(totalmem GiB / 6), 1, 4)` | `tsc`, `build`, `test`, `test:performance`, `gate:*` (not a branch push's), `probe:console`, every e2e run (1)                |
| `land`  | 1                                                                | Mutating `main:landing` and `main:freeze` commands via `scripts/ph-land-command.mjs` (the CAS still supplies ref correctness) |

Default slot formula is a placeholder until spike S3 measures peak memory per command. **Acquisition order is fixed: `e2e`, then `heavy`.** A fixed total order prevents deadlock; never acquire in another order.

**Exclusive class (capacity 1).** One lock file per class. The keeper blocks in `flock(LOCK_EX)`. **Capacity > 1.** N slot files `heavy-0 … heavy-(N-1)` plus one blocking admission lock. A keeper enters that lock before scanning for a free slot and holds it until it gets one, so later arrivals cannot repeatedly overtake a waiter while all slots are occupied. It releases the admission lock immediately after taking a slot. Weights are not supported in v1: every command takes one slot.

**Keeper protocol** (stdin/stdout lines; implementation `scripts/lib/ph-lock/keeper.pl`, under 60 lines):

1. Open/create the lock file, then acquire. On success write the holder record `holders/<class>/<id>.json` (`{id, class, pid, startToken, cmd, cwd, branch, startedAt, pgid:null}`) and keep a second flock on that record file (its liveness = "keeper alive"). Print `ACQUIRED`.
2. `PGID <n>` registers the process group of the guarded suite.
3. `RELEASE` removes the record and exits.
4. **On stdin EOF, SIGTERM or SIGHUP** (parent wrapper died or was killed): if a group is registered, `kill -TERM -<pgid>`, wait up to 5 s polling, then `kill -KILL -<pgid>`; remove the record; exit. The lock is then released by the kernel.
5. **`maxHold` watchdog** (default 60 min, `PH_LOCK_MAX_HOLD`; the e2e `globalTimeout` is 45 min): same path as EOF, print `EXPIRED`. This is the only way a healthy-looking holder loses its slot, and it protects against a hung suite.

**Node API** (`scripts/lib/ph-lock/index.mjs`): `acquire(className, { onWait, signal })` → `{ release(), registerGroup(pgid), onLost(cb) }`. The default wait is unlimited while the queue is healthy (D2). An optional `PH_LOCK_MAX_WAIT` (duration, e.g. `45m`; unset = unlimited) is the operator's escape hatch: when it elapses during stale-reaper or slot admission, the caller proceeds **unprotected**, prints the unprotected line and records `lock: {status:'unprotected', reason:'max-wait'}`. It is off by default because it reintroduces overlap by choice. Once a slot is acquired, the mandatory final stale scan still completes before the command starts, even if that safety check extends wall time beyond the configured wait. While queued it logs, every 30 s, who holds the slot (read from `holders/`) and how long it has been held.

**`reapStale(className)`** runs before waiting and again after a slot is acquired, before the caller can start its command. It first takes a blocking common reaper mutex, then scans `holders/<class>/*.json` whose record-flock is **acquirable** (keeper dead). The second scan closes the race where a keeper dies after a waiter has passed its first scan but while the waiter is queued on a slot; that waiter can receive the kernel lock directly, so it must reap the old process group before returning a protected handle. The mutex prevents simultaneous reapers from mistaking each other’s probe flock for a live holder and admitting work before orphan cleanup finishes. If `pgid` is set and `pgrep -g <pgid>` finds members, send TERM then KILL to the group, then delete the record. If a probe cannot determine liveness, the acquirer reports unprotected rather than proceeding with an unknown orphan. This covers "keeper itself was SIGKILLed".

**Fair queue (PEWORK-949).** The kernel does not wake `flock` waiters in arrival order, so a long-waiting publication could be overtaken repeatedly. Every acquisition in a root now first takes a ticket, `<root>/tickets/<class>/<12-digit seq>.ticket` (JSON `{seq, id, pid, startToken, cmd, createdAt}`), created atomically (private temp file hard-linked to the final name, so a reader never sees a partial ticket and `EEXIST` makes concurrent creators retry with a fresh scan: numbers are unique and increase while any ticket is live; they restart at 1 only when the queue is empty). Only the lowest LIVE ticket starts its keeper and queues on the slot; the next waiter starts its keeper as soon as the head removes its ticket (when it holds the slot), so a release wakes a keeper that is already queued and there is no gap. A ticket is removed when the slot is taken, when the acquirer gives up (`PH_LOCK_MAX_WAIT`, which also bounds the wait for a turn), on any error, and on process exit. Liveness of a ticket owner uses the same process identity as holder records: the pid must exist and, when both are readable, its start token must equal the recorded one; a dead owner (or a reused pid) is skipped and its ticket removed, and a dead owner's ticket is removed by compare-and-delete (re-read, check the ticket id, then unlink), so a ticket a live waiter re-created under the same number is never removed. A ticket is never skipped for the age of its creation. The one weaker, second rule is a heartbeat: a LIVE but stopped owner (SIGSTOP, Ctrl-Z, a frozen VM) would hold the head forever while the slot is free, so every waiter refreshes the mtime of its own ticket on a timer (a quarter of the stale limit, 1 s to 15 s, from ticket creation until it is dropped, also while its keeper is queued; only a ticket that still holds the waiter's own id is touched). The mtime is only the carrier: observers never compare it with the wall clock. Each waiter remembers, per ticket id, the mtime it last saw and the MONOTONIC time it first saw it, and treats a ticket as stale only when the same mtime has stayed unchanged for `PH_LOCK_TICKET_STALE_MS` (default 60000, clamped to 5 s to 6 h) of monotonic time. A wall-clock step or a laptop sleep/wake (the monotonic clock does not run while asleep) therefore cannot make every ticket look stale at once and silently hand the order back to the kernel. A new waiter needs one stale limit of observation before it may pass a silent head. A stale ticket is skipped for turn-taking by the others and not deleted; when its owner resumes and beats again, the new mtime restarts the observation and it holds its original number if the file is still there, and a waiter whose file is gone is re-created at the back. The order of evidence is: process identity first (dead means removed), heartbeat staleness second (alive but silent for a full stale limit of monotonic time means passed over), creation age and wall-clock time never. The trade-off: a waiter that is merely blocked for longer than the stale limit (a very long synchronous stall) can be passed, and then two keepers may be queued on the slot; that is safe because the kernel flock still admits exactly one, it only costs that waiter its place. A ticket is re-created only when its file is gone; a file that exists but cannot be read keeps its place (replacing it would leave the unreadable original ahead of the replacement and wedge the line). Temp files `.tmp-<pid>-...` of dead creators are swept during scans (a creator that cannot be signalled, EPERM, is treated as alive). If ten replacement tickets in a row are never seen, the waiter logs one `[ph-lock] ticket queue: ...` line and continues without queue ordering (kernel lock only). A ticket that cannot be read or parsed, or carries no usable pid, cannot come from this code, so it is IGNORED (counted, not waited for): the line fails open to the previous kernel behaviour for that entry instead of deadlocking. If no ticket can be created at all (read-only directory) the acquirer proceeds without one. Actors on older code take no ticket and meet ticketed waiters on the kernel lock. Tickets are per root, so the clone slot and the machine slot each have their own line, taken in the usual order. The periodic wait line (and the `QUEUED` report) carries `position` and `queueLength` next to the holders; `ph-heavy` prints `... (held by <cmd>, queue position 2 of 4)`. Hold limits, timeouts and the wide-run guard are unchanged.

**Second lane for narrow runs: evaluated, not built.** A label in `SUITE_LABELS` (`test`, `test:e2e:unit`, ...) takes `suite` (capacity 1) and then `heavy`, so a focused `npm test` of a few spec files queues behind a 40-minute full run although the guard already says runs of up to `WIDE_RUN_FILE_LIMIT` spec files need no slot. The heavy pool itself is the RAM-derived count (3 on an 18 GiB, 11-core machine), so a full run holding `suite` plus one heavy slot leaves heavy capacity. The smallest lane is therefore no new class: let a run that names at most `WIDE_RUN_FILE_LIMIT` spec files and is not a gate skip `suite` and take one `heavy` slot only (still FIFO through the ticket line, so it also cannot starve). What is NOT known and must be measured before building it: peak CPU and RSS of a push gate at 65% workers (PEWORK-947) plus one narrow run against the machine budget, and whether the vitest guard can tell the file count before the slot is taken (it only sees it in `globalSetup`). Do not build it on a guess.

**Unprotected mode (P4/P5).** If perl is missing, the lock dir is unwritable or on an unsupported filesystem, or the keeper does not print `ACQUIRED`/`UNAVAILABLE` within 10 s: print one line (`[ph-lock] UNPROTECTED: <reason>; running without the queue`), record `lock: {status:'unprotected', reason}` in `.kilo/e2e-last-run.json`, and run. Exit codes are never affected by the lock. If the keeper dies after acquisition (`onLost`), the suite continues and the record notes `lock: lost`.

**Wrapper changes (`scripts/e2e-run/index.mjs`, `lock.mjs`).**

- Replace `SwarmLock` with `ph-lock`. Delete `isHolderAlive`, the renewal timer and the board `hold`/`unlock` calls for the e2e sentinel. Keep `defaultIdentity()` only if still useful for the holder record.
- Spawn the Playwright child in its own process group (already `detached`), call `registerGroup(child.pid)` immediately, and forward **SIGHUP** in addition to SIGINT/SIGTERM. A second SIGINT must still release (call `release()` before `process.exit`).
- **CI parsing:** `isCi(env) = env.CI === 'true' || env.CI === '1'`. Use one shared helper (`scripts/lib/ci-flag.mjs`, importable from the config files) in the wrapper (`run()`), `playwright.config.ts` and `vitest.config.ts` so they can never disagree again. Care is needed: `playwright.config.ts` reads `process.env.CI` truthily in several places (`retries`, `globalTimeout`, `workers` via `playwrightWorkerCount(Boolean(process.env.CI), …)`, `reporter`), and `src/__tests__/harness-integrity.test.ts` deliberately loads the config with `CI` deleted _and_ set, because a single reading cannot distinguish an unconditional guard from a conditional one. Convert only the CI-mode decisions above. **Do not touch** the guards the config intentionally keeps unconditional (committed `test.only` refusal, `failOnFlakyTests`): their comments explain why `!!process.env.CI` was the wrong predicate. Update the harness-integrity "set" readings to `CI=true` and add `CI=0` / `CI=false` as "not CI" cases.
- `E2E_SKIP_LOCK=1` and `--no-lock` remain, are logged, and are recorded in the run record. `E2E_LOCK_TIMEOUT` and `E2E_LOCK_POLL` are removed (a timeout-then-proceed is the removed behavior); `E2E_LOCK_LEASE` is removed with the lease. Keep the `--e2e-run-help` text accurate.
- `test:e2e:raw` (`playwright test`) and bare `npx playwright test` bypass the wrapper. `e2e/global-setup.ts` contains the visible-browser, origin, and report-opening refusals; these are not enforced by unimported files. Regular runs call `recordRawPlaywrightInvocation` from `e2e/global-setup/lock-warning.ts`; UI mode calls its UI-specific counterpart while loading `playwright.config.ts`, because UI mode returns before global setup. If neither CI nor `PH_E2E_LOCK_HELD=1` (set by the wrapper), the invocation prints a warning and is recorded without failing it (D2). Wrap `probe:console` in class `heavy` via `scripts/ph-heavy.mjs`.

**Heavy-command wrapper (`scripts/ph-heavy.mjs`).** `node scripts/ph-heavy.mjs <label> -- <command…>` acquires `heavy`, registers the group, runs the command, releases. **Re-entrancy:** if `PH_HEAVY_HELD` is set in the environment, run the command directly (so `gate:commit` → `npm run tsc` → … takes one slot). Roll out in two steps: (a) `test:e2e*` and `probe:console` only; (b) after S3 measurements, wrap `tsc`, `build`, `test`, `test:performance`, `gate:commit` and `gate:push`. Check the existing `tsc` guard (`scripts/tsc-guard.mjs`) still sees `tsc -b` invoked as before.

**Observability.** `npm run swarm -- status` (or a small `node scripts/ph-lock.mjs status`) lists current holders and waiters from `holders/`. Keep the board for file claims; it is no longer used for e2e.

### 6.2 Landing by compare-and-swap (WP1)

**Goal.** An agent dying at any instant can never leave `main`, its worktree or a lease in a state that blocks other agents. The only mutation of shared state is one atomic ref update.

**Fail-closed process supervisor.** Mutating `main:landing` and `main:freeze` CLI actions run through `scripts/ph-land-command.mjs`. It acquires the `land` slot, starts the operation behind the gated-command handshake in a detached process group, and registers that group before the worker can touch main. A lost lock stops the group; unavailable locking or failed group registration refuses the operation. The worker consumes its lock marker before starting descendants. The detached landing watcher starts in read-only monitoring mode without holding the slot; it acquires `land` and registers its detached process group only when it begins automatic recovery, so startup cannot deadlock behind the landing that starts it and recovery children cannot outlive the slot.

**Compatibility.** The command line does not change:

```
npm run main:landing -- land --main-sha <sha> --incoming-sha <sha> --tree-sha <sha> --branch <name> --chat <native-chat-id>
```

`status` and `status --json` keep working (extended with `mode` and `mainCheckout: { behind, frozen }`). The agent-side procedure in `.skills/worktree-merge-harvest.md` Step 6 (sync main into the candidate, review, pin, run gates, scoped `repo:state`) is unchanged, so the review invariants D3 requires are preserved. A mode flag selects the implementation: `PH_LANDING_MODE=legacy|cas`, default `legacy` until the soak (WP1b) passes, then `cas`.

**Algorithm (`scripts/lib/landing/land.mjs`, called from `land`).**

1. **Resolve and validate.** `resolvePaths(cwd)` (existing); designated-main identity check (existing); `requireNativeChatId` (existing). No lease directory is created.
2. **Optionally take the `land` queue slot** (WP1c; skip in WP1a). Landers are serialized for orderly converge; correctness does not depend on it.
3. **Verify pins**, all by object ids, no worktree: `refs/heads/main == --main-sha`; the candidate commit exists and `--main-sha` is its ancestor; `git merge-tree --write-tree --merge-base=<main-sha> <main-sha> <incoming-sha>` exits 0 (no conflicts) and prints a tree equal to `--tree-sha`; that tree differs from `main-sha`'s tree. Any failure exits **2** with a machine-readable reason, `retry: true` when only main moved ("main is now X; sync and re-run the gates").
4. **Run the takeover guard on the computed merge** using the existing export `findTakeovers({ cwd, head, incoming, resultTree })` from `scripts/merge-takeover-guard.mjs`. It already takes object ids rather than an index (spike S1 confirms it needs no `MERGE_HEAD`). A finding exits **3**.
5. **Build the commit:** `git commit-tree <tree> -p <main-sha> -p <incoming-sha> -F <msgfile>`. The message and trailers (`Branch:`, `Chat:`) must satisfy `commit-reviewed-landing-message-guard.mjs`; extract its validator/builder into the library and reuse it rather than re-implementing it.
6. **Write a one-shot landing token** (`<common-dir>/ph-landing/token`, random 128-bit, mode 0600, plus `expected-new`). Only the lander and the `reference-transaction` hook (WP1d) read it.
7. **`git update-ref -m "land <branch>" refs/heads/main <new> <main-sha>`** with `PH_LANDING_TOKEN` in the environment. This is the compare-and-swap: if `main` moved, git refuses and the lander exits **2** with `retry: true`.
8. **Converge the main checkout** (below), then call the existing `runMergeReleaseAfterLanding` (the `post-merge` hook no longer fires, because no merge command ran; this call replaces it and is `best effort, never fails the landing` like today's hook). For CAS, pass the replaced and new main tips as a pinned transition; claim cleanup releases only when the new tip is still the current base and its first parent is exactly the replaced tip, because `ORIG_HEAD` cannot prove an `update-ref` landing.
9. **Report** parents, tree, and trailers; delete the token. Exit 0. A converge that could not complete prints `converge: pending (<reason>)` and still exits 0: the landing succeeded, the mirror is merely behind.

**Converge (`scripts/main-freeze.mjs converge`, also `npm run main:converge`).** The designated main worktree is a read-only mirror (WP2), so converging it is lossless by policy (D5).

- Precondition: hold `ph-lock` class `land` (or a dedicated `converge` class) so only one converge runs.
- If `<main gitdir>/ph-converge.json` exists, a previous attempt died mid-way: **heal deterministically** with git reset --hard refs/heads/main after archiving anything dirty (WP4 snapshot to refs/archive/main-checkout/<timestamp>). Remove an old index.lock only when a dead orchestration marker identifies the interrupted writer and a process scan proves no live process still has that inode open; preserve it when age, ownership, or liveness is uncertain. The old mirror is frozen, carries no operator work by policy, and the converge path remains guarded by the land lock.
- **Residue heal (same lock, no landing token held).** Before changing the checkout, write ph-residue-recovery.json with the pinned main SHA, operation markers, phase, and owner identity. Archive dirty state before thawing. Only one identified operation with a non-null abortCommand() may be aborted automatically; then reset to the pinned main, freeze, and remove the marker. Overlapping, unrecognized, and deliberately non-abortable operations (including lone AUTO_MERGE and SQUASH_MSG) are archived and left frozen for inspection rather than reset. Resolve those manually, then remove the recovery marker and rerun converge. repo:state reports residue as main-merge-state until it is resolved. A SIGKILL at any journal phase resumes from the marker.
- If the checkout's index and worktree match the caller-supplied old SHA or a commit on main's first-parent chain, write `ph-converge.json` {old,new,startedAt,pid,processStartToken}; thaw (WP2); run git read-tree -m -u <old> <new>; freeze; delete ph-converge.json. A dirty or unrecognizable checkout follows the journaled heal path: archive any dirty state, then reset to `refs/heads/main` and freeze. If recovery fails, preserve the marker and evidence; a new landing refuses until recovery succeeds.
- If the main worktree's `HEAD` is detached (the installer supports a detached designated main), also `git update-ref --no-deref HEAD <new>` first (UNVERIFIED; spike S4).
- Self-healing triggers: end of every `land`, `main:landing status` (reports `behind`), `repo:state`, and `npm run main:converge`. Nobody needs to notice an alert.

**`reference-transaction` hook (WP1d).** Git runs it for _every_ ref update, including fast-forwards, `update-ref`, `branch -f`, `reset` and squash landings, which are exactly the shapes the current commit-time hooks cannot see (`pre-merge-commit` never fires for a fast-forward; `merge --squash -X ours` fires nothing). Add `reference-transaction` to `HOOKS` in `scripts/install-git-hooks.js`.

- Fast path in POSIX `sh` (no Node start-up): act only in the `prepared` state; read `<old> <new> <ref>` lines; unless `$ref` is `refs/heads/main`, exit 0 immediately. Performance matters because the hook runs on every ref write in every worktree.
- **No-op updates pass (`<old>` equals `<new>`).** This is a measured requirement, not a nicety: a hook that refuses every touch of `refs/heads/main` also refuses the no-op ref update that `git merge --abort` and `git reset --merge` perform, so a merge that the hook itself refused can never be cleaned up and leaves `MERGE_HEAD` and `AUTO_MERGE` behind, which is exactly the hanging state this design exists to remove (reproduced in S2 below; the fixed hook cleans up with `git merge --abort`).
- For `refs/heads/main` with `<old>` different from `<new>` (including creation, where `<old>` is all zeros, and deletion, where `<new>` is all zeros, so `branch -D main` is refused too): allow only when `PH_LANDING_TOKEN` equals the token file **and** `<new>` equals `expected-new`; or when `ALLOW_MAIN_COMMIT=1` is set exactly (the existing named operator override, logged to `<common-dir>/ph-landing/overrides.log`). Otherwise exit 1 with a message naming `npm run main:landing -- land` and, when the checkout has a `MERGE_HEAD`, also `git merge --abort`.
- Verified on Linux, Git 2.43 (spike S2): refused without the token are `update-ref`, `merge --ff-only`, `merge --no-ff`, `merge --squash` followed by `commit --no-verify`, `cherry-pick`, `commit --no-verify` and `reset --hard <other>`, each leaving `refs/heads/main` unmoved; with the token a fast-forward succeeds. Still UNVERIFIED and gating: the same table on Apple Git (macOS) and in WSL; the minimum Git version (`merge-tree --write-tree` needs Git 2.38+, `reference-transaction` 2.28+; add a version check to `npm run doctor:platform`, WP0); and the complete list of legitimate writers of `refs/heads/main` in this repo (scan scripts and `.skills/` for `update-ref`, `branch -f`, `merge --ff-only`, `pull` on main, sync flows) so none breaks.

**Crash matrix** (the heart of the design; each row is a fault-injection test, §8):

| Killed at                              | `refs/heads/main`                                 | main checkout                                      | Residue                               | Recovery                                                                                                                                              |
| -------------------------------------- | ------------------------------------------------- | -------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| any step 1–6                           | unchanged                                         | clean                                              | token file, unreachable commit object | none needed; token is overwritten by the next landing; `git gc` drops the object                                                                      |
| step 7 (atomic)                        | either unchanged or fully advanced; never partial | clean                                              | none                                  | none                                                                                                                                                  |
| after 7, before converge               | advanced                                          | behind (index/worktree = old tree), still frozen   | none                                  | next `land`/`status`/`main:converge` heals; nothing blocks other agents                                                                               |
| mid-converge (after thaw)              | advanced                                          | possibly partially updated, journaled freeze state | possibly stale index.lock             | converge resumes the marker, archives anything dirty, resets and re-freezes; an index lock is removed only after dead-owner and no-live-writer checks |
| after converge, before `merge-release` | advanced                                          | clean, frozen                                      | claims not yet released               | claims lapse by lease as they do today; `swarm:release-merged` can be re-run                                                                          |
| lander hangs (no death)                | unchanged until step 7                            | clean                                              | holds only the `land` ticket          | `maxHold` watchdog kills it and frees the slot                                                                                                        |

**What disappears:** `AUTO_MERGE` and `MERGE_HEAD` in main (nothing merges there), the lease directory, the watcher, the takeover family, the paid recovery agent, and the fast-forward/squash gaps.

### 6.3 Root-checkout write prevention (WP2)

Layered, because no single layer is airtight (D8). The first three are mandatory; layer 4 is per-host and depends on spikes.

1. **Provisioning: `npm run task:start`** (`scripts/task-start.mjs`). `npm run task:start -- <slug> [--base main] [--host kilo|codex|copilot] [--json]` creates `.kilo/worktrees/<slug>` on branch `task/<slug>-<yyyymmdd>` from the verified designated-main SHA (resolve via `main:landing status --json`, as `AGENTS.md` now requires), installs hooks (`scripts/install-git-hooks.js`), writes the ownership record (WP4), and prints the absolute path, branch and base SHA (JSON with `--json`, for hosts and briefs). Idempotent: re-running returns the existing worktree. **`--adopt <path>`** accepts a worktree a host already created (Codex worktree chats, Copilot "New Worktree", Kilo Agent Manager): it validates the path against `git worktree list --porcelain`, installs hooks and writes the ownership record without recreating anything. Reuse is idempotent only when the existing owner record's host and native chat ID match the request; conflicting ownership fails closed. Dependencies are not installed by default (`--deps ci|none`); note the existing trap that Vite does not walk up to ancestor `node_modules` (see `.skills/worktree-merge-harvest.md` Step 5). The agent brief header becomes the output of `task:start --json`; subagent briefs name `PH_WORKTREE`.
2. **Freeze (`scripts/main-freeze.mjs freeze|thaw|status`).** On the designated main worktree: remove the write bit from every tracked file and tracked directory, including tracked files matched by ignore rules, and from the checkout root; exclude .git, node_modules/ and .kilo/worktrees/. Keep .kilo/ and .kilo/worktrees/ writable for provisioning, while tracked content elsewhere under .kilo/ is frozen. Atomically write the full original-mode manifest before the first chmod; a killed freeze can be replayed from that journal without opening the mirror. Effect: a stray edit, file creation or deletion in the root fails immediately with EACCES at write time. This is the one control that closes the write side rather than reporting it afterwards. thaw/freeze are used only by converge, always in try/finally. status reports frozen|thawed|partial, including an unjournaled partial freeze when any tracked path is already read-only.
3. **`scripts/assert-worktree.mjs` via npm `pre*` scripts.** Add `pretest`, `pretsc`, `prebuild`, `predist`, `pretest:e2e`, `pretest:e2e:unit`, `pregate:verify`, `pregate:commit`, `pregate:push` (npm runs `pre<name>` automatically). It refuses with a one-line fix ("run `npm run task:start`") when the repository top level is the designated main or the primary checkout, unless `PH_ALLOW_MAIN_NPM=1`; it is skipped in CI. It also touches the activity file (WP4). It does not guard `npm install`/`ci`, which the root checkout legitimately needs.
4. **Per-host controls (spikes S5, S6, S7).** Deny edits under the root checkout while allowing `.kilo/worktrees/**`: Kilo `permission` globs with absolute paths (S5), Codex sandbox writable roots or a project config (S6), VS Code `files.readonlyInclude` and Copilot agent behavior (S7). Each spike ends with a recommendation and, where it works, a checked-in config plus a test; where it does not, a one-line note in the doc.
5. **Detective control.** `repo:state` (`scripts/repo-state-gate.mjs`) gains findings `main-checkout-dirty` and `main-checkout-thawed`, listing changed paths with mtimes so a human can attribute them. The existing commit-time guard (`scripts/main-worktree-guard.mjs`) stays as the floor.

**Layout change not made (D5).** Moving worktrees out of the root would let the whole root be frozen, but touches nearly every document and skill. Revisit after WP2 has soaked.

### 6.4 Worktree ownership, activity and disposal (WP4)

**Ownership record.** `<worktree gitdir>/ph-owner.json` (the per-worktree admin directory, so it lives and dies with the worktree): `{ schema, id, worktreePath(realpath), branch, createdAt, host, nativeChatId, token }`. `token` is a random 128-bit string kept in the file (mode 0600); presenting it (implicitly, by running from inside the worktree) is how the owner releases or disposes. It prevents accidents, not attacks (D8). Created by `task:start` / `--adopt`. `nativeChatId` uses the shapes already validated by `docs/CHAT-ID.md` / `requireNativeChatId`.

**Activity signal** (replaces transcript and recency guessing; the repo's own docs say "the fix is an activity signal rather than a longer TTL"): `lastActivityAt = max(mtime(<gitdir>/index), mtime(<gitdir>/logs/HEAD), mtime(<gitdir>/ph-activity))`. `ph-activity` is touched by `assert-worktree.mjs`, the commit hooks, and any `swarm` command run from that worktree. States: `active` (< 30 min), `idle` (< 4 h), `quiet` (≥ 4 h), `abandoned` (≥ 24 h **and** no process has its working directory inside the tree, checked with `lsof -a -d cwd +D`-style listing on macOS and `/proc/*/cwd` on Linux; any failure to check means "unknown", which is never `abandoned`).

**Disposal (`scripts/dispose-worktree.mjs`).**

- **Self-disposal works.** A caller running from inside the worktree it owns (record present, token readable) is authorized by the record; `derived-live-writer` (inferred from transcripts) is no longer consulted for the caller's own worktree. This removes the "refuses the asking session" deadlock (HANDOFF §216, §223).
- **Archive before removal.** Before removing any worktree that has unlanded or uncommitted work, snapshot it: build a commit of the whole working state (tracked and untracked, respecting `.gitignore`) using a **temporary index** (`GIT_INDEX_FILE`), parented on `HEAD`, and store it at `refs/archive/<yyyymmdd>/<branch>`. This touches neither the real index nor the shared stash stack (`git stash` stays banned). With the archive in place, "at-risk, reviewed, keep nothing" has a safe disposition: archive, then remove. Archives older than a configurable retention (default 90 days) can be pruned by `npm run dispose -- --prune-archives`.
- **Abandoned** worktrees (state above) can be archived and removed by `npm run dispose -- --abandoned`, with a mandatory `--dry-run` preview first. This stops the monotonic growth of dangling directories and branch-only refs.
- **Capacity report** (`node scripts/fleet-capacity-report.mjs`, PEWORK-1442) is the read-only first step when a volume runs low. It prints free bytes and inodes, classifies every registered worktree `disposable` or `preserve` with reasons, and ranks scratch directories by bytes. It removes nothing and takes no Git lock. A worktree is `disposable` only when it is published to origin main, clean, free of hidden index flags and operation markers, has no process in it, and has been idle for four hours; anything it could not read is preserved. Bytes are `du` of known scratch directories only, so shared APFS clones are counted once per copy (an upper bound). Remove what it lists only through `npm run dispose`, which archives before it removes. Its classification is stricter than `--abandoned` on content and looser on ownership: it does not need an owner record, so a `disposable` worktree without one still goes through the manual reclaim procedure.
- **Dangling directories** (a `.git` pointer to a missing admin directory; 31 recorded) are handled by a one-time operator-run cleanup in WP4c: tar each to a backup, then remove. The existing rule (never hand-edit `.git`, `gitdir` or `commondir`) stands.

**Board identity (WP4b, optional after the rest).** Make the board's `agent_id` for file locks derive from the ownership record id instead of the branch, so two writers/branch renames no longer alias. Needs a board migration; spike S9 first.

### 6.5 Platform guard and WSL migration (WP0)

- **`scripts/lib/platform.mjs`**: `assertSupportedPlatform(commandName)`. On `process.platform === 'win32'`, orchestration commands (`main:landing`, `task:start`, `main:converge`, `test:e2e*`, `swarm`, `dispose`) exit 1 with: "Windows-native is not supported for orchestration; use WSL (docs/WSL-SETUP.md)". A temporary `PH_ALLOW_WIN32=1` exists for the migration window; remove it with a stated date. Also refuse a WSL checkout located under `/mnt/<drive>/…`.
- **`npm run doctor:platform`**: prints runtime (macOS / WSL / Windows), Git version (needs ≥ 2.38), Node ≥ 24 (already required by `package.json`), `perl` + `Fcntl`, filesystem type of the lock dir, designated-main identity, hook installation, `core.hooksPath`.
- **Making WSL the default** (the operator's actual pain) is partly outside the repo: VS Code "Open Folder in WSL", terminal default profile, Codex's WSL setting, and the Kilo host. Spike S8 documents the exact settings per host and adds what can be checked in (e.g. `.vscode/settings.json`). The `win32` guard is the backstop: a mis-defaulted Windows session fails fast with the fix instead of corrupting state.
- Retire Windows-specific orchestration code only after the migration is confirmed finished; do not delete it in this package.

### 6.6 Deferred: gates inside the lane, automatic re-merge (WP6)

Not to be built until WP1 and WP3 have run for at least two weeks and the data justifies it. The sketch: `land:submit` enqueues a candidate; a lane worker builds an ephemeral worktree, merges the current `main`, runs `tsc`, build, unit (and e2e when labeled) under `ph-lock`, then CAS-lands. If `main` moved and the merge is conflict-free with disjoint file sets and the lane gates pass, it lands automatically; otherwise it bounces the candidate to its agent. This **relaxes D3's "landed tree equals reviewed tree"** and therefore needs a fresh operator decision.

---

## 7. Failure-mode matrix: e2e / heavy lock

| Event                                  | Result                                                                                    | Why it is safe                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------- |
| wrapper SIGKILL / OOM during suite     | keeper sees stdin EOF, kills the process group (TERM, then KILL after 5 s), lock released | kernel + keeper; no PID probe                       |
| keeper SIGKILL                         | lock released by kernel; next acquirer's `reapStale` kills the leftover group             | process-group ids are not reused while members live |
| host reboot / crash                    | all processes gone; lock files exist but are unlocked                                     | `flock` state does not persist                      |
| waiter dies while queued               | nothing to clean up                                                                       | waiting holds no state                              |
| holder hangs                           | `maxHold` (60 min) kills the group and frees the slot                                     | bounded                                             |
| perl missing / dir unwritable / bad FS | run unprotected, loud line, recorded                                                      | D2: never fail because of the lock                  |
| `CI=0` or `CI=false`                   | treated as not-CI (strict parse), lock used                                               | fixes the `Boolean(CI)` bug                         |
| two clones on one machine              | `suite`/`e2e`/`heavy` also take a machine slot; `land` stays per clone                    | documented; operator can opt in                     |

---

## 8. Test strategy

**Fault injection.** Library code reads PH_FAULT=<point>[:<mode>] (compiled out unless the variable is set; documented in the test helper only). Points: landing after-verify, after-commit-tree, before-update-ref, after-update-ref, converge-after-thaw, converge-after-read-tree, before-merge-release; residue recovery residue-after-journal, residue-after-archive, residue-after-thaw, residue-after-abort, residue-before-freeze, residue-after-freeze; freeze freeze-after-plan, freeze-after-entry; lock after-acquire, before-group-register, mid-suite.

**Invariants (each is a test).**

- **I1.** `refs/heads/main` is always either unchanged or a complete landing whose parents, tree and trailers equal the pins.
- **I2.** After a crash in a recoverable landing, freeze, or known single-operation residue path and one main:converge, the main worktree has no Git-operation markers or index.lock, is frozen, and git status is clean. Ambiguous or non-abortable operation state is archived and preserved frozen for manual resolution; recovery must never reset it automatically.
- **I3.** After SIGKILL of the wrapper, the guarded process group is dead within 10 s and the next waiter acquires within 10 s.
- **I4.** Two concurrent `test:e2e` wrappers (a fake suite that sleeps and records start/end timestamps) never have overlapping runs; with `E2E_SKIP_LOCK=1` they do (proves the test can fail).
- **I5.** A write to a tracked file or a new file in a frozen root fails with `EACCES`, and `git status` is unchanged by freezing.
- **I6.** With `perl` removed from `PATH`, an e2e run proceeds, prints the unprotected line, records it, and its exit code equals the suite's.
- **I7.** A landing with stale pins exits 2 with `retry: true`, changes nothing, and leaves no residue.
- **I8.** `git update-ref refs/heads/main …`, a fast-forward and a `merge --squash` commit on main are refused by the hook without the token (once WP1d lands).
- **I9.** After a merge --no-ff in the main worktree that the hook refused, git merge --abort succeeds, no MERGE_HEAD or AUTO_MERGE remains, refs/heads/main is unmoved and git status is clean (proves the hook passes no-op updates). The same holds when the operation is abandoned instead of aborted and main:converge runs. Every journal/freeze crash point resumes; ambiguous AUTO_MERGE and non-abortable SQUASH_MSG states are archived and preserved, never reset.
- **I10.** Freezing, converging across a commit that adds, deletes and moves files and directories (including a new nested directory and a mode change), re-freezing and converging back leaves `git status` clean and the tree equal to the target commit, run as a non-root user (root ignores permission bits, so a root-run test proves nothing).

**Shadow soak (WP1b).** With `PH_LANDING_MODE=legacy`, after each real landing, a shadow step re-runs steps 3–5 of the new algorithm read-only and logs `shadow-ok` or a diff (same parents, same tree, same message). Flip the default to `cas` only after at least 10 consecutive `shadow-ok` landings and no I1–I10 failure.

**Repository test constraints** from §0 apply to every new test file.

---

## 9. Work packages

Each card: goal · depends · files · steps · acceptance · non-goals · rollback.

### WP0: Platform guard and `doctor:platform`

- **Goal:** Windows-native orchestration fails fast; supported-environment checks exist.
- **Depends:** none. **Do first** (small, enabling).
- **Files:** new `scripts/lib/platform.mjs`, `scripts/doctor-platform.mjs`; entry points `scripts/main-landing.mjs`, `scripts/e2e-run.mjs`, `scripts/agent-board.mjs`, `scripts/dispose-worktree.mjs`, the new `task-start` and `main-freeze` scripts; `package.json` (`doctor:platform`); `docs/WSL-SETUP.md`, `docs/WINDOWS-GOTCHAS.md`.
- **Acceptance:** unit tests with injected `platform`; message names the fix; `PH_ALLOW_WIN32=1` bypass is logged; `doctor:platform` reports Git < 2.38 as a failure.
- **Non-goals:** deleting Windows code paths.
- **Rollback:** revert; no data change.

### WP1: CAS landing, converge, hook

- **Goal:** §6.2. **Depends:** WP0. **Sub-steps:** 1a library + `cas` mode (flag default `legacy`); 1b shadow soak; 1c `land` queue slot (needs WP3 `ph-lock`) and flip default to `cas`; 1d `reference-transaction` hook; 1e extended `status`.
- **Files:** new `scripts/lib/landing/`; `scripts/main-landing.mjs` (dispatch by mode; reuse `resolvePaths`, `requireNativeChatId`, `runMergeReleaseAfterLanding`); `scripts/merge-takeover-guard.mjs` (export what the lander needs if not already exported); `scripts/commit-reviewed-landing-message-guard.mjs` (extract validator); `scripts/install-git-hooks.js` (`HOOKS`); new `.husky/reference-transaction`; `scripts/main-freeze.mjs converge` (from WP2; implement `converge` first if WP2 is not ready, with freeze/thaw as no-ops).
- **Acceptance:** I1, I2, I7, I8, I9; crash-matrix tests for every row; the existing `main-landing-alert`, `main-worktree-guard`, `merge-takeover-guard*` suites still pass unchanged in `legacy` mode.
- **Non-goals:** changing review/pin semantics; touching candidate-side sync merges; deleting legacy code (that is WP5).
- **Rollback:** `PH_LANDING_MODE=legacy`; the hook is removed by re-running the installer without it.

### WP2: Provisioning, freeze, assert-worktree, detective

- **Goal:** §6.3. **Depends:** WP1 (`converge` uses thaw/freeze); WP4 for the ownership record (write it behind a feature check until WP4 lands).
- **Files:** new `scripts/task-start.mjs`, `scripts/main-freeze.mjs`, `scripts/assert-worktree.mjs`; `package.json` (`task:start`, `main:converge`, `pre*`); `scripts/repo-state-gate.mjs`; `docs/ORCHESTRATION.md` "Worktrees"; host config files per spikes.
- **Acceptance:** I5, I10; `task:start` is idempotent and `--adopt` validates against `git worktree list --porcelain`; `assert-worktree` refuses in main/primary and passes in a task worktree and in CI; freeze leaves `git status` clean.
- **Non-goals:** relocating worktrees; `node_modules` provisioning by default.
- **Rollback:** `main-freeze thaw`; remove `pre*` scripts.

### WP3: `ph-lock`, e2e wrapper, heavy wrapper

- **Goal:** §6.1. **Depends:** WP0. **Independent of WP1**, so it can run in parallel with it.
- **Files:** new `scripts/lib/ph-lock/` (`keeper.pl`, `index.mjs`), `scripts/ph-heavy.mjs`, `scripts/lib/ci-flag.mjs`; `scripts/e2e-run/index.mjs`, `lock.mjs`, `process-tree.mjs`; `playwright.config.ts`, `e2e/global-setup/worker-policy.ts`, `vitest.config.ts`; `scripts/__tests__/e2e-run.test.mjs` (replace the queue contract); `package.json`; docs listed in §12.
- **Steps:** 3a `ph-lock` + chaos tests; 3b e2e wrapper on `ph-lock` + CI flag; 3c `probe:console` + `raw` warning; 3d heavy wrapper for `test`/`tsc`/`build`/`gate:*` after spike S3.
- **Acceptance:** I3, I4, I6; "wrapper SIGKILL leaves no browser or Vite process"; CI parsing table test (`true`, `1` → CI; `0`, `false`, empty → not CI).
- **Non-goals:** weighted slots; memory-aware admission (revisit after S3 data).
- **Rollback:** `E2E_SKIP_LOCK=1` per run; revert wrapper change.

### WP4: Ownership, activity, disposal, archive

- **Goal:** §6.4. **Depends:** WP2 (record creation); can start the library earlier.
- **Files:** new `scripts/lib/ownership/`; `scripts/dispose-worktree.mjs`, `scripts/worktree-inventory.mjs` and `scripts/lib/worktree-inventory/`; `scripts/repo-state-gate.mjs`; docs.
- **Steps:** 4a record + activity + states; 4b self-disposal + archive-before-removal + `--abandoned`; 4c one-time dangling-directory cleanup (operator-run, backups first); 4d (optional) board identity migration after S9.
- **Acceptance:** archive snapshot restores byte-identical content in a temp repo and does not change the real index or `refs/stash`; self-disposal succeeds from inside the owned worktree; dispose of an unknown-liveness worktree is refused.
- **Non-goals:** authenticating agents (D8); transcript-based liveness.

### WP5: Retire legacy machinery and shrink the docs

- **Goal:** delete what the new design makes dead; make docs shorter than the code they describe.
- **Depends:** WP1 and WP2 soaked (≥ 2 weeks in `cas` mode with no I1–I10 regression).
- **Files:** remove the lease directory, watcher, `takeover`, `release-stale`, `release-incomplete`, `clear-control-lock`, `heartbeat`, failure-log locks from `scripts/main-landing.mjs`; delete `scripts/recover-stale-auto-merge.mjs` and its test and the `repo:state:recover-auto-merge` script (keep read-only detection of historical `AUTO_MERGE` in feature worktrees); drop the Luna exception from `AGENTS.md` and `docs/CODEX-ORCHESTRATION.md`; trim `docs/ORCHESTRATION.md` (§12).
- **Acceptance:** all suites pass; `orchestration-command-references` passes; `docs-index` passes; a repo-wide grep for the removed commands finds only history notes.
- **Rollback:** this package is the only one that is expensive to revert; do not merge it before the soak criterion is met.

### WP6: Deferred (see §6.6)

---

## 10. Order and parallelism

```
WP0 ──► WP1 (1a,1b) ───────────────► WP1c,1d ─► WP5
   │                    ▲                 ▲
   └──► WP3 (3a,3b) ────┘ (ph-lock)       │
        WP3c,3d ─────────────────────────┘ (independent)
WP1 ──► WP2 ──► WP4 ──► WP4c
```

**Safe parallel pairs:** WP1 with WP3 (disjoint files except `package.json` and `scripts/install-git-hooks.js`). Claim `package.json` and `scripts/install-git-hooks.js` on the board (`npm run swarm -- hold <path>`) and keep those edits to a few lines each. WP2 and WP4 both touch `scripts/repo-state-gate.mjs` and `scripts/dispose-worktree.mjs`: run them sequentially.

**Value order if only some can ship:** WP1 (removes the disaster class) → WP3 (removes the RAM bug) → WP2 (stops wrong-directory writes) → WP4 → WP5.

---

## 11. Spikes (each ends with a written decision in the PR)

| #      | Question                                                                                                                                                                                                                                  | How                                                                                                                                                             | Blocks             |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| **S1** | Can `findTakeovers` and the message-guard validator run on object ids with no `MERGE_HEAD` or index?                                                                                                                                      | Call them from a scratch script against a temp repo; list what must be extracted.                                                                               | WP1 steps 4–5      |
| **S2** | Does `reference-transaction` fire for `update-ref`, fast-forward, squash, `branch -f`, `reset`? Is it skipped by `--no-verify`? Minimum Git version incl. Apple Git on the macOS machine? Which legitimate flows write `refs/heads/main`? | Temp-repo experiments on macOS and WSL; grep `scripts/` and `.skills/` for writers of main.                                                                     | WP1d               |
| **S3** | Peak memory per heavy command (`tsc`, `build`, `test`, `test:performance`, `test:e2e`, `probe:console`) and per-run process count.                                                                                                        | `/usr/bin/time -v` (Linux) / `-l` (macOS) plus periodic `ps` sampling on both machines; record in this document. Also record WSL's memory limit (`.wslconfig`). | WP3d slot defaults |
| **S4** | Behavior of `git update-ref` on a checked-out branch; `read-tree -m -u OLD NEW` with attached vs detached designated main; is `chflags uchg` worth it on macOS?                                                                           | Temp-repo experiments.                                                                                                                                          | WP1 converge, WP2  |
| **S5** | Does Kilo's `permission` engine match absolute paths so edits under the root can be denied while `.kilo/worktrees/**` is allowed? (The repo's docs say it cannot see the working directory.)                                              | Read Kilo docs/source; test with a scratch `kilo.jsonc`.                                                                                                        | WP2 layer 4        |
| **S6** | In Codex (and Kilo, Copilot) sandboxes: can a command write `<git-common-dir>/ph-locks` and spawn `perl`? Can Codex restrict writable roots to the task worktree?                                                                         | Run a probe script inside each host's session on macOS and WSL.                                                                                                 | WP3, WP2           |
| **S7** | Do VS Code `files.readonlyInclude` and Copilot agent mode refuse edits to the root checkout?                                                                                                                                              | Scratch workspace test.                                                                                                                                         | WP2 layer 4        |
| **S8** | Exact per-host settings that make WSL the default on the Windows machine (VS Code remote, terminal profile, Codex WSL setting, Kilo).                                                                                                     | Read host docs; test on the machine; add checked-in settings where possible.                                                                                    | WP0                |
| **S9** | What does moving board identity from branch to ownership id break (`swarm` claims, `merge-release`, tests)?                                                                                                                               | Read `scripts/lib/agent-board/db.mjs` and `scripts/merge-release.mjs`; list migration steps.                                                                    | WP4d               |

### 11.1 Results already obtained (Linux, Git 2.43, Node and perl 5.38; scratch repos, not the real project)

These were run while writing this document so that the two load-bearing claims were not left as theory. They answer part of S2, S4 and S6 on **one** platform; the macOS and WSL runs are still required, and the real-project runs (hosts' sandboxes, the real hooks) are still required. Treat every item as evidence for the design, not as a substitute for the spike's PR.

| Spike | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Consequence for the design                                                                                                                                                                    |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S4    | `git merge-tree --write-tree`, `commit-tree` and `update-ref refs/heads/main NEW OLD` work while `main` is checked out in another worktree; a stale `OLD` is refused and leaves `main` untouched.                                                                                                                                                                                                                                                                                                                                                                                    | The CAS landing (§6.2) is mechanically sound.                                                                                                                                                 |
| S4    | `git read-tree -m -u OLD NEW` brings a checked-out `main` to `NEW`, including files added and deleted (a deleted directory disappears, a new nested directory appears) and a mode change (renames were not tested separately; git treats them as delete plus add); converging back from `NEW` to `OLD` also leaves a clean `git status`.                                                                                                                                                                                                                                             | Converge works as specified.                                                                                                                                                                  |
| S4    | Run as a non-root user: with tracked files, every directory that contains a tracked file and the checkout root made non-writable, edits, creations (root and subdirectories) and deletions all fail with `EACCES`, while `.kilo/` (ignored) stays writable and `git worktree add` under `.kilo/` works; `git status` is clean when frozen, thawed and re-frozen; a new nested directory created by a converge is protected after the re-freeze. **`read-tree -m -u` on a frozen checkout fails (`unable to unlink`, exit 128), so thaw before converge is mandatory**, as specified. | Freeze, thaw and converge ordering is right; add test I10. (A root-run test ignores permission bits and proves nothing.)                                                                      |
| S2    | The hook sees `refs/heads/main` for `update-ref`, `merge --ff-only`, `merge --no-ff`, `merge --squash` plus `commit --no-verify`, `cherry-pick`, `commit --no-verify` and `reset --hard`; each is refused without the token and leaves `main` unmoved; `--no-verify` does not skip it; `branch -f main` is refused by Git itself while `main` is checked out; task-branch commits, `refs/remotes/*` updates and `worktree add` are unaffected.                                                                                                                                       | WP1d closes the fast-forward, squash and `--no-verify` gaps.                                                                                                                                  |
| S2    | **A hook that refuses all updates to `refs/heads/main` also refuses `git merge --abort`**, because abort performs a no-op ref update; a refused `merge --no-ff` then leaves `MERGE_HEAD` and `AUTO_MERGE` with no way to clean up. Passing updates where `<old>` equals `<new>` fixes it: the refused merge aborts cleanly, `main` unmoved, `git status` clean, while real updates are still refused.                                                                                                                                                                                | Spec amended in §6.2 (no-op passthrough, residue heal, I9). Without this the hook would have manufactured the incident it prevents.                                                           |
| S6    | A perl keeper that takes `flock(LOCK_EX)` on a lock file, reads `PGID <n>` from its stdin, and (by design) on stdin EOF, SIGTERM, SIGHUP or an alarm kills that process group (only the stdin-EOF path was exercised; the signal and `maxHold` alarm paths are still to be tested): with a Node wrapper spawning it and a detached `sleep` as the guarded suite, a second keeper blocked while the wrapper was alive; after `SIGKILL` of the wrapper the second keeper acquired the lock in about 1.4 s and the guarded process group was dead.                                      | I3 is achievable with the stock perl and no Node native module. Still unverified: macOS, WSL, and permission to run perl and write the lock directory inside each host's sandbox (S6 proper). |

The S4 scratch repository had no tracked files under `.kilo/`. In the project repository, `.kilo/` contains tracked docs and skills despite ignore rules; the implementation and its regression fixture freeze those tracked paths while preserving `.kilo/worktrees/` as the writable task container.

**Open after the scratch experiments:** at the time of those runs, the keeper's SIGTERM, SIGHUP and `maxHold` paths, detached designated-main converge, admission-lock fairness under many waiters on macOS, `chflags uchg` on macOS, and S1, S3, S5, S7, S8 and S9 remained untested. The WSL implementation checks below now cover the keeper signals and `maxHold` on this host; the remaining platform and host spikes stay open.

### 11.2 Implementation evidence (WSL, 2026-11-29)

These checks ran in the actual repository worktree. They update the scratch-only status above; they do not establish behavior on macOS or inside editor/model sandboxes.

- **Host:** WSL 2 Linux `6.18.58.1-microsoft-standard-WSL2`, Git `2.53.0`, Node `v24.22.3`, Perl `5.40.1`; WSL reported 7.6 GiB memory and 2.0 GiB swap.
- **Keeper:** `npm run test -- scripts/__tests__/ph-lock.test.mjs --maxWorkers=1` passed 31/31, including keeper SIGTERM/SIGHUP, max-hold cleanup, wrapper death and stale-group reaping.
- **E2E runner:** `npm run test -- scripts/__tests__/e2e-run.test.mjs --maxWorkers=1` passed 54/54, including persistence of a lock-setup failure reason in the run record.
- **Integration:** `npm run gate:push` passed on the candidate tree in 11m47s. `/usr/bin/time -v` recorded 3,255,148 KiB maximum RSS for the gate invocation and zero swap operations. This is one aggregate gate measurement, not the per-command `tsc`, build, test, performance, e2e and probe matrix requested by S3.
- **Tracked-file freeze:** as non-root `dev`, the designated main checkout directory was mode `555`, and tracked `package.json` and `src/App.tsx` were mode `444`; `test -w` denied writes to them. The ignored `WORKTREES.json` remains writable because inventory generation writes it to the main checkout; `.kilo/worktrees/` remains the writable task container. This freeze evidence covers tracked source and those metadata exceptions, not all ignored files.

**Still open:** macOS/Apple Git; detached designated-main converge; admission fairness under many waiters on macOS; Codex, Kilo and Copilot sandbox access to Perl and the shared lock directory (S6); Kilo permission matching (S5); VS Code/Copilot read-only enforcement (S7); exact host defaults (S8); the S9 board migration review; and per-command S3 memory/process samples.

---

## 12. Documentation and agent-instruction changes

- `docs/TESTING.md` ("The optimisation: a queue, which is only a queue"), `e2e/README.md` ("The queue: advisory, and never a gate"), `docs/ORCHESTRATION.md` ("The e2e queue is … advisory — never a gate") and `TEST-FLAKES.md` (§10, the paragraph "The lock is not what fixed it" with its "Do not reintroduce that" warning, and the `scripts/e2e-run.mjs` entry in §15 "Files" that says "waited on but never fatal — a run that cannot have the queue runs anyway"): replace with the D2 contract: waits in a fair queue, never fails a run because of the lock, runs unprotected loudly when the machinery is broken. Keep §10's real lesson (the own-server guarantee is the port, not the lock) and state explicitly which sentence is reversed (a full queue now waits instead of "starting anyway") and which is preserved (the lock never exits non-zero). §14 changes only if the lock suites' budgets change (`suite-budgets.test.mjs`).
- `AGENTS.md`: replace the worktree and landing bullets with `npm run task:start`, `npm run main:landing -- land …`, and "main is a read-only mirror". Delete the 15-minute/30-minute/4-hour alert text and the Luna exception after WP5. Keep it short; every deleted sentence must be replaced by a program that enforces it.
- `docs/ORCHESTRATION.md`: replace "Main landing ownership and deadlock recovery" and "Landing" with a short description of the CAS lane; trim "Worktrees"; replace "Removal goes through one program" and "`derived-live-writer` can refuse the session that is asking" with the ownership/archive text. Keep the content on `repo:state`, branches and the swarm board that remains true.
- `docs/CODEX-ORCHESTRATION.md`: delete "Main landing recovery".
- `docs/WSL-SETUP.md`, `docs/WINDOWS-GOTCHAS.md`: mark Windows-native as unsupported for orchestration.
- `ORCHESTRATION_GOTCHAS_RESEARCH.md`: add a banner that its "no merge queue / no provisioning scripts" recommendation is superseded by this document.
- `.skills/worktree-merge-harvest.md` Step 6, `.skills/hard-merge.md`, `.skills/stale-worktree-reclaim.md`: update to the new commands. `docs/README.md`: index this document.

---

## 13. Non-goals

- A semantic-conflict gate, CRDT editing, or an agent scheduler.
- Authenticating agents against each other (D8).
- Windows-native support for any orchestration command (D1).
- Relocating worktrees outside the repository root (D5).
- Relaxing the "landed tree equals reviewed tree" rule (deferred to WP6 and a new decision).
- Changing the candidate-side review procedure.

---

## Appendix A: e2e overlap paths and where each is closed

| #   | Path                                                            | Closed by                                                                           |
| --- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | Wait timeout elapses, run proceeds                              | WP3: no timeout while healthy; `maxHold` only for hung holders                      |
| 2   | Board unreachable → proceed                                     | WP3: board no longer involved; failures become explicit unprotected mode (recorded) |
| 3   | `E2E_SKIP_LOCK=1` / `--no-lock`                                 | Kept deliberately; logged and recorded                                              |
| 4   | `Boolean(CI)` true for `CI=0`/`false`                           | WP3: strict parse shared by wrapper, Playwright and Vitest configs                  |
| 5   | `test:e2e:raw`, bare `npx playwright test`                      | WP3c: warning + record (cannot fail, D2)                                            |
| 6   | `probe:console` launches Chrome unlocked                        | WP3c: wrapped in `heavy`                                                            |
| 7   | Renewal failure drops the lock                                  | WP3: no renewal exists; the lock is the open `flock`                                |
| 8   | Wrapper hard-killed; orphan survives                            | WP3: keeper kills the group on EOF; `reapStale` as backstop                         |
| 9   | Bare `kill(pid, 0)`; PID namespace mismatch                     | WP3: no PID probing; D1 removes cross-runtime cases                                 |
| 10  | Separate clones / `AGENT_BOARD_DIR` → separate locks            | `PH_LOCK_DIR` opt-in for a shared directory                                         |
| 11  | Stampede at timeout                                             | WP3: fair blocking acquire; no timeout wake-ups                                     |
| 12  | `tsc`/`build`/`vitest`/gates unlocked                           | WP3d: `heavy` class after S3 measurements                                           |
| 13  | Mirror workflow's `git push` runs full pre-push vitest unlocked | WP3d: `gate:push` wrapped; the pre-push hook inherits the slot                      |

## Appendix B: documented incidents and where each is addressed

| Incident / gap                                                            | Package                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------- |
| Orphan `AUTO_MERGE`, orphan leases, dead owner mid-landing                | WP1 (eliminated)                                  |
| Fast-forward and `merge --squash -X ours` landing shapes ungated          | WP1d                                              |
| `--confirm-owner-stopped` is an unchecked assertion; paid recovery agent  | WP1 / WP5                                         |
| Stale pins forcing repeated re-review under bursts                        | WP1 (ordering), WP6                               |
| Subagent fan-out rooted in main; main-worktree guard fires after the edit | WP2                                               |
| No worktree provisioning; host-specific base-branch picker traps          | WP2 (`task:start`)                                |
| Hooks silently missing in worktrees                                       | WP2 (`task:start` installs; already partly fixed) |
| Wrong runtime / Windows-WSL PID and path mismatches                       | WP0                                               |
| `derived-live-writer` refuses the asking session                          | WP4                                               |
| Liveness guessed from chat recency; `last_pid` never read                 | WP4                                               |
| At-risk worktrees that can never be disposed; accumulating refs and dirs  | WP4                                               |
| e2e overlap (13 paths)                                                    | WP3 (Appendix A)                                  |
| Shared stash stack, foreign staged index, `git add -A` reverts            | Out of scope here; commit-time guards remain      |

## Appendix C: Operator checklist, move the remaining Windows worktrees to WSL (about one hour)

Do this from WSL against a WSL-native clone (`~/src/ph`, per `docs/WSL-SETUP.md`). Do not run WSL `git worktree` commands against the Windows checkout (`docs/WINDOWS-GOTCHAS.md`).

1. **On Windows, in each remaining worktree:** commit or archive work in progress using Windows Git (`git status` first; do not use `git stash`). Note the branch names.
2. **In the WSL clone:** `git fetch /mnt/c/<path-to-windows-repo> '+refs/heads/*:refs/remotes/winclone/*'` (a plain read-only fetch is safe from either side).
3. **For each branch you still need:** `npm run task:start -- <slug> --base winclone/<branch>` once WP2 exists; until then, `git worktree add .kilo/worktrees/<slug> -b <branch> winclone/<branch>`.
4. **Uncommitted files** that cannot be committed: copy them into the new worktree by hand and commit there.
5. **Verify** with `git worktree list --porcelain` and `npm run repo:state`; only then retire the Windows checkout. Keep a tarball of it until you are sure.
6. Set the host defaults to WSL (spike S8 will list exact settings), then enable the WP0 guard without `PH_ALLOW_WIN32`.
