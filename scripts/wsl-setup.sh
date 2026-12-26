#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"

if [[ ! -f /etc/os-release ]]; then
  echo "ERROR: This setup requires Ubuntu Linux." >&2
  exit 1
fi

# shellcheck disable=SC1091
source /etc/os-release
if [[ "${ID:-}" != "ubuntu" ]]; then
  echo "ERROR: This setup requires Ubuntu Linux (found ${ID:-unknown})." >&2
  exit 1
fi

if [[ "${EUID}" -eq 0 ]]; then
  echo "ERROR: Run this script as your regular Ubuntu user, not as root." >&2
  exit 1
fi

filesystem_type="$(stat -f -c %T "$repo_root")" || {
  echo "ERROR: Could not determine the repository filesystem type." >&2
  exit 1
}
case "$filesystem_type" in
  drvfs|9p|v9fs)
    echo "ERROR: The repository must be on a Linux filesystem, not a Windows mount ($filesystem_type)." >&2
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: Install Node.js and npm before running this setup." >&2
  echo "Install the Node.js version specified by .nvmrc; see docs/WSL-SETUP.md." >&2
  exit 1
fi

# Before the first Git command, which can hang on a checkout or sibling worktree on a Windows mount.
node "$repo_root/scripts/wsl-preflight.mjs" "$repo_root" || exit 1

inside_worktree="$(git -C "$repo_root" rev-parse --is-inside-work-tree 2>/dev/null)" || {
  echo "ERROR: Run this setup from a registered Git worktree." >&2
  exit 1
}
git_root="$(git -C "$repo_root" rev-parse --show-toplevel 2>/dev/null)" || {
  echo "ERROR: Could not determine the Git worktree root." >&2
  exit 1
}
if [[ "$inside_worktree" != "true" || "$git_root" != "$repo_root" ]]; then
  echo "ERROR: Run this setup from a registered Git worktree." >&2
  exit 1
fi

worktree_list="$(git -C "$repo_root" worktree list --porcelain 2>/dev/null)" || {
  echo "ERROR: Could not list registered Git worktrees." >&2
  exit 1
}
if ! grep -Fqx "worktree $repo_root" <<< "$worktree_list"; then
  echo "ERROR: This repository is not a registered Git worktree." >&2
  exit 1
fi

required_node="$(tr -d '[:space:]' < .nvmrc)"
required_major="${required_node#v}"
required_major="${required_major%%.*}"
current_major="$(node -p 'process.versions.node.split(".")[0]')"
npm_major="$(npm --version | cut -d. -f1)"

if [[ ! "$required_major" =~ ^[0-9]+$ || ! "$current_major" =~ ^[0-9]+$ ]]; then
  echo "ERROR: Could not determine the required or installed Node.js version." >&2
  exit 1
fi

if (( current_major < required_major )); then
  echo "ERROR: Node.js $current_major is too old; this project requires Node.js $required_node or newer." >&2
  exit 1
fi

if [[ ! "$npm_major" =~ ^[0-9]+$ ]] || (( npm_major < 10 )); then
  echo "ERROR: This project requires npm 10 or newer (found $(npm --version))." >&2
  exit 1
fi

echo "Installing project dependencies..."
npm ci

echo "Installing Playwright browser dependencies..."
npx playwright install-deps chromium
echo "Installing pinned Chrome for Testing..."
npm run test:e2e:install

echo "Running the TypeScript check..."
npm run tsc

echo "WSL setup complete. Start the app with: npm run dev"
