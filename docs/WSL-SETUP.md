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

Run the headless checks with:

```bash
npm run test
npm run test:e2e:unit
npm run test:e2e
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

### Recover an unpublished reviewed feature without repairing old main

If the original feature ref cannot be pushed because the old clone's local main
ref/checkout is damaged, preserve it. Do not skip the stale-branch gate. A paid
current owner or authorized successor can move the exact **committed** reviewed
candidate through a local Git bundle. Obtain the original branch, full reviewed
base, commit and tree, and approved endpoint digests from the verified review and
King claim. This does not save changes that have not been committed.

Run the trusted version of `scripts/recovery-bundle.mjs` from an independent
trusted checkout (not candidate code from the damaged clone). All paths below
are absolute native scratch/checkout paths; scratch must be outside both clones.

```bash
node "$TRUSTED_TOOL_CHECKOUT/scripts/recovery-bundle.mjs" export \
  --source "$OLD_TASK_WORKTREE" --scratch "$NATIVE_SCRATCH" \
  --branch "$REVIEWED_BRANCH" --base "$REVIEWED_BASE" \
  --candidate "$REVIEWED_SHA" --tree "$REVIEWED_TREE" --confirm-paid-actor

# Set BUNDLE to the receipt's absolute bundle path. Prepare the fresh canonical
# main clone with the approved origin/mirror and no linked worktrees as above.
node "$TRUSTED_TOOL_CHECKOUT/scripts/recovery-bundle.mjs" import \
  --target "$RECOVERY_MAIN" --scratch "$NATIVE_SCRATCH" --bundle "$BUNDLE" \
  --branch "$REVIEWED_BRANCH" --base "$REVIEWED_BASE" \
  --candidate "$REVIEWED_SHA" --tree "$REVIEWED_TREE" \
  --origin-digest "$APPROVED_ORIGIN_DIGEST" --mirror-digest "$APPROVED_MIRROR_DIGEST" \
  --confirm-paid-actor
```

The endpoint digests are SHA-256 of the approved exact endpoint strings, not
values copied from the damaged clone. The importer requires one exact advertised
feature ref and verifies the entire self-contained bundle in a separate empty
bare repository before importing only that branch. It checks full commit/tree
pins, base ancestry, independent object storage, clean canonical base and both
approved remotes. Keep the fresh clone under the recovery actor's exclusive
control. The importer rechecks it after verification and immediately before
creating the feature branch. The ref transaction requires the branch to be
absent and both local and tracked canonical main to match the reviewed base.
On failure, retain private scratch artifacts and inspect the target. An object
transfer can leave unreachable objects even if branch creation refused. The
private verifier is removed after success and the bundle remains in scratch. If
the import receipt includes `cleanupPending`, the reviewed branch was created;
inspect the named private verifier and clean it up safely without retrying the
import. If branch creation reports an unknown outcome, inspect the target ref
and reviewed base before any retry; the branch may already exist.
Each Git command has a two-minute bound. Bundles can contain
the entire private history: keep them in private native scratch and never upload
them to a public or unapproved service. This does not authorize a landing or
replace a live canonical-main check, ordinary gates or sole-publisher custody.
Adopt the exact branch through the existing `task:start` and protected landing
flow after the import; do not create a second candidate or change the old refs.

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
