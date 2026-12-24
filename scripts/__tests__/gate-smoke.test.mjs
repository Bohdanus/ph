import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SMOKE_FILES, SMOKE_SELECTED, judgeSmoke, testNamePattern } from '../gate-smoke.mjs';

const REPO = join(import.meta.dirname, '../..');
const root = '/repo';

const GROUP = [
  { file: 'a.test.ts' },
  { file: 'b.test.ts', titles: ['keeps (the) pixels'] },
  { file: 'c.test.ts', describe: 'pure', posixOnly: true },
];

const test = (title, status = 'passed', ancestorTitles = []) => ({ title, status, ancestorTitles });
const file = (name, assertionResults, status = 'passed') => ({ name: `${root}/${name}`, status, assertionResults });
const good = () => ({
  testResults: [
    file('a.test.ts', [test('one')]),
    file('b.test.ts', [test('keeps (the) pixels'), test('filtered out', 'skipped')]),
    file('c.test.ts', [test('two', 'passed', ['pure']), test('filtered out', 'skipped', ['other'])]),
  ],
});
const judge = (report, platform = 'linux') => judgeSmoke(report, GROUP, { platform, root });
const withTests = (index, tests) => {
  const report = good();
  report.testResults[index].assertionResults = tests;
  return report;
};

describe('judgeSmoke', () => {
  it('accepts a report that proves the whole group, with either path separator', () => {
    expect(judge(good())).toEqual([]);
    const report = good();
    for (const result of report.testResults) result.name = result.name.replaceAll('/', '\\');
    expect(judge(report)).toEqual([]);
  });

  it.each([
    ['no results', {}, /no test results/],
    ['a missing file', { testResults: good().testResults.slice(1) }, /a\.test\.ts: not in the report/],
    ['a file with nothing passed', withTests(0, [test('one', 'skipped')]), /a\.test\.ts: nothing passed/],
    ['a skip in a whole file', withTests(0, [test('one'), test('two', 'skipped')]), /every test must run/],
    ['a todo in a whole file', withTests(0, [test('one'), test('two', 'todo')]), /every test must run/],
    ['a failed test', withTests(0, [test('one'), test('broken', 'failed')]), /failed: broken/],
    ['a failed file', { testResults: [file('a.test.ts', [test('one')], 'failed')] }, /the file failed/],
    ['a skipped listed title', withTests(1, [test('keeps (the) pixels', 'skipped'), test('x')]), /exactly once/],
    ['an absent title', withTests(1, [test('renamed')]), /exactly once \(absent\)/],
    ['a title twice', withTests(1, [test('keeps (the) pixels'), test('keeps (the) pixels')]), /exactly once/],
    ['an empty describe', withTests(2, [test('two')]), /every test under "pure"/],
    [
      'a skip under the describe',
      withTests(2, [test('two', 'passed', ['pure']), test('three', 'skipped', ['pure'])]),
      /every test under "pure"/,
    ],
  ])('refuses %s', (_name, report, problem) => {
    expect(judge(report).join('\n')).toMatch(problem);
  });

  it('accepts skips of a POSIX-only file on Windows alone, and still needs its tests to be there', () => {
    const skipped = withTests(2, [test('two', 'skipped', ['pure'])]);
    expect(judge(skipped, 'win32')).toEqual([]);
    expect(judge(skipped)).not.toEqual([]);
    expect(judge(withTests(2, []), 'win32').join('\n')).toMatch(/every test under "pure"/);
    expect(judge(withTests(0, [test('one', 'skipped')]), 'win32')).not.toEqual([]);
  });

  it('escapes the titles of the name pattern and has none for whole files', () => {
    expect(new RegExp(testNamePattern(GROUP)).test('suite keeps (the) pixels')).toBe(true);
    expect(testNamePattern(SMOKE_FILES)).toBeNull();
  });
});

describe('smoke manifest', () => {
  const read = (name) => readFileSync(join(REPO, name), 'utf8');

  it.each([...SMOKE_FILES, ...SMOKE_SELECTED].map((entry) => [entry.file, entry]))(
    'names what exists in %s',
    (name, { titles = [], describe: selected }) => {
      const source = read(name);
      // A plain `it(` only: `it.skip` or `it.fails` in place of a listed test breaks here.
      for (const title of titles) {
        const declared = source.match(new RegExp(`\\bit\\(\\s*'${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`, 'g'));
        expect(declared, title).toHaveLength(1);
      }
      if (selected !== undefined) expect(source).toContain(`describe('${selected}'`);
    }
  );
});
