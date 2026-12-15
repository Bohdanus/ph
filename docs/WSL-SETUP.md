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

## Local checks on this machine

Use WSL for repository work.
For local iteration, run the smallest focused check needed, one at a time. For
one unit-test file, use `npm run test -- src/path/to/file.test.ts` from a task
worktree so it enters the shared `ph-heavy` queue. Do not run the full unit
suite, full `npm run test:e2e` Playwright suite, or `npm run gate:push` in WSL.
Use GitHub Actions for full CI. See [`TESTING.md`](TESTING.md) for the routes.

The E2E wrapper starts its own development server. Linux visual-regression
baselines are already committed, and WSL uses those Linux baselines. Do not
update them locally; baseline updates go through the documented mirror workflow
in [`E2E-MIRROR.md`](E2E-MIRROR.md).

## Notes

- Keep the WSL checkout, `node_modules`, and Git operations inside the Linux
  filesystem. A Windows checkout under `/mnt/c` is a separate working copy; do
  not share its `node_modules` with WSL.
- If GitHub access needs authentication, configure an SSH key or credential
  manager for WSL rather than copying private keys into the Linux filesystem.
