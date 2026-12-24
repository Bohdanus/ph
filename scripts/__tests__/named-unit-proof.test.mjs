import { describe, expect, it } from 'vitest';
import { stringify } from 'flatted';
import { readNamedUnitProof } from '../lib/named-unit-proof.mjs';

const provenance = { runId: '51037050163', attempt: 1, sha: 'a'.repeat(40), shard: '3/4', artifactId: '17537543662' };
const leaf = (name, overrides = {}) => ({
  type: 'test',
  name,
  mode: 'run',
  result: { state: 'pass', retryCount: 0 },
  ...overrides,
});
const suite = (name, tasks) => ({ type: 'suite', name, mode: 'run', containsOnly: false, tasks });
const module = (tasks) => ({
  type: 'suite',
  mode: 'run',
  containsOnly: false,
  name: 'src/example.test.ts',
  filepath: '/checkout/src/example.test.ts',
  tasks,
});
const blob = (files, errors = []) => stringify(['5.0.5', files, errors, null, 123, {}]);
const request = (files, overrides = {}) => ({
  blob: blob(files),
  expected: provenance,
  observed: provenance,
  root: '/checkout',
  file: 'src/example.test.ts',
  suite: ['outer'],
  test: 'contract',
  ...overrides,
});
const file = (tasks) => module([suite('outer', tasks)]);

describe('named Vitest proof', () => {
  it('distinguishes ordinary passes from expected failures with the same pass state', () => {
    const files = [
      file([leaf('contract'), leaf('known', { fails: true }), leaf('bad', { result: { state: 'fail' } })]),
    ];
    expect(readNamedUnitProof(request(files)).status).toBe('ordinary-pass');
    expect(readNamedUnitProof(request(files, { test: 'known' })).status).toBe('expected-failure');
    expect(readNamedUnitProof(request(files, { test: 'bad' })).status).toBe('failure');
  });

  it('never promotes skipped, unexecuted, repeated, or retried tests', () => {
    for (const [task, status] of [
      [leaf('contract', { mode: 'skip', result: undefined }), 'not-executed'],
      [leaf('contract', { mode: 'todo' }), 'not-executed'],
      [leaf('contract', { result: { state: 'run' } }), 'not-executed'],
      [leaf('contract', { result: { state: 'pass', retryCount: 1 } }), 'retried-or-repeated'],
      [leaf('contract', { result: { state: 'pass', repeatCount: 1 } }), 'retried-or-repeated'],
    ])
      expect(readNamedUnitProof(request([file([task])])).status).toBe(status);
  });

  it('matches exact file, suite and test identity, rejecting ambiguous duplicates', () => {
    const files = [file([leaf('contract')]), { ...file([leaf('contract')]), filepath: '/checkout/other.test.ts' }];
    expect(readNamedUnitProof(request(files)).status).toBe('ordinary-pass');
    expect(readNamedUnitProof(request(files, { suite: [] })).status).toBe('missing');
    expect(readNamedUnitProof(request(files, { test: 'con' })).status).toBe('missing');
    expect(readNamedUnitProof(request([file([leaf('contract'), leaf('contract')])])).status).toBe('ambiguous');
    expect(readNamedUnitProof(request([file([leaf('contract')]), file([leaf('contract')])])).status).toBe('ambiguous');
  });

  it('rejects malformed attempt counts and a passing leaf in a skipped suite', () => {
    const skipped = { ...suite('outer', [leaf('contract')]), mode: 'skip' };
    expect(readNamedUnitProof(request([module([skipped])])).status).toBe('not-executed');
    expect(
      readNamedUnitProof(request([file([leaf('contract', { result: { state: 'pass', retryCount: -1 } })])]))
    ).toMatchObject({ status: 'invalid', reason: 'attempt-count' });
  });

  it('requires exact independently supplied run, attempt, SHA, shard and artifact identity', () => {
    for (const change of [
      { runId: '2' },
      { attempt: 2 },
      { sha: 'b'.repeat(40) },
      { shard: '2/4' },
      { artifactId: 'other' },
    ]) {
      const result = readNamedUnitProof(
        request([file([leaf('contract')])], { observed: { ...provenance, ...change } })
      );
      expect(result).toMatchObject({ status: 'invalid', reason: 'provenance' });
    }
  });

  it('rejects malformed, truncated, cyclic and oversized data without traversing arbitrary graphs', () => {
    const cyclic = suite('outer', []);
    cyclic.tasks.push(cyclic);
    for (const bad of ['[', '["0"]', '[[{"nested":{}}]]', 'x'.repeat(32 * 1024 * 1024 + 1), blob([module([cyclic])])]) {
      expect(readNamedUnitProof(request([], { blob: bad })).status).toBe('invalid');
    }
    expect(readNamedUnitProof(request([], { blob: blob([file([leaf('contract')])], ['unhandled']) }))).toMatchObject({
      status: 'invalid',
      reason: 'unhandled-errors',
    });
  });

  it('rejects path traversal and focused runs and supports Windows roots', () => {
    expect(readNamedUnitProof(request([], { file: '../example.test.ts' })).status).toBe('invalid');
    expect(readNamedUnitProof(request([{ ...file([leaf('contract')]), containsOnly: true }])).status).toBe('invalid');
    const windows = { ...file([leaf('contract')]), filepath: 'C:\\repo\\src\\example.test.ts' };
    expect(readNamedUnitProof(request([windows], { root: 'C:\\repo' })).status).toBe('ordinary-pass');
  });

  it('refuses contradictory module and ancestor execution flags', () => {
    const valid = file([leaf('contract')]);
    for (const mode of [undefined, 'bogus']) {
      expect(readNamedUnitProof(request([{ ...valid, mode }]))).toMatchObject({ status: 'invalid' });
    }
    for (const mode of ['skip', 'todo']) {
      expect(readNamedUnitProof(request([{ ...valid, mode }])).status).toBe('not-executed');
    }
    expect(readNamedUnitProof(request([{ ...valid, mode: 'only' }]))).toMatchObject({ reason: 'focused-run' });
    const nested = { ...suite('outer', [leaf('contract')]), containsOnly: true };
    expect(readNamedUnitProof(request([module([nested])]))).toMatchObject({ reason: 'focused-run' });
    expect(readNamedUnitProof(request([{ ...valid, containsOnly: 'false' }])).status).toBe('invalid');
    expect(
      readNamedUnitProof(request([valid, { ...valid, filepath: '/checkout/other.ts', containsOnly: true }]))
    ).toMatchObject({
      reason: 'focused-run',
    });
  });

  describe('hook failures and shapes taken from a real Vitest 5.0.5 report', () => {
    // Real shapes: a failing afterAll leaves its children `pass` but gives the suite `result.errors`; a failing
    // sibling makes every ancestor `state: fail` with NO errors of its own; a failing beforeAll skips the children.
    const withResult = (task, result) => ({ ...task, result });
    const proof = (files, overrides) => readNamedUnitProof(request(files, overrides));

    it('refuses a pass whose suite failed in a hook, but not one whose suite only failed because of a sibling', () => {
      const afterFailed = withResult(suite('outer', [leaf('contract')]), {
        state: 'fail',
        errors: [{ message: 'boom' }],
      });
      expect(proof([module([afterFailed])])).toEqual({
        version: 1,
        status: 'failure',
        reason: 'ancestor-hook-failure',
      });
      const siblingFailed = withResult(
        suite('outer', [leaf('contract'), leaf('other', { result: { state: 'fail', errors: [{}] } })]),
        { state: 'fail' }
      );
      expect(proof([withResult(module([siblingFailed]), { state: 'fail' })]).status).toBe('ordinary-pass');
    });

    it('applies a hook failure at any depth, on the module itself, and to expected failures', () => {
      const deep = suite('outer', [withResult(suite('inner', [leaf('contract')]), { state: 'pass' })]);
      const failedOuter = withResult(deep, { state: 'fail', errors: [{}] });
      expect(proof([module([failedOuter])], { suite: ['outer', 'inner'] }).reason).toBe('ancestor-hook-failure');
      expect(proof([withResult(file([leaf('contract')]), { state: 'fail', errors: [{}] })]).status).toBe('failure');
      const known = withResult(suite('outer', [leaf('contract', { fails: true })]), { state: 'fail', errors: [{}] });
      expect(proof([module([known])]).status).toBe('failure');
    });

    it('keeps a skipped child of a failed beforeAll as not executed', () => {
      const beforeFailed = withResult(suite('outer', [leaf('contract', { mode: 'skip', result: { state: 'skip' } })]), {
        state: 'fail',
        errors: [{}],
      });
      expect(proof([module([beforeFailed])]).status).toBe('not-executed');
    });

    it('refuses malformed result and errors shapes, and a passing leaf that carries errors', () => {
      for (const files of [
        [module([withResult(suite('outer', [leaf('contract')]), { state: 'fail', errors: 'x' })])],
        [module([withResult(suite('outer', [leaf('contract')]), 'garbage')])],
        [withResult(file([leaf('contract')]), { errors: {} })],
      ]) {
        expect(proof(files)).toMatchObject({ status: 'invalid', reason: 'task-tree' });
      }
      expect(proof([file([leaf('contract', { result: { state: 'pass', errors: [{}] } })])])).toMatchObject({
        status: 'invalid',
        reason: 'leaf-errors',
      });
      expect(proof([file([leaf('contract', { result: { state: 'pass', errors: 'x' } })])])).toMatchObject({
        reason: 'leaf-errors',
      });
      expect(proof([file([leaf('contract', { result: { state: 'pass', errors: [] } })])]).status).toBe('ordinary-pass');
    });
  });

  describe('path identity and leaf shape', () => {
    const proof = (files, overrides) => readNamedUnitProof(request(files, overrides));

    it('does not read a backslash in a POSIX path as a separator', () => {
      const backslashed = { ...file([leaf('contract')]), filepath: '/checkout/src\\example.test.ts' };
      expect(proof([backslashed]).status).toBe('missing');
      expect(proof([backslashed, file([leaf('contract')])]).status).toBe('ordinary-pass');
      expect(proof([], { root: '/check\\out' })).toMatchObject({ status: 'invalid', reason: 'identity' });
    });

    it('still reads a Windows drive path with backslashes, and rejects a bare relative module path', () => {
      const windows = { ...file([leaf('contract')]), filepath: 'C:\\repo\\src\\example.test.ts' };
      expect(proof([windows], { root: 'C:\\repo' }).status).toBe('ordinary-pass');
      expect(proof([{ ...file([leaf('contract')]), filepath: 'src/example.test.ts' }]).status).toBe('missing');
    });

    it('refuses a malformed leaf anywhere in the report', () => {
      const other = (task) => ({ ...module([suite('outer', [task])]), filepath: '/checkout/src/other.test.ts' });
      for (const bad of [
        { type: 'test', name: 'x', mode: 'bogus', result: { state: 'pass' } },
        { type: 'test', name: 7, mode: 'run', result: { state: 'pass' } },
        { type: 'test', name: 'x', mode: 'run', result: 'garbage' },
        { type: 'test', name: 'x', result: { state: 'pass' } },
      ]) {
        expect(proof([file([leaf('contract')]), other(bad)])).toMatchObject({ status: 'invalid', reason: 'task-tree' });
      }
    });
  });

  describe('other modules in the same report', () => {
    const other = (tasks, extra = {}) => ({ ...module(tasks), filepath: '/checkout/src/other.test.ts', ...extra });
    const target = () => file([leaf('contract')]);
    const proof = (files) => readNamedUnitProof(request(files));

    it('refuses a focused task nested anywhere in another module, by either focus flag', () => {
      const onlySuite = { ...suite('outer', [leaf('x')]), mode: 'only' };
      const onlyLeaf = { ...suite('outer', [leaf('x', { mode: 'only' })]) };
      const containsOnly = { ...suite('outer', [leaf('x')]), containsOnly: true };
      const deep = suite('a', [suite('b', [suite('c', [{ ...suite('d', [leaf('x')]), mode: 'only' }])])]);
      for (const nested of [onlySuite, onlyLeaf, containsOnly, deep]) {
        for (const files of [
          [target(), other([nested])],
          [other([nested]), target()],
        ]) {
          expect(proof(files)).toMatchObject({ status: 'invalid', reason: 'focused-run' });
        }
      }
    });

    it('refuses a malformed or cyclic task tree in another module instead of ignoring it', () => {
      const cyclic = suite('outer', []);
      cyclic.tasks.push(cyclic);
      const badMode = { ...suite('outer', [leaf('x')]), mode: 'bogus' };
      const badChild = suite('outer', [{ type: 'unknown', name: 'x' }]);
      const badFlag = { ...suite('outer', [leaf('x')]), containsOnly: 'false' };
      for (const nested of [cyclic, badMode, badChild, badFlag]) {
        expect(proof([target(), other([nested])])).toMatchObject({ status: 'invalid', reason: 'task-tree' });
      }
    });

    it('does not let another module supply, hide or duplicate the named test', () => {
      const same = other([suite('outer', [leaf('contract')])]);
      expect(proof([target(), same]).status).toBe('ordinary-pass');
      expect(proof([same]).status).toBe('missing');
      expect(proof([target(), other([suite('outer', [leaf('contract', { result: { state: 'fail' } })])])]).status).toBe(
        'ordinary-pass'
      );
    });

    it('counts other modules against the same task bound', () => {
      const many = other([
        suite(
          'outer',
          Array.from({ length: 100_001 }, (_, i) => leaf('t' + i))
        ),
      ]);
      expect(proof([target(), many])).toMatchObject({ status: 'invalid', reason: 'task-tree' });
    });
  });

  it('accepts a bounded flat table above the old node limit', () => {
    const table = JSON.parse(blob([file([leaf('contract')])]));
    // Representative node and field counts from real CI shards, without committing CI artifacts.
    while (table.length < 625_000) table.push('padding');
    table.push(Array(1_550_000).fill('0'));
    expect(readNamedUnitProof(request([], { blob: JSON.stringify(table) })).status).toBe('ordinary-pass');
    table.push(...Array(125_001).fill('padding'));
    expect(readNamedUnitProof(request([], { blob: JSON.stringify(table) }))).toMatchObject({ status: 'invalid' });
  });
});
