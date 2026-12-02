import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  assertE2ESkipBaseline,
  assertE2ESkipBaselineAcrossShards,
  collectSkippedTests,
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

function reportsAcrossShards() {
  return ['linux', 'windows', 'macos'].flatMap((platform) => [
    { platform, shard: 1, report: reportWith({ skipped: [photopea] }) },
    { platform, shard: 2, report: reportWith({ skipped: [viewportDrawing] }) },
  ]);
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
  it('collects nested skipped cases by file, full title path and project, and ignores flaky retries', () => {
    const report = reportWith();

    expect(collectSkippedTests(report)).toEqual([photopea, viewportDrawing]);
    expect(assertE2ESkipBaseline(report, baseline())).toEqual([photopea, viewportDrawing]);
  });

  it.each([
    ['interrupted', [{ retry: 0, status: 'interrupted' }]],
    ['not started', []],
  ])('rejects %s tests that the reporter marks skipped without a skip expectation', (_state, results) => {
    const report = reportWith();
    const skippedTest = report.suites[0].specs[0].tests[0];
    skippedTest.expectedStatus = 'passed';
    skippedTest.results = results;

    expect(() => collectSkippedTests(report)).toThrow(
      /marks a test skipped without a skip\/failure expectation: export\/photopea\.spec\.ts.*expectedStatus "passed"/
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
      assertE2ESkipBaselineAcrossShards(reportsAcrossShards(), baseline([photopea, viewportDrawing, invalidEntry]))
    ).toThrow(/platforms contains duplicate platform "linux"/);
  });

  it('matches the complete baseline after recombining all platform and shard reports', () => {
    expect(assertE2ESkipBaselineAcrossShards(reportsAcrossShards(), baseline())).toEqual([photopea, viewportDrawing]);
  });

  it('allows reviewed skips only on their declared platforms', () => {
    const reports = reportsAcrossShards();
    const scopedBaseline = baseline([photopea, viewportDrawing, { ...macKeyboard, platforms: ['linux', 'windows'] }]);
    appendSkippedSpec(reports[1].report, macKeyboard);
    appendSkippedSpec(reports[3].report, macKeyboard);

    expect(assertE2ESkipBaselineAcrossShards(reports, scopedBaseline)).toEqual([
      macKeyboard,
      photopea,
      viewportDrawing,
    ]);

    const missingLinuxSkip = reportsAcrossShards();
    appendSkippedSpec(missingLinuxSkip[3].report, macKeyboard);
    expect(() => assertE2ESkipBaselineAcrossShards(missingLinuxSkip, scopedBaseline)).toThrow(
      /baseline entry no longer skipped on linux:.*Meta key variants work on macOS/
    );
  });

  it('does not bind a reviewed skip to one shard when test distribution changes', () => {
    const reports = reportsAcrossShards();
    reports[0].report = reportWith({ skipped: [viewportDrawing] });
    reports[1].report = reportWith({ skipped: [photopea] });

    expect(assertE2ESkipBaselineAcrossShards(reports, baseline())).toEqual([photopea, viewportDrawing]);
  });

  it('requires every platform and shard report', () => {
    expect(() => assertE2ESkipBaselineAcrossShards(reportsAcrossShards().slice(1), baseline())).toThrow(
      /Missing E2E shard report\(s\): linux shard 1/
    );
  });

  it('fails closed when no shard reports exist, even with an empty baseline', () => {
    expect(() => assertE2ESkipBaselineAcrossShards([], baseline([]))).toThrow(
      /Missing E2E shard report\(s\): linux shard 1/
    );
  });

  it('rejects a duplicate platform and shard report', () => {
    const reports = reportsAcrossShards();
    reports.push(reports[0]);

    expect(() => assertE2ESkipBaselineAcrossShards(reports, baseline())).toThrow(/Duplicate E2E report/);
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

    expect(() => assertE2ESkipBaselineAcrossShards(reports, baseline())).toThrow(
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

    expect(() => assertE2ESkipBaselineAcrossShards(reports, baseline())).toThrow(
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

    expect(() => assertE2ESkipBaselineAcrossShards(reports, baseline())).toThrow(
      /baseline entry no longer skipped on windows:.*viewport-drawing\.spec\.ts/
    );
  });

  it('rejects the same skipped test appearing in both shards of one platform', () => {
    const reports = reportsAcrossShards();
    reports[1].report = reportWith({ skipped: [photopea, viewportDrawing] });

    expect(() => assertE2ESkipBaselineAcrossShards(reports, baseline())).toThrow(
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
        baselinePath,
      ]);

      expect(result.stdout).toContain('E2E skip baseline matches (2 skipped identities across 6 reports).');
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }, 15_000);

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
  }, 15_000);

  it('rejects artifact folders outside the current platform and shard matrix', async () => {
    const tempDirectory = await mkdtemp(join(tmpdir(), 'e2e-skip-baseline-'));
    const artifactsDirectory = join(tempDirectory, 'artifacts');
    const baselinePath = join(tempDirectory, 'skip-baseline.json');

    try {
      await mkdir(artifactsDirectory);
      await writeFile(baselinePath, JSON.stringify(baseline()));
      await mkdir(join(artifactsDirectory, 'playwright-report-linux-shard-3-123456789-attempt-1'));

      await expect(
        execFileAsync(process.execPath, [scriptPath, '--artifacts-dir', artifactsDirectory, baselinePath])
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          'Unexpected E2E report artifact name: playwright-report-linux-shard-3-123456789-attempt-1'
        ),
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });
});
