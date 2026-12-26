import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mechanismSignature } from '../lib/ci-failure-comparison.mjs';
import {
  MAX_CHAIN,
  MAX_FILES,
  MAX_OBSERVATIONS,
  deriveRegressionBoundary,
  parseFirstParentChain,
} from '../lib/ci-regression-boundary.mjs';

vi.setConfig({ testTimeout: 60_000 });

const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map((letter) => letter.repeat(40));
const testKey = '[Google Chrome] e2e/a.spec.ts › fails';
const signatureOf = (message) =>
  mechanismSignature({
    environment: 'e2e (linux)',
    testKey,
    errorClass: 'TypeError',
    message,
    frame: { file: 'e2e/a.spec.ts', fn: null, source: 'x.y();', context: null, position: null, callers: [] },
    attribution: 'test',
    truncated: false,
  });
const signature = signatureOf('TypeError: x is undefined');
const target = { workflow: 'CI', environment: 'e2e (linux)', testKey, signature };

let nextRun = 1;
const passed = (sha, over = {}) => ({
  sha,
  run: nextRun++,
  attempt: 1,
  workflow: 'CI',
  environment: 'e2e (linux)',
  testKey,
  kind: 'ordinary',
  outcome: 'passed',
  signature: null,
  attemptComplete: true,
  coverageComplete: true,
  ...over,
});
const failed = (sha, over = {}) => passed(sha, { outcome: 'failed', signature, ...over });
const controlled = (sha, over = {}) => passed(sha, { kind: 'controlled', signature, ...over });
const derive = (chain, observations, over = {}) => deriveRegressionBoundary({ chain, target, observations, ...over });
const shas = (result) => result.candidates.map(({ sha }) => sha);
const reasonsAt = (result, sha) => result.unknown.find((entry) => entry.sha === sha)?.reasons;

describe('deriveRegressionBoundary', () => {
  it('keeps an unobserved commit in the interval and names no exact commit', () => {
    expect(derive([A, B, C], [passed(A), failed(C)])).toEqual({
      lastObservedGood: A,
      firstObservedBad: C,
      candidates: [
        { sha: B, files: null, filesComplete: false },
        { sha: C, files: null, filesComplete: false },
      ],
      unknown: [{ sha: B, reasons: ['no-observation'] }],
      contradictions: [],
      nextExperiment: { kind: 'test-candidate', shas: [B], reason: expect.any(String) },
    });
  });

  it('reports adjacent endpoints as an observed transition, not a cause', () => {
    const result = derive([A, B], [passed(A), failed(B)]);
    expect([result.lastObservedGood, result.firstObservedBad, shas(result)]).toEqual([A, B, [B]]);
    expect(result.nextExperiment).toMatchObject({ kind: 'confirm-transition', shas: [A, B] });
    expect(result.nextExperiment.reason).toContain('does not show the cause');
    expect(Object.keys(result)).toEqual([
      'lastObservedGood',
      'firstObservedBad',
      'candidates',
      'unknown',
      'contradictions',
      'nextExperiment',
    ]);
  });

  it('uses the latest good and the earliest bad of a monotonic chain', () => {
    const result = derive([A, B, C, D, E], [passed(A), passed(B), failed(D), failed(E)]);
    expect([result.lastObservedGood, result.firstObservedBad, shas(result)]).toEqual([B, D, [C, D]]);
  });

  it('keeps separate transitions separate and recommends no bisect', () => {
    const result = derive([A, B, C, D], [passed(A), failed(B), passed(C), failed(D)]);
    expect(result).toMatchObject({ lastObservedGood: null, firstObservedBad: null });
    expect(shas(result)).toEqual([B, D]);
    expect(result.contradictions).toEqual([
      {
        kind: 'non-monotonic',
        transitions: [
          { from: A, to: B, change: 'good-to-bad', candidates: [B] },
          { from: B, to: C, change: 'bad-to-good', candidates: [C] },
          { from: C, to: D, change: 'good-to-bad', candidates: [D] },
        ],
      },
    ]);
    expect(result.nextExperiment).toMatchObject({ kind: 'repeat-transitions', shas: [A, B, C, D] });
  });

  it.each([
    ['good, bad, good', [passed(A), failed(B), passed(C)], [B]],
    ['bad, good, bad', [failed(A), passed(B), failed(C)], [C]],
    ['bad, good', [failed(A), passed(B)], []],
  ])('names no endpoints for %s', (_label, observations, candidates) => {
    const result = derive([A, B, C], observations);
    expect(result).toMatchObject({ lastObservedGood: null, firstObservedBad: null });
    expect(shas(result)).toEqual(candidates);
    expect(result.nextExperiment.kind).toBe('repeat-transitions');
  });

  it('gives no candidates without both endpoints', () => {
    const noGood = derive([A, B], [failed(B)]);
    expect(noGood).toMatchObject({ lastObservedGood: null, firstObservedBad: B, candidates: [] });
    expect(noGood.nextExperiment).toMatchObject({ kind: 'find-good', shas: [] });
    const noBad = derive([A, B], [passed(A)]);
    expect(noBad).toMatchObject({ lastObservedGood: A, firstObservedBad: null, candidates: [] });
    expect(noBad.nextExperiment.kind).toBe('find-bad');
    const nothing = derive([A, B], []);
    expect(nothing).toMatchObject({ lastObservedGood: null, firstObservedBad: null, candidates: [] });
    expect(nothing.nextExperiment.kind).toBe('find-bad');
  });

  it.each([
    ['a skipped test', { outcome: 'skipped' }, 'no-result'],
    ['an expected failure', { outcome: 'expected-failure' }, 'no-result'],
    ['absence from a failed log', { outcome: null }, 'no-result'],
    ['a missing run', { run: null }, 'no-run-identity'],
    ['a missing attempt', { attempt: undefined }, 'no-run-identity'],
    ['an incomplete attempt', { attemptComplete: false }, 'attempt-incomplete'],
    ['unstated completeness', { attemptComplete: undefined }, 'attempt-incomplete'],
    ['partial coverage', { coverageComplete: false }, 'coverage-incomplete'],
    ['missing coverage', { coverageComplete: undefined }, 'coverage-incomplete'],
    ['a missing workflow', { workflow: null }, 'missing-workflow'],
    ['another workflow', { workflow: 'Nightly' }, 'other-workflow'],
    ['a missing environment', { environment: ' ' }, 'missing-environment'],
    ['another environment', { environment: 'e2e (windows)' }, 'other-environment'],
    ['an unnamed test', { testKey: null }, 'missing-testKey'],
    ['another test', { testKey: 'other › test' }, 'other-testKey'],
    ['an unstated execution kind', { kind: undefined }, 'unknown-execution-kind'],
    ['a pass that carries a failure', { signature }, 'pass-with-signature'],
    ['a controlled run of another failure', { kind: 'controlled', signature: signatureOf('E') }, 'other-signature'],
    ['a controlled run of no stated failure', { kind: 'controlled' }, 'no-signature'],
  ])('does not call %s good', (_label, over, reason) => {
    const result = derive([A, B, C], [passed(A), passed(B, over), failed(C)]);
    expect(result.lastObservedGood).toBe(A);
    expect(shas(result)).toEqual([B, C]);
    expect(reasonsAt(result, B)).toEqual([reason]);
  });

  it.each([
    ['a changed signature', { signature: signatureOf('TypeError: other') }, 'other-signature'],
    ['no signature', { signature: null }, 'no-signature'],
    ['a signature of another version', { signature: signature.replace(/^\[\d+/, '[1') }, 'no-signature'],
    ['an incomplete attempt', { attemptComplete: false }, 'attempt-incomplete'],
    ['another environment', { environment: 'e2e (windows)' }, 'other-environment'],
  ])('calls a failure with %s neither good nor bad', (_label, over, reason) => {
    const result = derive([A, B, C], [passed(A), failed(B, over), failed(C)]);
    expect([result.lastObservedGood, result.firstObservedBad, shas(result)]).toEqual([A, C, [B, C]]);
    expect(reasonsAt(result, B)).toEqual([reason]);
  });

  it('accepts a controlled run of the same failure on either side', () => {
    const result = derive([A, B], [controlled(A), controlled(B, { outcome: 'failed' })]);
    expect([result.lastObservedGood, result.firstObservedBad]).toEqual([A, B]);
  });

  it('accepts only a controlled run as good for a failure that no test owns', () => {
    const jobTarget = { ...target, testKey: null };
    const at = (observation) =>
      derive([A, B], [observation, failed(B, { testKey: null })], { target: jobTarget }).lastObservedGood;
    expect(at(passed(A, { testKey: null }))).toBeNull();
    expect(at(controlled(A, { testKey: null }))).toBe(A);
  });

  it.each([
    ['attempts', [passed(B, { run: 7 }), failed(B, { run: 7, attempt: 2 })]],
    ['duplicates of one attempt', [passed(B, { run: 7 }), failed(B, { run: 7 })]],
    ['a pass and a different failure', [passed(B), failed(B, { signature: signatureOf('other') })]],
    ['a pass and a failure without a cause', [passed(B), failed(B, { signature: null })]],
    ['a pass and a failure in an incomplete attempt', [passed(B), failed(B, { attemptComplete: false })]],
    ['a pass and a failure of unknown environment', [passed(B), failed(B, { environment: null })]],
    ['a pass and the same failure without a test name', [passed(B), failed(B, { testKey: null })]],
    ['a passed and skipped record of one attempt', [passed(B, { run: 7 }), passed(B, { run: 7, outcome: 'skipped' })]],
    ['completeness of one attempt', [passed(B, { run: 7 }), passed(B, { run: '7', attemptComplete: false })]],
    ['coverage of one attempt', [passed(B, { run: 7 }), passed(B, { run: 7, coverageComplete: false })]],
    [
      'completeness of one attempt in another test',
      [passed(B, { run: 7 }), passed(B, { run: 7, testKey: 'other › test', attemptComplete: false })],
    ],
    ['a failed and skipped record of one attempt', [failed(B, { run: 7 }), failed(B, { run: 7, outcome: 'skipped' })]],
    ['a test that passed on a retry', [passed(B, { outcome: 'flaky' })]],
  ])('is inconclusive for conflicting %s', (_label, observations) => {
    const result = derive([A, B, C], [passed(A), ...observations, failed(C)]);
    expect([result.lastObservedGood, result.firstObservedBad, shas(result)]).toEqual([A, C, [B, C]]);
    expect(reasonsAt(result, B)).toContain('conflicting-observations');
    expect(result.contradictions).toMatchObject([
      { kind: 'conflicting-observations', sha: B, resolvedAs: null, observations: observations.map(() => ({})) },
    ]);
    expect(result.nextExperiment).toMatchObject({ kind: 'repeat-conflicting', shas: [B] });
  });

  it('accepts several failures of one test in one attempt', () => {
    const both = [failed(B, { run: 7 }), failed(B, { run: 7, signature: signatureOf('other') })];
    const result = derive([A, B], [passed(A), ...both]);
    expect([result.lastObservedGood, result.firstObservedBad, result.contradictions]).toEqual([A, B, []]);
  });

  it('does not let another environment or test contradict a pass', () => {
    const others = [failed(A, { environment: 'e2e (windows)' }), failed(A, { testKey: 'other › test' })];
    const result = derive([A, B], [passed(A), ...others, failed(B)]);
    expect([result.lastObservedGood, result.contradictions]).toEqual([A, []]);
  });

  it('resolves a conflict only by an explicit policy and enough unanimous controlled runs', () => {
    const conflict = [passed(A), passed(B), failed(B), failed(C)];
    const at = (runs, controlledRunsNeeded) => {
      const result = derive([A, B, C], [...conflict, ...runs], { controlledRunsNeeded });
      return [result.lastObservedGood, result.firstObservedBad, result.contradictions[0].resolvedAs];
    };
    const once = controlled(B, { run: 'local-1' });
    const twice = controlled(B, { run: 'local-2' });
    const bad = (run) => controlled(B, { run, outcome: 'failed' });
    expect(at([once, twice], undefined)).toEqual([A, C, null]);
    expect(at([once, once], 2)).toEqual([A, C, null]);
    expect(at([controlled(B, { run: 7 }), controlled(B, { run: '7' })], 2)).toEqual([A, C, null]);
    expect(at([once, twice, controlled(B, { outcome: 'failed', testKey: null })], 2)).toEqual([A, C, null]);
    expect(at([once, twice, passed(B, { run: 'local-1', outcome: 'skipped' })], 2)).toEqual([A, C, null]);
    expect(at([once, twice], 2)).toEqual([B, C, 'good']);
    expect(at([bad('x'), bad('y')], 2)).toEqual([A, B, 'bad']);
    expect(at([once, twice, bad('x')], 2)).toEqual([A, C, null]);
    expect(at([once, twice, controlled(B, { outcome: 'flaky' })], 2)).toEqual([A, C, null]);
    expect(() => at([], 0)).toThrow('controlledRunsNeeded');
  });

  it('never excludes a candidate by its file inventory', () => {
    const many = Array.from({ length: MAX_FILES + 1 }, (_, index) => `src/${index}.ts`);
    const inventories = [
      { sha: B, files: many, complete: true },
      { sha: C, files: [], complete: true },
      { sha: D, files: ['b.ts', 'a.ts'], complete: false },
    ];
    const result = derive([A, B, C, D], [passed(A), failed(D)], { inventories });
    expect(shas(result)).toEqual([B, C, D]);
    expect(result.candidates[0]).toMatchObject({ filesComplete: false });
    expect(result.candidates[0].files).toHaveLength(MAX_FILES);
    expect(result.candidates[1]).toMatchObject({ files: [], filesComplete: true });
    expect(result.candidates[2]).toMatchObject({ files: ['a.ts', 'b.ts'], filesComplete: false });
  });

  it('refuses two file inventories for one commit', () => {
    const inventories = [
      { sha: B, files: ['a.ts'], complete: true },
      { sha: B, files: [], complete: false },
    ];
    expect(() => derive([A, B], [passed(A), failed(B)], { inventories })).toThrow('more than one file inventory');
  });

  it('does not depend on observation order and does not change its input', () => {
    const observations = [passed(A), passed(B), failed(B), passed(B, { outcome: 'skipped' }), failed(D)];
    const before = structuredClone(observations);
    const expected = JSON.stringify(derive([A, B, C, D], observations));
    expect(JSON.stringify(derive([A, B, C, D], [...observations].reverse()))).toBe(expected);
    expect(JSON.stringify(derive([A, B, C, D], [...observations, ...observations]))).toBe(expected);
    expect(observations).toEqual(before);
  });

  it('refuses input that it cannot place or bound', () => {
    expect(() => derive([], [])).toThrow('chain');
    expect(() => derive([A, A], [])).toThrow('twice');
    expect(() => derive([A.slice(0, 9)], [])).toThrow('full');
    expect(() => derive([A], [passed(B)])).toThrow('not on the first-parent chain');
    expect(() => derive([A], [], { target: { ...target, signature: null } })).toThrow('signature');
    expect(() => derive([A], [], { target: { ...target, environment: '' } })).toThrow('environment');
    expect(() => derive([A], [], { target: { ...target, testKey: undefined } })).toThrow('testKey');
    const long = Array.from({ length: MAX_CHAIN + 1 }, (_, index) => index.toString(16).padStart(40, '0'));
    expect(() => derive(long, [])).toThrow('at most');
    expect(() => derive([A], Array(MAX_OBSERVATIONS + 1).fill(passed(A)))).toThrow('at most');
  });
});

describe('ancestry', () => {
  const directories = [];
  afterEach(() => {
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** base - left - merge - tip, with `side` as the second parent of `merge`. */
  function mergeDag() {
    const dir = mkdtempSync(join(tmpdir(), 'regression-boundary-'));
    directories.push(dir);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
      GIT_CONFIG_NOSYSTEM: '1',
      // A path with no file, not the null device: Git on Windows cannot open `\\.\nul`.
      GIT_CONFIG_GLOBAL: join(dir, 'no-gitconfig'),
      GIT_CEILING_DIRECTORIES: tmpdir(),
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    };
    const git = (...args) =>
      execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    const tree = git('write-tree');
    const commit = (name, ...parents) =>
      git('commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', name);
    const base = commit('base');
    const left = commit('left', base);
    const side = commit('side', base);
    const merge = commit('merge', left, side);
    const tip = commit('tip', merge);
    return { git, base, left, side, merge, tip };
  }

  it('follows first parents only and rejects a good ancestor on a side branch', () => {
    const { git, base, left, side, merge, tip } = mergeDag();
    const listing = git('rev-list', '--first-parent', '--parents', tip);
    const chain = parseFirstParentChain(listing);
    expect(chain).toEqual([base, left, merge, tip]);
    expect(git('merge-base', side, tip)).toBe(side);

    const result = derive(chain, [passed(base), failed(tip)]);
    expect(shas(result)).toEqual([left, merge, tip]);
    expect(() => derive(chain, [passed(side), failed(tip)])).toThrow('not on the first-parent chain');
  });

  it('refuses a listing that is not a newest-first first-parent chain', () => {
    const { git, tip } = mergeDag();
    expect(() => parseFirstParentChain(git('rev-list', '--parents', '--topo-order', tip))).toThrow('first parent');
    expect(() => parseFirstParentChain(git('rev-list', '--first-parent', '--parents', '--reverse', tip))).toThrow(
      'first parent'
    );
    expect(() => parseFirstParentChain(git('rev-list', '--first-parent', tip))).toThrow('first parent');
    expect(() => parseFirstParentChain('')).toThrow('chain');
  });

  it('is a pure module: it imports only the signature contract', () => {
    const source = readFileSync(join(import.meta.dirname, '../lib/ci-regression-boundary.mjs'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '');
    expect([...code.matchAll(/\bfrom '([^']+)'/g)].map((match) => match[1])).toEqual(['./ci-failure-comparison.mjs']);
    expect(code).not.toMatch(/\bimport\s*\(|\bimport '|\brequire\b|\bprocess\b|\bfetch\b/);
  });
});
