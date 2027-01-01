import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { CHROME_FOR_TESTING_VERSION } from '../chrome-for-testing.ts';

const WORKFLOWS_DIRECTORY = join(import.meta.dirname, '..', '..', '.github', 'workflows');
const WORKFLOWS = [
  ['capture-linux-baselines.yml', 'capture'],
  ['capture-platform-export-baselines.yml', 'capture'],
  ['focused-e2e.yml', 'focused-e2e'],
];

const BROWSER_CONSUMERS = {
  'capture-linux-baselines.yml': ['Record Linux export baselines', 'Verify recorded baselines'],
  'capture-platform-export-baselines.yml': ['Record export baselines', 'Verify recorded baselines'],
  'focused-e2e.yml': ['Run focused Playwright spec'],
};
const CHROME_PATH = '${{ steps.setup-chrome.outputs.chrome-path }}';

const PIN_NAME = 'PLAYWRIGHT_CHROME_VERSION';
const PIN_INPUT = '${{ env.PLAYWRIGHT_CHROME_VERSION }}';
const VERSION_CHECK =
  "${{ steps.setup-chrome.outputs.chrome-version != env.PLAYWRIGHT_CHROME_VERSION || steps.setup-chrome.outputs.chrome-path == '' }}";

// A Windows checkout may give CRLF line endings; the mutations below search for LF text.
const readWorkflow = (workflow) => readFileSync(join(WORKFLOWS_DIRECTORY, workflow), 'utf8').replaceAll('\r\n', '\n');

function expectPinWiring(source, jobId, workflow) {
  const job = parseYaml(source).jobs?.[jobId];
  expect(job?.env?.[PIN_NAME], `${jobId} job env pin`).toBe(CHROME_FOR_TESTING_VERSION);

  const steps = job?.steps ?? [];
  const setup = steps.filter((step) => step.id === 'setup-chrome');
  expect(setup, `${jobId} setup-chrome step`).toHaveLength(1);
  const [install] = setup;
  expect(install.uses, `${jobId} Chrome setup action`).toMatch(/^browser-actions\/setup-chrome@[a-f0-9]{40}$/);
  expect(install.with?.['chrome-version'], `${jobId} Chrome action input`).toBe(PIN_INPUT);
  expect(install.env?.[PIN_NAME], `${jobId} Chrome action must use the job env pin`).toBeUndefined();

  const checks = steps.filter((step) => step.name === 'Verify pinned Chrome version');
  expect(checks, `${jobId} actual version check`).toHaveLength(1);
  const [check] = checks;
  expect(steps.indexOf(check)).toBeGreaterThan(steps.indexOf(install));
  expect(check.if?.replace(/\s+/g, ''), `${jobId} browser version and path check`).toBe(
    VERSION_CHECK.replace(/\s+/g, '')
  );
  expect(check.env?.[PIN_NAME], `${jobId} verification must use the job env pin`).toBeUndefined();
  expect(check.run?.trim(), `${jobId} browser mismatch fails the job`).toBe('exit 1');
  expect(check['continue-on-error'] ?? false, `${jobId} browser check must be required`).toBe(false);
  const routeSteps = ['Verify resolved pinned browser', ...BROWSER_CONSUMERS[workflow]];
  let previous = steps.indexOf(check);
  for (const name of routeSteps) {
    const matches = steps.filter((step) => step.name === name);
    expect(matches, `${jobId} ${name} step`).toHaveLength(1);
    const [step] = matches;
    expect(steps.indexOf(step), `${jobId} ${name} order`).toBeGreaterThan(previous);
    expect(step.env?.PLAYWRIGHT_CHROME_PATH, `${jobId} ${name} installed browser path`).toBe(CHROME_PATH);
    expect(step.env?.PLAYWRIGHT_CHANNEL, `${jobId} ${name} browser channel`).toBe('chrome');
    previous = steps.indexOf(step);
  }
}

function replaceOnce(source, from, to) {
  expect(source.split(from)).toHaveLength(2);
  return source.replace(from, to);
}

describe('Chrome for Testing pin', () => {
  it.each(WORKFLOWS)('installs and verifies the exported Chrome pin in %s', (workflow, job) => {
    expectPinWiring(readWorkflow(workflow), job, workflow);
  });

  it.each(
    WORKFLOWS.flatMap(([workflow, job]) =>
      ['Verify resolved pinned browser', ...BROWSER_CONSUMERS[workflow]].map((step) => [workflow, job, step])
    )
  )('refuses missing installed browser path in %s / %s / %s', (workflow, job, stepName) => {
    const source = parseYaml(readWorkflow(workflow));
    const steps = source.jobs[job].steps.filter((step) => step.name === stepName);
    expect(steps).toHaveLength(1);
    expect(steps[0].env.PLAYWRIGHT_CHROME_PATH).toBe(CHROME_PATH);
    delete steps[0].env.PLAYWRIGHT_CHROME_PATH;
    expect(() => expectPinWiring(stringifyYaml(source), job, workflow)).toThrow(/installed browser path/);
    steps[0].env.PLAYWRIGHT_CHROME_PATH = 'not-the-installed-browser';
    expect(() => expectPinWiring(stringifyYaml(source), job, workflow)).toThrow(/installed browser path/);
  });

  it('accepts a separate version literal, IPv4 comment and CRLF in the workflow', () => {
    const source = readWorkflow('focused-e2e.yml');
    const pinBlock = `\n    env:\n      ${PIN_NAME}:`;
    const withUnrelatedVersion = replaceOnce(
      source,
      pinBlock,
      "\n    env:\n      UNRELATED_VERSION: '12.3.4.5' # Example address 192.0.2.10\n      " + PIN_NAME + ':'
    ).replace(/\r?\n/g, '\r\n');
    expectPinWiring(withUnrelatedVersion, 'focused-e2e', 'focused-e2e.yml');
  });

  it.each([
    ['a disconnected Chrome input', `chrome-version: ${PIN_INPUT}`, 'chrome-version: latest', /Chrome action input/],
    [
      'a missing env pin',
      `${PIN_NAME}: '${CHROME_FOR_TESTING_VERSION}'`,
      `OTHER_PIN: '${CHROME_FOR_TESTING_VERSION}'`,
      /job env pin/,
    ],
    ['a different env pin', `${PIN_NAME}: '${CHROME_FOR_TESTING_VERSION}'`, `${PIN_NAME}: '1.2.3.4'`, /job env pin/],
    ['a disconnected version check', VERSION_CHECK, '${{ false }}', /browser version and path check/],
    [
      'a version check that cannot fail the job',
      `${VERSION_CHECK}\n        run: exit 1`,
      `${VERSION_CHECK}\n        run: exit 0`,
      /browser mismatch fails/,
    ],
  ])('refuses %s even with the rest of the workflow intact', (_reason, from, to, diagnostic) => {
    const source = replaceOnce(readWorkflow('focused-e2e.yml'), from, to);
    expect(() => expectPinWiring(source, 'focused-e2e', 'focused-e2e.yml')).toThrow(diagnostic);
  });
});
