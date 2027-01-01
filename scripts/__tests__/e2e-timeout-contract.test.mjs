import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { E2E_SHARD_PLAN } from '../e2e-skip-baseline.mjs';

const testDirectory = import.meta.dirname;
const ciWorkflow = readFileSync(join(testDirectory, '../../.github/workflows/ci.yml'), 'utf8');
const focusedE2EWorkflow = readFileSync(join(testDirectory, '../../.github/workflows/focused-e2e.yml'), 'utf8');
const baselineCaptureWorkflow = readFileSync(
  join(testDirectory, '../../.github/workflows/capture-linux-baselines.yml'),
  'utf8'
);
const platformBaselineCaptureWorkflow = readFileSync(
  join(testDirectory, '../../.github/workflows/capture-platform-export-baselines.yml'),
  'utf8'
);
const playwrightConfig = readFileSync(join(testDirectory, '../../playwright.config.ts'), 'utf8');
const packageManifest = JSON.parse(readFileSync(join(testDirectory, '../../package.json'), 'utf8'));
const packageLock = JSON.parse(readFileSync(join(testDirectory, '../../package-lock.json'), 'utf8'));
const e2eVitestConfig = readFileSync(join(testDirectory, '../../vitest.e2e.config.ts'), 'utf8');
const e2eRunTests = readFileSync(join(testDirectory, 'e2e-run.test.mjs'), 'utf8');
const mainLandingAlertTests = readFileSync(join(testDirectory, 'main-landing-alert.test.mjs'), 'utf8');
const mainWorktreeGuardTests = readFileSync(join(testDirectory, 'main-worktree-guard.test.mjs'), 'utf8');
const unitVitestConfig = readFileSync(join(testDirectory, '../../vitest.config.ts'), 'utf8');
// These source scans inventory direct test-registration forms; they are drift tripwires, not AST validation.
const WINDOWS_ONLY_SKIP_PATTERN =
  /\b(?:it|test|describe|suite)\s*\.\s*skipIf\s*\(\s*process\s*\.\s*platform\s*!==\s*(['"])win32\1\s*\)(?=\s*\()/g;
const WINDOWS_EXCLUDED_SKIP_PATTERN =
  /(?:\b(?:it|test|describe|suite)\s*\.\s*skipIf\s*\(\s*process\s*\.\s*platform\s*===\s*(['"])win32\1\s*\)|\(\s*process\s*\.\s*platform\s*===\s*(['"])win32\2\s*\?\s*(?:it|test|describe|suite)\s*\.\s*skip\s*:\s*(?:it|test|describe|suite)\s*\))(?=\s*\()/g;
// This is nominal job headroom: GitHub's clock includes setup while Playwright's starts at test launch.
// The reserved budget must cover setup and report/upload work across each workflow.
const minimumJobHeadroomMinutes = 10;
// Playwright PR https://github.com/microsoft/playwright/pull/43605 disables TcpPortRandomizationWin starting in v1.65.0.
const minimumWindowsSocketFixVersion = '1.65.0';
const focusedRunnerExpression =
  "${{ github.event.client_payload.platform == 'windows' && 'windows-latest' || 'ubuntu-latest' }}";

function compareVersions(left, right) {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

function readCiE2EMatrix(workflow = ciWorkflow) {
  workflow = workflow.replace(/\r\n?/g, '\n');
  const e2eJobStart = workflow.indexOf('\n  e2e:\n');
  const e2eJobEnd = workflow.indexOf('\n  e2e-skip-baseline:\n', e2eJobStart);
  if (e2eJobStart < 0 || e2eJobEnd < 0) {
    throw new Error('Could not find the e2e matrix job in .github/workflows/ci.yml');
  }

  const e2eJob = workflow.slice(e2eJobStart, e2eJobEnd);
  if (!e2eJob.includes('timeout-minutes: ${{ matrix.timeout }}')) {
    throw new Error('The e2e job must apply each matrix row timeout with timeout-minutes: ${{ matrix.timeout }}');
  }

  const matrixMatch = e2eJob.match(/^        include:\r?\n([\s\S]*?)(?=^    needs:)/m);
  if (!matrixMatch) throw new Error('Could not find the e2e matrix include rows in .github/workflows/ci.yml');

  return matrixMatch[1]
    .split(/(?=^[ \t]*-[ \t]+platform:)/m)
    .filter((row) => /^[ \t]*-[ \t]+platform:/m.test(row))
    .map((row) => {
      const fields = Object.fromEntries(
        [...row.matchAll(/^[ \t]*(?:-[ \t]+)?([a-z-]+):[ \t]*([^\r\n]*?)[ \t]*$/gm)].map((match) => [
          match[1],
          match[2],
        ])
      );
      return {
        platform: fields.platform,
        os: fields.os,
        shard: Number(fields.shard),
        shards: Number(fields.shards),
        jobTimeoutMinutes: Number(fields.timeout),
        installCommand: fields['install-command'],
      };
    });
}

function readPlaywrightCiTimeouts(config = playwrightConfig) {
  const timeoutMatch = config.match(
    /^[ \t]*globalTimeout:\s*ci\s*\?\s*\(process\.platform\s*===\s*['"]darwin['"]\s*\?\s*(\d+)\s*:\s*(\d+)\)\s*\*\s*60_000/m
  );
  if (!timeoutMatch) {
    throw new Error('Could not find the explicit CI globalTimeout expression in playwright.config.ts');
  }

  return {
    macos: Number(timeoutMatch[1]),
    other: Number(timeoutMatch[2]),
  };
}

function readWorkflowScalar(jobBlock, fieldName) {
  const fieldMatch = jobBlock.match(new RegExp(`^ {4}${fieldName}:[ \\t]*([^\\r\\n]+)$`, 'm'));
  if (!fieldMatch) throw new Error(`Could not find the active ${fieldName} field in the workflow job`);
  return fieldMatch[1];
}

function readJobBlock(workflow, jobName) {
  workflow = workflow.replace(/\r\n?/g, '\n');
  const jobStart = workflow.indexOf(`\n  ${jobName}:\n`);
  if (jobStart < 0) throw new Error(`Could not find the ${jobName} job`);

  const nextJobStart = workflow.slice(jobStart + 1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const jobEnd = nextJobStart < 0 ? workflow.length : jobStart + 1 + nextJobStart;
  return workflow.slice(jobStart + 1, jobEnd);
}

function hasNonFalseContinueOnError(jobBlock) {
  const parsedWorkflow = parseYaml(`jobs:\n${jobBlock}`);
  const jobs = parsedWorkflow?.jobs;
  const jobNames = jobs && Object.keys(jobs);
  if (!jobNames || jobNames.length !== 1) throw new Error('Expected exactly one job in the workflow block');

  const job = jobs[jobNames[0]];
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw new Error('Expected a workflow job mapping');
  if (Object.hasOwn(job, 'continue-on-error') && job['continue-on-error'] !== false) return true;

  return (
    Array.isArray(job.steps) &&
    job.steps.some(
      (step) =>
        step &&
        typeof step === 'object' &&
        !Array.isArray(step) &&
        Object.hasOwn(step, 'continue-on-error') &&
        step['continue-on-error'] !== false
    )
  );
}

function parseJobId(value) {
  const trimmed = value.trim();
  const match = trimmed.match(/^(?:(["'])([a-z_][a-z0-9_-]*)\1|([a-z_][a-z0-9_-]*))$/i);
  const jobId = match?.[2] ?? match?.[3];
  if (!jobId) throw new Error('Expected a workflow job ID');
  return jobId;
}

function readJobNeeds(jobBlock) {
  const activeLines = jobBlock
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'));
  const jobHeader = activeLines.find((line) => line.trim());
  if (!jobHeader) throw new Error('Expected a workflow job block');
  const jobIndent = jobHeader.match(/^\s*/)[0].length;
  const fieldIndent = jobIndent + 2;
  const needsIndexes = activeLines.flatMap((line, index) => {
    const lineIndent = line.match(/^\s*/)[0].length;
    return lineIndent === fieldIndent && /^\s*needs\s*:/.test(line) ? [index] : [];
  });
  if (needsIndexes.length !== 1) throw new Error('Expected exactly one active needs field in the workflow job');

  const needsIndex = needsIndexes[0];
  const needsLine = activeLines[needsIndex];
  const inlineList = needsLine.match(/^\s*needs\s*:\s*\[([^\]]*)\]\s*(?:#.*)?$/);
  if (inlineList)
    return inlineList[1]
      .split(',')
      .map((jobName) => jobName.trim())
      .filter(Boolean)
      .map(parseJobId);
  if (!/^\s*needs\s*:\s*(?:#.*)?$/.test(needsLine)) {
    throw new Error('Expected needs to be a flow list or an indented job list');
  }

  const dependencies = [];
  for (const line of activeLines.slice(needsIndex + 1)) {
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= fieldIndent) break;
    const item = line.match(/^\s*-\s*(.*?)\s*(?:#.*)?$/);
    if (!item) throw new Error('Expected each needs list item to name one workflow job');
    dependencies.push(parseJobId(item[1]));
  }
  return dependencies;
}

function readFixedJobTimeoutMinutes(jobBlock, jobName) {
  const timeoutMatch = jobBlock.match(/^[ \t]+timeout-minutes:[ \t]+(\d+)[ \t]*$/m);
  if (!timeoutMatch) throw new Error(`Could not find a fixed timeout-minutes value for the ${jobName} job`);
  return Number(timeoutMatch[1]);
}

function readPlaywrightRunCommands(jobBlock) {
  return [...jobBlock.matchAll(/^[ \t]+run:[ \t]+([^\r\n]*)$/gm)]
    .map((match) => match[1])
    .filter(
      (command) =>
        /(?:npx playwright test|scripts\/e2e-run\.mjs|e2e-cap\/e2e-memory-cap\.mjs|test:e2e)/.test(command) ||
        command.includes('@playwright/test/cli.js')
    );
}

function readConditionalTestSkipCounts(testRoots, pattern, testFilePattern = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/) {
  const repositoryRoot = join(testDirectory, '../..');
  const files = [];

  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && testFilePattern.test(entry.name)) files.push(path);
    }
  };

  for (const root of testRoots) visit(join(repositoryRoot, root));

  const counts = Object.create(null);
  for (const file of files) {
    const count = readFileSync(file, 'utf8').match(pattern)?.length ?? 0;
    if (count > 0) counts[relative(repositoryRoot, file).split(sep).join('/')] = count;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

// The gate runs whatever its jobs did. A draft pull request is the one case without a verdict: its heavy jobs do not run.
const GATE_CONDITION = "${{ always() && !(github.event_name == 'pull_request' && github.event.pull_request.draft) }}";

describe('E2E timeout contract', () => {
  it('detects an unguarded direct Playwright invocation alongside a supervised one', () => {
    const direct = 'node node_modules/@playwright/test/cli.js test --workers=1';
    const guarded = 'node "$RUNNER_TEMP/e2e-cap/e2e-memory-cap.mjs" --receipt receipt.json -- ' + direct;
    expect(readPlaywrightRunCommands('        run: ' + guarded + '\n        run: ' + direct)).toEqual([
      guarded,
      direct,
    ]);
  });

  it('recognizes Windows-only conditional suite skips and aliases', () => {
    const condition = ['process.platform', '!==', "'win32'"].join(' ');
    const suiteSkips = ['describe', 'suite'].map(
      (name) => `${name}.skipIf(${condition})('Windows-only suite', () => {})`
    );

    expect(suiteSkips.map((source) => [...source.matchAll(WINDOWS_ONLY_SKIP_PATTERN)].length)).toEqual([1, 1]);
  });

  it('recognizes direct and ternary tests excluded on Windows', () => {
    const condition = ['process.platform', '===', "'win32'"].join(' ');
    const directSkip = ['it.skipIf(', condition, ")('Windows-excluded test', () => {})"].join('');
    const ternarySkip = `(${condition} ? test.skip : test)('Windows-excluded test', () => {})`;
    const uninvokedTernary = `(${condition} ? test.skip : test);`;

    expect(
      [directSkip, ternarySkip].map((source) => [...source.matchAll(WINDOWS_EXCLUDED_SKIP_PATTERN)].length)
    ).toEqual([1, 1]);
    expect([...uninvokedTernary.matchAll(WINDOWS_EXCLUDED_SKIP_PATTERN)]).toHaveLength(0);
  });

  it('reads the CI timeout values when the expression is formatted across lines', () => {
    const multilineConfig = playwrightConfig.replace(
      "globalTimeout: ci ? (process.platform === 'darwin' ? 30 : 20) * 60_000 : 45 * 60_000,",
      "globalTimeout:\n    ci\n      ? (process.platform === 'darwin'\n          ? 30\n          : 20) * 60_000\n      : 45 * 60_000,"
    );

    expect(multilineConfig).not.toBe(playwrightConfig);
    expect(readPlaywrightCiTimeouts(multilineConfig)).toEqual({ macos: 30, other: 20 });
  });

  it('uses the shared CI predicate and worker policy in the test runners', () => {
    expect(playwrightConfig).toContain("import { isCi } from './scripts/lib/ci-flag.mjs';");
    expect(playwrightConfig).toContain("import { playwrightWorkerCount } from './e2e/global-setup/worker-policy.ts';");
    expect(playwrightConfig).toContain('const ci = isCi(process.env);');
    expect(playwrightConfig).toContain('workers: playwrightWorkerCount(ci, process.platform)');
    expect(playwrightConfig).not.toMatch(/process\.env\.CI\s*\?/);
    expect(unitVitestConfig).toContain("import { isCi } from './scripts/lib/ci-flag.mjs';");
    expect(unitVitestConfig).toContain(
      "import { resolveVitestMaxWorkers } from './scripts/lib/vitest-worker-policy.mjs';"
    );
    expect(unitVitestConfig).toContain('maxWorkers: resolveVitestMaxWorkers({');
  });

  it('keeps the Windows Chromium socket exhaustion fix in the locked Playwright version', () => {
    const declaredRange = String(packageManifest.devDependencies['@playwright/test'] ?? '');
    const declaredMinimum = declaredRange.match(/^[~^]?([0-9]+\.[0-9]+\.[0-9]+)$/)?.[1] ?? '0.0.0';
    const lockedCoreVersion = String(packageLock.packages['node_modules/playwright-core']?.version ?? '0.0.0');

    expect(declaredMinimum).not.toBe('0.0.0');
    expect(compareVersions(declaredMinimum, minimumWindowsSocketFixVersion)).toBeGreaterThanOrEqual(0);
    expect(lockedCoreVersion).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(compareVersions(lockedCoreVersion, minimumWindowsSocketFixVersion)).toBeGreaterThanOrEqual(0);
  });

  it('runs Windows-compatible script and E2E helper tests from the source SHA and requires them for CI', () => {
    const job = readJobBlock(ciWorkflow, 'windows-platform-tests');
    const processTreeCleanupTestTitle = 'signals the whole process tree so a dev server cannot outlive the runner';
    const windowsFileIdTestTitle = 'compares Windows file IDs without rounding unsafe JavaScript numbers';
    const windowsHookDispatcherTestTitle =
      'installs a working commit-msg dispatcher and tolerates older linked worktrees';
    expect(job).toContain('runs-on: windows-latest');
    expect(job).toMatch(/^    needs: validate-dispatch$/m);
    expect(job).toContain('ref: ${{ needs.validate-dispatch.outputs.source_sha }}');
    expect(job).toContain('persist-credentials: false');
    // Not run as whole suites on Windows. The focused steps below run one named test from three of them.
    const notRunWholeOnWindows = [
      'e2e-run',
      'landing-cas',
      'main-landing-alert',
      'main-worktree-guard',
      'merge-takeover-guard',
      'ownership-orchestration',
      'ph-lock-fairness',
      'ph-lock-fairness-faults',
      'ph-lock-fairness-gaps',
      'ph-lock-fairness-machine',
      'ph-lock-machine-scope',
      'ph-lock',
      'task-start',
    ];
    // One runner could not finish every suite inside its limit, so these run on a leg of their own. The other leg
    // excludes exactly these on top of the list above, which is what makes the legs disjoint and their union whole.
    const longSuites = [
      'agent-commit-profile',
      'ci-bisect-hardening',
      'main-landing-blocked-recovery',
      'merge-release',
      'publication-guard',
      'recover-stale-auto-merge',
    ];
    const scriptTestFiles = readdirSync(testDirectory, { recursive: true }).map((file) => String(file));
    for (const suite of longSuites) {
      expect(notRunWholeOnWindows).not.toContain(suite);
      // The exclude glob drops a file of this name at any depth, so only the one the long leg names may exist.
      expect(scriptTestFiles.filter((file) => file.split(sep).at(-1) === `${suite}.test.mjs`)).toEqual([
        `${suite}.test.mjs`,
      ]);
    }
    const excludes = [...notRunWholeOnWindows, ...longSuites]
      .map((suite) => `--exclude '**/${suite}.test.mjs'`)
      .join(' ');
    const { name, strategy, steps } = parseYaml(`jobs:\n${job}`).jobs['windows-platform-tests'];
    expect(name).toBe('Windows platform tests (${{ matrix.group }})');
    expect(strategy).toEqual({ 'fail-fast': false, matrix: { group: ['long', 'rest'] } });
    const longLeg = "matrix.group == 'long'";
    const restLeg = "matrix.group == 'rest'";
    // Every step with a command, and the leg that runs it: a changed condition would silently drop a check.
    expect(steps.filter((step) => step.run).map((step) => [step.if ?? 'every leg', step.run])).toEqual([
      ['every leg', 'npm ci'],
      [longLeg, `npm run test -- ${longSuites.map((suite) => `scripts/__tests__/${suite}.test.mjs`).join(' ')}`],
      [restLeg, `npm run test -- scripts/__tests__ ${excludes}`],
      [longLeg, `npm run test -- scripts/__tests__/e2e-run.test.mjs -t "${processTreeCleanupTestTitle}"`],
      [longLeg, `npm run test -- scripts/__tests__/main-landing-alert.test.mjs -t "${windowsFileIdTestTitle}"`],
      [
        longLeg,
        `npm run test -- scripts/__tests__/main-worktree-guard.test.mjs -t "${windowsHookDispatcherTestTitle}"`,
      ],
      [longLeg, 'npm run test:e2e:unit'],
    ]);
    expect(e2eRunTests).toContain(`it('${processTreeCleanupTestTitle}'`);
    expect(mainLandingAlertTests).toContain(`it('${windowsFileIdTestTitle}'`);
    expect(mainWorktreeGuardTests).toContain(`it('${windowsHookDispatcherTestTitle}'`);
    expect(job).toMatch(
      /- name: Run script unit tests on Windows\s+if: matrix\.group == 'rest'\s+env:\s+PH_ALLOW_WIN32: '1'\s+run: npm run test -- scripts\/__tests__ --exclude /
    );
    expect(job).toMatch(
      /- name: Run the longest script suites on Windows\s+if: matrix\.group == 'long'\s+env:\s+PH_ALLOW_WIN32: '1'\s+run: /
    );
    expect(job).toContain('focused Windows contracts run below');
    expect(readFixedJobTimeoutMinutes(job, 'Windows platform tests')).toBe(30);
    expect(e2eVitestConfig).toContain("include: ['e2e/**/__tests__/**/*.unit.test.ts']");

    for (const pattern of [WINDOWS_ONLY_SKIP_PATTERN, WINDOWS_EXCLUDED_SKIP_PATTERN]) {
      expect(readConditionalTestSkipCounts(['src'], pattern)).toEqual({});
      expect(readConditionalTestSkipCounts(['e2e'], pattern, /\.unit\.test\.ts$/)).toEqual({});
    }
    expect(readConditionalTestSkipCounts(['scripts/__tests__'], WINDOWS_ONLY_SKIP_PATTERN)).toEqual({
      'scripts/__tests__/free-model-kilo.test.mjs': 2,
      'scripts/__tests__/free-model-pool.test.mjs': 5,
      'scripts/__tests__/landing-converge-identity.test.mjs': 1,
      'scripts/__tests__/path-identity.test.mjs': 1,
      'scripts/__tests__/quiet-command.test.mjs': 2,
      'scripts/__tests__/windows-command-shim.test.mjs': 9,
      'scripts/__tests__/windows-job-supervisor.test.mjs': 1,
      'scripts/__tests__/worktree-inventory.test.mjs': 1,
    });
    expect(readConditionalTestSkipCounts(['scripts/__tests__'], WINDOWS_EXCLUDED_SKIP_PATTERN)).toEqual({
      'scripts/__tests__/agent-board.test.mjs': 3,
      'scripts/__tests__/ci-evidence-collector.test.mjs': 5,
      'scripts/__tests__/ci-reconcile-receipt-adapter.test.mjs': 1,
      'scripts/__tests__/chat-search-zstd-ranking.test.mjs': 5,
      'scripts/__tests__/chat-search.tmpdir-allowlist.review.test.mjs': 1,
      'scripts/__tests__/check-ts-project-inventory.test.mjs': 1,
      'scripts/__tests__/ci-bisect.test.mjs': 1,
      'scripts/__tests__/e2e-memory-cap.fake-linux.test.mjs': 1,
      'scripts/__tests__/e2e-memory-cap.open-defect.test.mjs': 2,
      'scripts/__tests__/e2e-memory-receipt-failure.test.mjs': 1,
      'scripts/__tests__/e2e-run-grace.test.mjs': 1,
      'scripts/__tests__/e2e-run.test.mjs': 1,
      'scripts/__tests__/free-chat-search-agent.test.mjs': 1,
      'scripts/__tests__/free-model-kilo.test.mjs': 4,
      'scripts/__tests__/free-model-pool.test.mjs': 4,
      'scripts/__tests__/hook-dispatcher.test.mjs': 1,
      'scripts/__tests__/install-hook.test.mjs': 1,
      'scripts/__tests__/landing-attempt-fence.test.mjs': 1,
      'scripts/__tests__/main-landing-alert.test.mjs': 4,
      'scripts/__tests__/main-landing-blocked-recovery.test.mjs': 1,
      'scripts/__tests__/merge-release.test.mjs': 1,
      'scripts/__tests__/main-landing-refreeze-landed.open-defect.test.mjs': 2,
      'scripts/__tests__/merge-takeover-guard.test.mjs': 11,
      'scripts/__tests__/path-identity.test.mjs': 3,
      'scripts/__tests__/ph-lock.test.mjs': 18,
      'scripts/__tests__/pinned-git-transport.test.mjs': 1,
      'scripts/__tests__/pinned-git-transport.review.test.mjs': 4,
      'scripts/__tests__/process-candidates.test.mjs': 1,
      'scripts/__tests__/protection-profile.test.mjs': 1,
      'scripts/__tests__/publication-batch.test.mjs': 1,
      'scripts/__tests__/publication-graph.review.test.mjs': 2,
      'scripts/__tests__/publish-main-ssh.test.mjs': 3,
      'scripts/__tests__/publish-main.cli.review.test.mjs': 1,
      'scripts/__tests__/recover-stale-auto-merge.test.mjs': 3,
      'scripts/__tests__/recovery-land.test.mjs': 1,
      'scripts/__tests__/repo-state-gate.test.mjs': 3,
      'scripts/__tests__/review-preview-custody.test.mjs': 5,
      'scripts/__tests__/sync-agent-skills.test.mjs': 5,
      'scripts/__tests__/supervised-test.test.mjs': 1,
      'scripts/__tests__/tool-cache.test.mjs': 1,
      'scripts/__tests__/windows-command-shim.test.mjs': 1,
      'scripts/__tests__/worktree-inventory.test.mjs': 1,
      'scripts/__tests__/wsl-identity-marker.test.mjs': 1,
      'scripts/__tests__/wsl-identity-marker.registration.test.mjs': 1,
      'scripts/__tests__/wsl-landing-installer-gaps.test.mjs': 1,
      'scripts/__tests__/wsl-registration-gaps.test.mjs': 6,
    });

    const gate = readJobBlock(ciWorkflow, 'ci');
    expect(gate).toContain(`if: ${GATE_CONDITION}`);
    expect(gate).toMatch(/^    needs:.*\bwindows-platform-tests\b/m);
    expect(gate).toContain('WINDOWS_PLATFORM_TESTS_RESULT: ${{ needs.windows-platform-tests.result }}');
    expect(gate).toContain('[[ "$WINDOWS_PLATFORM_TESTS_RESULT" == "success" ]]');
  });

  it('enforces required checks in the CI gate job', () => {
    const gate = readJobBlock(ciWorkflow, 'ci');
    const activeLines = gate.split('\n').filter((line) => !line.trimStart().startsWith('#'));

    expect(activeLines.some((line) => line.trim() === `if: ${GATE_CONDITION}`)).toBe(true);
    expect(readJobNeeds(gate).sort()).toEqual([
      'ci-checks',
      'e2e',
      'e2e-skip-baseline',
      'e2e-unit',
      'unit-coverage',
      'unit-tests',
      'validate-dispatch',
      'windows-platform-tests',
    ]);
    // A job- or step-level continue-on-error would make a failed guard report green.
    expect(hasNonFalseContinueOnError(gate)).toBe(false);
  });

  it.each([
    'validate-dispatch',
    'ci-checks',
    'unit-tests',
    'unit-coverage',
    'e2e-unit',
    'windows-platform-tests',
    'e2e',
    'e2e-skip-baseline',
  ])('keeps required dependency job %s failure-sensitive', (jobName) => {
    const job = readJobBlock(ciWorkflow, jobName);

    expect(hasNonFalseContinueOnError(job)).toBe(false);
  });

  it.each([
    ['  sample:\n    continue-on-error: false', false],
    ['  sample:\n    continue-on-error: false # explicit failure-sensitive value', false],
    ['  sample:\n    continue-on-error: False', false],
    ['  sample:\n    continue-on-error: FALSE', false],
    ['  sample:\n    continue-on-error: true', true],
    ['  sample:\n    continue-on-error: ${{ matrix.experimental }}', true],
    ['  sample:\n    steps: [{name: Check, run: npm test, continue-on-error: false}]', false],
    ['  sample:\n    steps: [{name: Check, run: npm test, continue-on-error: true}]', true],
    ['  sample:\n    steps: [{run: npm test, "continue-on-error": true}]', true],
    [
      `  sample:\n    steps:\n      - name: "Test continue-on-error: true"\n        run: "echo 'continue-on-error: true'"`,
      false,
    ],
    ['  sample:\n    steps:\n      - uses: example/action@v1\n        with:\n          continue-on-error: true', false],
  ])('classifies the failure-sensitivity of %s', (jobBlock, expected) => {
    expect(hasNonFalseContinueOnError(jobBlock)).toBe(expected);
  });

  it.each([
    ['  ci:\n    needs: [validate-dispatch, ci-checks]', ['validate-dispatch', 'ci-checks']],
    ['  ci:\n    needs:\n      - validate-dispatch\n      - ci-checks', ['validate-dispatch', 'ci-checks']],
    ['  ci:\n    needs: ["validate_dispatch", \'_ci-checks\']', ['validate_dispatch', '_ci-checks']],
    [
      '  ci:\n    needs:\n      - _validate_dispatch\n      - ci_checks-1 # required check',
      ['_validate_dispatch', 'ci_checks-1'],
    ],
    ['  ci:\n    # needs: [audit]\n    needs: [ci-checks]', ['ci-checks']],
  ])('reads active workflow needs from %s', (jobBlock, expected) => {
    expect(readJobNeeds(jobBlock)).toEqual(expected);
  });

  it.each([
    ['validate-dispatch', 'VALIDATE_DISPATCH_RESULT'],
    ['ci-checks', 'CI_CHECKS_RESULT'],
    ['unit-tests', 'UNIT_TESTS_RESULT'],
    ['unit-coverage', 'UNIT_COVERAGE_RESULT'],
    ['e2e-unit', 'E2E_UNIT_RESULT'],
    ['windows-platform-tests', 'WINDOWS_PLATFORM_TESTS_RESULT'],
    ['e2e', 'E2E_RESULT'],
    ['e2e-skip-baseline', 'E2E_SKIP_BASELINE_RESULT'],
  ])('fails the aggregate gate unless %s succeeds', (jobName, resultVariable) => {
    const gate = readJobBlock(ciWorkflow, 'ci');

    expect(gate).toContain(`${resultVariable}: \${{ needs.${jobName}.result }}`);
    const activeFailureGuard = gate
      .split('\n')
      .find((line) =>
        new RegExp(`^\\s*\\[\\[ "\\$${resultVariable}" == "success" \\]\\] \\|\\| \\{.*exit 1;.*\\}$`).test(line)
      );

    // Anchor at the start of the active shell line so a commented-out guard cannot satisfy this check.
    expect(activeFailureGuard).toBeDefined();
  });

  it('parses the CI shard matrix after CRLF checkout conversion', () => {
    const lfWorkflow = ciWorkflow.replace(/\r\n?/g, '\n');
    const crlfWorkflow = lfWorkflow.replace(/\n/g, '\r\n');
    expect(readCiE2EMatrix(crlfWorkflow)).toEqual(readCiE2EMatrix(lfWorkflow));
  });

  it('keeps ten minutes of nominal job headroom for every CI shard', () => {
    const job = readJobBlock(ciWorkflow, 'e2e');
    const matrix = readCiE2EMatrix();
    const playwrightTimeouts = readPlaywrightCiTimeouts();

    // Hosted macOS is paused; the matrix and the validator's plan must say the same.
    expect(Object.keys(E2E_SHARD_PLAN)).toEqual(['linux', 'windows']);
    const expectedMatrix = Object.entries(E2E_SHARD_PLAN).flatMap(([platform, shards]) =>
      shards.map((shard) => `${platform}/shard-${shard}`)
    );
    expect(matrix.map(({ platform, shard }) => `${platform}/shard-${shard}`).sort()).toEqual(expectedMatrix.sort());
    expect(ciWorkflow).not.toMatch(/macos-latest/);
    expect(readPlaywrightRunCommands(job)).toEqual([
      'node "$RUNNER_TEMP/e2e-cap/e2e-memory-cap.mjs" --receipt e2e-memory-receipt.json -- node node_modules/@playwright/test/cli.js test --shard=${{ matrix.shard }}/${{ matrix.shards }}',
    ]);

    for (const entry of matrix) {
      expect(entry.os).toBe(
        {
          linux: 'ubuntu-latest',
          windows: 'windows-latest',
        }[entry.platform]
      );
      expect(entry.shards).toBe(8);
      expect(entry.installCommand).toBe(
        entry.platform === 'linux'
          ? 'npx playwright install-deps chromium && npm run test:e2e:install'
          : 'npm run test:e2e:install'
      );

      const playwrightTimeoutMinutes = playwrightTimeouts.other;
      expect(entry.jobTimeoutMinutes - playwrightTimeoutMinutes).toBeGreaterThanOrEqual(minimumJobHeadroomMinutes);
    }
  });

  it('records provenance and platform inventory before archiving each E2E shard', () => {
    const job = readJobBlock(ciWorkflow, 'e2e');
    expect(job).toContain('run: node scripts/e2e-skip-baseline.mjs --write-provenance');
    expect(job).toContain('E2E_PROVENANCE_SOURCE_SHA: ${{ needs.validate-dispatch.outputs.source_sha }}');
    expect(job).toContain('E2E_PROVENANCE_WORKFLOW_SHA: ${{ github.sha }}');
    expect(job).toContain('if: ${{ matrix.shard == 1 }}');
    expect(job).toContain('npx playwright test --list --reporter=json > test-inventory/results.json');
    expect(job).toContain('e2e-provenance.json');
    expect(job).toContain('test-inventory/');

    const aggregator = readJobBlock(ciWorkflow, 'e2e-skip-baseline');
    expect(aggregator).toContain('E2E_EXPECTED_SOURCE_SHA: ${{ needs.validate-dispatch.outputs.source_sha }}');
    expect(aggregator).toContain('E2E_EXPECTED_WORKFLOW_SHA: ${{ github.sha }}');
    expect(aggregator).toContain('E2E_EXPECTED_RUN_ID: ${{ github.run_id }}');
    expect(aggregator).toContain('E2E_EXPECTED_RUN_ATTEMPT: ${{ github.run_attempt }}');
  });

  it('applies the trusted pinned-browser override to source commits that predate it', () => {
    const workflows = [
      [ciWorkflow, 'e2e'],
      [focusedE2EWorkflow, 'focused-e2e'],
      [baselineCaptureWorkflow, 'capture'],
      [platformBaselineCaptureWorkflow, 'capture'],
    ];

    for (const [workflow, jobName] of workflows) {
      const job = readJobBlock(workflow, jobName);
      const validateTrustedPath = job.indexOf('- name: Validate trusted checkout path');
      const usesMemorySupervisor = job.includes('- name: Checkout trusted E2E helpers');
      const trustedCheckout = job.indexOf(
        usesMemorySupervisor
          ? '- name: Checkout trusted E2E helpers'
          : '- name: Checkout trusted pinned-browser patcher'
      );
      const preservePatcher = job.indexOf(
        usesMemorySupervisor
          ? '- name: Preserve trusted E2E helpers'
          : '- name: Preserve trusted pinned-browser patcher'
      );
      const applyOverride = job.indexOf('run: node "$RUNNER_TEMP/pin-playwright-browser-config.mjs" apply');
      const verifyResolvedBrowser = job.indexOf('run: node "$RUNNER_TEMP/pin-playwright-browser-config.mjs" verify');
      const verifyBrowserStep = job.indexOf('- name: Verify resolved pinned browser');
      const restoreConfig = job.indexOf('run: node "$RUNNER_TEMP/pin-playwright-browser-config.mjs" restore');
      const testCommands = readPlaywrightRunCommands(job).map((command) => job.indexOf(`run: ${command}`));
      const checkoutBlock = job.slice(trustedCheckout, preservePatcher);
      const preserveBlock = job.slice(preservePatcher, job.indexOf('\n      - name:', preservePatcher + 1));
      const restoreBlock = job.slice(job.lastIndexOf('- name: Restore checked-out Playwright config'));
      const versionVerification = job.indexOf('- name: Verify pinned Chrome version');
      const exportPinnedPath = job.indexOf('- name: Export pinned Chrome executable path');
      const setupVerification = Math.max(versionVerification, exportPinnedPath);

      expect(trustedCheckout).toBeGreaterThan(-1);
      expect(validateTrustedPath).toBeGreaterThan(-1);
      expect(validateTrustedPath).toBeLessThan(trustedCheckout);
      expect(job.slice(validateTrustedPath, trustedCheckout)).toContain(
        '[[ -e trusted-workflow || -L trusted-workflow ]]'
      );
      expect(preservePatcher).toBeGreaterThan(trustedCheckout);
      expect(checkoutBlock).toContain('ref: ${{ github.sha }}');
      if (usesMemorySupervisor) {
        expect(checkoutBlock).toContain('sparse-checkout: |');
        for (const helper of [
          'scripts/pin-playwright-browser-config.mjs',
          'scripts/e2e-memory-cap.mjs',
          'scripts/lib/e2e-memory-cap.mjs',
          'scripts/e2e-run/windows-job.mjs',
          'scripts/e2e-run/windows-memory-cap.mjs',
          'scripts/e2e-run/windows-job-supervisor.cs',
        ]) {
          expect(checkoutBlock).toContain(helper);
          expect(preserveBlock).toContain('trusted-workflow/' + helper);
        }
        expect(preserveBlock).toContain('"$RUNNER_TEMP/e2e-cap/');
      } else {
        expect(checkoutBlock).toContain('sparse-checkout: scripts/pin-playwright-browser-config.mjs');
      }
      expect(preserveBlock).toContain('cp trusted-workflow/scripts/pin-playwright-browser-config.mjs');
      expect(preserveBlock).toContain('rm -rf -- trusted-workflow');
      expect(applyOverride).toBeGreaterThan(setupVerification);
      expect(verifyResolvedBrowser).toBeGreaterThan(applyOverride);
      const verifyBrowserBlock = job.slice(verifyBrowserStep, job.indexOf('\n      - name:', verifyBrowserStep + 1));
      expect(verifyBrowserBlock).toContain('shell: bash');
      expect(testCommands.length).toBeGreaterThan(0);
      expect(Math.min(...testCommands)).toBeGreaterThan(verifyResolvedBrowser);
      expect(restoreConfig).toBeGreaterThan(Math.max(...testCommands));
      expect(restoreBlock).toContain('if: ${{ always() }}');
      if (exportPinnedPath >= 0) {
        const pathExportBlock = job.slice(exportPinnedPath, applyOverride);
        expect(job).toContain('run: ${{ matrix.install-command }}');
        expect(pathExportBlock).toContain('getChromeForTestingExecutablePath()');
        expect(pathExportBlock).toContain('>> "$GITHUB_ENV"');
        expect(job).not.toContain('steps.setup-chrome.outputs.chrome-path');
      } else {
        expect(job).toContain("steps.setup-chrome.outputs.chrome-path == ''");
      }
      const recordVersion = job.indexOf('- name: Record browser version');
      if (recordVersion >= 0) {
        // The version comes from the pinned setup action's own output, which the job already
        // verifies, so recording it neither needs the executable path nor relaunches Chrome.
        const recordBlock = job.slice(recordVersion, job.indexOf('\n      - name:', recordVersion + 1));
        expect(recordBlock).toContain('PLAYWRIGHT_CHROME_VERSION: ${{ steps.setup-chrome.outputs.chrome-version }}');
        expect(recordBlock).not.toContain('PLAYWRIGHT_CHROME_PATH');
        expect(recordBlock).not.toContain('execFileSync');
      }
      const explicitBrowserPathCount = (job.match(/PLAYWRIGHT_CHROME_PATH:/g) ?? []).length;
      expect(explicitBrowserPathCount).toBe(exportPinnedPath >= 0 ? 0 : testCommands.length + 1);
      expect(job.match(/PLAYWRIGHT_CHANNEL: chrome/g)).toHaveLength(testCommands.length + 1);
    }
  });

  it('keeps ten minutes of nominal job headroom for each supported focused-E2E platform', () => {
    const job = readJobBlock(focusedE2EWorkflow, 'focused-e2e');
    const jobTimeoutMinutes = readFixedJobTimeoutMinutes(job, 'focused-e2e');
    const playwrightTimeouts = readPlaywrightCiTimeouts();
    expect(readPlaywrightRunCommands(job)).toEqual([
      'node "$RUNNER_TEMP/e2e-cap/e2e-memory-cap.mjs" --receipt e2e-memory-receipt.json -- node node_modules/@playwright/test/cli.js test --workers=1 "$E2E_SPEC"',
    ]);
    expect(readWorkflowScalar(job, 'runs-on').trim()).toBe(focusedRunnerExpression);
    const browserSetupMinutes = 5;
    expect(jobTimeoutMinutes - browserSetupMinutes - playwrightTimeouts.other).toBeGreaterThanOrEqual(
      minimumJobHeadroomMinutes
    );
    expect(focusedE2EWorkflow).not.toMatch(/macos-latest/);
    expect(focusedE2EWorkflow).toContain('[[ "$PLATFORM" != "macos" ]] || {');
  });

  it('checks the reports with the validator of the workflow commit, against the source baseline', () => {
    const job = parseYaml(ciWorkflow).jobs['e2e-skip-baseline'];
    const step = (name) => job.steps.find((candidate) => candidate.name === name);
    const trusted = step('Checkout the trusted report validator').with;
    expect(step('Checkout').with.ref).toBe('${{ needs.validate-dispatch.outputs.source_sha }}');
    expect(trusted.ref).toBe('${{ github.sha }}');
    expect(trusted.path).toBe('trusted-workflow');
    expect(step('Enforce the reviewed E2E skip baseline').run).toBe(
      'node trusted-workflow/scripts/e2e-skip-baseline.mjs --artifacts-dir playwright-artifacts'
    );
    // Every file the validator imports must be in the sparse checkout.
    const validator = readFileSync(join(testDirectory, '../e2e-skip-baseline.mjs'), 'utf8');
    const imports = [...validator.matchAll(/from '\.\/([^']+)'/g)].map((match) => `scripts/${match[1]}`);
    expect(imports.length).toBeGreaterThan(0);
    expect(trusted['sparse-checkout'].split('\n').filter(Boolean).sort()).toEqual(
      ['scripts/e2e-skip-baseline.mjs', ...imports].sort()
    );
  });

  it('keeps ten minutes of nominal job headroom after both Linux baseline-capture runs', () => {
    const job = readJobBlock(baselineCaptureWorkflow, 'capture');
    const jobTimeoutMinutes = readFixedJobTimeoutMinutes(job, 'baseline capture');
    const playwrightTimeouts = readPlaywrightCiTimeouts();
    const playwrightRuns = readPlaywrightRunCommands(job);

    // Budget each invocation at its full globalTimeout; current spec runtime is not a safe upper bound.
    expect(job).toContain('runs-on: ubuntu-latest');
    expect(playwrightRuns).toEqual([
      'npm run test:e2e:update-baselines -- --workers=1',
      'npm run test:e2e -- e2e/export/visual-regression.spec.ts --workers=1',
    ]);
    // Pinned Chrome setup is quick (~5 min); both Playwright runs use the full globalTimeout.
    const browserSetupMinutes = 5;
    const estimatedTotalMinutes = browserSetupMinutes + playwrightRuns.length * playwrightTimeouts.other;
    expect(jobTimeoutMinutes - estimatedTotalMinutes).toBeGreaterThanOrEqual(minimumJobHeadroomMinutes);
  });

  it('keeps ten minutes of nominal job headroom after both baseline runs on every platform', () => {
    const job = readJobBlock(platformBaselineCaptureWorkflow, 'capture');
    const jobTimeoutMinutes = readFixedJobTimeoutMinutes(job, 'platform baseline capture');
    const playwrightTimeouts = readPlaywrightCiTimeouts();
    const playwrightRuns = readPlaywrightRunCommands(job);

    expect(job).toContain('fromJSON(needs.validate.outputs.platforms)');
    expect(job).toContain("matrix.platform == 'linux' && 'ubuntu-latest'");
    expect(job).toContain("matrix.platform == 'windows' && 'windows-latest'");
    expect(job).toContain("matrix.platform == 'macos'");
    expect(playwrightRuns).toEqual([
      'npm run test:e2e:update-baselines -- --workers=1',
      'npm run test:e2e -- e2e/export/visual-regression.spec.ts --workers=1',
    ]);

    const browserSetupMinutes = 5;
    for (const platform of ['linux', 'windows', 'macos']) {
      const playwrightTimeoutMinutes = platform === 'macos' ? playwrightTimeouts.macos : playwrightTimeouts.other;
      expect(
        jobTimeoutMinutes - browserSetupMinutes - playwrightRuns.length * playwrightTimeoutMinutes
      ).toBeGreaterThanOrEqual(minimumJobHeadroomMinutes);
    }
  });

  it('leaves the configured timeout in control of the npm scripts used by baseline capture', () => {
    for (const name of ['test:e2e:update-baselines', 'test:e2e']) {
      const command = String(packageManifest.scripts[name] ?? '');
      expect(command).toMatch(/^node scripts\/e2e-run\.mjs(?:\s|$)/);
      expect(command).not.toMatch(/(?:^|\s)--global-timeout(?:=|\s|$)/);
    }
  });
});
