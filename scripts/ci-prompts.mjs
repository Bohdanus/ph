#!/usr/bin/env node
/**
 * CI Issue Detection - Prompt Templates
 *
 * This script provides prompt templates for LLM-assisted root cause analysis
 * of CI failures. These prompts can be used with various AI models to help
 * analyze failure logs, identify patterns, and suggest fixes.
 */

import { writeFileSync } from 'node:fs';

import { isEntryPoint } from './lib/entrypoint.mjs';

export const PROMPTS = {
  // Main analysis prompt for CI failure logs
  analyzeFailure: `
You are an expert software engineer analyzing a CI failure. Given the following context:

**Repository**: {repo}
**Run ID**: {runId}
**Workflow**: {workflow}
**Head Commit**: {headSha}
**Failed Job**: {jobName}
**Failed Steps**: {failedSteps}

**Failure Logs**:
{logs}

**Commits in Push** (if merge):
{commits}

Please provide:
1. **Failure Classification**: What type of failure is this? (test flakiness, infrastructure, code regression, dependency, environment)
2. **Root Cause Hypothesis**: What is the most likely cause based on the evidence?
3. **Affected Component**: Which part of the codebase is affected?
4. **Reproduction Steps**: How to reproduce locally?
5. **Bisect Strategy**: If multiple commits in push, which commits to test first?
6. **Proposed Fix**: What change would likely resolve this?
7. **Confidence Level**: High/Medium/Low with reasoning

Be specific and evidence-based. Reference exact log lines, error messages, and commit changes.
`,

  // Prompt for analyzing git bisect results
  analyzeBisectResult: `
You are analyzing the result of a git bisect operation to find the commit that introduced a CI failure.

**Bisect Result**:
- First Bad Commit: {firstBadCommit}
- Commit Message: {commitMessage}
- Author: {author}
- Date: {date}
- Changed Files: {changedFiles}
- Diff Stat: {diffStat}

**Test That Failed**: {testCommand}
**Failure Symptoms**: {failureSymptoms}

**Commit Diff**:
{diff}

Please provide:
1. **Causal Analysis**: How does this specific change cause the observed failure?
2. **Code Path**: Trace from the change to the failure point
3. **Why It Worked Before**: What assumption did the old code make?
4. **Why It Fails Now**: What assumption does the new code break?
5. **Fix Options**: At least 2 approaches with trade-offs
6. **Regression Test**: What test would catch this in the future?
7. **Risk Assessment**: Could this affect other areas?

Focus on the MECHANISM of failure, not just the symptoms.
`,

  // Prompt for analyzing test flakiness patterns
  analyzeFlakiness: `
You are analyzing test flakiness patterns in a CI pipeline.

**Test Name**: {testName}
**Failure Rate**: {failureRate}% ({failureCount}/{totalRuns})
**Platforms**: {platforms}
**Time Range**: {timeRange}

**Recent Failure Logs**:
{logs}

**Test Code**:
{testCode}

**Related Commits** (last 30 days):
{commits}

Please provide:
1. **Flakiness Pattern**: Timing, race condition, resource contention, environment?
2. **Root Cause Category**: 
   - Async timing / race condition
   - Shared state / test pollution
   - Resource exhaustion (memory, ports, files)
   - External dependency (network, clock, RNG)
   - Browser/OS specific behavior
   - Test infrastructure (setup/teardown)
3. **Specific Trigger**: What conditions cause the failure?
4. **Fix Strategy**: 
   - Test-level fix (retry, wait, isolation)
   - Code-level fix (synchronization, determinism)
   - Infrastructure fix (resource limits, ordering)
5. **Verification**: How to prove the fix works?
6. **Prevention**: How to prevent similar flakiness?

Reference specific lines in test code and failure logs.
`,

  // Prompt for infrastructure/environment failures
  analyzeInfrastructure: `
You are analyzing a CI infrastructure/environment failure.

**Error Type**: {errorType}
**Error Message**: {errorMessage}
**Runner OS**: {os}
**Runner Arch**: {arch}
**Node Version**: {nodeVersion}
**Playwright Version**: {playwrightVersion}

**Failure Context**:
{context}

**Recent Changes to CI Config**:
{ciChanges}

**Dependency Changes**:
{dependencyChanges}

Please provide:
1. **Failure Category**: 
   - Dependency installation (npm ci, playwright install)
   - Browser launch (missing deps, version mismatch)
   - Resource limits (memory, disk, timeout)
   - Network/connectivity
   - GitHub Actions platform issue
   - Version mismatch (Node, browser, Playwright)
2. **Root Cause**: Specific misconfiguration or environmental issue
3. **Fix**: Exact change to workflow files, dependency versions, or setup scripts
4. **Validation**: How to test the fix without pushing?
5. **Rollback Plan**: If fix introduces new issues

Be specific about versions, paths, and commands.
`,

  // Prompt for visual regression failures
  analyzeVisualRegression: `
You are analyzing a visual regression test failure.

**Test**: {testName}
**Platform**: {platform}
**Baseline Commit**: {baselineCommit}
**Current Commit**: {currentCommit}

**Diff Stats**:
- Pixel Difference: {pixelDiff}%
- Threshold: {threshold}%
- Max Diff: {maxDiff}%

**Failure Image Analysis**:
{imageAnalysis}

**Related Code Changes**:
{codeChanges}

**Rendering Pipeline**:
- Browser: {browser}
- Viewport: {viewport}
- DPR: {dpr}
- Color Profile: {colorProfile}

Please provide:
1. **Classification**:
   - Intentional change (new feature, fix)
   - Unintentional regression (CSS, layout, rendering)
   - Platform-specific rendering difference
   - Baseline outdated (intentional change not promoted)
   - Flaky (anti-aliasing, font rendering, timing)
2. **Root Cause**: Specific CSS/JS/layout change causing difference
3. **Affected Elements**: Which DOM elements/components?
4. **Fix Options**:
   - Update baseline (if intentional)
   - Fix code (if regression)
   - Adjust threshold/mask (if acceptable variance)
   - Platform-specific baseline
5. **Verification Steps**: How to confirm fix visually
`,

  // Prompt for generating reproduction scripts
  generateReproScript: `
Generate a minimal reproduction script for the following CI failure:

**Failure Type**: {failureType}
**Error**: {error}
**Stack Trace**: {stackTrace}
**Suspected Component**: {component}
**Related Files**: {files}

**Environment**:
- OS: {os}
- Node: {nodeVersion}
- Playwright: {playwrightVersion}

Please provide:
1. **Minimal Reproduction**: A standalone script that reproduces the issue
2. **Dependencies**: Only what's needed
3. **Run Instructions**: Exact commands
4. **Expected vs Actual**: Clear success/failure criteria
5. **Debugging Hooks**: Console logs, breakpoints, traces

The script should be runnable with \`npx playwright test repro.spec.ts\` or \`node repro.js\`.
`,

  // Prompt for creating regression tests
  generateRegressionTest: `
Create a regression test for the following fixed issue:

**Issue**: {issueDescription}
**Root Cause**: {rootCause}
**Fix Commit**: {fixCommit}
**Fix Description**: {fixDescription}

**Test Requirements**:
- Must fail before the fix
- Must pass after the fix
- Isolated (no external dependencies)
- Fast (< 30 seconds)
- Deterministic

**Affected Area**: {area}
**Test Type**: {unit|integration|e2e}

Please provide:
1. **Test File**: Complete test code
2. **Test Name**: Descriptive name following project conventions
3. **Setup/Teardown**: Required fixtures
4. **Assertions**: Specific checks that validate the fix
5. **Edge Cases**: Additional test cases to prevent regression
6. **Documentation**: Comment explaining what regression this prevents
`,
};

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The `{name}` placeholders a template uses, in order of first appearance. */
export function placeholdersOf(template) {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]))];
}

/**
 * Fill a prompt template.
 *
 * Substitution is a single pass, so a value that itself contains `{name}` or `$&` is inserted
 * literally. A placeholder with no variable throws and lists every one that is missing, so a
 * prompt is never sent with a literal `{author}` in it; pass `{ allowPartial: true }` to keep
 * the unfilled placeholders on purpose.
 */
export function getPrompt(name, variables = {}, { allowPartial = false } = {}) {
  if (!Object.hasOwn(PROMPTS, name)) {
    throw new Error(`Unknown prompt: ${name}`);
  }
  const template = PROMPTS[name];

  const missing = placeholdersOf(template).filter((key) => !Object.hasOwn(variables, key));
  if (missing.length > 0 && !allowPartial) {
    throw new Error(
      `Prompt "${name}" is missing variables: ${missing.join(', ')}. ` +
        `Pass them with --var name=value, or use --allow-partial to keep the placeholders.`
    );
  }

  return template.replace(PLACEHOLDER, (placeholder, key) =>
    Object.hasOwn(variables, key) ? String(variables[key]) : placeholder
  );
}

export function listPrompts() {
  return Object.keys(PROMPTS);
}

/** Parse the `--var key=value` and `--allow-partial` options; values may themselves contain `=`. */
export function parsePromptOptions(args) {
  const variables = {};
  let outputFile = null;
  let allowPartial = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--var' && i + 1 < args.length) {
      const pair = args[++i];
      const separator = pair.indexOf('=');
      if (separator <= 0) throw new Error(`--var expects key=value, got: ${pair}`);
      variables[pair.slice(0, separator)] = pair.slice(separator + 1);
    } else if (args[i] === '--output') {
      outputFile = args[++i];
    } else if (args[i] === '--allow-partial') {
      allowPartial = true;
    }
  }
  return { variables, outputFile, allowPartial };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
CI Issue Detection - LLM Prompt Templates

Usage:
  node scripts/ci-prompts.mjs list
  node scripts/ci-prompts.mjs get <prompt-name> [--var key=value ...] [--allow-partial]
  node scripts/ci-prompts.mjs save <prompt-name> --output <file> [--var key=value ...] [--allow-partial]

Available Prompts:
${Object.keys(PROMPTS)
  .map((k) => `  ${k}`)
  .join('\n')}

Variables are substituted using {variableName} syntax. A placeholder with no --var is an
error; --allow-partial leaves it in the output instead.

Examples:
  node scripts/ci-prompts.mjs get analyzeFailure --var repo=Bohdanus/ph --var runId=12345
  node scripts/ci-prompts.mjs save analyzeBisectResult --output prompt.txt --allow-partial --var firstBadCommit=abc123
`);
    process.exit(0);
  }

  const command = args[0];
  const cmdArgs = args.slice(1);

  try {
    switch (command) {
      case 'list':
        console.log('Available prompts:');
        for (const name of listPrompts()) {
          console.log(`  ${name}`);
        }
        break;

      case 'get': {
        const promptName = cmdArgs[0];
        if (!promptName) throw new Error('Prompt name required');

        const { variables, allowPartial } = parsePromptOptions(cmdArgs.slice(1));
        console.log(getPrompt(promptName, variables, { allowPartial }));
        break;
      }

      case 'save': {
        const promptName = cmdArgs[0];
        if (!promptName) throw new Error('Prompt name required');

        const { variables, outputFile, allowPartial } = parsePromptOptions(cmdArgs.slice(1));
        if (!outputFile) throw new Error('--output file required');

        writeFileSync(outputFile, getPrompt(promptName, variables, { allowPartial }));
        console.log(`Prompt saved to ${outputFile}`);
        break;
      }

      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

if (isEntryPoint(import.meta.url)) main();
