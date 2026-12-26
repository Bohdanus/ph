import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  assertE2ESkipBaseline,
  assertE2ESkipBaselineAcrossShards,
  classifyE2EReport,
  collectSkippedTests,
  E2E_SHARD_PLAN,
  HISTORICAL_EIGHT_SHARD_PLAN,
  HISTORICAL_TWO_SHARD_PLAN,
} from '../e2e-skip-baseline.mjs';

const photopea = {
  specId: 'photopea-test-id',
  projectId: 'google-chrome-project-id',
  file: 'export/photopea.spec.ts',
  titlePath: ['exports to PSD and verifies in Photopea'],
  projectName: 'Google Chrome',
};

const viewportDrawing = {
  specId: 'viewport-resize-test-id',
  projectId: 'google-chrome-project-id',
  file: 'viewport-drawing.spec.ts',
  titlePath: ['Viewport Drawing', 'line stays under cursor after window resize (normal, wide and narrow)'],
  projectName: 'Google Chrome',
};

const macKeyboard = {
  specId: '42757e3da83148fb1086-08b5355407e8ffbf7bd3',
  projectId: 'Google Chrome',
  file: 'view-menu-keyboard-shortcuts.spec.ts',
  titlePath: ['View menu keyboard shortcuts', 'Meta key variants work on macOS'],
  projectName: 'Google Chrome',
};

function reportWith({ skipped = [photopea, viewportDrawing], statsSkipped = skipped.length } = {}) {
  const spec = (identity, status) => ({
    id: identity.specId,
    title: identity.titlePath.at(-1),
    file: identity.file,
    tests: [
      {
        projectId: identity.projectId,
        projectName: identity.projectName,
        expectedStatus: status === 'skipped' ? 'skipped' : 'passed',
        status,
        results:
          status === 'flaky'
            ? [
                { retry: 0, status: 'failed' },
                { retry: 1, status: 'passed' },
              ]
            : [],
      },
    ],
  });
  const hasSkip = (identity) => skipped.some((entry) => JSON.stringify(entry) === JSON.stringify(identity));

  return {
    stats: { skipped: statsSkipped },
    suites: [
      {
        title: 'photopea.spec.ts',
        file: photopea.file,
        specs: hasSkip(photopea) ? [spec(photopea, 'skipped')] : [],
        suites: [],
      },
      {
        title: 'viewport-drawing.spec.ts',
        file: viewportDrawing.file,
        specs: [],
        suites: [
          {
            title: 'Viewport Drawing',
            file: viewportDrawing.file,
            specs: hasSkip(viewportDrawing) ? [spec(viewportDrawing, 'skipped')] : [],
            suites: [],
          },
        ],
      },
      {
        title: 'flaky.spec.ts',
        file: 'flaky.spec.ts',
        specs: [
          spec(
            {
              specId: 'flaky-test-id',
              projectId: 'google-chrome-project-id',
              file: 'flaky.spec.ts',
              titlePath: ['retries do not count as skips'],
              projectName: 'Google Chrome',
            },
            'flaky'
          ),
        ],
        suites: [],
      },
    ],
  };
}

const baseline = (skippedTests = [photopea, viewportDrawing]) => ({ schemaVersion: 2, skippedTests });
const execFileAsync = promisify(execFile);
const scriptPath = join(process.cwd(), 'scripts', 'e2e-skip-baseline.mjs');

function assertHistoricalReports(reports, expectedBaseline) {
  return assertE2ESkipBaselineAcrossShards(reports, expectedBaseline, {
    shardPlan: HISTORICAL_TWO_SHARD_PLAN,
  });
}

function reportsAcrossShards() {
  return ['linux', 'windows', 'macos'].flatMap((platform) => [
    { platform, shard: 1, report: reportWith({ skipped: [photopea] }) },
    { platform, shard: 2, report: reportWith({ skipped: [viewportDrawing] }) },
  ]);
}

function currentEmptyReports() {
  return Object.entries(E2E_SHARD_PLAN).flatMap(([platform, shards]) =>
    shards.map((shard) => ({
      platform,
      shard,
      report: { stats: { skipped: 0 }, suites: [] },
      ...(shard === 1 ? { testInventory: [] } : {}),
    }))
  );
}

function appendSkippedSpec(report, identity) {
  report.stats.skipped += 1;
  const spec = {
    title: identity.titlePath.at(-1),
    file: identity.file,
    id: identity.specId,
    tests: [
      {
        projectId: identity.projectId,
        projectName: identity.projectName,
        expectedStatus: 'skipped',
        status: 'skipped',
        results: [],
      },
    ],
  };
  let suites = [];
  let specs = [spec];
  for (let index = identity.titlePath.length - 2; index >= 0; index -= 1) {
    suites = [{ title: identity.titlePath[index], file: identity.file, specs, suites }];
    specs = [];
  }
  report.suites.push({
    title: identity.file.split('/').at(-1),
    file: identity.file,
    specs,
    suites,
  });
}

function appendExpectedFailureSpec(report, identity) {
  report.suites.push({
    title: identity.file.split('/').at(-1),
    file: identity.file,
    specs: [
      {
        title: identity.titlePath.at(-1),
        file: identity.file,
        id: identity.specId,
        tests: [
          {
            projectId: identity.projectId,
            projectName: identity.projectName,
            expectedStatus: 'failed',
            status: 'expected',
            results: [{ retry: 0, status: 'failed' }],
          },
        ],
      },
    ],
    suites: [],
  });
}

describe('E2E skipped-test baseline', () => {
  it('rejects a planted waiver for a running test across the current complete matrix', () => {
    const reports = currentEmptyReports();
    for (const entry of reports.filter(({ shard }) => shard === 1)) {
      entry.testInventory = [viewportDrawing];
      appendSkippedSpec(entry.report, viewportDrawing);
    }

    expect(assertE2ESkipBaselineAcrossShards(reports, baseline([viewportDrawing]), { requireInventory: true })).toEqual(
      [viewportDrawing]
    );

    for (const entry of reports.filter(({ shard }) => shard === 1)) {
      const test = entry.report.suites[0].suites[0].specs[0].tests[0];
      test.expectedStatus = 'passed';
      test.status = 'expected';
      test.results = [{ retry: 0, status: 'passed' }];
      entry.report.stats.skipped = 0;
    }

    expect(assertE2ESkipBaselineAcrossShards(reports, baseline([]), { requireInventory: true })).toEqual([]);
    expect(() =>
      assertE2ESkipBaselineAcrossShards(reports, baseline([viewportDrawing]), { requireInventory: true })
    ).toThrow(/baseline entry no longer skipped on linux:.*viewport-drawing\.spec\.ts/);
  });

  it('refuses a report from a deferred platform and a plan of its own choosing', () => {
    const macReport = { platform: 'macos', shard: 1, report: { stats: { skipped: 0 }, suites: [] } };
    expect(() => assertE2ESkipBaselineAcrossShards([...currentEmptyReports(), macReport], baseline([]))).toThrow(
      /is deferred and must not report: macos/
    );
    for (const shardPlan of [{ linux: [1] }, { windows: [1] }, { linux: [1], macos: [1] }, {}]) {
      expect(() => assertE2ESkipBaselineAcrossShards([], baseline([]), { shardPlan })).toThrow(
        /must contain exactly linux, windows, macos or exactly linux, windows/
      );
    }
  });

  it('does not count a baseline entry scoped only to a deferred platform as matched', () => {
    const macOnly = { ...macKeyboard, platforms: ['macos'] };
    expect(assertE2ESkipBaselineAcrossShards(currentEmptyReports(), baseline([macOnly]))).toEqual([]);
    expect(() =>
      assertE2ESkipBaselineAcrossShards(currentEmptyReports(), baseline([macOnly]), {
        shardPlan: HISTORICAL_EIGHT_SHARD_PLAN,
      })
    ).toThrow(/Missing E2E shard report\(s\): macos shard 1/);
  });

  it('requires all sixteen current matrix reports and one full inventory per platform', () => {
    const reports = currentEmptyReports();
    expect(assertE2ESkipBaselineAcrossShards(reports, baseline([]), { requireInventory: true })).toEqual([]);

    for (const [platform, shards] of Object.entries(E2E_SHARD_PLAN)) {
      for (const shard of shards) {
        const missing = reports.filter((report) => !(report.platform === platform && report.shard === shard));
        expect(() => assertE2ESkipBaselineAcrossShards(missing, baseline([]), { requireInventory: true })).toThrow(
          new RegExp(`Missing E2E shard report\\(s\\): .*${platform} shard ${shard}`)
        );
      }
    }
  });

  it('rejects duplicate current test identities across shard reports', () => {
    const identity = {
      specId: 'inventory-spec',
      projectId: 'chromium',
      file: 'inventory.spec.ts',
      titlePath: ['inventory case'],
      projectName: 'Chromium',
    };
    const report = {
      stats: { skipped: 0 },
      suites: [
        {
          title: 'inventory.spec.ts',
          file: identity.file,
          specs: [
            {
              id: identity.specId,
              title: identity.titlePath[0],
              file: identity.file,
              tests: [
                {
                  projectId: identity.projectId,
                  projectName: identity.projectName,
                  expectedStatus: 'passed',
                  status: 'expected',
                  results: [{ retry: 0, status: 'passed' }],
                },
              ],
            },
          ],
          suites: [],
        },
      ],
    };
    const reports = currentEmptyReports();
    reports.find((entry) => entry.platform === 'linux' && entry.shard === 1).testInventory = [identity];
    reports.find((entry) => entry.platform === 'linux' && entry.shard === 1).report = report;
    reports.find((entry) => entry.platform === 'linux' && entry.shard === 2).report = structuredClone(report);

    expect(() => assertE2ESkipBaselineAcrossShards(reports, baseline([]), { requireInventory: true })).toThrow(
      /test appears in more than one linux shard report/
    );
  });

  it('collects nested skipped cases by file, full title path and project, and ignores flaky retries', () => {
    const report = reportWith();

    expect(collectSkippedTests(report)).toEqual([photopea, viewportDrawing]);
    expect(assertE2ESkipBaseline(report, baseline())).toEqual([photopea, viewportDrawing]);
  });

  it('reports an interrupted expected-pass test as incomplete coverage, not as a skip', () => {
    const report = reportWith();
    const skippedTest = report.suites[0].specs[0].tests[0];
    skippedTest.expectedStatus = 'passed';
    skippedTest.results = [{ retry: 0, status: 'interrupted' }];

    expect(() => collectSkippedTests(report)).toThrow(
      /^INCOMPLETE COVERAGE.*\n {2}Playwright JSON report was interrupted \(1 test attempt ended "interrupted"\); 1 expected-to-run test did not run, so it is not a skip:\n {4}export\/photopea\.spec\.ts.*\(expectedStatus "passed"; 1 attempt ended "interrupted"\)$/
    );
  });

  it('fails an expected-pass test with no attempt when the report records no interruption to explain it', () => {
    const report = reportWith();
    const skippedTest = report.suites[0].specs[0].tests[0];
    skippedTest.expectedStatus = 'passed';
    skippedTest.results = [];

    expect(() => collectSkippedTests(report)).toThrow(
      /^INCOMPLETE COVERAGE.*\n {2}Playwright JSON report reports 1 expected-to-run test as skipped without a skip annotation, and the report records no global timeout or interrupted attempt that explains it:\n {4}export\/photopea\.spec\.ts.*\(expectedStatus "passed"; no attempt started\)$/
    );
  });

  it('keeps the same skipped spec separate across projects', () => {
    const report = reportWith();
    const otherProject = { ...photopea, projectId: 'Google Firefox', projectName: 'Google Firefox' };
    report.suites[0].specs[0].tests.push({
      projectId: otherProject.projectId,
      projectName: otherProject.projectName,
      expectedStatus: 'skipped',
      status: 'skipped',
      results: [],
    });
    report.stats.skipped = 3;

    expect(assertE2ESkipBaseline(report, baseline([photopea, otherProject, viewportDrawing]))).toHaveLength(3);
  });

  it('rejects a newly skipped test and names the unexpected identity', () => {
    const newSkip = {
      specId: 'sidebar-right-click-test-id',
      projectId: 'google-chrome-project-id',
      file: 'sidebar-flyout.spec.ts',
      titlePath: ['right-click does not open flyout for single-tool groups'],
      projectName: 'Google Chrome',
    };
    const report = reportWith({ skipped: [photopea, viewportDrawing, newSkip], statsSkipped: 3 });
    report.suites.push({
      title: 'sidebar-flyout.spec.ts',
      file: newSkip.file,
      specs: [
        {
          title: newSkip.titlePath[0],
          file: newSkip.file,
          id: newSkip.specId,
          tests: [
            {
              projectId: newSkip.projectId,
              projectName: newSkip.projectName,
              expectedStatus: 'skipped',
              status: 'skipped',
              results: [],
            },
          ],
        },
      ],
      suites: [],
    });

    expect(() => assertE2ESkipBaseline(report, baseline())).toThrow(/unexpected skip: sidebar-flyout\.spec\.ts/);
  });

  it('requires removing a skip from the baseline when that test starts running', () => {
    const report = reportWith({ skipped: [photopea] });

    expect(() => assertE2ESkipBaseline(report, baseline())).toThrow(/baseline entry no longer skipped/);
  });

  it('fails closed when the reporter skip total disagrees with nested results', () => {
    const report = reportWith({ statsSkipped: 1 });

    expect(() => collectSkippedTests(report)).toThrow(/stats\.skipped is 1, but the suite traversal found 2/);
  });

  it('rejects malformed test outcome statuses instead of silently omitting them', () => {
    const report = reportWith();
    report.suites[0].specs[0].tests[0].status = undefined;

    expect(() => collectSkippedTests(report)).toThrow(/unknown status/);
  });

  it('rejects duplicate identities in the baseline', () => {
    const report = reportWith();

    expect(() => assertE2ESkipBaseline(report, baseline([photopea, photopea]))).toThrow(/duplicate identity/);
  });

  it('requires a platform when checking a baseline with platform-scoped entries', () => {
    const scopedEntry = { ...macKeyboard, platforms: ['linux', 'windows'] };

    expect(() => assertE2ESkipBaseline(reportWith(), baseline([photopea, viewportDrawing, scopedEntry]))).toThrow(
      /A platform is required when the skip baseline contains platform-scoped entries/
    );
  });

  it('rejects invalid platform scopes', () => {
    const invalidEntry = { ...macKeyboard, platforms: ['linux', 'linux'] };

    expect(() =>
      assertHistoricalReports(reportsAcrossShards(), baseline([photopea, viewportDrawing, invalidEntry]))
    ).toThrow(/platforms contains duplicate platform "linux"/);
  });

  it('matches the complete baseline after recombining all platform and shard reports', () => {
    expect(assertHistoricalReports(reportsAcrossShards(), baseline())).toEqual([photopea, viewportDrawing]);
  });

  it('allows reviewed skips only on their declared platforms', () => {
    const reports = reportsAcrossShards();
    const scopedBaseline = baseline([photopea, viewportDrawing, { ...macKeyboard, platforms: ['linux', 'windows'] }]);
    appendSkippedSpec(reports[1].report, macKeyboard);
    appendSkippedSpec(reports[3].report, macKeyboard);

    expect(assertHistoricalReports(reports, scopedBaseline)).toEqual([macKeyboard, photopea, viewportDrawing]);

    const missingLinuxSkip = reportsAcrossShards();
    appendSkippedSpec(missingLinuxSkip[3].report, macKeyboard);
    expect(() => assertHistoricalReports(missingLinuxSkip, scopedBaseline)).toThrow(
      /baseline entry no longer skipped on linux:.*Meta key variants work on macOS/
    );
  });

  it('does not bind a reviewed skip to one shard when test distribution changes', () => {
    const reports = reportsAcrossShards();
    reports[0].report = reportWith({ skipped: [viewportDrawing] });
    reports[1].report = reportWith({ skipped: [photopea] });

    expect(assertHistoricalReports(reports, baseline())).toEqual([photopea, viewportDrawing]);
  });

  it('requires every platform and shard report', () => {
    expect(() => assertHistoricalReports(reportsAcrossShards().slice(1), baseline())).toThrow(
      /Missing E2E shard report\(s\): linux shard 1/
    );
  });

  it('fails closed when no shard reports exist, even with an empty baseline', () => {
    expect(() => assertHistoricalReports([], baseline([]))).toThrow(/Missing E2E shard report\(s\): linux shard 1/);
  });

  it('rejects a duplicate platform and shard report', () => {
    const reports = reportsAcrossShards();
    reports.push(reports[0]);

    expect(() => assertHistoricalReports(reports, baseline())).toThrow(/Duplicate E2E report/);
  });

  it('rejects a new skip on any platform', () => {
    const reports = reportsAcrossShards();
    const newSkip = {
      specId: 'sidebar-right-click-test-id',
      projectId: 'google-chrome-project-id',
      file: 'sidebar-flyout.spec.ts',
      titlePath: ['right-click does not open flyout for single-tool groups'],
      projectName: 'Google Chrome',
    };
    appendSkippedSpec(reports[0].report, newSkip);

    expect(() => assertHistoricalReports(reports, baseline())).toThrow(
      /Unexpected skip in linux shard 1: sidebar-flyout\.spec\.ts/
    );
  });

  it('rejects a failing test marked as expected on any platform', () => {
    const reports = reportsAcrossShards();
    appendExpectedFailureSpec(reports[0].report, {
      specId: 'expected-failure-test-id',
      projectId: 'google-chrome-project-id',
      file: 'expected-failure.spec.ts',
      titlePath: ['known failure hidden by test.fail'],
      projectName: 'Google Chrome',
    });

    expect(() => assertHistoricalReports(reports, baseline())).toThrow(
      /test expected to fail: expected-failure\.spec\.ts :: known failure hidden by test\.fail/
    );
  });

  it('rejects an unknown Playwright expected status instead of accepting a changed report schema', () => {
    const report = reportWith();
    report.suites[0].specs[0].tests[0].expectedStatus = 'pending';

    expect(() => collectSkippedTests(report)).toThrow(/unknown expectedStatus/);
  });

  it('keeps an expected-status failure that was skipped under the reviewed skip baseline', () => {
    const report = reportWith();
    report.suites[0].specs[0].tests[0].expectedStatus = 'failed';

    expect(assertE2ESkipBaseline(report, baseline())).toHaveLength(2);
  });

  it('requires each baseline identity to remain skipped once per platform', () => {
    const reports = reportsAcrossShards();
    reports[3].report = reportWith({ skipped: [] });

    expect(() => assertHistoricalReports(reports, baseline())).toThrow(
      /baseline entry no longer skipped on windows:.*viewport-drawing\.spec\.ts/
    );
  });

  it('rejects the same skipped test appearing in both shards of one platform', () => {
    const reports = reportsAcrossShards();
    reports[1].report = reportWith({ skipped: [photopea, viewportDrawing] });

    expect(() => assertHistoricalReports(reports, baseline())).toThrow(
      /skipped in more than one linux shard:.*photopea\.spec\.ts/
    );
  });

  it('reads reports from the GitHub artifact layout and checks the complete matrix', async () => {
    const tempDirectory = await mkdtemp(join(tmpdir(), 'e2e-skip-baseline-'));
    const artifactsDirectory = join(tempDirectory, 'artifacts');
    const baselinePath = join(tempDirectory, 'skip-baseline.json');

    try {
      await mkdir(artifactsDirectory);
      await writeFile(baselinePath, JSON.stringify(baseline()));
      for (const platform of ['linux', 'windows', 'macos']) {
        for (const [shard, skipped] of [
          [1, [photopea]],
          [2, [viewportDrawing]],
        ]) {
          const artifactDirectory = join(
            artifactsDirectory,
            `playwright-report-${platform}-shard-${shard}-123456789-attempt-1`
          );
          const reportDirectory = join(artifactDirectory, 'test-results');
          await mkdir(reportDirectory, { recursive: true });
          await writeFile(join(reportDirectory, 'results.json'), JSON.stringify(reportWith({ skipped })));
        }
      }

      const result = await execFileAsync(process.execPath, [
        scriptPath,
        '--artifacts-dir',
        artifactsDirectory,
        '--plan',
        'historical-2-2-2',
        baselinePath,
      ]);

      expect(result.stdout).toContain('E2E skip baseline matches (2 skipped identities across 6 reports).');
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }, 180_000);

  it('accepts sixteen current reports only with exact provenance, both inventories and no macOS report', async () => {
    const tempDirectory = await mkdtemp(join(tmpdir(), 'e2e-skip-baseline-current-'));
    const artifactsDirectory = join(tempDirectory, 'artifacts');
    const baselinePath = join(tempDirectory, 'skip-baseline.json');
    const expected = {
      E2E_EXPECTED_SOURCE_SHA: 'a'.repeat(40),
      E2E_EXPECTED_WORKFLOW_SHA: 'b'.repeat(40),
      E2E_EXPECTED_RUN_ID: '123456789',
      E2E_EXPECTED_RUN_ATTEMPT: '2',
    };

    try {
      await mkdir(artifactsDirectory);
      await writeFile(baselinePath, JSON.stringify(baseline([{ ...macKeyboard, platforms: ['macos'] }])));
      // What CI checks out of the workflow's commit, and nothing else. It runs beside a source that has its own
      // baseline and may have no validator, or an older one.
      const trusted = join(tempDirectory, 'trusted-workflow');
      for (const file of ['scripts/e2e-skip-baseline.mjs', 'scripts/lib/entrypoint.mjs']) {
        await mkdir(dirname(join(trusted, file)), { recursive: true });
        await copyFile(join(process.cwd(), file), join(trusted, file));
      }
      await mkdir(join(tempDirectory, 'e2e'));
      await copyFile(baselinePath, join(tempDirectory, 'e2e', 'skip-baseline.json'));
      const writeArtifact = async (platform, shard, shards) => {
        const artifactDirectory = join(
          artifactsDirectory,
          `playwright-report-${platform}-shard-${shard}-123456789-attempt-2`
        );
        const reportDirectory = join(artifactDirectory, 'test-results');
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(join(reportDirectory, 'results.json'), JSON.stringify({ stats: { skipped: 0 }, suites: [] }));
        await writeFile(
          join(artifactDirectory, 'e2e-provenance.json'),
          JSON.stringify({
            schemaVersion: 1,
            sourceSha: expected.E2E_EXPECTED_SOURCE_SHA,
            workflowSha: expected.E2E_EXPECTED_WORKFLOW_SHA,
            runId: expected.E2E_EXPECTED_RUN_ID,
            runAttempt: 2,
            platform,
            shard,
            totalShards: shards,
          })
        );
        if (shard === 1) {
          const inventoryDirectory = join(artifactDirectory, 'test-inventory');
          await mkdir(inventoryDirectory);
          await writeFile(join(inventoryDirectory, 'results.json'), JSON.stringify({ suites: [] }));
        }
      };
      for (const [platform, shards] of Object.entries(E2E_SHARD_PLAN)) {
        for (const shard of shards) await writeArtifact(platform, shard, shards.length);
      }

      const result = await execFileAsync(
        process.execPath,
        [join(trusted, 'scripts', 'e2e-skip-baseline.mjs'), '--artifacts-dir', artifactsDirectory],
        { cwd: tempDirectory, env: { ...process.env, ...expected } }
      );
      expect(result.stdout).toContain('E2E skip baseline matches (0 skipped identities across 16 reports).');
      expect(result.stdout).toContain('DEFERRED, not passed: macos E2E was not run or checked.');

      const check = (env, ...args) =>
        execFileAsync(process.execPath, [scriptPath, '--artifacts-dir', artifactsDirectory, ...args, baselinePath], {
          env: { ...process.env, ...env },
        });
      const stderr = (text) => ({ stderr: expect.stringContaining(text) });
      await expect(check({ ...expected, E2E_EXPECTED_SOURCE_SHA: 'c'.repeat(40) })).rejects.toMatchObject(
        stderr('does not match the exact expected source/workflow/run/attempt')
      );

      await expect(
        execFileAsync(process.execPath, [scriptPath, '--artifacts-dir', artifactsDirectory, baselinePath], {
          env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('E2E_EXPECTED_'))),
        })
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('Current E2E validation requires all provenance values'),
      });

      const wrongWorkflow = { ...expected, E2E_EXPECTED_WORKFLOW_SHA: 'c'.repeat(40) };
      await expect(
        execFileAsync(process.execPath, [scriptPath, '--artifacts-dir', artifactsDirectory, baselinePath], {
          env: { ...process.env, ...wrongWorkflow },
        })
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('does not match the exact expected source/workflow/run/attempt'),
      });

      // A macOS artifact is refused by the current plan and only counted by the three-platform historical one,
      // which needs the other macOS shards and every receipt.
      await writeArtifact('macos', 1, 8);
      await expect(check(expected)).rejects.toMatchObject(stderr('from a deferred platform'));
      await expect(check(expected, '--plan', 'historical-8-8-8')).rejects.toMatchObject(
        stderr('Missing E2E shard report(s): macos shard 2')
      );
      await writeFile(join(baselinePath), JSON.stringify(baseline([])));
      for (let shard = 2; shard <= 8; shard += 1) await writeArtifact('macos', shard, 8);
      expect((await check(expected, '--plan', 'historical-8-8-8')).stdout).toContain('across 24 reports).');
      await rm(join(artifactsDirectory, 'playwright-report-macos-shard-3-123456789-attempt-2', 'e2e-provenance.json'));
      await expect(check(expected, '--plan', 'historical-8-8-8')).rejects.toMatchObject(
        stderr('E2E shard provenance receipt')
      );
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }, 180_000);

  it('checks a single-platform report against platform-scoped baseline entries', async () => {
    const tempDirectory = await mkdtemp(join(tmpdir(), 'e2e-skip-baseline-'));
    const reportPath = join(tempDirectory, 'results.json');
    const baselinePath = join(tempDirectory, 'skip-baseline.json');
    const report = reportWith();
    appendSkippedSpec(report, macKeyboard);

    try {
      await writeFile(reportPath, JSON.stringify(report));
      await writeFile(
        baselinePath,
        JSON.stringify(baseline([photopea, viewportDrawing, { ...macKeyboard, platforms: ['linux', 'windows'] }]))
      );

      const result = await execFileAsync(process.execPath, [
        scriptPath,
        '--platform',
        'linux',
        reportPath,
        baselinePath,
      ]);

      expect(result.stdout).toContain('E2E skip baseline matches (3 skipped tests).');
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }, 180_000);

  it('rejects artifact folders outside the current platform and shard matrix', async () => {
    const tempDirectory = await mkdtemp(join(tmpdir(), 'e2e-skip-baseline-'));
    const artifactsDirectory = join(tempDirectory, 'artifacts');
    const baselinePath = join(tempDirectory, 'skip-baseline.json');

    try {
      await mkdir(artifactsDirectory);
      await writeFile(baselinePath, JSON.stringify(baseline()));
      await mkdir(join(artifactsDirectory, 'playwright-report-linux-shard-3-123456789-attempt-1'));

      await expect(
        execFileAsync(process.execPath, [
          scriptPath,
          '--artifacts-dir',
          artifactsDirectory,
          '--plan',
          'historical-2-2-2',
          baselinePath,
        ])
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('Shard report 0.shard is not in the e2e matrix: 3'),
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });
});

// Real CI reports from the runs that exposed the misdiagnosis, trimmed as the fixture's
// description says; each entry's `source` records the run, attempt, artifact and digest.
const ciFixture = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'e2e-skip-baseline-ci-reports.json'), 'utf8')
);
// A complete report for every matrix position, taken from the same three runs.
const COMPLETE_CI_REPORTS = [
  '214/linux-1',
  '214/linux-2',
  '214/macos-1',
  '208/windows-1',
  '214/windows-2',
  '211/macos-2',
];
// CI #214 uploaded five reports: macOS shard 2 was cancelled and Windows shard 1 timed out.
const CI_214_REPORTS = ['214/linux-1', '214/linux-2', '214/macos-1', '214/windows-1', '214/windows-2'];
const INCOMPLETE_COVERAGE_TITLE = 'INCOMPLETE COVERAGE: the E2E reports do not account for every expected-to-run test:';
const sidebarSkip = {
  specId: 'sidebar-right-click-test-id',
  projectId: 'google-chrome-project-id',
  file: 'sidebar-flyout.spec.ts',
  titlePath: ['right-click does not open flyout for single-tool groups'],
  projectName: 'Google Chrome',
};

function ciPosition(key) {
  const [platform, shard] = key.split('/')[1].split('-');
  return { platform, shard: Number(shard) };
}

function ciShards(keys) {
  return keys.map((key) => ({ ...ciPosition(key), report: structuredClone(ciFixture.reports[key].report) }));
}

function ciFailure(shards, skipBaseline = ciFixture.baseline) {
  try {
    assertHistoricalReports(shards, skipBaseline);
  } catch (error) {
    return error.message;
  }
  throw new Error('Expected the E2E skip baseline check to fail');
}

function findCiTest(suites, title) {
  for (const suite of suites) {
    const spec = suite.specs.find((candidate) => candidate.title === title);
    if (spec) return spec.tests[0];
    const nested = findCiTest(suite.suites, title);
    if (nested) return nested;
  }
  return undefined;
}

function ciArtifact(key, provenance = '47913571787-attempt-1') {
  const { platform, shard } = ciPosition(key);
  return [`playwright-report-${platform}-shard-${shard}-${provenance}`, JSON.stringify(ciFixture.reports[key].report)];
}

async function runSkipBaselineCli(artifacts) {
  const tempDirectory = await mkdtemp(join(tmpdir(), 'e2e-skip-baseline-'));
  const artifactsDirectory = join(tempDirectory, 'artifacts');
  const baselinePath = join(tempDirectory, 'skip-baseline.json');

  try {
    await writeFile(baselinePath, JSON.stringify(ciFixture.baseline));
    for (const [name, contents] of artifacts) {
      const reportDirectory = join(artifactsDirectory, name, 'test-results');
      await mkdir(reportDirectory, { recursive: true });
      await writeFile(join(reportDirectory, 'results.json'), contents);
    }
    return await execFileAsync(process.execPath, [
      scriptPath,
      '--artifacts-dir',
      artifactsDirectory,
      '--plan',
      'historical-2-2-2',
      baselinePath,
    ]);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

describe('E2E skip baseline with interrupted CI shards (#208, #211, #214)', () => {
  it('passes six complete CI reports whose only skips are reviewed', () => {
    expect(assertHistoricalReports(ciShards(COMPLETE_CI_REPORTS), ciFixture.baseline)).toHaveLength(2);
  });

  it("separates a timed-out shard's unrun tests from its reviewed skip", () => {
    const { skipped, notRun, interruption } = classifyE2EReport(ciFixture.reports['214/windows-1'].report);

    expect(skipped.map((identity) => identity.file)).toEqual(['export/photopea.spec.ts']);
    expect(notRun).toHaveLength(12);
    expect(notRun.every(({ expectedStatus }) => expectedStatus === 'passed')).toBe(true);
    expect(notRun.filter(({ attempts }) => attempts.length)).toEqual([
      expect.objectContaining({
        identity: expect.objectContaining({
          titlePath: [
            'Paint tools',
            'Clone stamp',
            'an unaligned clone stamp stroke samples forward from the original source',
          ],
        }),
        attempts: ['skipped'],
      }),
    ]);
    expect(interruption).toEqual(['Timed out waiting 1200s for the test suite to run']);
  });

  it('#214: reports the missing macOS shard 2 and the timed-out Windows shard 1 separately, with no skip diagnosis', () => {
    const message = ciFailure(ciShards(CI_214_REPORTS));
    const lines = message.split('\n');

    expect(lines.slice(0, 3)).toEqual([
      INCOMPLETE_COVERAGE_TITLE,
      '  Missing E2E shard report(s): macos shard 2',
      '  windows shard 1 was interrupted (Timed out waiting 1200s for the test suite to run); 12 expected-to-run tests did not run, so they are not skips:',
    ]);
    expect(lines).toHaveLength(15);
    expect(lines).toContain(
      '    paint-tools.spec.ts :: Paint tools › Clone stamp › an unaligned clone stamp stroke samples forward from the original source ' +
        '(project "Google Chrome", id "Google Chrome"; d8b6a4f2e9429a6d2425-410c98987056ebba8fe2) (expectedStatus "passed"; 1 attempt ended "skipped")'
    );
  });

  it.each([
    [
      '#211',
      '211/windows-1',
      '  windows shard 1 was interrupted (Timed out waiting 1200s for the test suite to run); 3 expected-to-run tests did not run, so they are not skips:',
      'Document zoom/pan coordinate mapping › a draw stroke maps to correct document coordinates after zoom',
      '(expectedStatus "passed"; 1 attempt ended "skipped")',
      5,
    ],
    [
      '#208',
      '208/windows-2',
      '  windows shard 2 was interrupted (Timed out waiting 1200s for the test suite to run; 1 test attempt ended "interrupted"); 8 expected-to-run tests did not run, so they are not skips:',
      'Zoom tool › keeps a long slider fixed while a pointer drag crosses 100%',
      '(expectedStatus "passed"; no attempt started)',
      10,
    ],
  ])(
    '%s: reports only the timed-out shard as incomplete coverage',
    (_run, timedOutReport, summary, title, attempts, lineCount) => {
      const position = timedOutReport.slice(timedOutReport.indexOf('/'));
      const shards = ciShards(COMPLETE_CI_REPORTS.map((key) => (key.endsWith(position) ? timedOutReport : key)));
      const lines = ciFailure(shards).split('\n');

      expect(lines.slice(0, 2)).toEqual([INCOMPLETE_COVERAGE_TITLE, summary]);
      expect(lines).toHaveLength(lineCount);
      expect(lines.find((line) => line.includes(title))).toMatch(new RegExp(`${attempts.replace(/[()]/g, '\\$&')}$`));
    }
  );

  it('fails five complete reports for the missing shard alone', () => {
    const shards = ciShards(COMPLETE_CI_REPORTS.filter((key) => key !== '211/macos-2'));

    expect(ciFailure(shards)).toBe(`${INCOMPLETE_COVERAGE_TITLE}\n  Missing E2E shard report(s): macos shard 2`);
  });

  it.each([
    ['no errors', []],
    ['only its teardown timeout', ciFixture.reports['214/windows-1'].report.errors.slice(1)],
  ])('does not treat a report with %s as interrupted, and still fails its unrun tests', (_case, errors) => {
    const shards = ciShards(COMPLETE_CI_REPORTS.map((key) => (key === '208/windows-1' ? '214/windows-1' : key)));
    shards[3].report.errors = errors;
    const lines = ciFailure(shards).split('\n');

    expect(lines.slice(0, 2)).toEqual([
      INCOMPLETE_COVERAGE_TITLE,
      '  windows shard 1 reports 12 expected-to-run tests as skipped without a skip annotation, and the report records no global timeout or interrupted attempt that explains it:',
    ]);
    expect(lines).toHaveLength(14);
  });

  it('takes interruption evidence only from the report that recorded it', () => {
    const shards = ciShards(COMPLETE_CI_REPORTS.map((key) => (key === '208/windows-1' ? '214/windows-1' : key)));
    const linuxPhotopea = findCiTest(shards[0].report.suites, photopea.titlePath[0]);
    linuxPhotopea.expectedStatus = 'passed';
    linuxPhotopea.annotations = [];
    linuxPhotopea.results = [];
    const message = ciFailure(shards);

    expect(message).toContain(
      '\n  linux shard 1 reports 1 expected-to-run test as skipped without a skip annotation, and the report records no global timeout or interrupted attempt that explains it:\n' +
        '    export/photopea.spec.ts :: exports to PSD and verifies in Photopea'
    );
    expect(message).toContain(
      '\n  windows shard 1 was interrupted (Timed out waiting 1200s for the test suite to run); 12 '
    );
    expect(message).toMatch(
      /\n {2}reviewed skip not confirmed on linux because its coverage is incomplete: export\/photopea\.spec\.ts [^\n]*$/
    );
    expect(message).not.toMatch(/no longer skipped|unexpected skip/i);
  });

  it('keeps a true unexpected skip in complete reports a skip-baseline failure', () => {
    const shards = ciShards(COMPLETE_CI_REPORTS);
    appendSkippedSpec(shards[0].report, sidebarSkip);

    expect(ciFailure(shards)).toMatch(
      /^Skipped-test set differs from e2e\/skip-baseline\.json:\n {2}Unexpected skip in linux shard 1: sidebar-flyout\.spec\.ts :: [^\n]*$/
    );
  });

  it('keeps reviewed skips bound to the baseline in complete reports', () => {
    const withoutMetaKey = { ...ciFixture.baseline, skippedTests: ciFixture.baseline.skippedTests.slice(0, 1) };

    expect(ciFailure(ciShards(COMPLETE_CI_REPORTS), withoutMetaKey)).toMatch(
      /^Skipped-test set differs[^\n]*\n {2}Unexpected skip in linux shard 2: view-menu-keyboard-shortcuts\.spec\.ts [^\n]*\n {2}Unexpected skip in windows shard 2: view-menu-keyboard-shortcuts\.spec\.ts [^\n]*$/
    );
  });

  it("reports an unexpected skip and a rejected outcome next to #214's incomplete coverage", () => {
    const shards = ciShards(CI_214_REPORTS);
    appendExpectedFailureSpec(shards[0].report, {
      specId: 'expected-failure-test-id',
      projectId: 'google-chrome-project-id',
      file: 'expected-failure.spec.ts',
      titlePath: ['known failure hidden by test.fail'],
      projectName: 'Google Chrome',
    });
    appendSkippedSpec(shards[1].report, sidebarSkip);
    const message = ciFailure(shards);

    expect(message).toContain(
      '\n  Missing E2E shard report(s): macos shard 2\n  windows shard 1 was interrupted (Timed out waiting 1200s'
    );
    expect(message).toMatch(
      /\nRejected E2E outcomes:\n {2}linux shard 1 declares a test expected to fail: expected-failure\.spec\.ts :: known failure hidden by test\.fail [^\n]*\nSkipped-test set differs from e2e\/skip-baseline\.json:\n {2}Unexpected skip in linux shard 2: sidebar-flyout\.spec\.ts [^\n]*$/
    );
  });

  it('reports an unreadable or invalid report without hiding the interrupted shard', () => {
    const unreadable = ciFailure([
      ...ciShards(CI_214_REPORTS),
      { platform: 'macos', shard: 2, error: 'Cannot parse Playwright JSON report at results.json: Unexpected end' },
    ]);
    expect(unreadable).toContain('\n  windows shard 1 was interrupted (Timed out waiting 1200s');
    expect(unreadable).toMatch(
      /\n {2}macos shard 2 report is unreadable: Cannot parse Playwright JSON report at results\.json: Unexpected end$/
    );
    expect(unreadable).not.toContain('Missing E2E shard report');

    const invalidShards = ciShards([...CI_214_REPORTS, '211/macos-2']);
    invalidShards[5].report.stats.skipped = 1;
    const invalid = ciFailure(invalidShards);
    expect(invalid).toContain('\n  windows shard 1 was interrupted (Timed out waiting 1200s');
    expect(invalid).toMatch(
      /\n {2}macos shard 2 report is invalid: Playwright JSON report stats\.skipped is 1, but the suite traversal found 0 skipped tests$/
    );
  });

  it('rejects a skipped outcome whose attempt finished as an inconsistent report', () => {
    const report = structuredClone(ciFixture.reports['214/windows-1'].report);
    findCiTest(
      report.suites,
      'an unaligned clone stamp stroke samples forward from the original source'
    ).results[0].status = 'passed';

    expect(() => classifyE2EReport(report)).toThrow(
      /marks a test skipped although an attempt finished: paint-tools\.spec\.ts :: Paint tools › Clone stamp › .*\(attempts \["passed"\]\)$/
    );
  });

  it('does not call a reviewed skip removed when a single report is incomplete', () => {
    expect(() =>
      assertE2ESkipBaseline(structuredClone(ciFixture.reports['214/windows-1'].report), ciFixture.baseline, 'windows')
    ).toThrow(
      /^INCOMPLETE COVERAGE[\s\S]*\n {2}reviewed skip not confirmed because coverage is incomplete: view-menu-keyboard-shortcuts\.spec\.ts [^\n]*$/
    );
  });

  it('replays the #214 artifact download: both coverage gaps on stderr and a failing exit', async () => {
    await expect(runSkipBaselineCli(CI_214_REPORTS.map((key) => ciArtifact(key)))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(
        /^E2E skip baseline failed: INCOMPLETE COVERAGE[^\n]*\n {2}Missing E2E shard report\(s\): macos shard 2\n {2}windows shard 1 was interrupted \(Timed out waiting 1200s for the test suite to run\); 12 expected-to-run tests did not run/
      ),
    });
  }, 180_000);

  it('reports an unreadable report artifact beside the interrupted shard', async () => {
    const artifacts = [
      ...CI_214_REPORTS.map((key) => ciArtifact(key)),
      ['playwright-report-macos-shard-2-47913571787-attempt-1', '{"stats":'],
    ];

    await expect(runSkipBaselineCli(artifacts)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(
        /\n {2}windows shard 1 was interrupted [\s\S]*\n {2}macos shard 2 report is unreadable: Cannot parse Playwright JSON report at /
      ),
    });
  }, 180_000);

  it('accepts six complete reports from one run attempt and rejects a report from another attempt', async () => {
    const artifacts = COMPLETE_CI_REPORTS.map((key) => ciArtifact(key));
    await expect(runSkipBaselineCli(artifacts)).resolves.toMatchObject({
      stdout: 'E2E skip baseline matches (2 skipped identities across 6 reports).\n',
    });

    artifacts[5] = ciArtifact(COMPLETE_CI_REPORTS[5], '47913571787-attempt-2');
    await expect(runSkipBaselineCli(artifacts)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        'E2E report artifacts come from more than one run/attempt: 47913571787-attempt-1, 47913571787-attempt-2'
      ),
    });
  }, 180_000);
});
