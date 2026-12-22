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

For an agent fleet, create a separate clone under the Linux filesystem. Its Git
common directory, worktree registration, hooks, and landing designation belong
to that clone. A Windows clone may finish its existing work, but must not add or
adopt WSL worktrees or share Git metadata or `node_modules` with them. Repository
locks are clone-local. Host-wide resource queues can still coordinate checks
across clones.

1. Clone the canonical origin using the WSL credential manager or SSH setup.
   Add the approved mirror as a separate remote. Do not copy an old `.git`
   directory, hooks, or credentials into the clone.
2. Run `npm ci` in the fresh clone. Its prepare step installs the repository
   hooks. Verify the common directory and registration before starting work.

   ```bash
   git rev-parse --show-toplevel --git-dir --git-common-dir
   git worktree list --porcelain
   npm run main:landing -- status --json
   git ls-remote origin refs/heads/main
   git ls-remote mirror refs/heads/main
   ```

3. Start a named task with the host's real native chat ID. The task-start
   receipt must identify the new worktree and owner. Run `npm ci` inside that
   worktree and verify that the landing and task locks are released after setup.
   For Codex, with the current native chat ID supplied in `PH_NATIVE_CHAT_ID`, use

   ```bash
   npm run --silent task:start -- wsl-native-smoke --host codex --chat "$PH_NATIVE_CHAT_ID" --deps none --json
   ```

   Use the returned absolute worktree path for `npm ci`, and the returned
   branch for `npm run repo:state -- --for-landing "$TASK_BRANCH"`. Choose the
   actual host for other clients. See the [orchestration guide](ORCHESTRATION.md).
   Never invent a chat ID or reuse another agent's owner record.

If a checkout or operation is stuck, first record its exact path, branch, HEAD,
index and working-tree status, operation markers, owner, and lock receipt.
Preserve dirty files and refs. Stop only an operation you own when it is safe
to do so. Use the [Git metadata recovery guide](ORCHESTRATION.md#recovering-git-metadata)
and the [landing guard](PUBLICATION-GUARD.md) for the specific marker and owner; do not prune, reset, or move old worktrees as a shortcut. If the Linux
filesystem is unavailable, stop retrying through `/mnt/c` and route the exact
command, host, and path class to the coordinator. Keep one authorized
publisher and verify the candidate SHA and both remote main refs after the
[guarded publication](PUBLICATION-GUARD.md) completes.

The separate clone reduces shared-metadata failures. It does not by itself
enforce fleet-wide ownership or prevent every incorrect registration. Follow
the current landing guard. PEWORK-1187 tracks additional executable barriers.
Check its current status before relying on them.

## Notes

- Keep the WSL checkout, `node_modules`, and Git operations inside the Linux
  filesystem. A Windows checkout under `/mnt/c` is a separate working copy; do
  not share its `node_modules` with WSL.
- If GitHub access needs authentication, configure an SSH key or credential
  manager for WSL rather than copying private keys into the Linux filesystem.
