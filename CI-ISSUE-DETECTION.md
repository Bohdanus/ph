# CI Issue Detection Machinery

This document describes the tooling for detecting, analyzing, and narrowing down CI issues after they are pushed to GitHub.

## Overview

When multiple commits are pushed together (especially merge commits), GitHub Actions runs CI once for the entire push. If the CI fails, it's unclear which commit introduced the regression. This machinery automates:

1. **Post-push analysis** - Fetch CI run data, identify failed jobs/steps
2. **Commit range identification** - Find all commits in the push
3. **Automated git bisect** - Binary search to find the first bad commit
4. **Root cause analysis** - Generate detailed reports with evidence
5. **LLM-assisted analysis** - Prompt templates for AI-assisted debugging

## Scripts

Three npm scripts are available for convenience:

```bash
npm run ci:bisect   # Local git bisect automation
npm run ci:detect   # GitHub Actions post-push analysis
npm run ci:prompts  # LLM prompt templates
```

### 1. `ci-bisect.mjs` - Local Git Bisect Automation

Automates git bisect for CI failures with state persistence.

```bash
# Start a new bisect session (manual mode)
npm run ci:bisect -- start \
  --good <known-good-commit> \
  --bad <known-bad-commit> \
  --test-script "npm run test:e2e" \
  --name "e2e-regression-2026-12-03"

# After running tests manually at each step:
npm run ci:bisect -- continue --good   # test passed
npm run ci:bisect -- continue --bad    # test failed
npm run ci:bisect -- continue --skip   # inconclusive

# Automated bisect (runs test script at each step)
npm run ci:bisect -- start \
  --good abc123 --bad def456 \
  --test-script "npm run test:e2e" \
  --auto-run
npm run ci:bisect -- run

# Status and management
npm run ci:bisect -- status
npm run ci:bisect -- log
npm run ci:bisect -- reset
npm run ci:bisect -- replay
```

**State Persistence**: Bisect state is saved in `.ci-bisect-state/` and survives session restarts.

### 2. `ci-issue-detect.mjs` - GitHub Actions Post-Push Analysis

Analyzes CI failures from GitHub Actions and runs automated bisect.

```bash
# Analyze a failed CI run
npm run ci:detect -- analyze \
  --run-id 123456789 \
  --repo Bohdanus/ph \
  --test-script "npm run test:e2e"

# Analyze a specific push commit
npm run ci:detect -- analyze-push \
  --sha abc123def456 \
  --repo Bohdanus/ph \
  --test-script "npm run test:e2e"

# View generated report
npm run ci:detect -- report 123456789
```

**Output**: Generates JSON and Markdown reports in `.ci-reports/`

### 3. `ci-prompts.mjs` - LLM Prompt Templates

Provides structured prompts for AI-assisted root cause analysis.

```bash
# List available prompts
npm run ci:prompts -- list

# Get a prompt with variables
npm run ci:prompts -- get analyzeFailure \
  --var repo=Bohdanus/ph \
  --var runId=123456789 \
  --var workflow=ci.yml \
  --var headSha=abc123 \
  --var jobName="e2e (linux, shard 1)" \
  --var failedSteps="Run Playwright specs" \
  --var logs="$(cat failure.log)" \
  --var commits="$(git log --oneline abc123..def456)"

# Save prompt to file
npm run ci:prompts -- save analyzeBisectResult \
  --output bisect-prompt.txt \
  --var firstBadCommit=abc123 \
  --var commitMessage="Fix: Update layer blending" \
  --var diffStat="5 files changed, 42 insertions(+), 18 deletions(-)" \
  --var diff="$(git show abc123)"
```

**Available Prompts**:

- `analyzeFailure` - General CI failure analysis
- `analyzeBisectResult` - Post-bisect root cause analysis
- `analyzeFlakiness` - Test flakiness pattern analysis
- `analyzeInfrastructure` - Environment/infrastructure failures
- `analyzeVisualRegression` - Visual regression failures
- `generateReproScript` - Minimal reproduction script generation
- `generateRegressionTest` - Regression test creation

## Workflow Integration

### Pre-Push (Local)

```bash
# Before pushing, run full test suite
npm run gate:push

# If you suspect a recent change broke something:
npm run ci:bisect -- start \
  --good origin/main \
  --bad HEAD \
  --test-script "npm run test:e2e"
```

### Post-Push (CI Failure)

1. **Get the failed run ID** from GitHub Actions UI or `gh run list`
2. **Run analysis**:
   ```bash
   npm run ci:detect -- analyze \
     --run-id <RUN_ID> \
     --repo Bohdanus/ph
   ```
3. **Review the generated report** in `.ci-reports/ci-analysis-<RUN_ID>.md`
4. **Use LLM prompts** for deeper analysis:
   ```bash
   npm run ci:prompts -- get analyzeBisectResult \
     --var firstBadCommit=<COMMIT> \
     --var diff="$(git show <COMMIT>)" \
     --output prompt.txt
   # Feed prompt.txt to your preferred LLM
   ```

### Merge Commits (Multiple Commits)

When a merge commit brings many commits:

```bash
# The analysis automatically detects merge commits
# and tests all commits in the merge range

# For manual bisect of a merge:
git log --oneline --reverse origin/main..HEAD
# Test each commit manually or use ci-bisect.mjs
```

## Report Format

Reports contain:

1. **Run Analysis** - CI run metadata, failed jobs, failed steps
2. **Push Analysis** - All commits in the push, merge detection
3. **Bisect Result** - First bad commit with diff and statistics
4. **Failed Job Details** - Step-level failure information
5. **Markdown Summary** - Human-readable report for sharing

## Configuration

### Test Scripts

Common test scripts for `--test-script`:

```bash
# Full E2E suite (slow, comprehensive)
npm run test:e2e

# Focused E2E (faster, specific spec)
npx playwright test e2e/specific.spec.ts

# Unit tests only
npm run test

# Type-check + lint (fast, catches code issues)
npm run tsc && npm run lint:check

# Specific flaky test
npx playwright test --workers=1 --retries=3 e2e/flaky.spec.ts
```

### Environment Variables

```bash
# GitHub token for API access (required for ci-issue-detect.mjs)
export GH_TOKEN=<your-token>

# Or use gh auth login
gh auth login
```

## Best Practices

### 1. Use Focused Test Scripts for Bisect

Bisect runs the test many times. Use the narrowest test that reproduces the failure:

```bash
# Good: Specific failing test
--test-script "npx playwright test e2e/layers.spec.ts --workers=1"

# Bad: Full suite (slow)
--test-script "npm run test:e2e"
```

### 2. Handle Flakiness

For flaky tests, add retries to the test script:

```bash
--test-script "npx playwright test --retries=3 e2e/flaky.spec.ts"
```

### 3. Preserve Bisect State

The `.ci-bisect-state/` directory persists across sessions. Commit it if you want to share bisect progress:

```bash
git add .ci-bisect-state/
git commit -m "ci: preserve bisect state for issue #123"
```

### 4. Use LLM Prompts Systematically

1. Start with `analyzeFailure` for initial triage
2. Use `analyzeBisectResult` after bisect completes
3. Use `analyzeFlakiness` for intermittent failures
4. Use `generateReproScript` to create minimal test cases
5. Use `generateRegressionTest` to create permanent regression tests

## Troubleshooting

### Bisect Stuck at Merge Commit

```bash
# Skip merge commits during bisect
git bisect skip $(git rev-list --merges <good>..<bad>)
```

### Test Script Times Out

Increase timeout in the script or use a faster test subset.

### GitHub API Rate Limited

```bash
# Use authenticated gh CLI
gh auth login

# Or set GH_TOKEN with higher limits
export GH_TOKEN=<token-with-repo-scope>
```

### No Commits Between Good and Bad

```bash
# Verify commits exist
git log --oneline <good>..<bad>

# Check if good is actually an ancestor of bad
git merge-base --is-ancestor <good> <bad> && echo "yes" || echo "no"
```

## Example: Complete Investigation

```bash
# 1. CI fails on push abc123
# 2. Get run ID from GitHub
RUN_ID=123456789

# 3. Analyze
npm run ci:detect -- analyze \
  --run-id $RUN_ID \
  --repo Bohdanus/ph \
  --test-script "npx playwright test e2e/layers.spec.ts --workers=1"

# 4. Review report
cat .ci-reports/ci-analysis-$RUN_ID.md

# 5. Deep dive with LLM
npm run ci:prompts -- get analyzeBisectResult \
  --var firstBadCommit=<from-report> \
  --var diff="$(git show <from-report>)" \
  --var testCommand="npx playwright test e2e/layers.spec.ts" \
  --var failureSymptoms="Layer panel not updating after drag" \
  > bisect-prompt.txt

# 6. Feed bisect-prompt.txt to LLM, get fix
# 7. Apply fix, verify locally
# 8. Create regression test
npm run ci:prompts -- get generateRegressionTest \
  --var issueDescription="Layer panel drag not updating" \
  --var rootCause="Event handler not re-attached after React 19 upgrade" \
  --var fixCommit=<fix-commit> \
  --var area="layers-panel" \
  > regression-test.ts

# 9. Add test, push fix
```

## Files Created

```
/scripts/
  ci-bisect.mjs          # Local git bisect automation
  ci-issue-detect.mjs    # GitHub Actions post-push analysis
  ci-prompts.mjs         # LLM prompt templates

/.ci-bisect-state/       # Bisect session state (gitignored)
/.ci-reports/            # Analysis reports (gitignored)
```

## Integration with Existing Tooling

- Works with `npm run test:e2e` and `npm run test:e2e:unit`
- Compatible with `mirror-e2e.mjs` for remote E2E runs
- Uses `gh` CLI for GitHub API access
- Respects existing `playwright.config.ts` settings
- Integrates with `repo-state-gate.mjs` for worktree awareness

## Next Steps

1. **Create GitHub Action** for automatic post-failure analysis (see `.github/workflows/ci-failure-analysis.yml`)
2. **Add Slack/email notifications** for bisect completion
3. **Build dashboard** for historical failure tracking
4. **Integrate with `e2e-hardening-cron`** for automated flakiness detection
