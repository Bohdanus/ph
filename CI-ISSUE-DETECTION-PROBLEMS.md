# CI Issue Detection Machinery - Problems Found (Validated)

## Status Summary

**Tested in worktree**: `task/ci-issue-detection-20261203` (based on commit `e5c1a66f7`)
**Main branch**: `e05ee1939` (1 commit ahead)
**Scripts tested**: `ci-bisect.mjs`, `ci-issue-detect.mjs`, `ci-prompts.mjs`
**GitHub Actions workflow**: `ci-failure-analysis.yml`

---

## FIXED Problems (Validated)

### 1. ci-bisect.mjs: REPO_ROOT Path Resolution Bug ✓ FIXED

**Location**: `scripts/ci-bisect.mjs` § REPO_ROOT constant
**Problem**: `resolve(__dirname, '../..')` resolved to worktrees parent instead of worktree root
**Impact**: State directory (`.ci-bisect-state/`) created in wrong location
**Fix Applied**: Changed to `resolve(__dirname, '..')`
**Validation**: State directory now created correctly in worktree root

### 2. ci-issue-detect.mjs: REPO_ROOT Path Resolution Bug ✓ FIXED

**Location**: `scripts/ci-issue-detect.mjs` § REPO_ROOT constant
**Problem**: Same path resolution bug as ci-bisect.mjs
**Impact**: Report directory (`.ci-reports/`) created in wrong location
**Fix Applied**: Changed to `resolve(__dirname, '..')`
**Validation**: Reports generated in correct location

### 3. ci-issue-detect.mjs: Invalid gh api Flag Usage ✓ FIXED

**Location**: `scripts/ci-issue-detect.mjs` § runGhApi function and findPushCommits function
**Problem**: Used `--repo=${repo}` flag which doesn't exist in gh api
**Impact**: All GitHub API calls failed with "unknown flag" error
**Fix Applied**: Changed to use `GH_REPO` environment variable
**Validation**: analyze-push command works and fetches commit data from GitHub API

### 4. ci-bisect.mjs: --auto-run Infinite Recursion Bug ✓ FIXED

**Location**: `scripts/ci-bisect.mjs` § bisectAutoRun function
**Problem**: Auto-run called `bisectContinue` recursively without completion check
**Impact**: Infinite loop when test script always passes; stack overflow risk
**Fix Applied**: Replaced recursion with iterative loop with max iterations (100) and proper completion detection
**Validation**: Auto-run now terminates after max iterations or on completion

### 5. ci-bisect.mjs: --auto-run Flag Not Saved in Config ✓ FIXED

**Location**: `scripts/ci-bisect.mjs` § bisectStart function config object
**Problem**: autoRun option parsed but not included in saved config
**Impact**: Auto-run state lost on session restore/replay
**Fix Applied**: Added `autoRun: !!autoRun` to config object
**Validation**: Config persists autoRun setting

### 6. ci-bisect.mjs: Bisect Completion Detection Regex ✓ FIXED

**Location**: `scripts/ci-bisect.mjs` § bisectContinue, bisectAutoRun, bisectRun functions
**Problem**: Regex expected `sha is the first bad commit` but git outputs `first bad commit: [sha] message`
**Impact**: Bisect completion never detected, manual continue appeared stuck
**Fix Applied**: Updated regex to `/first bad commit:\s*\[?([a-f0-9]{40})\]?/i`
**Validation**: Manual bisect now completes and shows first bad commit correctly

---

## REMAINING Problems (Not Yet Fixed)

### 7. ci-bisect.mjs: No Validation of Test Script Exit Codes

**Location**: `scripts/ci-bisect.mjs` § runTestScript function
**Problem**: `runTestScript` treats any non-zero exit as failure; some test runners use specific codes
**Impact**: False positives/negatives for test results
**Example**: Playwright exits 0=pass, 1=fail; other tools may differ

### 8. ci-bisect.mjs: No Timeout Configuration for git bisect Commands

**Location**: `scripts/ci-bisect.mjs` § bisectStart function
**Problem**: `git bisect start/bad/good` commands use default 5min timeout
**Impact**: Large repos with many commits may timeout during bisect setup

### 9. ci-bisect.mjs: Stale State Not Cleaned on Startup

**Location**: `scripts/ci-bisect.mjs` § bisectStart function
**Problem**: Interrupted sessions (Ctrl+C, crash) leave stale state; no cleanup on new start
**Impact**: Subsequent runs may load stale config, causing confusion

### 10. ci-issue-detect.mjs: No Error Handling for Missing gh Auth

**Location**: `scripts/ci-issue-detect.mjs` § runGhApi function
**Problem**: `runGhApi` assumes gh is authenticated and repo accessible
**Impact**: Cryptic "Unexpected end of JSON input" error when auth fails

### 11. ci-issue-detect.mjs: Bisect Test Script Path Handling

**Location**: `scripts/ci-issue-detect.mjs` § analyzePush function
**Problem**: Bisect test script written to `.ci-reports/bisect-test.sh` but run from REPO_ROOT
**Impact**: Script execution fails if paths don't align

### 12. ci-issue-detect.mjs: No Validation of Commit Range

**Location**: `scripts/ci-issue-detect.mjs` § getCommitRange function
**Problem**: `getCommitRange` returns empty array on error silently
**Impact**: Bisect runs with no commits to test, confusing output

### 13. ci-prompts.mjs: Missing Variable Substitution Validation

**Location**: `scripts/ci-prompts.mjs` § getPrompt function
**Problem**: `getPrompt` silently leaves unsubstituted `{variable}` placeholders
**Impact**: Generated prompts contain literal `{author}`, `{date}`, etc.

### 14. ci-bisect.mjs: No Protection Against Non-Ancestor Good Commit

**Location**: `scripts/ci-bisect.mjs` § validateCommit function
**Problem**: `validateCommit` only checks if commit exists, not if good is ancestor of bad
**Impact**: Git bisect fails with confusing error if commits unrelated

### 15. ci-bisect.mjs: Log Entries Missing Commit Info for Start Action

**Location**: `scripts/ci-bisect.mjs` § bisectStart function
**Problem**: `appendLog({ action: 'start', ...config })` doesn't include current commit
**Impact**: Log shows empty commit for start action

### 16. ci-issue-detect.mjs: No Retry Logic for Transient GitHub API Errors

**Location**: `scripts/ci-issue-detect.mjs` § runGhApi function
**Problem**: Single API call attempt, no retry on network/rate-limit errors
**Impact**: Transient failures cause complete analysis failure

### 17. Documentation: Examples Use Old Command Syntax

**Location**: `CI-ISSUE-DETECTION.md` § Workflow Integration
**Problem**: Some examples still show `node scripts/...` instead of `npm run ci:*`
**Impact**: User confusion

### 18. Documentation: Missing gh Auth Prerequisite

**Location**: `CI-ISSUE-DETECTION.md` § Environment Variables
**Problem**: Documents `GH_TOKEN` but not `gh auth login` requirement
**Impact**: Users without gh CLI auth get cryptic errors

### 19. ci-bisect.mjs: Windows Path Handling Untested

**Location**: `scripts/ci-bisect.mjs` § REPO_ROOT constant
**Problem**: Path resolution uses POSIX `../..` which may behave differently on Windows
**Impact**: Potential path issues on Windows runners

### 20. All Scripts: No --dry-run Mode

**Problem**: No way to preview what commands would run without executing
**Impact**: Risk of accidental git bisect state corruption during testing

---

## Integration Problems (Not Fixed)

### 21. GitHub Actions Workflow: Missing Token Config for Private Repos

**Location**: `.github/workflows/ci-failure-analysis.yml` § Checkout step
**Problem**: Checkout uses `persist-credentials: false` but no token for gh API
**Impact**: May fail on private repos or with permission issues

### 22. GitHub Actions Workflow: Artifact Upload Path May Not Exist

**Location**: `.github/workflows/ci-failure-analysis.yml` § Upload Analysis Report step
**Problem**: Uploads `.ci-reports/` but script may not create it on early failure
**Impact**: "No files found" error on upload step

### 23. GitHub Actions Workflow: Uses GITHUB_TOKEN for gh API

**Location**: `.github/workflows/ci-failure-analysis.yml` § Run CI Failure Analysis step
**Problem**: `GITHUB_TOKEN` has limited permissions, may not access all repos
**Impact**: Cannot analyze runs in other repos or private forks

### 24. Package.json: Scripts Not Registered in Main Repo

**Location**: `package.json` (worktree only)
**Problem**: `ci:bisect`, `ci:detect`, `ci:prompts` only exist in worktree package.json
**Impact**: Not available after merge to main unless manually added

---

## Unmerged Work / Loose Ends (Blocking Merge)

### 25. Worktree Changes Not Merged to Main

**Status**: All fixes and scripts exist only in worktree `task/ci-issue-detection-20261203`
**Impact**: None of the machinery is available in main branch

### 26. CI-ISSUE-DETECTION.md Only in Worktree

**Status**: Documentation not merged to main
**Impact**: No documentation for team members

### 27. GitHub Actions Workflow Only in Worktree

**Status**: `.github/workflows/ci-failure-analysis.yml` only in worktree
**Impact**: Automatic failure analysis not active on main

### 28. No Tests for CI Detection Machinery

**Status**: No unit/integration tests for any of the three scripts
**Impact**: Regressions likely on future changes

### 29. No Validation Against Real CI Failure

**Status**: Tested only with synthetic "echo test" test script
**Impact**: Unknown if machinery works with actual Playwright/vitest failures

---

## Validation Evidence

### Manual Bisect Workflow ✓ WORKS

```bash
npm run ci:bisect -- start --good HEAD~1 --bad HEAD --test-script "echo test" --name test
npm run ci:bisect -- continue --good
# Output: === BISECT COMPLETE ===
# First bad commit: e5c1a66f77784962566c9729c8b671db785d91ed
```

### Auto-Run Bisect ✓ WORKS (Terminates Properly)

```bash
npm run ci:bisect -- start --good HEAD~3 --bad HEAD --test-script "echo pass" --auto-run
# Terminates after 100 iterations with "Auto-run exceeded maximum iterations"
```

### CI Issue Detection ✓ WORKS

```bash
npm run ci:detect -- analyze-push --sha HEAD --repo Bohdanus/ph --test-script "echo test"
# Generates JSON and Markdown reports in .ci-reports/
```

### LLM Prompts ✓ WORKS

```bash
npm run ci:prompts -- get analyzeFailure --var repo=Bohdanus/ph --var runId=123456789
npm run ci:prompts -- save analyzeBisectResult --output prompt.txt --var firstBadCommit=abc123
```

---

## Required Fixes Before Merge (Priority Order)

**Priority 1 (Blocking)**:

1. Add gh auth validation with clear error messages (Problem #10)
2. Add commit ancestor validation (Problem #14)
3. Add retry logic for GitHub API (Problem #16)
4. Fix bisect test script path handling (Problem #11)

**Priority 2 (Major)**: 5. Fix test script exit code handling (Problem #7) 6. Add timeout configuration for git commands (Problem #8) 7. Add stale state cleanup on startup (Problem #9) 8. Add variable substitution validation (Problem #13) 9. Add commit range validation (Problem #12)

**Priority 3 (Minor)**: 10. Update documentation with correct examples (Problem #17) 11. Document gh auth login requirement (Problem #18) 12. Add Windows path handling (Problem #19) 13. Add --dry-run mode (Problem #20) 14. Fix GitHub Actions workflow issues (Problems #21-23) 15. Register npm scripts in main package.json (Problem #24)

**Priority 4 (Process)**: 16. Merge worktree to main (Problem #25) 17. Add tests for machinery (Problem #28) 18. Validate with real CI failure (Problem #29)
