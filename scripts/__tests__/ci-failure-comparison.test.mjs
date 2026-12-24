import { describe, expect, it } from 'vitest';
import { compareMechanisms, mechanismSignature, normalizeMessage } from '../lib/ci-failure-comparison.mjs';

const record = (over = {}) => ({
  environment: 'e2e (linux)',
  testKey: '[Google Chrome] e2e/a.spec.ts › fails',
  errorClass: 'TypeError',
  message: 'TypeError: x is undefined',
  frame: { file: 'e2e/a.spec.ts', fn: null, source: 'x.y();' },
  attribution: 'test',
  truncated: false,
  ...over,
});
const status = (head, base) => compareMechanisms([head].flat(), [base].flat()).map((group) => group.status);

describe('compareMechanisms', () => {
  it('calls only an equal complete signature common', () => {
    expect(status(record(), record())).toEqual(['common']);
    expect(status(record({ errorClass: 'Error', message: 'Error: HTTP 403' }), record())).toEqual(['changed']);
    expect(status(record({ frame: { ...record().frame, source: 'x.z();' } }), record())).toEqual(['changed']);
    expect(status(record({ message: 'TypeError: x is undefined\n\nReceived: 2' }), record())).toEqual(['changed']);
  });

  it('calls a cause the base does not have new', () => {
    expect(status(record(), [])).toEqual(['new']);
  });

  it.each([
    ['no message', { message: null }],
    ['no error class', { errorClass: null }],
    ['truncated text', { truncated: true }],
    ['redacted text', { message: 'TypeError: token=[REDACTED]' }],
    ['no owner', { attribution: 'unknown' }],
    ['no stack frame', { frame: null }],
    ['no source line', { frame: { file: 'e2e/a.spec.ts', fn: 'go', source: null } }],
  ])('calls evidence with %s unknown, even when both sides are equal', (_label, over) => {
    expect(status(record(over), record(over))).toEqual(['unknown']);
    expect(status(record(over), record())).toEqual(['unknown']);
    expect(status(record(), record(over))).toEqual(['unknown']);
  });

  it.each([
    ['platform', { environment: 'e2e (windows)' }],
    ['browser', { testKey: '[Firefox] e2e/a.spec.ts › fails' }],
  ])('does not compare the same test across another %s', (_label, over) => {
    expect(status(record(), record(over))).toEqual(['incomparable']);
  });

  it('compares occurrences one to one', () => {
    const other = record({ message: 'TypeError: other' });
    expect(status([record(), record()], [record(), record()])).toEqual(['common']);
    expect(status([record(), other], [record(), record()])).toEqual(['changed']);
    expect(status([record(), record()], [record(), other])).toEqual(['changed']);
    expect(status([record(), record()], record())).toEqual(['changed']);
    expect(status(record(), [record(), record()])).toEqual(['common']);
  });

  it('compares the exit code, the surrounding code and the call path', () => {
    const framed = (over) => record({ frame: { ...record().frame, callers: ['a.ts line 1'], ...over } });
    expect(status(record({ exitCode: 139 }), record({ exitCode: 1 }))).toEqual(['changed']);
    expect(status(framed({ callers: ['a.ts line 9'] }), framed({}))).toEqual(['changed']);
    expect(status(framed({ context: 'other' }), framed({}))).toEqual(['changed']);
    expect(status(framed({}), framed({}))).toEqual(['common']);
  });

  it('compares errors that no test owns by job', () => {
    const compiler = { testKey: null, attribution: 'compiler', errorClass: 'TS2322', message: 'bad type' };
    const at = (file) => record({ ...compiler, frame: { file, fn: null, source: null } });
    expect(status(at('src/a.ts'), at('src/a.ts'))).toEqual(['common']);
    expect(status(at('src/a.ts'), at('src/b.ts'))).toEqual(['changed']);
    expect(status({ ...at('src/a.ts'), environment: 'other' }, at('src/a.ts'))).toEqual(['new']);
  });

  it('does not list what only the base has', () => {
    expect(status([], record())).toEqual([]);
  });
});

describe('normalizeMessage', () => {
  it('keeps numbers, status codes and long text', () => {
    const text = `Error: HTTP 403 after 1500 ms, size 4096 ${'z'.repeat(300)} 7`;
    expect(normalizeMessage(text)).toBe(text);
  });

  it('gives runs of the same failure the same text', () => {
    const windows = (random, pid, uuid, line) =>
      `EPERM, unlink 'C:\\\\Users\\\\RUNNER~1\\\\Temp\\\\lock-test-${random}\\\\owner-${pid}-${uuid}.json' at D:\\a\\ph\\ph\\src\\a.mjs:${line}:5`;
    expect(normalizeMessage(windows('Gx0d4o', 3596, 'fbfd6da6-d185-4735-9843-4e6cfda2ea9c', 76))).toBe(
      normalizeMessage(windows('XbYCbH', 6100, 'a0ee85be-fb74-40d1-ad67-9bd5cabcd46c', 80))
    );
    const linux = (count, line) =>
      `at /home/runner/work/ph/ph/src/a.ts:${line}:1\nCall log:\n  - ${count} × waiting for element`;
    expect(normalizeMessage(linux(14, 3))).toBe('at src/a.ts\nCall log:\n  - <count> × waiting for element');
    expect(normalizeMessage(linux(9, 30))).toBe(normalizeMessage(linux(14, 3)));
  });

  it.each([
    ['a size in a diff', '- 800 × 600', '- 1024 × 600'],
    ['a counted value outside a call log', '- 3 × waiting', '- 4 × waiting'],
    ['a named temporary directory', "ENOENT '/tmp/ph-export'", "ENOENT '/tmp/ph-import'"],
    ['a numbered temporary directory', "ENOENT '/tmp/ph-Test12'", "ENOENT '/tmp/ph-Test13'"],
    ['a number after a script name', 'http://x/a.js:403', 'http://x/a.js:500'],
    ['a port and path after a script name', 'http://x/a.js:403:1', 'http://x/a.js:500:1'],
  ])('keeps %s', (_label, left, right) => {
    expect(normalizeMessage(left)).not.toBe(normalizeMessage(right));
  });

  it('has a versioned signature', () => {
    expect(JSON.parse(mechanismSignature(record()))[0]).toBe(2);
  });
});
