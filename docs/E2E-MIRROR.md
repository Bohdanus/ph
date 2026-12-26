# E2E Mirror

drguz69/lightshopy.com (origin) is the canonical master repository. origin/main
owns accepted code. Bohdanus/ph (mirror) is the secondary collaboration and compute
repository used to communicate with Sonnet. It follows accepted origin changes; work
made on the mirror is a proposal until reviewed and landed on origin. Repository visibility
remains operator-controlled; workflow target guards bind to the repository name, not its
visibility.

The GitHub mirror is a separate repository, not a GitHub fork, and does not sync
automatically. Do not confuse it with the designated local main worktree, which the
landing machinery calls a protected read-only mirror. A green mirror run does not establish
that source-repository CI is green; source changes must be landed on origin first.

For agent validation, use the mirror's PR checks as the full-pipeline runner. The
--full CLI option below dispatches the full Playwright suite only; it does not run
every CI job.

These workflows use standard GitHub-hosted runners; GitHub currently documents
runner-minute usage for public repositories as free. Artifact storage is separate
and shares the account's Actions/GitHub Packages allowance; usage beyond the
included amount may be billed. Artifacts are retained for 7 days. Account spending
limits are managed outside this repository; larger runners are not used. Recheck the
[billing policy](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
before changing repository visibility, runner type, or artifact retention.

Run from a clean, committed, non-`main` branch:

```bash
npm run test:e2e:mirror -- --spec e2e/<file>.spec.ts [--platform linux|windows]
npm run test:e2e:mirror -- --full
npm run test:e2e:mirror -- --linux-baselines --chat-id <native-session-id>
```

Hosted macOS E2E is paused: it is deferred, not passed. CI runs Linux and Windows only,
and both focused routes refuse `macos`; run a macOS check on a local Mac.

The CLI pushes only the current branch to `mirror`, then runs its exact SHA. It uses
a normal fast-forward push; if the mirror branch has commits missing from the source
branch, the CLI refuses and Git also rejects any concurrent non-fast-forward update.
Use the CLI rather than bare `git push`: the local push default is the source repository.
The `test:e2e:mirror` CLI launches runs with `repository_dispatch`, which uses the
workflow version on the repository's default branch rather than a selectable feature
ref. Automatic CI also runs on pushes to `main` and pull requests targeting `main`.
Fork PRs receive read-only tokens; same-repository PR authors can edit workflow
permissions and are treated as trusted workflow authors. Focused and full CLI jobs are
read-only; failed-run artifacts go under
`test-results/remote-e2e/` for inspection.

Syncing the default branch is separate from this CLI. First verify the live `origin/main`
tip and that the accepted change is present there. Advance `mirror/main` to that exact SHA
only when the mirror tip is its ancestor, using the explicit `mirror` remote and
`refs/heads/main` refspec with no force option. If the refs diverge, audit every
mirror-only commit; review selected work on an origin-based task branch, land it on origin,
then retry the fast-forward. Keep other mirror-only commits preserved and record their
disposition. See [Repository authority and sync direction](ORCHESTRATION.md#repository-authority-and-sync-direction).

Linux baselines are captured and verified on `ubuntu-latest`. An isolated
`contents:write` job promotes only the seven Linux PNGs to that same mirror branch,
with the supplied `Chat:` trailer. It pushes the promotion as a normal fast-forward
from the captured source SHA; a concurrent branch update makes Git reject the push.
The CLI fast-forwards the local branch after rechecking its branch, HEAD, and worktree.
Keep that local checkout on the source branch until the command finishes: Git
fast-forward operates on the current HEAD, and a concurrent branch switch in the final
check/merge window cannot be excluded atomically.

The manual `Capture export baseline artifacts` workflow fills the Windows and macOS
capture gap. Run its workflow definition from `Bohdanus/ph` `main` and choose `all`,
`linux`, `windows`, or `macos`. `all` means Linux and Windows while hosted macOS is
paused; only an explicit `macos` choice starts a Mac runner. Leave `source_sha` blank to capture the selected main
revision, or provide a full commit SHA already available in the mirror to capture that
exact revision. It records and verifies the seven export images on each selected OS,
then uploads OS-named artifacts and Playwright diagnostics for seven days; artifact
names include both the source and workflow SHAs. It has read-only repository
permissions and does not commit or promote baselines. Sync the reviewed source `main`
to mirror `main` before using it. Linux
artifacts from this workflow support same-SHA cross-OS comparison only. Linux
promotion remains available only through the separate guarded `--linux-baselines`
workflow; Windows and macOS captures are evidence for review and must be proposed through
the normal source-branch landing path.

Visual baselines are OS-specific: the macOS (`darwin`), Linux, and Windows snapshot
trees are not interchangeable. GitHub currently documents public `macos-latest` as
M1/arm64 and `ubuntu-latest` as x64 ([runner reference](https://docs.github.com/actions/reference/runners/github-hosted-runners)).
Do not resolve a Linux mismatch by recording a macOS image into the Linux baseline.
Snapshot paths do not distinguish Intel and ARM macOS; add a separate architecture
lane before treating those renders as interchangeable. The DPR 1/2 PNG round-trip
test compares document-pixel data sampled from the canvas backing store with the
saved/reopened PNG; it does not cross-compare renderer screenshots. The Zoom Tool E2E checks
the rendered client-area box; unit tests also simulate a 15px classic scrollbar because macOS
may display scrollbars as overlays without consuming layout width.

The CLI refreshes mirror `main` and verifies that the requested workflow is active
and its Git blob exactly matches the committed workflow at your branch before it
pushes or dispatches. It pins the mirror `main` commit through run discovery, so a
run from a newer workflow revision is rejected. Linux baseline capture uses a
`repository_dispatch` event, which GitHub runs from the default branch; this keeps
the `contents:write` promotion job on trusted mirror `main` code even when the tested
feature branch contains workflow edits. Merge workflow changes to mirror `main`
first; a missing, disabled, or stale workflow is refused before the feature branch is
pushed. Dispatch requires `gh` write access to `Bohdanus/ph`; artifacts are retained
for 7 days.
Authenticate with `gh auth login`; never put a PAT in repository files or command
arguments, and revoke credentials exposed in chats or logs.
Resolve the native chat ID using [`CHAT-ID.md`](CHAT-ID.md).
