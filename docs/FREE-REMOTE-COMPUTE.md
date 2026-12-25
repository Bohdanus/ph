# Optional EC2 Diagnostics

The `ssh e2e` host is a small ARM64 machine for targeted Linux reproduction and
dependency-compatibility checks. It is optional. Use [`E2E-MIRROR.md`](E2E-MIRROR.md)
for routine focused or full E2E runs, cross-platform checks, and Linux baseline
capture.

## Observed environment

Read-only check via `ssh e2e` on 2026-10-25:

- Ubuntu 26.04.1 LTS, `aarch64` (ARM64)
- 2 CPUs, 1.8 GiB RAM, 4 GiB swap
- Node.js 24.22.1
- Google Chrome 156.0.8078.47

These are point-in-time observations; verify the host before relying on them.
Avoid concurrent browser E2E runs on this limited host.

GitHub's standard [`ubuntu-latest` runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
is x64. Because this host is ARM64, its screenshots are not substitutes for
the CI Linux baselines. Generate and promote those baselines only through
[`capture-linux-baselines.yml`](../.github/workflows/capture-linux-baselines.yml),
as described in [`E2E-MIRROR.md`](E2E-MIRROR.md).

## Unit Test Offload

The EC2 host can run the full unit suite with repository metadata and performance
checks to free up local resources. This on-demand diagnostic profile is separate
from both the lightweight feature-push gate and the protected publication profile.
The script locks concurrent offloads and uses an isolated remote worktree.

### Quick start

```bash
# Run unit tests on EC2 for current HEAD
npm run test:ec2:unit

# Run unit tests on EC2 for a specific commit
npm run test:ec2:unit:commit -- <full-commit-sha-or-local-branch>

# Or run directly with options
node scripts/ec2-unit-offload.mjs [<full-commit-sha-or-local-branch>] [--timeout <wait-ms>]
```

### How it works

1. **Lock acquisition** — Uses the swarm board (`e2e/.swarm-ec2-unit-offload`) to ensure only one unit test offload runs at a time. Waits up to 30 minutes (configurable with `--timeout`). The lease renews during the run; losing it stops the remote command.

2. **Prepare** — SSHes to EC2, fetches origin, and creates a uniquely named detached worktree below `/home/ubuntu/ph/.kilo/worktrees/`. It never resets or switches the primary checkout. The selected commit must be present in the EC2 repository after fetch.

3. **Install** — Runs `npm ci` to install dependencies.

4. **Test** — Runs `test:meta`, the full `npm run test` unit suite, and the serialized `test:performance` check, then streams output back. It does not replace the publication profile's TypeScript/build checks or hosted CI.

5. **Report** — Exits with the same code as the test run (0 = pass, 1 = fail).

### Configuration

Environment variables:

- `EC2_UNIT_LOCK_LEASE` — Lock lease duration (default: `30m`; minimum: `30s`)

The historical EC2 attempt recorded in the Nov 29 deployment chat ran one file
(74 brush-engine tests, 4.11 seconds total). The full test command reached the
shell tool's 120-second limit and did not complete; no remote typecheck, build,
or E2E run was recorded. That timeout is not a full-suite result. The script
now invokes the explicit metadata, full-unit, and performance profile so the full
unit suite remains available on demand without making it part of each push gate.

### Prerequisites

- SSH config entry `Host e2e` pointing to the EC2 instance (see `~/.ssh/config`)
- SSH key at `~/.ssh/aws1key.pem` with correct permissions (600)
- EC2 instance has Node.js 24+, npm, git, and 4GB+ swap configured

### Limitations

- ARM64 architecture: some native modules may behave differently than x64 CI
- 2GB RAM: tests run with `--maxWorkers=1` via vitest config; large test suites may need swap
- This runs the on-demand metadata, full unit-test, and performance profile. It is not the feature-push or
  protected-publication gate and does not create their local pass or publication proofs. It does not run `tsc`,
  `build`, or E2E tests.
- Not a substitute for CI: GitHub Actions on `ubuntu-latest` (x64) remains the source of truth

## Safe use and billing

Use a dedicated task worktree and follow the repository's
[`ORCHESTRATION.md`](ORCHESTRATION.md) and [`TESTING.md`](TESTING.md) rules.
Do not run project Git or npm commands from the main checkout.

Keep this host SSH-only; do not register it as a persistent GitHub Actions
self-hosted runner for workflows that process untrusted pull-request code.
Review GitHub's [security guidance](https://docs.github.com/en/actions/reference/security/secure-use)
before changing that boundary.

This guide does not verify the AWS account's plan, credits, or Free Tier
eligibility. Check the account's billing and Free Tier dashboards before
assuming no-cost use. Eligibility depends on account creation date and plan;
usage outside eligible benefits can incur charges. See the official
[EC2 Free Tier guidance](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html)
and [AWS Free Tier plans](https://docs.aws.amazon.com/us_en/awsaccountbilling/latest/aboutv2/free-tier.html).
