import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { inspectLocalCompositeActions } from '../lib/ci-local-composite-failure.mjs';

// PEWORK-330. The job-level continue-on-error scan cannot see inside `uses: ./...` composite actions. These tests
// build disposable repository trees under the OS temporary directory (removed after each test) and run the real
// inspector over them; nothing is executed and nothing outside those directories is written.

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A disposable repository: `files` maps a repo-relative path to its text. */
const tree = (files) => {
  const root = mkdtempSync(join(tmpdir(), 'ph-composite-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};

const composite = (steps) => `name: x\nruns:\n  using: composite\n  steps:\n${steps}\n`;
const workflowOf = (stepsYaml, extra = '') =>
  parseYaml(`jobs:\n  build:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${stepsYaml}\n`);
const USE = (path) => `      - uses: ${path}`;

const inspect = (root, workflow, jobs) => inspectLocalCompositeActions({ workflow, repoRoot: root, jobs });

describe('a direct local composite action', () => {
  const act = '.github/actions/check/action.yml';

  it.each([
    ['true', true],
    ['"true"', 'true'],
    ['${{ matrix.experimental }}', '${{ matrix.experimental }}'],
    ['"false"', 'false'],
    ['null', null],
    ['0', 0],
  ])('continue-on-error: %s is a finding', (literal, value) => {
    const root = tree({
      [act]: composite(
        `    - name: Risky\n      run: ./risky.sh\n      shell: bash\n      continue-on-error: ${literal}`
      ),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/check')));
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([{ via: ['jobs.build', 'steps[0]'], file: act, step: 'Risky', value }]);
  });

  it.each(['false', 'False', 'FALSE'])('continue-on-error: %s is accepted', (literal) => {
    const root = tree({
      [act]: composite(`    - run: ./ok.sh\n      shell: bash\n      continue-on-error: ${literal}`),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/check')));
    expect(r).toMatchObject({ ok: true, findings: [], unverified: [], inspected: [act] });
  });

  it('a masked step with no usable name is located as steps[index], not as the text "undefined"', () => {
    const root = tree({
      [act]: composite(
        [
          '    - name: Fine',
          '      run: ./ok.sh',
          '      shell: bash',
          '    - run: ./risky.sh',
          '      shell: bash',
          '      continue-on-error: true',
          '    - name: 42',
          '      run: ./risky2.sh',
          '      shell: bash',
          '      continue-on-error: true',
        ].join('\n')
      ),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/check')));
    // The unnamed `- run:` step is the common shape; a non-string name is no name either.
    expect(r.findings.map((f) => f.step)).toEqual(['steps[1]', 'steps[2]']);
  });

  it('an input NAMED continue-on-error, a comment and a string that mentions it are not findings', () => {
    const root = tree({
      [act]: composite(
        [
          '    - uses: actions/checkout@v4',
          '      with:',
          '        continue-on-error: true',
          '    # continue-on-error: true',
          '    - name: "continue-on-error: true"',
          '      run: "echo continue-on-error: true"',
          '      shell: bash',
        ].join('\n')
      ),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/check')));
    expect(r.findings).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('the ordinary `with:` field on the caller step is not flagged either', () => {
    const root = tree({ [act]: composite('    - run: echo\n      shell: bash') });
    const wf = workflowOf(`${USE('./.github/actions/check')}\n        with:\n          continue-on-error: true`);
    expect(inspect(root, wf)).toMatchObject({ ok: true, findings: [] });
  });

  it('action.yaml is read as well as action.yml', () => {
    const root = tree({
      '.github/actions/y/action.yaml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/y')));
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].file).toBe('.github/actions/y/action.yaml');
  });

  it('a trailing slash and the repository root action (`./`) resolve', () => {
    const root = tree({
      'action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
      '.github/actions/a/action.yml': composite('    - run: y\n      shell: bash'),
    });
    expect(inspect(root, workflowOf(`${USE('./')}`)).findings).toHaveLength(1);
    expect(inspect(root, workflowOf(`${USE('./.github/actions/a/')}`)).inspected).toEqual([
      '.github/actions/a/action.yml',
    ]);
  });
});

describe('nested local actions', () => {
  it('a mask two levels down is found, with the chain that reaches it', () => {
    const root = tree({
      '.github/actions/outer/action.yml': composite('    - uses: ./.github/actions/inner\n      shell: bash'),
      '.github/actions/inner/action.yml': composite(
        '    - name: Deep\n      run: x\n      shell: bash\n      continue-on-error: true'
      ),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/outer')));
    expect(r.findings).toEqual([
      {
        via: ['jobs.build', 'steps[0]', '.github/actions/outer/action.yml', 'steps[0]'],
        file: '.github/actions/inner/action.yml',
        step: 'Deep',
        value: true,
      },
    ]);
    expect(r.inspected).toEqual(['.github/actions/outer/action.yml', '.github/actions/inner/action.yml']);
  });

  it('the same action used twice (a diamond) is inspected once and is not called a cycle', () => {
    const root = tree({
      '.github/actions/a/action.yml': composite(
        '    - uses: ./.github/actions/leaf\n    - uses: ./.github/actions/leaf'
      ),
      '.github/actions/leaf/action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/a')));
    expect(r.unverified).toEqual([]);
    expect(r.inspected).toEqual(['.github/actions/a/action.yml', '.github/actions/leaf/action.yml']);
    expect(r.findings).toHaveLength(1);
  });

  it('a wide diamond chain (every action calls the next twice) is linear, not exponential', () => {
    const files = {};
    const N = 40;
    for (let i = 0; i < N; i += 1) {
      files[`.github/actions/c${i}/action.yml`] = composite(
        `    - uses: ./.github/actions/c${i + 1}\n    - uses: ./.github/actions/c${i + 1}`
      );
    }
    files[`.github/actions/c${N}/action.yml`] = composite(
      '    - run: x\n      shell: bash\n      continue-on-error: true'
    );
    const started = Date.now();
    const r = inspect(tree(files), workflowOf(USE('./.github/actions/c0')));
    expect(Date.now() - started).toBeLessThan(50_000);
    // The chain is deeper than the limit, so the walk stops there and says so; each action appears once.
    expect(new Set(r.inspected).size).toBe(r.inspected.length);
    expect(r.inspected.length).toBeLessThanOrEqual(33);
    expect(r.unverified.map((u) => u.reason)).toContain('depth');
  });
});

describe('what cannot be verified is reported, never silently passed', () => {
  const reason = (r) => r.unverified.map((u) => u.reason);

  it('a missing action', () => {
    const r = inspect(tree({ 'README.md': 'x' }), workflowOf(USE('./.github/actions/ghost')));
    expect(reason(r)).toEqual(['missing']);
    expect(r.ok).toBe(false);
  });

  it('both action.yml and action.yaml is ambiguous', () => {
    const root = tree({
      '.github/actions/b/action.yml': composite('    - run: x\n      shell: bash'),
      '.github/actions/b/action.yaml': composite('    - run: y\n      shell: bash'),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/b')));
    expect(reason(r)).toEqual(['ambiguous']);
    expect(r.inspected).toEqual([]);
  });

  it.each([
    ['not YAML', '{ unclosed'],
    ['not a mapping', '- a\n- b'],
    ['no runs', 'name: x\n'],
    ['composite without steps', 'name: x\nruns:\n  using: composite\n'],
  ])('malformed: %s', (_name, text) => {
    const r = inspect(tree({ '.github/actions/m/action.yml': text }), workflowOf(USE('./.github/actions/m')));
    expect(reason(r)).toEqual(['malformed']);
    expect(r.ok).toBe(false);
  });

  it('a node or docker action is not a composite action and is said to be uninspected', () => {
    const root = tree({
      '.github/actions/n/action.yml': 'name: x\nruns:\n  using: node20\n  main: index.js\n',
      '.github/actions/d/action.yml': 'name: x\nruns:\n  using: docker\n  image: Dockerfile\n',
    });
    const r = inspect(root, workflowOf(`${USE('./.github/actions/n')}\n${USE('./.github/actions/d')}`));
    expect(reason(r)).toEqual(['not-composite', 'not-composite']);
    expect(r.ok).toBe(false);
  });

  it('a cycle is reported once and terminates', () => {
    const root = tree({
      '.github/actions/a/action.yml': composite('    - uses: ./.github/actions/b'),
      '.github/actions/b/action.yml': composite('    - uses: ./.github/actions/a'),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/a')));
    expect(reason(r)).toEqual(['cycle']);
    expect(r.ok).toBe(false);
  });

  it('an action that includes itself is a cycle', () => {
    const root = tree({ '.github/actions/s/action.yml': composite('    - uses: ./.github/actions/s') });
    expect(reason(inspect(root, workflowOf(USE('./.github/actions/s'))))).toEqual(['cycle']);
  });

  it('a chain deeper than the limit stops with a depth report instead of recursing forever', () => {
    const files = {};
    for (let i = 0; i < 40; i += 1) {
      files[`.github/actions/c${i}/action.yml`] = composite(`    - uses: ./.github/actions/c${i + 1}`);
    }
    files['.github/actions/c40/action.yml'] = composite('    - run: x\n      shell: bash');
    const r = inspect(tree(files), workflowOf(USE('./.github/actions/c0')));
    expect(reason(r)).toEqual(['depth']);
  });

  it('path traversal out of the repository is refused without reading the target', () => {
    const outside = tree({ 'action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true') });
    const root = tree({ 'README.md': 'x' });
    const r = inspect(root, workflowOf(USE(`./../${outside.split('/').pop()}`)));
    expect(reason(r)).toEqual(['escape']);
    expect(r.findings).toEqual([]);
    expect(r.inspected).toEqual([]);
  });

  it('traversal out of the repository is refused even when nothing exists at the target', () => {
    const root = tree({ 'README.md': 'x' });
    expect(reason(inspect(root, workflowOf(USE('./../does-not-exist'))))).toEqual(['escape']);
    expect(reason(inspect(root, workflowOf(USE('./../../../../../../etc'))))).toEqual(['escape']);
  });

  it('a directory whose name merely starts with two dots is inside the repository', () => {
    const root = tree({
      '..odd/action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
    });
    const r = inspect(root, workflowOf(USE('./..odd')));
    expect(r.unverified).toEqual([]);
    expect(r.findings).toHaveLength(1);
  });

  it('trailing whitespace on the reference is ignored, and ./a/../b normalises inside the repository', () => {
    const root = tree({
      '.github/actions/b/action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
    });
    expect(inspect(root, workflowOf(USE('"./.github/actions/b  "'))).findings).toHaveLength(1);
    expect(inspect(root, workflowOf(USE('./.github/actions/zz/../b'))).findings).toHaveLength(1);
  });

  it('a directory named action.yml is malformed, not read', () => {
    const root = tree({ '.github/actions/dirs/action.yml/inner.txt': 'x' });
    expect(reason(inspect(root, workflowOf(USE('./.github/actions/dirs'))))).toEqual(['malformed']);
  });

  it('a dot-prefixed reference that is not the literal ./ form fails closed instead of counting as external', () => {
    const root = tree({ 'README.md': 'x' });
    for (const ref of [String.raw`'.\.github\actions\x'`, '.x', '..']) {
      const r = inspect(root, workflowOf(USE(ref)));
      expect(reason(r), ref).toEqual(['unrecognised-ref']);
      expect(r.ok, ref).toBe(false);
    }
  });

  it('a differently cased uses / continue-on-error key is reported, not silently skipped', () => {
    const root = tree({
      '.github/actions/k/action.yml': composite(
        '    - run: x\n      shell: bash\n      Continue-On-Error: true\n    - Uses: ./.github/actions/missing'
      ),
    });
    const r = inspect(root, workflowOf(USE('./.github/actions/k')));
    expect(r.unverified.map((u) => u.reason)).toEqual(['unrecognised-key', 'unrecognised-key']);
    expect(r.ok).toBe(false);
  });

  it('a directory symlink to a tree outside the repository is an escape', () => {
    const outside = tree({ 'action.yml': composite('    - run: x\n      shell: bash') });
    const root = tree({ 'README.md': 'x' });
    mkdirSync(join(root, '.github/actions'), { recursive: true });
    symlinkSync(outside, join(root, '.github/actions/linked'));
    const r = inspect(root, workflowOf(USE('./.github/actions/linked')));
    expect(reason(r)).toEqual(['escape']);
    expect(r.inspected).toEqual([]);
  });

  it('an action.yml that is itself a symlink to a file outside is an escape', () => {
    const outside = tree({ 'real.yml': composite('    - run: x\n      shell: bash') });
    const root = tree({ 'README.md': 'x' });
    mkdirSync(join(root, '.github/actions/f'), { recursive: true });
    symlinkSync(join(outside, 'real.yml'), join(root, '.github/actions/f/action.yml'));
    expect(reason(inspect(root, workflowOf(USE('./.github/actions/f'))))).toEqual(['escape']);
  });

  it('a symlink that stays inside the repository is followed', () => {
    const root = tree({
      '.github/actions/real/action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
    });
    symlinkSync(join(root, '.github/actions/real'), join(root, '.github/actions/alias'));
    expect(inspect(root, workflowOf(USE('./.github/actions/alias'))).findings).toHaveLength(1);
  });

  it('an external action is reported as not inspected, never as verified, and does not by itself fail', () => {
    const r = inspect(tree({ 'README.md': 'x' }), workflowOf('      - uses: actions/checkout@v4\n      - run: echo'));
    expect(r.unverified).toHaveLength(1);
    expect(r.unverified[0]).toMatchObject({ reason: 'external', ref: 'actions/checkout@v4' });
    expect(r.inspected).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('a local reusable workflow at job level is reported, and fails closed', () => {
    const wf = parseYaml('jobs:\n  call:\n    uses: ./.github/workflows/reusable.yml\n');
    const r = inspect(tree({ 'README.md': 'x' }), wf);
    expect(reason(r)).toEqual(['local-reusable-workflow']);
    expect(r.ok).toBe(false);
  });

  it('a requested job that does not exist is reported, not skipped', () => {
    const r = inspect(tree({ 'README.md': 'x' }), workflowOf('      - run: echo'), ['build', 'nope']);
    expect(r.unverified.map((u) => u.ref)).toEqual(['nope']);
    expect(r.ok).toBe(false);
  });
});

describe('only the requested jobs are walked', () => {
  it('a mask in an action used by another job is not attributed to the required one', () => {
    const root = tree({
      '.github/actions/bad/action.yml': composite('    - run: x\n      shell: bash\n      continue-on-error: true'),
    });
    const wf = parseYaml(
      'jobs:\n  required:\n    steps:\n      - run: echo\n  optional:\n    steps:\n      - uses: ./.github/actions/bad\n'
    );
    expect(inspect(root, wf, ['required']).ok).toBe(true);
    expect(inspect(root, wf, ['optional']).findings).toHaveLength(1);
    expect(inspect(root, wf).findings).toHaveLength(1);
  });
});

describe('the actual workflow of this repository', () => {
  const repoRoot = join(import.meta.dirname, '../..');
  const workflow = parseYaml(readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  // The required jobs are whatever the `ci` gate job needs, plus the gate itself: read from the workflow, not retyped.
  const need = workflow.jobs.ci.needs;
  const required = [...(Array.isArray(need) ? need : [need]), 'ci'];

  it('every required job is traversable: no mask, and nothing local left unverified', () => {
    const r = inspectLocalCompositeActions({ workflow, repoRoot, jobs: required });
    expect(r.findings).toEqual([]);
    expect(r.unverified.filter((u) => u.reason !== 'external')).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('the required list is the gate needs list, and is not empty', () => {
    expect(required.length).toBeGreaterThan(3);
    expect(required).toContain('e2e');
  });

  it('the required job names it was given all exist', () => {
    for (const name of required) expect(Object.hasOwn(workflow.jobs, name), name).toBe(true);
  });
});
