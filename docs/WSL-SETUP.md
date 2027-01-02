# WSL2 Setup

WSL2 is the default runtime for agent work on Windows. Run Git, Node/npm, package
scripts, checks, and builds inside a WSL checkout stored in Linux's filesystem.
Do not use a Windows checkout or `/mnt/c` for routine project work; see
[Windows Gotchas](WINDOWS-GOTCHAS.md) for host-specific cases.

Keeping the checkout in Linux's filesystem provides reliable Linux tooling and
avoids the slower file access that comes from running npm and Git against
`/mnt/c`. For broad tests, use the remote pipeline in
[TESTING.md](TESTING.md); WSL does not provide additional CPU or memory.

## Install WSL2

In an elevated PowerShell, install WSL and Ubuntu:

```powershell
wsl --install --distribution Ubuntu-24.04
```

Restart Windows if prompted, launch Ubuntu, and create its Linux user. Confirm
that the distribution uses WSL2 from PowerShell:

```powershell
wsl --list --verbose
```

If Ubuntu shows version `1`, convert it with:

```powershell
wsl --set-version Ubuntu-24.04 2
```

WSL2 needs hardware virtualization enabled in the PC's firmware and the Windows
Virtual Machine Platform feature. If installation reports either is unavailable,
enable it and follow Microsoft's WSL installation troubleshooting steps.

## Clone and install

Clone the repository into the Linux filesystem, not under `/mnt/c`:

```bash
mkdir -p ~/src
git clone https://github.com/drguz69/lightshopy.com.git ~/src/ph
cd ~/src/ph
```

The project requires Node.js 24 or newer and npm 10 or newer. Install Node with
nvm, using the project's `.nvmrc`:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc
nvm install
nvm use
```

Run the setup script from the repository root:

```bash
bash scripts/wsl-setup.sh
```

The script requires a registered Git worktree on a Linux filesystem. It refuses
Windows mounts such as `drvfs`, `9p`, and `v9fs` before running Git or installing
dependencies; use a checkout under the WSL home directory rather than `/mnt/c`.

It installs locked npm dependencies, installs the pinned Chrome for Testing build
and its Linux dependencies, then runs the authoritative TypeScript check. Playwright
may prompt for `sudo` while installing system packages. Run the script as your
regular Ubuntu user, not as `root`.

To perform those steps manually instead:

```bash
npm ci
npx playwright install-deps chromium
npm run test:e2e:install
npm run tsc
```

## Run the project

From the repository root:

```bash
npm run dev
```

Open `http://localhost:5173` in a browser on Windows or inside WSL. WSL's
localhost forwarding normally makes the development server available to Windows.
If it is not reachable, start Vite with `npm run dev -- --host 0.0.0.0` and use
the WSL IP address from Windows. Find that address inside WSL with
`hostname -I | awk '{print $1}'`.

Binding to `0.0.0.0` listens on all WSL interfaces; depending on WSL networking
and firewall settings, the server may be reachable from other devices on your
local network. Use it only on a trusted network, and stop the server when done.

Run focused headless checks for what you changed; the full suites run in hosted CI:

```bash
npm test -- <test files>
npm run test:e2e -- <specs>
```

The E2E wrapper starts its own development server. Linux visual-regression
baselines are already committed, and WSL uses those Linux baselines. Do not
update them locally; baseline updates go through the documented mirror workflow
in [`E2E-MIRROR.md`](E2E-MIRROR.md).

## Native WSL clone and recovery

`scripts/wsl-setup.sh` and the hook installer that `npm install` runs check the
checkout before their first Git command. They stop if it, or a linked worktree
Git would list, reaches a Windows mount, or if a worktree record could block
Git. A linked worktree record that is merely incomplete is reported and left
alone. When they stop, work from a native clone as below.

`scripts/main-landing.mjs` and main-worktree registration check the caller's
checkout the same way, and the saved main-worktree path and Git directory before
following them. They never list linked worktrees, and when a landing re-runs the
hook installer while a sibling is unsafe it only refreshes the dispatchers, so a
broken sibling does not stop a normal landing. Orphan `AUTO_MERGE` recovery adds a
replacement worktree, so it refuses unless every sibling is safe.

For an agent fleet, create a separate clone under the Linux filesystem. Its Git
common directory, worktree registration, hooks, and landing designation belong
to that clone. A Windows clone may finish its existing work, but must not add or
adopt WSL worktrees or share Git metadata or `node_modules` with them. Repository
locks are clone-local. Host-wide resource queues can still coordinate checks
across clones.

1. Use a clean WSL shell on the Linux filesystem. Check for inherited Git
   overrides such as `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`,
   `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, and
   `GIT_ALTERNATE_OBJECT_DIRECTORIES`. Remove unintended overrides before
   cloning. Check for injected Git configuration and hook paths that point
   at an older checkout. Use the existing WSL credential manager or SSH setup.
2. Clone the canonical origin with `main` checked out, then add the approved
   mirror as a separate remote. Do not copy an old `.git` directory, hooks,
   credentials, or object alternates. Before running setup, `npm ci`, or any
   command that enumerates worktrees, verify the paths below from the new clone.

   ```bash
   pwd -P
   git branch --show-current
   git rev-parse --path-format=absolute --show-toplevel
   git rev-parse --path-format=absolute --git-dir
   git rev-parse --path-format=absolute --git-common-dir
   findmnt -T "$PWD" -n -o FSTYPE,TARGET
   findmnt -T "$(git rev-parse --path-format=absolute --git-common-dir)" -n -o FSTYPE,TARGET
   test ! -s "$(git rev-parse --git-path objects/info/alternates)"
   ```

   The checkout and common Git directory must belong to this fresh Linux
   clone, on a native Linux filesystem. The branch must be `main`, and the
   alternates file must be absent or empty. Stop if any path points to an old
   clone, a Windows mount, or shared object storage. Only then inspect the
   roster with `git worktree list --porcelain` and confirm both remote tips
   with `git ls-remote origin refs/heads/main` and
   `git ls-remote mirror refs/heads/main`.

3. Run `npm ci` in the verified clone. Its prepare step installs the repository
   hooks. Check `npm run main:landing -- status --json`, then start a named
   task with the host's real native chat ID. The task-start receipt must
   identify the new worktree and owner. For Codex, with the current native
   chat ID supplied in `PH_NATIVE_CHAT_ID`, use

   ```bash
   npm run --silent task:start -- wsl-native-smoke --host codex --chat "$PH_NATIVE_CHAT_ID" --deps none --json
   ```

   Change to the returned absolute worktree path before running `npm ci`, and use the returned
   branch for `npm run repo:state -- --for-landing "$TASK_BRANCH"`. Verify
   the task and landing locks are released after setup. Choose the actual host
   for other clients. See the [orchestration guide](ORCHESTRATION.md).
   Never invent a chat ID or reuse another agent's owner record.

Before any cutover, inventory the old checkout's refs, staged, unstaged and
untracked work, index, journals, active owners and publication operation.
Preserve that custody and obtain explicit acknowledgment that the old publisher
has retired before authorizing one new publisher. Separate clone locks cannot
enforce fleet-wide publisher exclusivity.

If a checkout or operation is stuck, record its exact path, branch, HEAD, index
and working-tree status, operation markers, owner, and lock receipt. Preserve
dirty files and refs. Stop only an operation you own when it is safe to do so.
Use the [Git metadata recovery guide](ORCHESTRATION.md#recovering-git-metadata)
and the [landing guard](PUBLICATION-GUARD.md) for the specific marker and owner.
Do not prune, reset, or move old worktrees as a shortcut. If the Linux filesystem
is unavailable, stop retrying through `/mnt/c` and route the exact command, host,
and path class to the coordinator. Verify the candidate SHA and both remote main
refs after the [guarded publication](PUBLICATION-GUARD.md) completes.

The separate clone reduces shared-metadata failures. It does not by itself
enforce fleet-wide ownership or prevent every incorrect registration. Follow
the current landing guard. PEWORK-1187 tracks additional executable barriers.
Check its current status before relying on them.

### Land the original reviewed branch in an independent recovery clone (PEWORK-1586)

This is the bounded path for an **unlanded** reviewed candidate when the old
designated main is unusable. For an already landed commit, use the pinned
snapshot publication procedure instead; do not make a second landing. Use a
fresh, single-writer, native clone prepared from the approved canonical origin
and mirror. Only a paid actor with the valid current ticket claim and actual native
chat identity may run the following. An authorized takeover must have the new
claim and review pins from King; never impersonate a previous owner. Preserve the old clone, its index,
unpublished refs and operations. Do not copy its configuration, object store,
owner records, publication proof, locks or hook installation.

Obtain the exact reviewed base, incoming commit, tree, original branch, ticket
and approved endpoint SHA-256 digests from the verified review and clone
preparation receipts. The digests are of the exact approved endpoint strings
(not current URLs read from an unverified clone), each taken over the exact
string without a trailing newline (`printf %s "$URL" | shasum -a 256`). If the original reviewed
branch has not been published, publish its feature ref or hand it off safely
first. Do not rename the branch in the claim. Use a new native scratch path
outside the frozen main checkout:

```bash
# From the verified, freshly prepared main; install trusted main dependencies
# and hooks (npm ci runs prepare). Do not run candidate code before verification.
npm ci
(
  set -eu
  export GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=''
  test "$REVIEWED_BRANCH" != main
  git check-ref-format "refs/heads/$REVIEWED_BRANCH"
  # CANDIDATE_REMOTE is the approved origin or mirror that holds the branch.
  git fetch --no-tags "$CANDIDATE_REMOTE" "refs/heads/$REVIEWED_BRANCH:refs/heads/$REVIEWED_BRANCH"
  test "$(git rev-parse --verify "refs/heads/$REVIEWED_BRANCH^{commit}")" = "$REVIEWED_SHA"
  test "$(git rev-parse --verify "refs/heads/$REVIEWED_BRANCH^{tree}")" = "$REVIEWED_TREE"
  git worktree add "$SOURCE_WORKTREE" "$REVIEWED_BRANCH"
  node scripts/task-start.mjs --adopt "$SOURCE_WORKTREE" \
    --host "$ACTUAL_HOST" --chat "$PH_NATIVE_CHAT_ID" --deps none --json
)

# From that same designated main. On a managed runtime, leave the approved
# live PH_LANDING_FENCE_ADAPTER and PH_LANDING_REQUIRE_FENCE settings intact.
# On a runtime where ordinary protected landing is supported, append
# --confirm-ordinary-recovery after the paid owner checks described below.
node scripts/recovery-land.mjs \
  --main-sha "$REVIEWED_BASE" --incoming-sha "$REVIEWED_SHA" \
  --tree-sha "$REVIEWED_TREE" --branch "$REVIEWED_BRANCH" \
  --ticket "$TICKET" --chat "$PH_NATIVE_CHAT_ID" \
  --source-worktree "$SOURCE_WORKTREE" \
  --origin-digest "$APPROVED_ORIGIN_DIGEST" \
  --mirror-digest "$APPROVED_MIRROR_DIGEST" --confirm-paid-actor
```

Check the imported branch's exact commit/tree against the receipt **before**
creating the source worktree. The recovery command rechecks independent
metadata, the adopted worktree's exact branch/HEAD/tree, clean state and chat
owner record, and both approved endpoints. It reads the live canonical tip by
its pinned endpoint in an isolated Git transport with redirects disabled. It
then uses the existing supervised CAS lander. By default it
requires the approved ticketed authority. If the runtime already supports
ordinary protected landings, the paid actor may explicitly add
`--confirm-ordinary-recovery` instead: verify the current King ticket owner,
attempt and exact reviewed pins, record any authorized takeover/handoff, and
confirm the existing sole-publisher custody path before running the command.
This confirmation records the caller's assertion. Authority comes from the
verified claim and handoff. The command refuses ordinary recovery when `PH_LANDING_REQUIRE_FENCE=1`;
never unset that setting, downgrade after an authority error, or present the
ordinary receipt as an authenticated fence confirmation.
It does not acquire fleet-wide publisher custody or push any ref. The local
base check is not an atomic transaction with the remote; if origin advances
after that check the normal publisher must still refuse an incompatible
candidate and require fresh synchronization and review.

If the command fails, preserve and inspect the new clone. A nonzero result
after CAS may mean the commit exists but confirmation failed; read back the ref,
tree, parents and fence result, reconcile with King, and do not repeat landing
blindly. A held SHA outside the complete stored history of the incoming commit and base
counts as unrelated, even when the new clone does not store its object; shallow,
incomplete or unreadable history refuses (see
[landing blocker recovery](LANDING-BLOCKER-RECOVERY.md)). Never drop the
held-list check. An unavailable managed authority is not permission to switch
paths. Only after confirmed local landing prepare a
clean task snapshot at the exact landed SHA and use the ordinary paired
publisher under sole-publisher custody. Continue feature-ref/PR delivery while
prior publication custody or an unknown push leg is reconciled.

## Scratch space

On WSL, `/tmp` is often memory-backed and shared by every agent, while `/var/tmp`
is on the Linux disk. A full `/tmp` makes the temp-space preflight of
`publish-main` refuse to start (exit 73; see [publication guard](PUBLICATION-GUARD.md)).

- Make your own scratch directory for patches, probe output and copied trees with
  `mktemp -d "${TMPDIR:-/var/tmp}/<purpose>.XXXXXX"`. Keep `TMPDIR` on a real disk and
  outside your home directory; see the TMPDIR entry in
  [lessons learned](LESSONS-LEARNED.md). Never use a fixed shared name such as
  `/tmp/task.patch`.
- Remove only a directory you created, after your child processes have exited. Do
  not remove by age, owner id or name pattern: another agent's directory looks the
  same. Anything you cannot prove is yours, or that holds the only durable copy of
  unshipped work, stays in place and is reported.
- Keep a patch until the commit made from it exists. After a failed or interrupted
  apply it may be the only durable copy. The refusal that the main-worktree guard
  prints shows the exact commands.
- Do not delete `/tmp` wholesale, purge caches or stop processes to make room. The
  `publish-main` temp-space preflight is unchanged.

## Notes

- Keep the WSL checkout, `node_modules`, and Git operations inside the Linux
  filesystem. A Windows checkout under `/mnt/c` is a separate working copy; do
  not share its `node_modules` with WSL.
- If GitHub access needs authentication, configure an SSH key or credential
  manager for WSL rather than copying private keys into the Linux filesystem.
