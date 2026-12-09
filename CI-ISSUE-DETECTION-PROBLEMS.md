# CI Issue Detection - Open Problems

Open problems in the CI issue-detection machinery (`scripts/ci-bisect.mjs`, `scripts/ci-issue-detect.mjs`, `scripts/ci-prompts.mjs`, `.github/workflows/ci-failure-analysis.yml`). Fixed items are removed, not struck through. Usage and behavior live in [`CI-ISSUE-DETECTION.md`](CI-ISSUE-DETECTION.md).

## Bisect semantics

### 1. `--auto-run` treats every failure as a bad commit

`runTestScript` in `scripts/ci-bisect.mjs` maps any non-zero exit, a thrown error, and the 10-minute timeout to "bad". `run` (through `git bisect run`) honours exit 125 (skip) and 128 or more (abort); `--auto-run` does not, so a flaky or timed-out step condemns the commit it ran on.

### 2. Setup failures count as bad commits

The `bisect-test.sh` wrapper passes the test script's exit status through unchanged, which is what git expects. Git marks every code from 1 to 127 except 125 as bad, so a script that dies on "command not found" (127), a failed `npm ci`, or a missing browser blames the commit under test. A test script has to exit 125 itself for setup problems.

### 3. `start` does not clear leftover state

An interrupted session (Ctrl+C, crash) leaves `.ci-bisect-state/` and a git bisect in progress. `ci-bisect.mjs start` neither detects nor resets them. (`ci-issue-detect.mjs` resets any bisect before it starts its own.)

### 4. Bash is required, Windows is untested

Both bisect paths write a `#!/bin/bash` wrapper and run test scripts through `bash -c`. There is no Windows support and nothing checks for it.

### 5. No `--dry-run`

There is no way to print the git commands a session would run without running them.

## Post-push analysis

### 6. The bisect command is not derived from the failure

The workflow always bisects with `npm run test:e2e:unit`, whatever job failed. A failure in another job (typecheck, build, a Playwright shard) is not reproduced by that command, so the bisect reports nothing useful or blames the wrong commit.

### 7. Dependencies are not reinstalled between bisect steps

The workflow runs `npm ci` once at the push head. A bisected commit that changed `package-lock.json` is tested against the wrong `node_modules`.

### 8. Only merge commits are expanded into a commit range

`analyzePush` reads the commit list from a merge commit's parents. A multi-commit fast-forward or rebase push arrives as a head commit with one parent and is analyzed as a single commit, with no bisect. The first parent of a merge is also assumed to have been green.

### 9. Bisect timeout equals the job timeout

`runBisectForPush` allows `git bisect run` 60 minutes and the job has `timeout-minutes: 60`, so a long bisect is cancelled by the job before the report step has a result to write.

## Validation

### 10. Never run against a real CI failure

The machinery has been exercised with synthetic test scripts and temporary repositories only. No real failed Playwright or vitest run has been analyzed end to end, and the `gh` calls are covered by injected fakes, not a live API.

### 11. Report generation is untested

`generateReport` and the `analyze` / `analyze-push` command handlers have no tests; only range handling, bisect, `gh` retry, and prompt substitution do.
