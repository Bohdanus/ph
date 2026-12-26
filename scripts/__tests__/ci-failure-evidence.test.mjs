import { describe, expect, it } from 'vitest';
import { assertE2ESkipBaselineAcrossShards } from '../e2e-skip-baseline.mjs';
import { compareMechanisms } from '../lib/ci-failure-comparison.mjs';
import { extractFailureEvidence, MAX_MESSAGE_CHARS, MAX_RECORDS } from '../lib/ci-failure-evidence.mjs';

const STAMP = '2026-12-24T17:36:32.4443141Z ';
const stamped = (...lines) => lines.map((line) => STAMP + line).join('\n');
const read = (log, job = { jobId: 7 }) => extractFailureEvidence(log, job);
const KEY = '[Google Chrome] e2e/a.spec.ts › suite › fails';

/** One failure as Playwright's list reporter prints it. */
const playwright = (error, { n = 1, line = 12, title = 'suite › fails', file = 'e2e/a.spec.ts' } = {}) => [
  `  ${n}) [Google Chrome] › ${file}:${line}:3 › ${title} ────────`,
  '',
  ...error.split('\n').map((text) => `    ${text}`),
  '',
  `      ${line - 1} |   const count = 1;`,
  `    > ${line} |   expect(count).toBe(2);`,
  '         |                 ^',
  `        at /home/runner/work/ph/ph/e2e/a.spec.ts:${line}:17`,
  '',
];
/** One failure as Vitest prints it, up to its closing rule. */
const vitest = (heading, error, { line = 52, file = 'src/a.test.ts' } = {}) => [
  ` FAIL  ${heading}`,
  ...error.split('\n'),
  '',
  ` ❯ ${file}:${line}:17`,
  `     ${line - 1}|   const count = 1;`,
  `     ${line}|   expect(count).toBe(2);`,
  '       |                 ^',
  `     ${line + 1}| });`,
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
];

describe('extractFailureEvidence: Playwright', () => {
  it('binds an error to its numbered heading, with its source line and line range', () => {
    const error = 'Error: expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1';
    expect(read(stamped(...playwright(error)))).toEqual([
      {
        jobId: 7,
        testKey: KEY,
        stepId: null,
        errorClass: 'Error',
        message: error,
        frame: {
          file: 'e2e/a.spec.ts',
          fn: null,
          source: 'expect(count).toBe(2);',
          context: 'const count = 1;\nexpect(count).toBe(2);',
          position: 'test line 0',
          callers: [],
        },
        exitCode: null,
        evidenceLines: { start: 3, end: 11 },
        attribution: 'test',
        truncated: false,
      },
    ]);
  });

  it('gives the same record, lines aside, when the test moved in its file', () => {
    const at = (line) => read(stamped(...playwright('Error: boom', { line })))[0];
    expect(at(99)).toEqual(at(12));
  });

  it('keeps every retry as its own occurrence', () => {
    const [heading, ...body] = playwright('Error: first');
    const retry = ['    Retry #1 ───────', ...playwright('TypeError: second').slice(1)];
    const records = read(stamped(heading, ...body, ...retry, '  1 failed'));
    expect(records.map(({ testKey, errorClass }) => [testKey, errorClass])).toEqual([
      [KEY, 'Error'],
      [KEY, 'TypeError'],
    ]);
  });

  it('reads a timeout together with the action that timed out', () => {
    const [record, ...rest] = read(
      stamped(...playwright('Test timeout of 30000ms exceeded.\n\nError: locator.click: Test timeout exceeded.'))
    );
    expect(rest).toEqual([]);
    expect(record).toMatchObject({ errorClass: 'TestTimeout', message: expect.stringContaining('locator.click') });
  });

  it('keeps a second error of the same test, which follows the first stack', () => {
    const second = ['    Error: Tearing down failed', '        at /home/runner/work/ph/ph/e2e/a.spec.ts:40:2'];
    const records = read(stamped(...playwright('Error: boom'), ...second));
    expect(records.map(({ message }) => message)).toEqual(['Error: boom', 'Error: Tearing down failed']);
  });

  it('does not count the annotation that repeats a console failure, but keeps one that differs', () => {
    const [heading, ...body] = playwright('Error: boom');
    const annotation = [`${STAMP}##[error]${heading}`, ...body].join('\n');
    const consoleLog = stamped(...playwright('Error: boom'), '  1 failed');
    expect(read(`${annotation}\n${consoleLog}`)).toHaveLength(1);
    expect(read(`${annotation}\n${consoleLog.replace('Error: boom', 'Error: other')}`)).toHaveLength(2);
  });

  it('assigns an error under two headings in a row to neither', () => {
    const [first] = playwright('', { title: 'suite › first' });
    const records = read(stamped(first, ...playwright('Error: whose?', { n: 2 })));
    expect(records.filter(({ message }) => message)).toMatchObject([{ testKey: null, attribution: 'unknown' }]);
    expect(records.filter(({ testKey }) => testKey).map(({ message }) => message)).toEqual([null, null]);
  });

  it('gives nothing for a summary, which states no error', () => {
    const summary = ['  1 failed', '    [Google Chrome] › e2e/a.spec.ts:1:1 › suite › fails'];
    expect(read(stamped(...summary))).toEqual([]);
  });
});

describe('extractFailureEvidence: Vitest', () => {
  it('reads colour codes, CRLF, a byte-order mark and Windows paths', () => {
    const lines = vitest('scripts\\a.test.mjs > group > fails', 'AssertionError: expected 1 to be 2');
    const colour = (text) => text.replace(' FAIL ', '\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m');
    const caret = (text) => text.replace(' FAIL ', '^[[41m^[[1m FAIL ^[[22m^[[49m');
    const plain = read(stamped(...lines));
    expect(plain).toMatchObject([{ testKey: 'scripts/a.test.mjs › group › fails', errorClass: 'AssertionError' }]);
    expect(read(`\ufeff${stamped(...lines.map(colour)).replaceAll('\n', '\r\n')}`)).toEqual(plain);
    expect(read(stamped(...lines.map(caret)))).toEqual(plain);
  });

  it('gives one error to all the headings printed over it', () => {
    const records = read(stamped(' FAIL  a.test.ts > one', ...vitest('a.test.ts > two', 'Error: shared')));
    expect(records.map(({ testKey, message }) => [testKey, message])).toEqual([
      ['a.test.ts › one', 'Error: shared'],
      ['a.test.ts › two', 'Error: shared'],
    ]);
  });

  it('keeps messages apart that differ only after a long shared prefix', () => {
    const prefix = `Error: ${'x'.repeat(200)}`;
    const log = [...vitest('a.test.ts > one', `${prefix} 403`), ...vitest('a.test.ts > one', `${prefix} 500`)];
    expect(read(stamped(...log)).map(({ message }) => message)).toEqual([`${prefix} 403`, `${prefix} 500`]);
  });

  it('leaves a heading with no error unknown', () => {
    expect(read(stamped(' FAIL  a.test.ts > one', '⎯⎯⎯⎯⎯⎯[1/1]⎯'))).toMatchObject([
      { testKey: 'a.test.ts › one', errorClass: null, message: null, frame: null },
    ]);
  });

  it('does not give a test the error that another process printed into its block', () => {
    const lines = vitest('a.test.ts > one', 'AssertionError: mine');
    lines.splice(4, 0, 'Error: from elsewhere');
    expect(read(stamped(...lines))).toMatchObject([
      { testKey: 'a.test.ts › one', message: 'AssertionError: mine' },
      { testKey: null, attribution: 'unknown', message: expect.stringMatching(/^Error: from elsewhere/) },
    ]);
  });

  it('includes the cause of an error in its message', () => {
    const lines = vitest('a.test.ts > one', 'Error: outer');
    lines.splice(-1, 0, 'Caused by: Error: inner');
    expect(read(stamped(...lines))).toMatchObject([{ message: 'Error: outer\n\nCaused by: Error: inner' }]);
  });

  it('marks a message that Vitest itself shortened, unless its diff has the values', () => {
    const short = "AssertionError: expected 'a long va…' to be 'b'";
    const truncated = (error) => read(stamped(...vitest('a.test.ts > one', error)))[0].truncated;
    expect(truncated(short)).toBe(true);
    expect(truncated(`${short}\n\n- Expected\n+ Received\n\n- b\n+ a long value`)).toBe(false);
  });

  it('reads a suite that failed to load', () => {
    const log = vitest('src/a.test.ts [ src/a.test.ts ]', 'Error: Cannot find module "./gone"');
    expect(read(stamped(...log))).toMatchObject([
      { testKey: 'src/a.test.ts › (suite failed to load)', attribution: 'suite', errorClass: 'Error' },
    ]);
  });

  it('reads an unhandled error without naming a test', () => {
    const log = [
      '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
      '',
      'Vitest caught 1 unhandled error during the test run.',
      '',
      '⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯',
      ...vitest('', 'TypeError: late').slice(1, -1),
      'This error originated in "src/a.test.ts" test file.',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯',
    ];
    expect(read(stamped(...log))).toMatchObject([
      { testKey: null, attribution: 'unhandled', errorClass: 'TypeError', message: 'TypeError: late' },
    ]);
  });
});

describe('extractFailureEvidence: errors no test owns', () => {
  it('reads compiler errors with no test, and keeps two of the same code', () => {
    const log = stamped(
      "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/a.ts:9:7 - error TS2322: Type 'string' is not assignable to type 'number'."
    );
    const record = { testKey: null, attribution: 'compiler', errorClass: 'TS2322', frame: { file: 'src/a.ts' } };
    expect(read(log)).toMatchObject([record, record]);
  });

  it('keeps the indented rest of a compiler error and its position', () => {
    const [record] = read(
      stamped("src/a.ts(10,3): error TS2322: Type 'A' is not 'B'.", "  Property 'id' is missing.", 'Found 1 error.')
    );
    expect(record).toMatchObject({
      message: "Type 'A' is not 'B'.\n  Property 'id' is missing.",
      frame: { file: 'src/a.ts', position: '10:3' },
      evidenceLines: { start: 1, end: 2 },
    });
  });

  it('reports text after a failure that the reporter does not print', () => {
    const failure = vitest('a.test.ts > one', 'Error: boom');
    const epilogue = [' Test Files  1 failed (1)', '      Tests  1 failed (1)', '   Duration  1.2s'];
    expect(read(stamped(...failure, ...epilogue))).toHaveLength(1);
    for (const text of ['Killed', '✖ Coverage for lines (70%) below 80%', '  300 did not run'])
      expect(read(stamped(...failure, text, ...epilogue)).at(-1)).toMatchObject({
        attribution: 'unknown',
        message: text.trim(),
      });
  });

  it('leaves the cleanup after a finished step and a multi-line notice alone', () => {
    const log = [
      stamped(...playwright('Error: boom'), '  1 failed', '##[notice]  1 failed'),
      '    continued without a stamp',
      stamped('##[error]Process completed with exit code 1.', 'Post job cleanup.'),
    ].join('\n');
    expect(read(log)).toMatchObject([{ testKey: KEY, exitCode: 1 }]);
  });

  it('does not let a flaky test explain a failed step', () => {
    const log = stamped(...playwright('Error: x'), '  1 flaky', '##[error]Process completed with exit code 1.');
    expect(read(log, { jobId: 1, flaky: [KEY] })).toMatchObject([{ testKey: null, attribution: 'unknown' }]);
  });

  it('keeps an annotation that only another step repeats', () => {
    const failure = vitest('a.test.ts > one', 'Error: boom');
    const log = stamped('##[group]Run a', ...failure, '##[group]Run b', '##[error]Error: boom');
    expect(read(log)).toMatchObject([{ attribution: 'test' }, { attribution: 'unknown', message: 'Error: boom' }]);
  });

  it('leaves a stray error unknown', () => {
    expect(read(stamped('Error: raster failed'))).toMatchObject([{ testKey: null, attribution: 'unknown' }]);
  });

  it('reports a failed step that states no cause, even after a step that did', () => {
    const exit = '##[error]Process completed with exit code 1.';
    const known = [...vitest('a.test.ts > one', 'Error: boom'), exit];
    expect(read(stamped('##[group]Run npm test', ...known))).toHaveLength(1);
    const records = read(stamped('##[group]Run npm test', ...known, '##[group]Run npm audit', 'found 3', exit));
    expect(records).toMatchObject([
      { testKey: 'a.test.ts › one' },
      { testKey: null, attribution: 'unknown', message: null },
    ]);
  });

  it('knows the required-checks gate, and no other bare annotation', () => {
    const log = stamped('##[error]Unit tests ended with failure', '##[error]No files were found.');
    expect(read(log)).toMatchObject([
      { attribution: 'gate', message: 'Unit tests ended with failure' },
      { attribution: 'unknown', message: 'No files were found.' },
    ]);
  });
});

describe('extractFailureEvidence: identity, bounds and secrets', () => {
  it('keeps the same test of two jobs apart by job', () => {
    const log = stamped(...playwright('Error: boom'));
    expect(
      [read(log, { jobId: 1 }), read(log, { jobId: 2 })].flat().map(({ jobId, testKey }) => [jobId, testKey])
    ).toEqual([
      [1, KEY],
      [2, KEY],
    ]);
  });

  it('names a step only when exactly one was running, and never joins two steps', () => {
    const step = (number, from, to) => ({
      number,
      started_at: `2026-12-24T10:00:${from}Z`,
      completed_at: `2026-12-24T10:00:${to}Z`,
    });
    const steps = [step(1, '00', '10'), step(2, '10', '20')];
    const at = (second, text) => `2026-12-24T10:00:${second}.5Z ${text}`;
    const stepOf = (second) => read(at(second, 'Error: x'), { jobId: 1, steps })[0].stepId;
    expect([stepOf('05'), stepOf('10'), stepOf('15'), stepOf('30')]).toEqual([1, null, 2, null]);
    const crossing = [at('05', ' FAIL  a.test.ts > one'), at('15', 'Error: from the next step')].join('\n');
    expect(read(crossing, { jobId: 1, steps })).toMatchObject([
      { testKey: 'a.test.ts › one', message: null, stepId: 1 },
      { testKey: null, attribution: 'unknown', stepId: 2 },
    ]);
  });

  it('never returns a credential, also when colour codes split it', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const split = `${secret.slice(0, 12)}\u001b[31m${secret.slice(12)}`;
    for (const text of [secret, split]) {
      const log = stamped(...playwright(`Error: denied for ${text}`), `Error: stray ${text}`, `##[error]odd ${text}`);
      const serialized = JSON.stringify(read(log));
      expect(serialized).toContain('[REDACTED');
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain(secret.slice(12));
    }
  });

  it('bounds a message and marks it truncated', () => {
    const [record] = read(stamped(...vitest('a.test.ts > one', `Error: ${'y'.repeat(MAX_MESSAGE_CHARS)}`)));
    expect(record.message).toHaveLength(MAX_MESSAGE_CHARS);
    expect(record.truncated).toBe(true);
  });

  it('bounds the number of records and says that some are missing', () => {
    const records = read(Array.from({ length: MAX_RECORDS + 5 }, (_, i) => `Error: ${i}`).join('\n'));
    expect(records).toHaveLength(MAX_RECORDS + 1);
    expect(records.at(-1)).toMatchObject({ attribution: 'unknown', truncated: true });
  });

  it('returns the same value for the same input, and nothing for an empty log', () => {
    const log = stamped(...playwright('Error: boom'), ...vitest('a.test.ts > one', 'Error: x'));
    expect(read(log)).toEqual(read(log));
    expect(read('')).toEqual([]);
  });
});

describe('extractFailureEvidence: the E2E skip-baseline check', () => {
  const HINT =
    'If this followed a failed-jobs rerun, run the entire workflow to collect all E2E reports in one attempt.';
  const EXIT = '##[error]Process completed with exit code 1.';
  /** What the real check prints for a matrix with no reports, so a change of its wording fails here. */
  const checkOutput = (...titles) => {
    const skippedTests = titles.map((title, index) => ({
      file: 'a.spec.ts',
      projectId: 'Google Chrome',
      projectName: 'Google Chrome',
      specId: `ea95885e-${index}`,
      titlePath: ['suite', title],
    }));
    try {
      assertE2ESkipBaselineAcrossShards([], { schemaVersion: 2, skippedTests }, { requireInventory: true });
    } catch (error) {
      return [
        '##[group]Run check',
        '##[endgroup]',
        ...`E2E skip baseline failed: ${error.message}`.split('\n'),
        HINT,
        EXIT,
      ];
    }
    throw new Error('the check passed');
  };
  const compare = (head, base) => {
    const [left, right] = [head, base].map((lines) =>
      read(stamped(...lines)).map((record) => ({ ...record, environment: 'E2E skip baseline' }))
    );
    return compareMechanisms(left, right).map(({ status }) => status);
  };

  it('reads the complete set as one record that names no test', () => {
    const records = read(stamped(...checkOutput('one', 'two')));
    expect(records).toMatchObject([
      { testKey: null, attribution: 'check', errorClass: 'E2ESkipBaseline', truncated: false },
    ]);
    // 1 missing-reports line, 2 tests on 2 hosted platforms, and 2 missing inventories.
    expect(records[0].message).toMatch(/^E2E skip baseline: 7 finding\(s\), set [0-9a-f]{64}\n/);
  });

  it('is the same only for the same set, in any order', () => {
    const output = checkOutput('one', 'two');
    expect(compare(output, checkOutput('one', 'two'))).toEqual(['common']);
    expect(compare(output, checkOutput('one', 'three'))).toEqual(['changed']);
    expect(compare(checkOutput('one'), output)).toEqual(['changed']);
    const at = output.findIndex((line) => line.includes('not confirmed'));
    const swapped = output.with(at, output[at + 1]).with(at + 1, output[at]);
    expect(compare(swapped, output)).toEqual(['common']);
  });

  it('tells large sets apart by a finding that is not shown', () => {
    const titles = Array.from({ length: 300 }, (_, index) => `t${String(index).padStart(3, '0')}`);
    expect(compare(checkOutput(...titles), checkOutput(...titles.slice(0, -1), 'last'))).toEqual(['changed']);
  });

  it.each([
    ['cut off before its last line', (lines) => lines.filter((line) => line !== HINT)],
    ['cut off with the log', (lines) => lines.slice(0, -1)],
    ['cut inside a finding', (lines) => lines.map((line) => line.replace(/; ea95885e-1\)$/, ''))],
    ['followed by an unrecognized finding', (lines) => lines.toSpliced(-2, 0, '  macos shard 2 report is invalid: x')],
    ['without findings', (lines) => lines.filter((line) => !line.startsWith('  '))],
    ['carrying a credential', (lines) => lines.map((line) => line.replace('› two', `› ghp_${'a1B2'.repeat(9)}`))],
    ['replaced by another error', () => ['E2E skip baseline failed: Cannot read E2E skip baseline', EXIT]],
    ['missing', () => ['##[group]Run check', EXIT]],
  ])('is unknown when the output is %s', (_label, change) => {
    const lines = change(checkOutput('one', 'two'));
    expect(read(stamped(...lines))).toMatchObject([{ attribution: 'unknown', errorClass: null }]);
    expect(compare(lines, lines)).toEqual(['unknown']);
  });
});
