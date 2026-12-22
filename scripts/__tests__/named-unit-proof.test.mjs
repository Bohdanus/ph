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
