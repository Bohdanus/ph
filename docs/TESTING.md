# Testing, gates, and CI

**Start here.** To run or change any check, e2e included, read [Where Checks Run](#where-checks-run). Then read the
row that matches what you are doing, not the whole file.

| You are                                       | Read                                                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Running a focused test                        | [Running commands](#running-commands)                                                               |
| Writing a unit test                           | [Test traps](#test-traps)                                                                           |
| Running or writing an e2e spec                | [Never open a browser window](#never-open-a-browser-window), then [e2e/README.md](../e2e/README.md) |
| Reviewing                                     | only the gate or trap in question: [Gates](#gates), [Test traps](#test-traps)                       |
| On Windows or WSL                             | [Windows / WSL test execution](#windows--wsl-test-execution)                                        |
| Looking at a failed or memory-stopped e2e run | [E2E failures](#e2e-failures), [E2E memory boundary](#e2e-memory-boundary)                          |

Local protection profiles are documented in [Human workflow](HUMAN-WORKFLOW.md).
CI and main publication gates remain unchanged.

Everything about running this repository's checks: the commands, the local and CI
gates, the traps, and the browser-window ban. `AGENTS.md` carries the rules that
apply to every task and a one-line pointer here; when you run or change a
check, read the sections named above for it.

## Where Checks Run

On every coding machine (macOS, Linux, WSL2 and Windows), run only the smallest focused
tests that cover the change, one at a time, plus the existing commit, branch and
publication gates. Do not run the full unit suite, the full Playwright suite, or
performance or broad integration batches locally, neither as routine before a merge nor
to repeat what hosted CI does. Run a small real-browser spec where the change needs one.
Native evidence that has no hosted equivalent is still required: record the limit and
arrange that narrow hardware check. [Choosing the delivery
route](ORCHESTRATION.md#choosing-the-delivery-route) says when a change needs a pull
request for its broad run.

The full required pipeline runs on the public `Bohdanus/ph` mirror with standard
GitHub-hosted runners. Standard runner minutes are free for public repositories;
artifact storage has a separate account allowance and may incur charges above it.
Open or update a PR targeting mirror `main`; its GitHub Actions checks run on the PR's merge tree.
Before publishing, check the run's head, base and tested tree against the reviewed candidate and
that the required jobs are present. A materially changed tree needs a new run; a metadata-only
update does not. The command
`npm run test:e2e:mirror -- --full` dispatches the full Playwright suite only; it
does not run every CI job. See [E2E-MIRROR.md](E2E-MIRROR.md).

The existing `e2e` EC2 host can run `npm run test:ec2:unit` or
`npm run test:ec2:unit:commit -- <full-sha-or-local-branch>` for the unit and
performance push gate, or targeted Linux/ARM64 reproduction. It does not run the
full pipeline's typecheck, build, and Playwright jobs. See
[FREE-REMOTE-COMPUTE.md](FREE-REMOTE-COMPUTE.md).

Cloud Build is outside this no-payment setup: Google requires billing enabled for
Cloud Build setup, and charges can apply beyond the free allowance. No project,
trigger, or build has been verified. Do not enable billing, connect a repository,
or start a build. See Google's [setup guide](https://docs.cloud.google.com/build/docs/set-up)
and [pricing](https://cloud.google.com/build/pricing).

## NEVER OPEN A BROWSER WINDOW

A headed browser takes over the operator's screen, and their input reaches the
page as real test input — so the run fails for reasons that are not in the code
and look exactly like real races. The e2e suite is headless and stays that way.

| Blocked                         | Why                                                        |
| ------------------------------- | ---------------------------------------------------------- |
| `playwright test --headed`      | a visible window                                           |
| `playwright test --ui`          | opens the Playwright UI in the default browser, and blocks |
| `playwright test --debug`       | forces headed and opens the inspector                      |
| `playwright show-report`        | opens a window, and blocks until it is closed              |
| `playwright show-trace`         | opens a window, and blocks until it is closed              |
| `playwright codegen` / `open`   | opens a window                                             |
| `PLAYWRIGHT_ALLOW_HEADED=1`     | the human's opt-in, not yours                              |
| `test.use({ headless: false })` | a live window                                              |

**DO NOT "FIX" A FAILURE BY FLIPPING THE MODE** — a headed run fails a disjoint
set of tests, on a documented and reproducible set. If something only reproduces
visually, that is the operator's call; ask them to run
`npm run test:e2e:headed` themselves.

`kilo.jsonc` denies most of these at the permission layer and
`e2e/global-setup.ts` refuses the rest, so the rule survives a model that has
forgotten it. Two rows have weaker coverage than the table implies:

- `--debug` is an **`ask`**, not a `deny`, at the permission layer, so approving
  the prompt is possible — and the `global-setup.ts` argv guard throws anyway, so
  the run still does not start headed. Layered, not open.
- `test.use({ headless: false })` inside a spec is below the scope visible to
  `global-setup.ts`. The standalone `scripts/lib/e2e-spec-headless-policy.mjs`
  scanner checks the E2E source corpus, with regression and corpus controls in
  `scripts/__tests__/e2e-spec-headless-policy.test.mjs`. It follows supported
  same-file bindings and reports unresolved cases as well as violations. Its
  documented limits include unrecognized module wrappers and computed launches.
  Keep headed browser options out of specs and use only the operator-owned
  headed command.

The Claude desktop app's built-in Browser pane is not a headed test browser: it is an in-app panel with the real
GPU, and it is the only way an agent on this Mac can run code on the real GPU (through the browser tools; the agent shell cannot reach it). Use it through your own tab as described
in [real-GPU verification](GPU-VERIFICATION.md); it is not a substitute for the Playwright specs and a pane run must
be reported as a pane run.

## Commands

```bash
npm run test            # vitest, jsdom - app unit tests
npm run test:performance # dedicated one-worker flood-fill scaling spec
npm run test:e2e:unit   # vitest, node - unit tests for the e2e helpers
npm run test:e2e        # playwright, HEADLESS - starts its OWN server on a port it picks
npm run test:e2e:verbose # like test:e2e, but streams suite output live
npm run tsc             # tsc -b - AUTHORITATIVE typecheck
npm run lint:check      # eslint + prettier --check
npm run build           # production bundle, and a real CI step
```

`e2e/README.md` is the depth behind `test:e2e`, `test:e2e:unit`, and visual
baselines. This file is the gate contract; that one is the e2e suite's own
documentation.

For local work, run focused specs and fast gates on the developer machine. Broad
headless Playwright runs use the `mirror` workflow; see [`E2E-MIRROR.md`](E2E-MIRROR.md).
Use the SSH `e2e` host only for targeted Linux/ARM64 reproduction and checks, as
described in [`FREE-REMOTE-COMPUTE.md`](FREE-REMOTE-COMPUTE.md).

**`npm run test:e2e` is a WRAPPER (`scripts/e2e-run.mjs`), not `playwright test`.**
It captures suite output by default and replays it only on failure; use
`npm run test:e2e:verbose` or `--verbose` when live output is needed.
It does two independent things, and telling them apart is the whole design.

**The guarantee: the run starts its own server.** It picks a port, verifies it is
still bindable immediately before starting, and exports it as `PLAYWRIGHT_PORT` so
the dev server, the `baseURL` the tests navigate to and the port Playwright probes
are one number belonging to that run. `playwright.config.ts` sets
`reuseExistingServer: false` as a literal, with no environment variable and no
field that can turn it on, and the server is started with `--strictPort`. The
outcome is binary: a run gets a server it started, or it is red. **There is no
third state in which the suite quietly tests another worktree's checkout** — the
failure `TEST-FLAKES.md` §10 is a whole mutation campaign about.
`PLAYWRIGHT_REUSE_EXISTING_SERVER` is refused outright, and `PLAYWRIGHT_BASE_URL`
is refused unless the run says `E2E_ALLOW_REMOTE=1`, which it logs.

**The queue is a kernel lock, not a board lease.** Outside CI, `npm run test:e2e` acquires the clone-shared `suite` slot, then the `e2e` slot, then one `heavy` slot, in that order. `suite` has capacity one and is the **whole-suite exclusion**: a full unit-test run (`npm test`, `npm run test:e2e:unit`) takes it too, so on this machine at most one full unit run or e2e run is ever in progress, however many `heavy` slots are free (one per 6 GB of RAM, so three on the 18 GB Mac). Small focused runs of up to 24 spec files, `tsc` and `build` take no `suite` slot.

Because a queue that a tool can simply be started outside of is not an exclusion, the tools refuse too. A bare `npx vitest` over more than 24 spec files (every unfiltered run) exits 75 from the shared `globalSetup` (`scripts/vitest-suite-guard.mjs`), and a bare `npx playwright test` (or `test:e2e:raw`) is refused by `e2e/global-setup.ts`, unless a live `suite` holder is an **ancestor process** of the tool. An environment variable cannot satisfy that, so `PH_HEAVY_HELD=1` on a suite label is ignored unless the slot is really held above it. There is no flag or variable to turn this off: `E2E_SKIP_LOCK=1` and `--no-lock` are refused on a local Mac or Linux machine, a run that cannot hold the slot (no Perl, an unusable lock directory, `PH_LOCK_MAX_WAIT` elapsing) is refused or DEFERRED (exit 75) and starts nothing, and while the queue is busy the right move is to do other work, not to start the run beside it. CI and Windows are exempt (a CI job owns its machine; the lock keeper does not run on win32). Name the files for a focused run: `npm test -- src/util/__tests__/foo.test.ts`.

CI is recognized only when `CI` is exactly `true` or `1`; local `CI=0` and `CI=false` use the queue. On POSIX, every registered process group needs a UUID title identity, which the keeper checks before signalling its numeric group ID. Managed wrappers drain child groups before releasing their slot. A wrapper that cannot prove drainage exits nonzero and leaves the holder record in place, so the next run cannot mistake an unknown group for a free slot. Ordinary `release()` leaves caller-owned groups alone; use the explicit drain option only after the wrapper's child work has finished. `PH_LOCK_MAX_HOLD` is the watchdog for a hung command.

The wrapper starts its own server and port; the kernel lock separately prevents overlapping e2e runs in this clone. A bare `npm run test:e2e:raw` bypasses the wrapper and is refused from global setup unless it runs under a held `suite` slot. Use the wrapper for local runs and gates. Lock and heavy-slot details are in [e2e/README.md](../e2e/README.md#kernel-queue-and-process-cleanup).

Each run also writes to its own `test-results/runs/<run-id>/`, because Playwright
**deletes** `outputDir` at the start of every run, and records its port to
`.kilo/e2e-last-run.json` so a run that fails later is diagnosable. Every argument
after `--` is forwarded verbatim, after the `test` subcommand npm would otherwise
drop.

## Running commands

- **RUN FROM THE TASK WORKTREE ROOT** (the `ph` package), via the shell tool's `workdir`.
  Do not run writing or build commands from the designated main checkout.
- **`npm run tsc` IS THE ONLY TRUSTWORTHY TYPECHECK. NEVER GATE ON `npx tsc --noEmit`.** `tsc -b` covers `tsconfig.app/node/e2e.json`, so it also checks the Playwright specs and the test files. `npx tsc --noEmit` at the root resolves the **solution stub** and type-checks **zero files**, for the reason in the next bullet — it is not a narrower project, it is an empty one.
- **The bare `npx tsc` type-checks ZERO files and always exits 0.** The root `tsconfig.json` is a solution stub — `"files": []`, no `include`, three `references` — so `npx tsc --showConfig -p tsconfig.json` prints `{"compilerOptions": {}}` and the references. It is indistinguishable from a pass, and `.claude/settings.local.json` in the operator's ROOT checkout carries a `"allow": ["Bash(npx tsc:*)"]` wildcard that auto-approves exactly that command. That file is untracked and globally gitignored (`~/.config/git/ignore` has `**/.claude/settings.local.json`), so no worktree, `git status` or `git ls-files` can see it — its absence from your worktree is not its absence from the machine. Only `npm run tsc` (`tsc -b`) type-checks anything.
  - **It is the stub, not a missing `exclude`, that makes the stub empty.** `tsconfig.app.json` has **no** `exclude` and its `include` is `["src", "toolbar-mapping.ts"]`, so the app project pulls in its test files rather than hiding them. Any future note explaining the trap as "the app tsconfig excludes tests" is wrong on both clauses.
  - **THE SILENCE COMES FROM `references`, NOT FROM ANY SETTING.** Measured on the repo's own TypeScript: a config written `"files": []`, `"include": []`, or `"composite": true` **with no `references`** is not silent at all — plain `tsc` exits 2 with TS18002/TS18003 ("the files list is empty", "no inputs were found"). Add a non-empty `references` and the same config goes quiet: plain `tsc` exits 0 on zero files, while `tsc -b` works. Empty `references: []` stays loud, because it is not a solution root. So nothing inside that combination can be adjusted to fail one mode and not the other, and the stub is not fixable by tuning. An earlier version of this bullet claimed those shapes were each silent; a review showed all of them exit 2, and the mechanism is the references array.
  - **A DIFFERENT SHAPE WOULD PARTLY WORK, and is not adopted.** Make the root own `src` and turn the two satellite projects `composite`, and bare `tsc` does catch app errors. It is still wrong to gate on: a root that owns `src` cannot see `e2e/` (measured — adding `"e2e"` to its `include` is what brings those files in), so it would be a **partial** check reading as a whole one. Both the command (`tsc -b`) and the interception below close that case too.
- **The installed `tsc` launcher IS A GUARD, NOT THE COMPILER.** `npm install` points the POSIX `node_modules/.bin/tsc` symlink at `scripts/tsc-guard.mjs`; on Windows it rewrites npm's `tsc.cmd` and `tsc.ps1` launchers and adds the extensionless bin marker `npm exec` searches for, without requiring symlink privileges. Thus `npx tsc` and `tsc` on an npm script's PATH hit the guard. It **refuses any invocation that is not build mode** (with a short whitelist of flags that print, and a refusal for `--noCheck` in any spelling the compiler accepts, which is a build that checks nothing, and for `@file` response files, which can carry it), exits 1, and names `npm run tsc` and `npx tsc -b <project>` instead. Build mode takes a project as its argument, so the narrow check is never lost — that is what makes an unconditional refusal honest rather than merely strict. A linked `node_modules` or `.bin` belongs to the checkout it points into: the installer only reads its launcher and reports `not installed` unless it already runs an identical guard. `kilo.jsonc` denies `npx tsc` at the permission layer for the same reason, and re-allows the two build-mode spellings; the guard is the layer that also covers the other spellings.
  - **The shim is bypassed by invoking the compiler file directly.** `node node_modules/typescript/bin/tsc` runs the unguarded compiler against the empty root solution, so it is not a typecheck. Use `npm run tsc`.
  - **If `npx tsc` ever exits 0 again, the guard is missing, not the rule.** npm relinks bins with `force: true` from inside `reify`, and only `install` and `ci` re-run `prepare` afterwards, so a reifying command can silently restore the plain compiler launcher. `npm rebuild` is the one measured end to end; `update`, `dedupe`, `prune` and `audit fix` share that code path but were NOT each observed to clobber (an audit found `dedupe` and `prune` did not), so treat the list as the risk surface rather than as observations. That cannot be prevented inside `node_modules`, so it is made LOUD instead: `scripts/__tests__/tsc-guard.test.mjs` resolves the same launcher npm would and fails when it has the wrong target. **Run `npm install` to repair; do not "fix" the failing test.**
- `npm run test` is `pool: 'vmThreads'`, `maxWorkers: 4`. Flood-fill scaling is a
  timing-sensitive measurement, so its dedicated spec is excluded from the parallel suite
  and run through `npm run test:performance` with one Vitest worker after the unit suite in
  the Linux app CI job. The 900/2250 dimensions compare 6.25-fold pixel growth using Node 24 per-thread CPU time; the small-size batch is repeated until it measures at least 16ms, then both sizes use the same repeat count with a 24x median paired-ratio bound.

### Windows / WSL test execution

**Do not run `npm run test` (full unit suite) on Windows or WSL.** The suite
contains ~13,600 tests and can take 2+ hours there because of process-spawn
overhead, file-locking contention (`EPERM`), missing POSIX utilities, and
CRLF-sensitive fixtures. Full runs consume shared resources.

**Use AWS EC2 / GitHub Actions Linux runners for full test runs:**

- Push to a branch and let GitHub Actions run the full `ci` workflow
- Use `npm run test:e2e:mirror` for headless Playwright on Linux runners
- For local iteration, run focused tests only: `npx vitest run src/path/to/specific.test.ts`

The pre-push hook does not run the full suite.
Run focused tests while you work: `npm run test:staged` or `npx vitest related`. They do not replace the hook or hosted CI.

The commit gate (`npm run gate:commit`) intentionally runs **no app unit tests** —
only lint, typecheck, and build. This is the correct local gate.

- `npm run test:e2e` is a WRAPPER (`scripts/e2e-run.mjs`), not `playwright test`:
  it starts its **own** dev server on a port it picks, makes attaching to any other
  server impossible, writes the run's output to its own directory, records its
  port, and forwards every argument after `--` verbatim. It also takes a swarm lock
  using the kernel suite/e2e/heavy queue described above. Healthy contention waits; on a local
  Mac or Linux machine a run that cannot hold the `suite` slot is refused, not started. Pass
  `--retries=1` for a trace; `trace: 'on-first-retry'` yields nothing at the local
  `retries: 0`. Locally, name the specs that cover the change. The full suite runs
  in hosted CI: on the pull request before publication for the PR route, and on
  `main` after publication for a small local landing. See `e2e/README.md` and the
  header of `scripts/e2e-run.mjs`.

## Test traps

Use the [editor authority fixture guide](AUTHORITY-TEST-FIXTURES.md) when a test holds a command, injects a
Store refusal, or verifies backing retirement.

- One setup file: **`src/test/setup.ts`** (jsdom, `OffscreenCanvas`,
  `createImageBitmap` polyfills). `src/__tests__/` holds `canvas-mock.ts` and
  shared `fixtures/`. Do not add a second setup file, or global mocks to a path
  expecting them to load.
- **A failure reproduced through a symlinked or missing `node_modules` is not a
  measurement of `main`.** Vite does not walk up to another checkout's assets:
  the `[WebServer]` log says "outside of Vite serving allow list", the AVIF
  encoder wasm never loads, and the AVIF specs time out. Remove the symlink
  first (`npm ci` through it deletes the other checkout's modules), then run
  `npm ci` in the worktree before reading an e2e result. This does not refute the
  separate AVIF timeout entry in `e2e/OPEN_PROBLEMS.md`, which stands.
- **The tonal and paint tools' refusal on the Background is intentional.**
  `e2e/sponge-tool.spec.ts` pins the refusal and the explicit
  `Layer from Background` route separately. Never weaken either into an implicit
  conversion or flatten; the Magic Eraser's convert-and-erase is the deliberate
  exception.
- `useHistory` tests mock `useStore` directly, not via `renderHook` +
  `StoreProvider`: the provider pulls in the durable replay/materialization
  path, which does not survive the test environment.
- `ToolbarsRight` tests use hoisted `vi.hoisted()` mocks, so module hoisting keeps
  working. Match the shape.
- `e2e/**` is excluded from `npm run test`, and Playwright's `testIgnore` is
  `['**/__tests__/**', '**/*.unit.spec.ts', '**/*.unit.test.ts']` — three
  patterns, not two. A Playwright spec in jsdom, or an e2e helper test in a
  browser, fails in a way that looks like a product bug.
- **Playwright checks the option's disabled state on the option.** In the pinned
  1.65.0 implementation, `retarget(..., 'follow-label')` retains `<option>` and
  `<optgroup>` elements. Native disabled checks include options and their
  disabled groups or fieldsets. `e2e/erase-fill-eyedropper.spec.ts` also checks
  the option's own attribute and the set of selectable values directly. See the
  [pinned retargeting implementation](https://github.com/microsoft/playwright/blob/v1.65.0/packages/injected/src/injectedScript.ts#L3301-L3342)
  and [native disabled checks](https://github.com/microsoft/playwright/blob/v1.65.0/packages/injected/src/roleUtils.ts).
- **`toBeVisible()` does not test clipping, and jsdom cannot test layout at all.**
  The left rail is `overflow-y-auto`, which makes CSS compute `overflow-x: auto`
  too, so the rail clips on BOTH axes and paints nothing of what a child positions
  outside its own 56px. A flyout or tooltip laid out there stayed in the DOM, with
  a non-empty box, at the right coordinates, and was invisible — and every
  assertion available at the time passed: `toBeVisible()` only checks for a box and
  a `visibility` value, and `openToolFlyout` dispatches `pointerdown` straight at
  the element, which never goes through hit testing. Pin placement with
  `elementFromPoint` at the element's centre, from REAL `page.mouse` input, and
  pin the arithmetic separately in jsdom by stubbing `getBoundingClientRect` and
  `offsetWidth`/`offsetHeight`: `e2e/sidebar-flyout.spec.ts` and
  `AnchoredOverlay.test.tsx`. A popover that must escape a scroll container goes
  through `SidebarLeft/AnchoredOverlay.tsx`, which portals to `document.body` —
  `overflow: clip` still clips, so no value on the rail can fix it.
- **Scrollbar tests cannot assert a painted scrollbar.** A gutter or edge
  screenshot can pass forever; assert `scrollWidth <= clientWidth` and
  `scrollHeight <= clientHeight` on the outer wrappers instead. Write the
  overflowing-document control first. The full measurement lives in
  `e2e/no-document-overflow.spec.ts` and its `P2` handoff entry.
- **Left-rail geometry is a measured constant.** The canonical values live only in
  the header of `e2e/no-document-overflow.spec.ts`; they are font-metric dependent
  and not asserted, so do not copy them into another document. The rail is a scroll
  container with `scrollbar-none`, pinned on both halves. **`min-h-0` on the rail
  is redundant** with `overflow-y-auto` — a scroll container's automatic minimum
  size is zero, and deleting the class leaves every viewport case green (measured,
  not argued) — and it is kept as the explicit form of an otherwise implicit
  contract.
- **`scripts/__tests__/*.test.mjs` runs under the root jsdom project and must stay
  environment-agnostic.** The swarm board is a Node script whose only dependency
  is the built-in `node:sqlite`, and it is tested there deliberately: a test file
  for a Node script in a second Vitest project would be a second project to keep
  in step. `node:sqlite` does work under `pool: 'vmThreads'`, and
  `scripts/__tests__/agent-board.test.mjs` opens a `DatabaseSync(':memory:')`,
  writes and reads a row. That is a **behavioural** probe, not a config assertion:
  it never reads `vitest.config.ts`, so it fails when a pool or environment change
  takes the binding away, and passes silently through one that keeps it. Scope the
  claim to the binding, not to the pool.
- **Script-test resource patterns are inventoried, not sandboxed.**
  `scripts/__tests__/test-write-boundaries.test.mjs` derives the test-file scan
  under `scripts/__tests__/` and requires review when it finds a new recognized
  filesystem write API, subprocess call, SQLite open, or `process.env` mutation.
  The classification is a source heuristic: it does not prove dynamic write
  destinations, reflective writes, effects hidden behind local aliases or
  imported helpers, writes through `FileHandle` methods returned by `open()`,
  native-module effects, child-process writes, or complete runtime containment.
  Keep intentional shared reads, including `node_modules`
  resolution and a `DatabaseSync` opened with `readOnly: true`, explicitly
  classified; never describe this audit as a per-test filesystem sandbox.

## Gates

### Local

Two of the four hooks wrap a `package.json` script — `pre-commit` ends at
`npm run gate:commit`, and `pre-push` ends at `npm run gate:push` after the stale-branch
check. The other two run
`scripts/*.mjs` directly — `pre-merge-commit` at `merge-takeover-guard.mjs`, `post-merge` at
`merge-release.mjs` — and [`AGENTS.md`](../AGENTS.md) under **Coordination Rules** is
where the takeover guard is documented.

The headless E2E gate requires **zero failures**; do not adopt known failures as
an acceptable baseline or suppress them. The latest recorded result and open
E2E issues are in [`../e2e/OPEN_PROBLEMS.md`](../e2e/OPEN_PROBLEMS.md); run the suite
for its current status. If a dead Vite server causes a wall of
`ERR_CONNECTION_REFUSED`, rerun on a fresh `PLAYWRIGHT_PORT` before treating the
output as test failures.
Hooks use a shared common-git entry rather than a per-worktree husky directory.
The gates are mandatory: fix a failing check, do not work around it.

To keep one clone out of the commit and push gates, install with `npm run nohooks` (alias of
`npm run install:no-hooks`, `scripts/install-no-hooks.mjs`). It runs a normal `npm install`, then
deletes only the generated `pre-commit` and `pre-push` entry points from
`<git common dir>/hooks-gate`. `core.hooksPath` and every other hook are left alone, so
`commit-msg`, `pre-merge-commit`, `post-merge` and `reference-transaction` still run, and CI and
branch protection are unaffected. It refuses linked worktrees (`hooks-gate` is shared by all of
them), a custom `core.hooksPath`, native hooks, and any launcher `install-git-hooks.js` did not
generate. The opt-out lasts for one install: a later plain `npm install` or `npm run prepare`
restores both entry points, so use `npm run nohooks` for every install that should stay opted
out. To restore the gates now, run `npm run prepare`.

Builds and distributions may write ignored output in the primary checkout,
including when it shares Git metadata with task worktrees. The designated main
checkout remains protected. A standalone clone can also build after a successful
`npm run nohooks`, including when the hook installer designated its primary
checkout as main. The build exception verifies the opt-out state and the absence
of linked worktrees. Hook opt-out remains restricted to standalone clones.

- `.husky/pre-commit` runs `npm run gate:commit`; `.husky/pre-push` runs
  `node scripts/stale-branch-files.mjs`, then the pass-stamp check below, then `npm run gate:push`.
  Keep the gate line last in each of those two; `pre-commit`'s
  first two steps are guards.

- **`pre-push` reads git's pushed refs once.** Git writes them on a pipe, which has no second read. The hook
  reads them into a variable for its own loop and hands the same lines back as stdin, so
  `stale-branch-files.mjs` receives them (it refuses a feature-branch push whose changed files match an
  older main ancestor but not the merge base; main, deletions and `<sha>:<ref>` pushes are exempt).
  `stale-branch-files.test.mjs` runs the real hook to prove it.
- **A stale-branch refusal can be overridden for one exact commit.** A branch that is meant to look like an older
  state (a revert of a main commit, for example) is refused with the line to use:
  `PH_STALE_BRANCH_ALLOW=<full commit id> git push ...`. The variable takes full 40-character (or 64-character)
  commit ids separated by spaces or commas, one id per stale ref of a multi-ref push. An abbreviation or a branch
  name is reported and ignored, and the id of another commit allows only that commit, so one deliberate push never
  opens the check for the next commit. The override is announced on stderr with the files that matched, and only the
  stale-branch check is skipped: the pass-stamp check and the full push gate still run. A repository with no local
  `main` (a single-branch clone, for example) has nothing to compare a branch against, so each non-main ref is
  reported as not checked and the push goes on to the gate. Only a plainly absent `main` is skipped, and two
  separate git answers must agree on that. A `main` that exists but cannot be read (a damaged or unreadable ref
  file, a dangling symbolic ref, a missing object) still refuses the push, as does a directory that is not a
  repository, and so does any diagnostic git writes to stderr during that check (`GIT_TRACE=1`, for example),
  because the check cannot then tell an absent `main` from a damaged one.

- **The push gate's list depends on the push.** A push that updates a `main` (`PH_HEAVY_REQUIRE_PROTECTION=1`,
  set by the hook and by the publisher) runs `test:meta`, `tsc`, `build` and `test:smoke`
  (`scripts/gate-smoke.mjs`, whose manifest names the smoke tests). Any other push runs `test:meta` alone and
  is not CI-tested by it. Neither runs `npm test` or `test:performance`; hosted CI does, on the published SHA.
- **A push gate never waits behind a full unit or e2e run for the `suite` slot.** A branch push gate (`gate:push`
  without `PH_HEAVY_REQUIRE_PROTECTION=1`) is `test:meta` alone and `scripts/ph-heavy.mjs` starts it at once, taking
  no slot, with at most two Vitest workers (one on native Windows): an inherited `VITEST_MAX_WORKERS` can only lower
  that (measured on the 18 GB Mac: about 0.8 GB at the peak with two, against 1.4 GB with four). Nothing bounds how
  many branch pushes run at once. Anything added to `PUSH_GATE_COMMANDS` runs outside the queue too, so heavy work must not go
  there; `suite-exclusion.test.mjs` pins the list.
- **The publication gate takes one `heavy` slot and no `suite` slot,** so it runs beside a full run and is still
  counted in the memory pool: without a slot it is DEFERRED, never run unprotected. Under protection an inherited
  `PH_HEAVY_HELD=1` counts only when an ancestor process holds the slot, in CI and on a platform without slots too.
  A full run holds one `heavy`
  slot. Where the pool has only one (under 12 GB of RAM, or `PH_HEAVY_SLOTS=1`) the publication therefore still
  waits behind it; three slots on the 18 GB Mac leave two for others. Its smoke tests can hit their timeouts on a
  loaded machine, which fails the publication and pushes nothing. Each smoke run stays within 24 spec files, the
  most a run may name without the `suite` slot.
- **The push gate is not run twice for one tree.** After a `gate:push` pass on a clean checkout,
  `scripts/gate-push.mjs` writes a pass stamp for the commit's tree under the repository's common git
  directory (`ph-push-gate-stamps/`, shared by every worktree). The next push whose every pushed ref has a tip
  commit with a fresh stamped tree ends in the hook without re-running the gate: a repeat push after a network
  failure, for example. (Only each ref's tip
  commit is considered, which is what git gives the hook; the gate never tested the commits in between.) A stamp
  is valid for two hours, for the same platform, architecture and Node major version, and for the same gate
  definition (the command list that push needs, so a feature-push stamp never vouches for a push to
  `main`). It is not written when git reports uncommitted changes at the start or end
  of the gate (including files marked assume-unchanged or skip-worktree, and unmerged entries), or when HEAD
  moved. Anything else (no stamp, another tree, an older stamp, a deletion-only push, any token that is not a
  full object id) runs the gate exactly as before; `PH_PUSH_GATE_FORCE=1` always runs it. A reused pass still
  runs `scripts/assert-worktree.mjs`, the step `npm run gate:push` runs first, so the main checkout stays refused.
  Known limits: the stamp is a convenience for one machine, not a security boundary (`--no-verify` still
  bypasses everything); the gate has always tested the working tree, not the pushed commit, so a push of a commit
  that is not checked out is stamped for the checked-out tree; a gate run that edits a tracked file and puts it
  back before it ends cannot be detected, and `node_modules` and any test that reads live repository state are
  not part of the tree. See `scripts/lib/push-gate-stamp.mjs`.

- The commit and push gates buffer successful subprocess output. Lint, typecheck, build,
  meta and smoke test output is replayed on failure, so a successful hook stays quiet (apart from the one-line pass-stamp
  messages from `pre-push`) without hiding diagnostics from a failed check.

- `test:e2e:unit` is a Node Vitest suite for e2e helpers, not a browser run or
  commit-gate step. It is the blocking `e2e-unit` CI job; run it when touching
  `e2e/`.
- **The commit gate runs no app unit test, and that is deliberate.** `npm run test` is the whole-tree unit check and `npm run test:performance` the dedicated scaling spec; hosted CI runs both and neither local gate does. Run either script on demand. The scoped fan-out that used to sit in the gate is a command now — see below. Accepted cost: a test that was already failing before the commit started is caught in CI, or when someone runs the suite.
- `*.{ts,tsx}` uses ESLint + Prettier;
  `*.{js,jsx,mjs,cjs,scss,css,jsonc,yml,yaml,md,json}` uses Prettier only. **Do
  not add ESLint for the latter group**: no config covers it, and doing so breaks
  Markdown/SCSS commits. `scripts/*.js` is in that second group.
- **`lint:check` lints `git ls-files`, not `.`.** `scripts/lint-tracked.js` is the
  only place the two extension lists live, and they are the same rule on both
  sides: `lint:check` covers every tracked file of those types, `.husky/pre-commit`
  covers the staged subset. A filesystem-scoped command took `.kilo/`'s worktrees,
  `dist/`, and generated e2e output as input, and needed a hand-maintained
  `.prettierignore` to stop `npm run format` rewriting them — that file is gone
  because nothing it listed is tracked. The tracked images,
  `src/components/SidebarLeft/snippet.txt` (the only tracked `.txt`) and
  `index.html` are **not** linted, deliberately. **"The dotfiles are not linted" is
  not quite true and should not be repeated:** it means dotfiles with no linted
  extension — `.gitattributes`, `.gitignore`, `.nvmrc`, `.prettierrc` — while
  tracked Markdown dotfiles are linted because they match `*.md`. The globs in
  the script are where that decision is written down.
  **Legacy files being outside the linted set is not a problem to solve.**
- `--fail-on-changes --no-stash` leaves formatter fixes unstaged and blocks the
  commit; never allow hooks to rewrite the index. `--no-stash` is not optional:
  without it lint-staged keeps its backup stash every time it declines to revert,
  so each blocked commit leaves a `WIP on <branch>` entry behind.
- `build` is not redundant with `tsc`: `vite build` strips types without checking
  them, and it alone catches Sass, wasm, PostCSS, and import resolution. **No
  `lint:check` in any local gate**: locally, `lint-staged` covers the staged
  subset and nothing more, so a file already committed unformatted, a
  rule-changing branch switch, or a bad rebase surface in `ci` rather than at
  commit time.
- No coverage and no Playwright, at any local gate.

### `test:staged` is a command, not a gate

`npm run test:staged` (`scripts/test-staged.mjs`) runs the tests that transitively
import the staged paths. It fails without running anything when the staged list cannot
be read or is too long for one command line. It
is **deliberately not in the commit gate**; `npm run test` is the whole-tree check.

It was in the gate and was taken out, because its cost is a function of a file's
fan-in across the test suite rather than of the change. Measured, the selection
was about 5% of the suite for a hook, a util or a component; 44% for
`src/contexts/StoreContext.tsx`; 64% for `src/util/draw.ts`; and 100% for
`src/test/setup.ts` or `vitest.config.ts`, at which point it costs about as much
as the full suite and can cost more, because the module-graph build is a second
whole-tree pass. Proportions are the stable fact and absolute counts go stale
every time a test file lands, which is why only those are recorded here.

It is worth knowing for what it is good: cost tracks blast radius, and so does
risk, so the expensive case is the one that genuinely needs the widest net. What
it cannot do is see a test that was **already** failing before the commit started,
which is exactly the state this repository's history is full of, and what it
cannot do is find a coverage gap. Two limits to hold in mind when you run it: a
staged path that no test imports selects 0 files and exits 0 (usually correct —
nothing covers it, so nothing can fail), and the pipeline must stay NUL-safe,
`git diff --cached --name-only --diff-filter=ACMR -z | xargs -0`, because an
unquoted `$(...)` word-splits and globs into a silent pass.

### `test:meta` is the fast drift guard, run before landing and first in the push gate

`npm run test:meta` runs eleven test files in about seven seconds: the two script-test
registries (`test-write-boundaries`, `suite-budgets`), `e2e-timeout-contract`, the
docs index, the AGENTS.md citations, the tool-description tests (script and data
halves) and the two document-session census tests. These are the guards that fail
when one change leaves a registry, an index row, a generated doc or a census count out
of step, which is the failure other agents' landings most often hand to whoever
publishes next. A change to any of those eleven files' subjects (a new test under
`scripts/__tests__`, a new markdown file, a new document action or history writer, a
tool description) should run it before landing.

It runs without the heavy slot on purpose: it is seconds of work and must not queue
behind a gate, and so a branch push gate, which is nothing else, takes no slot either. It is the first command of
both push gate lists, so drift fails in seconds,
and the same files run again inside hosted CI's unit suite. Pair it with `npm run test:staged` (or
`vitest related <files> --run`) for the tests that import what you changed. Neither
replaces the whole-tree run.

### CI

The checked-in default-branch CI workflow in `.github/workflows/ci.yml` is
read-only: it sets `contents: read` and `persist-credentials: false`. CLI-launched
mirror runs use a pinned `repository_dispatch` workflow from the default branch.
Automatic `pull_request` runs use GitHub's PR merge ref; fork PRs receive read-only
tokens, but same-repository PR authors can edit workflow permissions. Treat
contributors with repository write access as trusted workflow authors.

- `validate-dispatch`: verifies manual mirror dispatches use `Bohdanus/ph` and a
  full commit SHA, then passes that exact SHA to every checkout. Automatic runs
  use the event SHA.
- `ci-checks`: lint, typecheck, TS-project coverage assertion, flood-fill scaling guard, build.
- `unit-tests`: the app unit tests in four shards (`vitest --shard=N/4`), each with v8 coverage written as a blob
  report. The coverage floors are zeroed on the command line here because a slice cannot meet them.
- `unit-coverage`: downloads the four blob reports, merges them (`vitest --merge-reports --coverage`) and enforces
  the coverage floors in `vitest.config.ts` on the whole suite; fails unless exactly four reports arrived. It runs
  no test. Why shards and not a longer budget: one runner took about 26 of its 30 minutes and timed out.
- `e2e-unit`: e2e helper tests and coverage.
- `windows-platform-tests`: Windows-compatible script tests and E2E helper unit tests on a
  Windows runner. Linux skips Win32-only cases, and the Windows Playwright matrix does not
  run Vitest, so this required job exercises Windows-specific path and process behavior.
  It runs as two legs with their own runners, both required, because one runner often needed
  28 or more of the 30 minutes and some runs were cancelled at the limit. The `long` leg runs the
  `agent-commit-profile`, `ci-bisect-hardening`, `main-landing-blocked-recovery`,
  `merge-release`, `publication-guard` and `recover-stale-auto-merge` suites, the focused
  steps and the E2E helper tests; the `rest` leg runs every other script suite, including
  any new one. Moving a suite between the legs changes both commands in `ci.yml` and the
  list in `e2e-timeout-contract.test.mjs`.
  The script-test step excludes `e2e-run`, `landing-cas`, `main-landing-alert`,
  `main-worktree-guard`, `merge-takeover-guard`, `ownership-orchestration`, `ph-lock`,
  and `task-start` suites because they mix POSIX lock/process-group operations with
  host-specific integration behavior; not every assertion in them is POSIX-only.
  Three focused Windows steps retain the `e2e-run` `taskkill` process-tree cleanup,
  `main-landing-alert` Windows file-ID handling, and Git-for-Windows hook dispatcher
  coverage. Other tests in these excluded suites run in the full Linux unit-test job
  and are not all cross-validated on Windows. The script and focused steps set
  `PH_ALLOW_WIN32=1`; production commands remain guarded.
- `audit`: `npm audit --audit-level=high`, a non-blocking vulnerability-advisory check.
- `e2e`: headless Playwright on Linux and Windows (eight shards each), with each platform using its declared `--shard=N/total` positions, `fail-fast: false` and
  `retries: 2` (three total attempts). `failOnFlakyTests`
  makes a test that passes only after a retry fail the job, so investigate it as a
  defect rather than treating it as a pass. `darwin/`, `win32/`, and Linux
  visual-regression baselines are committed; Linux capture is verified on
  `ubuntu-latest` and can be promoted only through the isolated writer in
  `.github/workflows/capture-linux-baselines.yml`.
  The Windows install-time version check reads the executable's `ProductVersion` metadata
  with PowerShell instead of starting Chrome; Linux and macOS continue using `--version`.
  Playwright retains its default sandbox when launching the browser. Windows CI installs
  under `ProgramFiles` so the sandbox can access the executable; local Windows installs
  use `LOCALAPPDATA`.
  Hosted macOS is paused by owner decision: macOS coverage is deferred, not passed. The specs,
  the `darwin` baselines and local macOS runs stay. To restore it, add the platform back to the
  `ci.yml` matrix and to `E2E_SHARD_PLAN` in `scripts/e2e-skip-baseline.mjs`, remove the deferral
  notice in the `ci` job, and allow `macos` again in `focused-e2e.yml`, `scripts/mirror-e2e.mjs` and
  the `all` choice of `capture-platform-export-baselines.yml`.
- `e2e-skip-baseline`: downloads all sixteen Playwright report artifacts and compares
  their per-platform skipped-test identities with `e2e/skip-baseline.json`, using the validator
  from the workflow's commit and the baseline from the source's.
- `ci`: lightweight summary check that fails unless `ci-checks`, `unit-tests`, `unit-coverage`, `e2e-unit`,
  `windows-platform-tests`, `e2e`, and `e2e-skip-baseline` all succeed. The expensive jobs still run in
  parallel; their results are collected here so skip-baseline failures reach the
  existing `ci` status context.
- **Dependency licences are not checked by CI.** The `audit` job checks
  vulnerability advisories, not licence terms. The README records this limitation
  and the expectation to review dependency licences.

**DO NOT WEAKEN A GATE TO GET GREEN: no skips, raised thresholds, deleted
assertions, or re-recorded baselines.** Fix the defect or leave the recording
decision to the operator.

**Narrow accepted exception — ADR-0002.** Legacy-vs-durable comparisons after the
specified history transitions and their PNG/PSD exports use a separate bar: every
channel's maximum delta is at most 2, and differing pixels are at most
`max(256, 0.1% of the image)`. Apply `meetsEverydayParityBar` to the measured
comparison; do not use `CompareResult.matches` as the parity decision, because it
uses the independent generic pixel budget. This does not change `compareScreenshots`
defaults and does not apply to Photoshop references, colour-accuracy, tool-output,
or visual-regression baseline tests. Report the measured delta on each passing
parity assertion. See [`adr/0002-everyday-parity-bar.md`](adr/0002-everyday-parity-bar.md).

## E2E memory boundary

Linux and WSL Playwright runs use a cgroup v2 memory boundary with an 8 GiB
maximum and swap disabled. The runner requires a working systemd user manager
with the memory controller delegated. Check `systemctl --user status` if
startup is refused. Unsupported enforcement fails the run.

Windows runs use a Job Object with an 8 GiB aggregate committed-memory limit
and kill-on-close. The supervisor gates the test process until the job is
assigned. The Windows metric differs from Linux cgroup memory accounting.
Windows limit notifications are best effort, so an absent notification cannot
prove that no allocation was refused. The native helper requires the 64-bit
.NET Framework compiler. A failed job assignment or verification fails the run.
macOS is exempt from memory qualification.

Use `npm run test:e2e -- <spec>` for local runs. The raw npm route and the
benchmark route also enter the boundary. Bare Playwright test invocations on
Linux and Windows require a verified boundary and are refused when it is
absent. Test inventory using `--list` remains available.

The supervisor prints an `E2E_MEMORY_CAP_RECEIPT` with the effective limit,
peak and exit classification, plus Linux event deltas or Windows notification
counts. To save a receipt explicitly, use
`node scripts/e2e-memory-cap.mjs --receipt <path> -- <command>`. CI uploads
the receipt with the shard or focused-run artifacts. A missing or unsupported
receipt cannot establish memory qualification.

Receipt version 2 also records run, attempt, job, shard, source and workflow
SHAs (null when unavailable), backend, metric, swap policy, enforcement status,
the child exit and signal, completeness and every contributing cause. A Linux
`max` delta without `oom` or `oom_kill` is reported as
`memory-limit-pressure`, not as OOM.

## E2E failures

- Read `e2e/OPEN_PROBLEMS.md` first. A new failure is a new defect.
- A pin/`expected-fail` is a tripwire for broken behavior; remove it in the same
  change that fixes the defect.
- Visual baselines re-record only with `npm run test:e2e:update-baselines`; `=all`
  is load-bearing because bare `--update-snapshots` resolves to inert `changed`.
  Green means pixels matched. CI and default local runs use the exact Chrome for
  Testing build in `scripts/chrome-for-testing.ts`; each run reports the launched
  browser version, and CI fails if it differs from the pin. A deliberate browser
  update changes the Chrome for Testing pin and `@playwright/test` together in a
  reviewed change. Dependabot keeps Playwright out of its grouped minor and patch
  pull request, so a Playwright proposal arrives on its own; do not merge it
  without the matching pin. The cross-platform export-baseline workflow
  (`capture-platform-export-baselines.yml`) includes a `browser-version.txt`
  sidecar in each platform artifact; preserve it with that artifact when
  reviewing or promoting the corresponding capture.
- **Changing the Chrome for Testing pin.** While hosted macOS is paused, the capture workflow's `all`
  leaves out `darwin`, which the provenance record still requires: start a separate `macos` capture.
  On push events (the `CI checks` job),
  `scripts/check-export-baseline-provenance.mjs` checks
  `e2e/export/visual-regression.spec.ts-snapshots/export-baselines/provenance.json`: `schema: 1`, the
  old and new pin, and for each of `darwin`, `linux` and `win32` the exact browser version, the
  captured source commit (a full SHA that carries the new pin and is an ancestor of the record
  commit), the workflow commit, run id and attempt, and the SHA-256 of all seven
  `drawing.<format>.png` files. Activation is decided from the pushed commit alone, so a failure stays
  failing on later pushes until it is repaired, whatever those pushes touch:
  - if `provenance.json` exists (in any state) it is always verified, so a garbage record or one whose
    `newPin` is not the current pin fails every push, and a valid record keeps matching the tracked
    bytes;
  - if it does not exist, the check fails when the current pin differs from the first pin value in the
    pin file's history, or when any of the 21 baseline PNGs differs (mode or content) from the commit
    where that first pin was recorded. Other files in the snapshot directory do not count. Otherwise it
    is inactive.

  Legacy: baselines that predate the pin file are treated as captured under the first pin, so a
  repository whose pin has never changed and whose baselines are unchanged since the pin file appeared
  stays inactive and needs no backfill. Historical pin values that cannot be parsed are skipped when
  finding the first pin; only an unreadable pin at the pushed commit reports `unverified`. A shallow
  clone cannot see the first pin, so with no record it reports `unverified`; CI checks out with
  `fetch-depth: 0`. The push
  base is used only for `oldPin`: when it is available, readable and carries a different pin, `oldPin`
  must equal it; otherwise only its four-part shape is checked. So a force push or an all-zero base is
  judged from the pushed commit like any other push. The record commit is the newest commit whose
  record changed its evidence (`newPin`, or a platform's `sourceSha` or file digests); reformatting or
  annotating `provenance.json` does not move it. Only baselines and the record may change between the
  captured source and the record commit; the digests are checked against the tracked bytes, so a
  metadata edit alone fails, while a byte-identical recapture passes with fresh receipts.

  Required order: commit the reviewed source (with the new pin), capture from it, then commit the
  snapshots and `provenance.json`, and only after that merge main. Merging main between the capture and
  the record puts main's files in the source-to-record range, and the check fails them as strays.

  Everything is read from Git objects at the pushed commit, not the working tree; a baseline or record
  counts only as a regular `100644` file, so a symlink or a symlinked directory reads as missing or
  invalid. Child Git runs with every inherited `GIT_*` variable removed, replace objects disabled,
  system and global config ignored, `--no-follow` on history and `--no-renames` on diffs. The record is
  self-asserted, not authenticated: the check is offline and cannot prove a run exists or produced the
  digests. A Git fact that cannot be read reports `unverified`, which fails rather than certifying. The
  capture workflow's `source_sha` input does not yet select the Chrome version (it still reads the
  trusted workflow's literal pin), so a capture of a not-yet-landed bump is a separate follow-up.

  Checklist for a deliberate bump, all in one reviewed change:
  1. Change the pin in the four places that hold it: `scripts/chrome-for-testing.ts`
     (`CHROME_FOR_TESTING_VERSION`) and the `PLAYWRIGHT_CHROME_VERSION` literal in the `env:` block of
     `.github/workflows/capture-linux-baselines.yml`, `capture-platform-export-baselines.yml` and
     `focused-e2e.yml`. The later `PLAYWRIGHT_CHROME_VERSION` assignment in the platform capture
     workflow records the version that was installed. Update current expectations such as
     `scripts/__tests__/chrome-for-testing.test.mjs` and keep historical provenance fixtures as needed.
     `scripts/__tests__/chrome-pin-consistency.test.mjs` checks the job env pin, the Chrome setup action's
     input and the actual-version verification against `CHROME_FOR_TESTING_VERSION`.
  2. Change `@playwright/test` in `package.json` and the lockfile in the same change, as the paragraph
     on the pin above says.
  3. Do not proceed on baselines captured under the old pin. Until `source_sha` selects the Chrome
     version, confirm how each platform will be captured with the new pin, and check the recorded
     browser version of each capture (see [`E2E-MIRROR.md`](E2E-MIRROR.md) for the capture workflow).
  4. Follow the required order above, then update `provenance.json` (`oldPin`, `newPin`, all three
     platforms) and merge main only after the record.
  5. Review the baseline diff; do not widen the 100-pixel budget.

- The 100-pixel budget in `visual-regression.spec.ts` is a tripwire, not a
  tolerance. Do not widen `threshold` or `maxDiffPixels` to make a red go green —
  the argument for the numbers is written out at that call site. A baseline
  refresh is a deliberate, reviewed change, not a way to make an unexplained
  mismatch green.
- `npm run test:e2e:clean` deletes the per-test output directories under
  `test-results/` and `playwright-report/`, and keeps `test-results/results.json`,
  so a run's machine-readable result survives it. It refuses, exits 1 and says why
  when a run holds the `suite` or `e2e` slot or may still be active, when either
  directory is a link or contains one, or when something changes while it works;
  whatever it had not removed yet stays. A run through the wrapper writes
  under `test-results/runs/<run-id>/` and prints that path before the suite starts.
- **The latest recorded local full headless run (2026-11-18) reported 695 passed
  and 9 failed.** See the machine-specific observations in
  [e2e/OPEN_PROBLEMS.md](../e2e/OPEN_PROBLEMS.md), and take
  current full-suite results from hosted CI. Later focused checks do not establish a full-suite result.
  The Photopea round-trip is the only unconditional `test.skip` because
  it needs an external service. The other `test.skip(...)` calls are conditional on a
  runtime capability (for example WebGPU), platform or device pixel ratio, and one that
  skips on a CI runner must be a reviewed entry in `e2e/skip-baseline.json`. The three-viewport viewport-drawing pixel assertion is active
  again with its exact derived bound and no retries; its historical failure and verification
  status are in `TEST-FLAKES.md` §12.
- The CI skip baseline check recombines the JSON reports from the hosted platforms
  and all their shards before comparing them with `e2e/skip-baseline.json`. Each reviewed
  skip must appear exactly once per platform; adding or removing one requires a
  matching baseline review.
- Read failures from `test-results/`. Do not open `trace.zip` in a trace viewer,
  because that opens a browser window; ask the operator to inspect it if needed.
