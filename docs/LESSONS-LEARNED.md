# Lessons learned (recurring gotchas)

Rule: when an agent hits the same gotcha twice, or loses more than ~15 minutes to one, add it
here with the symptom, the cause and the fix, then land the doc on `main` through the normal
path. Keep entries short and verified; delete an entry when the underlying cause is fixed in code.

## Git and publishing

### `git push` dies with "Connection ... closed by remote host" during the pre-push gate

- **Symptom:** the gate runs for 6–17 minutes, then the push fails with
  `Connection to github.com closed by remote host`; the remote ref did not move.
- **Cause:** git opens the SSH connection before the hook runs, and it sits idle for the whole
  gate, so it times out.
- **Fix:** send keepalives for that one push, without editing any SSH config:
  `GIT_SSH_COMMAND="ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=200 -o TCPKeepAlive=yes" git push …`.
  Run it in the background and wait for the completion notice. Do not use `--no-verify` on origin.
- **Not the cause:** the `[ph-heavy] gate:push: heavy slot held` line only reports that the
  caller obtained the slot.

### A non-fast-forward rejection after a 17-minute gate

- **Symptom:** the gate passes, then `failed to push some refs`.
- **Cause:** another publisher landed while the gate ran.
- **Fix:** re-read the remote (`git ls-remote`), check ancestry and whether the tree is already
  contained (`git merge-tree --write-tree A B` equal to A's tree means the merge adds nothing),
  and drop a superseded merge instead of replaying it.

### `git fetch origin main` does not update `origin/main`

- **Symptom:** an ancestry check against `origin/main` says a commit is missing, or origin looks
  rewound.
- **Cause:** a bare `git fetch <remote> <branch>` only writes `FETCH_HEAD` here.
- **Fix:** `git fetch origin '+refs/heads/main:refs/remotes/origin/main'`, and confirm with
  `git ls-remote` before trusting an ancestry result.

### Origin and mirror differ by SHA but not by content

- **Symptom:** origin and mirror `main` have different SHAs.
- **Cause:** one side holds extra merge commits.
- **Fix:** compare `git rev-parse <ref>^{tree}` on both heads; equal trees mean no work is missing.
  Fast-forward origin to the mirror head to restore SHA parity.

## Docs and commits

- **`feature merge MERGE_HEAD disappeared or changed; refusing to commit`** on an ordinary commit
  after a rebase or merge: the commit guard treats a leftover `AUTO_MERGE` file in the worktree's git
  dir as a merge in progress. Delete that one file (`rm "$(git rev-parse --git-dir)/AUTO_MERGE"`) and
  commit again. A `--amend` is also refused in that state; make a new commit instead.

- **Every tracked `.md` must be indexed in `docs/README.md`.** `scripts/__tests__/docs-index.test.mjs`
  runs in the pre-push gate and rejects the push otherwise (this cost one 17-minute round trip).
  Add the README row in the same commit as the new file.
- **lint-staged reformats `.md` on commit,** so the first commit attempt is refused. Run
  `npx prettier --write` on new docs before committing.
- A `sed` that replaces a placeholder in a prettier-formatted table can miss because prettier pads
  cells. Match with a regex, or edit before formatting.

## Tests

- **Full-suite failures under load are not proof of a regression.** The full unit suite produced
  timeouts and a 7-test failure while other agents held CPU; the same tree passed on re-run. Re-run
  once, then compare with the failing test names before blaming a change.
- **The push gate can fail on timeouts alone.** Several CPU-heavy suites landed with the 5 s Vitest
  default (e.g. `tile-codec` 'only ever throws TileCodecError on 1500 mutated…' takes about 4.3 s on
  an idle 12-core host; `smudge-engine`, `dodge-burn`, `liquify-brush` and `agent-board` also
  failed). Under contention the full gate reported 7, then 45, failures on a docs-only change, and
  each run costs 17–53 minutes while `main` keeps moving. Triage: read the failure text; if it is
  `Test timed out in 5000ms`, re-run that file alone before treating it as a regression. Fix at
  the source by giving heavy tests an explicit timeout; do not bypass the gate.
- **Never move `TMPDIR` under your home for the push gate.** With `TMPDIR` on a directory under
  `$HOME`, 199 tests in `free-model-kilo.test.mjs` and 2 in `kilo-project-boundary.test.mjs` fail
  (202 failures) because the Kilo path boundary rejects a temporary directory inside the home;
  the same files pass 227/227 with the default `/tmp`. If `/tmp` (a RAM-backed tmpfs of about
  3.9 GB on WSL) is full, free space there instead: check `df -h /tmp` before a gate.
- **`[ph-heavy] … heavy slot lost (max-hold); stopping guarded command`** ends a gate that waited
  too long behind another heavy job. A commit gate queued behind a running push gate waited about
  an hour, then both lost the slot and nothing landed. Run one heavy job at a time: do not start a
  commit while your own push gate runs.
- The boundary gate checks tracked content: stage new files before running the full suite.
- **Autosave runs at most every 10 s.** Do not poll IndexedDB `historyIndex` for less; read the
  History panel rows instead. Recovery opens a new one-row history, so assert one row, not undo.
- **Only the tab that holds the `ph-autosave-recovery-slot` Web Lock touches the recovery copy.** A second
  tab of one profile (a second Playwright page, a duplicated tab) queues behind the first: it reads, offers,
  writes and deletes nothing and shows a status note after 1.5 s. Tests that open two pages must expect that,
  and a browser without Web Locks autosaves nothing and says so. The lock is let go behind the tab's queued
  storage writes, and by the platform when the tab dies. Jsdom has no Web Locks: `src/test/setup.ts` gives
  every suite a tab that owns the slot; the ownership suites use `fake-web-locks.ts` and `vi.importActual`.
  A build cached from before this lock does not honor it: it can still write beside an owner, so after
  deploying, reload or close every old tab; there is no cross-version protection.
- Switching from the Marquee tool to a menu tool records a `Selection` history entry (Curves does
  the same on main). Take a baseline history count after the tool opens.

## Tooling

- `sleep N && cmd` in the Bash tool is blocked. Run the command in the background and wait for the
  completion notice, or use an until-loop under Monitor.
- Lint rule `react-hooks/purity` rejects `Date.now()` in render paths; derive ids deterministically.
- `erasableSyntaxOnly` rejects TypeScript parameter properties; assign the field in the constructor.
- **`Kilo completion failed locally` from every Kilo model** in `free-model-pool.mjs` or
  `free-review-batch.mjs` hides the cause. Run `kilo run --pure --model kilo/kilo-auto/free "ok"`
  once by hand: a 401 `INVALID_TOKEN` means the Kilo login expired (seen after a reboot), and only
  the owner can renew it with `kilo auth login`. Meanwhile pass `--provider openrouter`; check its
  daily allowance with `node scripts/free-model-pool.mjs --openrouter-quota`.

## King (coordination database)

- Never supply `code` when inserting a message; the server assigns it (PEWORK-73 (a King work item) makes this
  structural). Insert as `to_kind='agent'` with `source='native'`.
- State changes need `set_config('app.actor', <uuid>, true)` in the same transaction.
- Supersession check before publishing: reconcile the ticket, attempt and digest, and verify
  ancestry, so contained work is not replayed (King message PEMSG-610 recorded duplicate landings).
