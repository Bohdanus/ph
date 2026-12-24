/**
 * Structured failure evidence from one CI job log (PEWORK-1215).
 *
 * `extractFailureEvidence` binds each reported error to the test, suite, compiler diagnostic or job
 * gate that the log explicitly names. It never guesses: an error that no heading owns, a heading with
 * no error, and a failed step with no readable cause all come back as records with null fields. It
 * states what the log says, not why it happened, and gives no verdict.
 */
import { createHash } from 'node:crypto';
import { redactEvidence } from './evidence-redaction.mjs';

export const MAX_MESSAGE_CHARS = 4000;
export const MAX_RECORDS = 400;
const MAX_LABEL_CHARS = 2000;
const MAX_CALLERS = 50;
/** Longer lines are cut before matching; a message that long is over its own limit anyway. */
const MAX_LINE_CHARS = 10_000;
export const SUITE_LOAD_TITLE = '(suite failed to load)';
// Colour codes arrive as the escape byte, and from Windows runners as the two characters `^[`.
const ANSI = /(?:\u001b|\^\[)\[[0-9;]*m/g;
export const TIMESTAMP = /^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/;

/** @param {string} text */
export const stripAnsi = (text) => text.replace(ANSI, '');

/**
 * A failure's identity: project, forward-slashed file without `:line:col`, and the title
 * without a `(123ms)` suffix. Never truncated; only the display is.
 * @param {string} file @param {string} title @param {string} [project]
 */
export function failureKey(file, title, project = '') {
  const cleanFile = file
    .replaceAll('\\', '/')
    .replace(/:\d+(?::\d+)?$/, '')
    .trim();
  const cleanTitle = title.replace(/\s+\(\d+(?:\.\d+)?m?s\)\s*$/, '').trim();
  return `${project ? `[${project.trim()}] ` : ''}${cleanFile} › ${cleanTitle}`;
}

/**
 * `attribution` says what the log ties the error to. `unknown` means it ties it to nothing.
 * `frame` is the first repository stack frame. `source` is the line it marks and `context` the lines
 * printed around it, both without line numbers, so a test may move in its file. `position` is what else
 * tells two places apart: the distance from the test's own line when the log gives that line, or the
 * place of a compiler error. `callers` holds the other repository frames.
 * `exitCode` is that of the step that reported the failure, null when the step printed none.
 * @typedef {{ file: string; fn: string | null; source: string | null; context: string | null;
 *   position: string | null; callers: string[] }} Frame
 * @typedef {{ jobId: number | string; testKey: string | null; stepId: number | null; errorClass: string | null;
 *   message: string | null; frame: Frame | null; exitCode: number | null; evidenceLines: { start: number; end: number };
 *   attribution: 'test' | 'suite' | 'unhandled' | 'compiler' | 'gate' | 'check' | 'unknown'; truncated: boolean }} FailureRecord
 */

const ERROR_START = /^\s*(?:Uncaught\s+)?((?:[A-Za-z_$][\w$.]*)?(?:Error|Exception))(?:\s\[[\w-]+\])?:(?:\s|$)/;
const TEST_TIMEOUT = /^\s*(?:Test|"[^"]+" hook|Worker teardown|Fixture "[^"]+") timeout of \d+ms exceeded\b/;
const OTHER_ERROR =
  /^\s*(?:(?:ERROR|FATAL|fatal|error)(?::|\s)\s*\S|(?:Killed|Terminated|Aborted|Bus error|Illegal instruction|Segmentation fault)\b)/;
const PLAYWRIGHT_HEADER = /^\s*\d+\) \[([^\]]+)\] › (\S+?) › (.+?)[\s─]*$/;
const HEADER_LINE = /:(\d+):\d+$/;
const VITEST_HEADER = /^\s*FAIL\s+(?:\|([^|]+)\|\s+)?(\S+)(?: > (.+)| \[ .+ \])?\s*$/;
const SUMMARY_HEADING = /^\s*\d+ (?:failed|flaky|passed|skipped|interrupted|did not run)\b/;
const UNHANDLED_BANNER = /^\s*(?:⎯+\s*)?Unhandled (?:Errors?|Rejections?|Exceptions?)\b/;
const RULE_LINE = /^\s*⎯+(?:\[\d+\/\d+\]⎯+)?\s*$/;
const SECTION_BANNER = /^\s*⎯+ .+ ⎯+\s*$/;
const CODE_LINE = /^\s*(>?)\s*(\d+)\s*\|(.*)$/;
const CARET_LINE = /^\s*\|\s*\^/;
const PLAYWRIGHT_FRAME = /^\s+at (?:(?:async )?(.+?) \()?((?:file:\/\/|[A-Za-z]:[\\/]|\/)?[^()]*?):(\d+):\d+\)?\s*$/;
const VITEST_FRAME = /^\s*❯ (?:(.+?) )?(\S+?):(\d+):\d+\s*$/;
const STACK_LINE = /^\s+at \S/;
const RETRY = /^\s*Retry #\d+\b/;
const PLAYWRIGHT_TRAILER =
  /^\s*(?:attachment #\d+:|─+|test-results[\\/]|Error Context:|Usage:|npx playwright show-trace\b)/;
const VITEST_TRAILER = /^\s*(?:This error originated in|The latest test that might've caused|❯ )/;
const UNHANDLED_PROSE =
  /^\s*(?:Vitest caught \d+ unhandled errors? during the test run\.|This might cause false positive tests\b)/;
const MESSAGE_RESUMES = /^\s*(?:Caused by:|Serialized Error:)/;
const COMPILER = /^\s*(\S.*?)(?:\((\d+,\d+)\)|:(\d+:\d+) -)\s*:?\s*error (TS\d+): (.+)$/;
const GATE = /^.+ ended with \w+$/;
const EXIT_CODE = /^Process completed with exit code (-?\d+)/;
/**
 * What the reporters print after a failure and that says nothing more about it. Any other line there
 * may be a second reason for the red step (a crash, a coverage floor, a global timeout).
 */
const EPILOGUE = [
  /^\s*$/,
  /^\s*\d+ (?:failed|flaky|passed|skipped|interrupted)\b/,
  /^\s+\[[^\]]+\] › \S/,
  /^\s*(?:Test Files|Tests|Snapshots|Start at|Duration)\s{2,}\S/,
  /^\s*Found \d+ errors?\b/,
  /^E2E_MEMORY_CAP_RECEIPT .*"classification":"(?:not-applicable|failure)"/,
  /^\s*(?:Isolate\s+\d+ workers spawned|at least ~[\d.]+m?s faster with isolate)\b/,
];
const ELIDED = /…|\b(?:Array|Object)\(\d+\)/;
const HAS_DIFF = /^\s*(?:[-+] )?(?:Expected|Received)\b/m;

// What `scripts/e2e-skip-baseline.mjs` prints. Free-text findings (an unreadable or interrupted report)
// are not listed here, so output that has one is not recognized.
const SKIP_CHECK = 'E2E skip baseline failed: ';
const SKIP_CHECK_SECTIONS = new Set([
  'INCOMPLETE COVERAGE: the E2E reports do not account for every expected-to-run test:',
  'Rejected E2E outcomes:',
  'Skipped-test set differs from e2e/skip-baseline.json:',
  'E2E shard test inventory differs from the platform inventory:',
]);
const SKIP_CHECK_HINT = 'If this followed a failed-jobs rerun, run the entire workflow';
const SKIP_CHECK_FINDINGS = [
  /^ {2}Missing E2E shard report\(s\): \w+ shard \d+(?:, \w+ shard \d+)*$/,
  /^ {2}\w+ requires exactly one full test inventory from shard 1; received \d+$/,
  /^ {2}\w+ has more than one full test inventory$/,
  // A finding about one test ends with its complete identity: project, project id and spec id.
  /^ {2}(?:reviewed skip not confirmed on \w+ because its coverage is incomplete|baseline entry no longer skipped on \w+|skipped in more than one \w+ shard|Unexpected skip in \w+ shard \d+|\w+ shard \d+ declares a test expected to fail|test missing from \w+ shard reports|test appears in more than one \w+ shard report|unexpected test in \w+ shard reports): \S.* :: .+ \((?:project ".*"|default project), id ".*"; [\w-]+\)(?: \(count \d+\))?$/,
];
const SKIP_CHECK_SHOWN = 5;

const clean = (text) => redactEvidence(text);
const bounded = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

/** A path as it is inside the repository, whatever runner checked it out. @param {string} path */
const repositoryPath = (path) =>
  path
    .replaceAll('\\', '/')
    .replace(/^file:\/\//, '')
    .replace(/^.*\/work\/([^/]+)\/\1\//, '')
    .replace(/^\/?[A-Za-z]:\/a\/([^/]+)\/\1\//, '');

const isRepositoryFrame = (path) => !/node_modules|^node:|^internal\/|^<anonymous>/.test(path);

/**
 * The findings of one failed E2E skip-baseline check as one message, or null unless every line is
 * recognized and the output is complete. There can be hundreds of findings, so the message carries
 * their count and a digest of the whole set, and shows only the first few.
 * @param {string[]} lines from the failure line up to the next workflow command
 */
function skipCheckMessage(lines) {
  const text = lines.filter((line) => line.trim() !== '');
  text[0] = text[0].slice(SKIP_CHECK.length);
  // The script ends with this hint when coverage is incomplete, so without it the output was cut off.
  const hinted = text.at(-1).startsWith(SKIP_CHECK_HINT);
  if (text[0].startsWith('INCOMPLETE COVERAGE') !== hinted) return null;
  if (hinted) text.pop();
  const findings = [];
  let section = null;
  let size = 0;
  for (const line of text) {
    if (SKIP_CHECK_SECTIONS.has(line)) {
      if (section !== null && !size) return null;
      section = line;
      size = 0;
    } else if (section !== null && SKIP_CHECK_FINDINGS.some((finding) => finding.test(line))) {
      findings.push(`${section} ${line.trim()}`);
      size += 1;
    } else return null;
  }
  if (!size) return null;
  const all = findings.sort().join('\n');
  // A redacted finding hides part of the set, so its digest would not identify it.
  if (clean(all) !== all) return null;
  const digest = createHash('sha256').update(all).digest('hex');
  const shown = findings.slice(0, SKIP_CHECK_SHOWN).map((finding) => bounded(finding, 500));
  return [`E2E skip baseline: ${findings.length} finding(s), set ${digest}`, ...shown].join('\n');
}

/** The only step whose time window holds the line. Windows have one-second precision, so a tie is unknown. */
function stepAt(stamp, steps) {
  if (!stamp || !steps?.length) return null;
  const second = Math.floor(Date.parse(stamp) / 1000);
  const holding = steps.filter(
    (step) => Date.parse(step.started_at) / 1000 <= second && second <= Date.parse(step.completed_at) / 1000
  );
  return holding.length === 1 && Number.isSafeInteger(holding[0].number) ? holding[0].number : null;
}

/**
 * @param {string} log the raw log of exactly one job
 * @param {{ jobId: number | string; steps?: Array<{ number: number; started_at: string; completed_at: string }>;
 *   flaky?: Iterable<string> }} job
 *   `steps` is the job's step list from the Actions API, when the caller has it. `flaky` names the tests
 *   that passed on a retry: their errors are not failures, and do not explain a failed step
 * @returns {FailureRecord[]} in log order
 */
export function extractFailureEvidence(log, { jobId, steps, flaky = [] }) {
  /** @type {Array<FailureRecord & { fromAnnotation?: boolean; segment?: number }>} */
  const records = [];
  let overflow = false;
  let block = null;
  /** Records of the current step, so a failed step without any is visible. */
  let ofStep = [];
  let segment = 0;
  /** A console failure was printed in this step, so what follows is the reporter's epilogue. */
  let reported = false;
  /** The rest of a multi-line notice or warning: GitHub stamps its first line only. */
  let inNotice = false;
  const passedOnRetry = new Set(flaky);

  const push = (record) => {
    if (passedOnRetry.has(record.testKey)) return;
    const kept = { ...record, segment };
    ofStep.push(kept);
    if (records.length >= MAX_RECORDS) overflow = true;
    else records.push(kept);
  };
  const makeRecord = ({
    testKey = null,
    attribution,
    errorClass = null,
    text = null,
    frame = null,
    start,
    end,
    step,
  }) => {
    const message = text === null ? null : clean(text);
    const elided = message !== null && ELIDED.test(message.split('\n')[0]) && !HAS_DIFF.test(message);
    const { file = '', fn, source, context, position, callers = [] } = frame ?? {};
    const labels = [file, fn, source, context, position].map((label) => (label ? clean(label) : null));
    const calls = callers.map(clean);
    const label = (index) => (labels[index] === null ? null : bounded(labels[index], MAX_LABEL_CHARS));
    return {
      jobId,
      testKey: testKey === null ? null : clean(testKey),
      stepId: step,
      errorClass,
      message: message === null ? null : bounded(message, MAX_MESSAGE_CHARS),
      frame: frame && {
        file: label(0) ?? '',
        fn: label(1),
        source: label(2),
        context: label(3),
        position: label(4),
        callers: calls.slice(0, MAX_CALLERS).map((call) => bounded(call, MAX_LABEL_CHARS)),
      },
      exitCode: null,
      evidenceLines: { start, end },
      attribution,
      truncated:
        elided ||
        (message?.length ?? 0) > MAX_MESSAGE_CHARS ||
        calls.length > MAX_CALLERS ||
        [...labels, ...calls].some((text) => (text?.length ?? 0) > MAX_LABEL_CHARS),
    };
  };

  /**
   * The code frame is the numbered run whose marked line is where a repository frame points. Any other
   * numbered lines are the message's own text and go back into it.
   */
  const locate = ({ frames, runs }) => {
    const own = runs.find(({ marked }) => marked && frames.some(({ line }) => line === marked.n));
    const loose = runs.filter((run) => run !== own).flatMap(({ lines }) => lines.map(({ raw }) => raw));
    if (!frames.length) return { frame: null, loose };
    const place = ({ file, line }) =>
      block.testLine !== null && file === block.testFile ? `test line ${line - block.testLine}` : null;
    const [first, ...rest] = frames;
    const frame = {
      file: first.file,
      fn: first.fn,
      source: own?.marked.text ?? null,
      context: own ? own.lines.map(({ text }) => text).join('\n') : null,
      position: place(first),
      callers: rest.map((call) => `${call.fn ?? ''} ${call.file} ${place(call) ?? `line ${call.line}`}`.trim()),
    };
    return { frame, loose };
  };
  const closeError = () => {
    const error = block?.error;
    if (!error) return;
    block.error = null;
    block.found += 1;
    const { frame, loose } = error.place ? { frame: error.place, loose: [] } : locate(error);
    const owners = block.ambiguous || error.stray ? [{ testKey: null, attribution: 'unknown' }] : block.owners;
    for (const owner of owners) {
      push({
        ...makeRecord({
          ...owner,
          errorClass: error.errorClass,
          text: [error.lines.join('\n').trimEnd(), ...loose].join('\n'),
          frame,
          start: error.start,
          end: error.end,
          step: block.step,
        }),
        fromAnnotation: block.annotation,
      });
    }
  };
  const closeBlock = () => {
    if (!block) return;
    closeError();
    if (!block.found || block.ambiguous) {
      for (const owner of block.owners)
        push({
          ...makeRecord({ ...owner, start: block.start, end: block.start, step: block.step }),
          fromAnnotation: block.annotation,
        });
    }
    block = null;
  };
  const openBlock = (kind, owners, line, extra = {}) => {
    block = {
      kind,
      owners,
      found: 0,
      error: null,
      start: line.n,
      step: line.step,
      testFile: '',
      testLine: null,
      ...extra,
    };
    if (!block.annotation) reported = true;
  };
  /** Where a Playwright heading says its test starts. */
  const testPlace = (path) => ({
    testFile: path.replaceAll('\\', '/').replace(/:\d+:\d+$/, ''),
    testLine: HEADER_LINE.test(path) ? Number(HEADER_LINE.exec(path)[1]) : null,
  });
  const startError = (line, stray = false) => {
    closeError();
    const errorClass = ERROR_START.exec(line.text)?.[1] ?? (TEST_TIMEOUT.test(line.text) ? 'TestTimeout' : null);
    const text = line.text.trim();
    block.error = {
      errorClass,
      lines: [text],
      start: line.n,
      end: line.n,
      frames: [],
      runs: [],
      run: null,
      tracing: false,
      stray,
    };
  };

  /** One line inside a block. Returns false when the line does not belong to it. */
  const consume = (line) => {
    const { text } = line;
    const error = block.error;
    if (text.trim() === '') {
      if (error && !error.tracing) error.lines.push('');
      return true;
    }
    if (block.kind === 'playwright' && RETRY.test(text)) {
      closeError();
      return true;
    }
    if (block.kind === 'compiler') {
      // The compiler indents the rest of its explanation under the first line.
      if (!/^\s/.test(text)) return false;
      error.lines.push(text);
      error.end = line.n;
      return true;
    }
    if (!error) {
      if (block.kind === 'unhandled' && UNHANDLED_PROSE.test(text)) return true;
      if (block.kind === 'playwright' && PLAYWRIGHT_TRAILER.test(text)) return true;
      startError(line);
      return true;
    }
    error.end = line.n;

    const code = CODE_LINE.exec(text);
    if (code) {
      const entry = { n: Number(code[2]), text: code[3].trim(), raw: text };
      if (!error.run || error.run.lines.at(-1).n !== entry.n - 1) {
        error.run = { lines: [], marked: null };
        error.runs.push(error.run);
      }
      error.run.lines.push(entry);
      if (code[1] === '>') error.run.marked ??= entry;
      return true;
    }
    if (CARET_LINE.test(text) && error.run) {
      error.run.marked ??= error.run.lines.at(-1);
      return true;
    }
    error.run = null;
    const frame = (block.kind === 'playwright' ? PLAYWRIGHT_FRAME : VITEST_FRAME).exec(text);
    if (frame) {
      error.tracing = true;
      if (isRepositoryFrame(frame[2])) {
        error.frames.push({ file: repositoryPath(frame[2]), fn: frame[1]?.trim() || null, line: Number(frame[3]) });
      }
      return true;
    }
    if (block.kind === 'playwright') {
      // A timeout or an `expect` failure states its own nested error before the stack, so all text up
      // to the stack is one message. After the stack, text at the error indentation is a further error.
      if (!error.tracing) error.lines.push(text.replace(/^ {4}/, ''));
      else if (!PLAYWRIGHT_TRAILER.test(text) && !STACK_LINE.test(text)) startError(line);
      return true;
    }
    if (MESSAGE_RESUMES.test(text)) {
      error.tracing = false;
      error.lines.push(text);
      return true;
    }
    // Vitest prints one error per heading, so another one here may come from elsewhere.
    if (ERROR_START.test(text)) {
      startError(line, true);
      return true;
    }
    if (!error.tracing) {
      error.lines.push(text);
      return true;
    }
    if (VITEST_TRAILER.test(text)) return true;
    return false;
  };

  /** A line that no open block claims. */
  const readLoose = (line) => {
    const compiler = COMPILER.exec(line.text);
    const common = { start: line.n, end: line.n, step: line.step };
    if (compiler) {
      openBlock('compiler', [{ testKey: null, attribution: 'compiler' }], line);
      startError({ ...line, text: compiler[5] });
      block.error.errorClass = compiler[4];
      // The message does not show the code, so only the place tells two errors of one kind apart.
      block.error.place = {
        file: repositoryPath(compiler[1]),
        position: (compiler[2] ?? compiler[3]).replace(',', ':'),
      };
    } else if (
      ERROR_START.test(line.text) ||
      OTHER_ERROR.test(line.text) ||
      (reported && !EPILOGUE.some((known) => known.test(line.text)))
    ) {
      const errorClass = ERROR_START.exec(line.text)?.[1] ?? null;
      push(makeRecord({ ...common, attribution: 'unknown', errorClass, text: line.text.trim() }));
    }
  };

  const rawLines = String(log ?? '').split('\n');
  for (let index = 0; index < rawLines.length; index += 1) {
    const plain = stripAnsi(rawLines[index].replace(/\r$/, '')).slice(0, MAX_LINE_CHARS);
    const stamp = TIMESTAMP.exec(plain)?.[0];
    const text = stamp ? plain.slice(stamp.length) : plain;
    const line = { n: index + 1, text, step: stepAt(stamp?.replace('\ufeff', '').trim(), steps) };

    // GitHub stamps the first line of an annotation only, so the next stamped line is not part of it.
    if (block?.annotation && block.stamped && stamp) closeBlock();
    if (block && line.step !== null && block.step !== null && line.step !== block.step) closeBlock();

    const command = /^##\[(\w+)\](.*)$/.exec(text);
    if (command && command[1] !== 'error') {
      closeBlock();
      inNotice = Boolean(stamp) && ['notice', 'warning'].includes(command[1]);
      if (command[1] === 'group' && command[2].startsWith('Run ')) {
        ofStep = [];
        segment += 1;
        reported = false;
      }
      continue;
    }
    if (inNotice && !stamp && !command) continue;
    inNotice = false;
    if (command) {
      closeBlock();
      const body = command[2];
      const common = { start: line.n, end: line.n, step: line.step };
      const header = PLAYWRIGHT_HEADER.exec(body);
      if (header) {
        const testKey = failureKey(header[2], header[3], header[1]);
        openBlock('playwright', [{ testKey, attribution: 'test' }], line, {
          ...testPlace(header[2]),
          annotation: true,
          stamped: Boolean(stamp),
        });
      } else if (EXIT_CODE.test(body.trim())) {
        if (!ofStep.length) push(makeRecord({ ...common, attribution: 'unknown' }));
        const exitCode = Number(EXIT_CODE.exec(body.trim())[1]);
        for (const record of ofStep) record.exitCode = exitCode;
        // The step is over: what the runner prints next is its own cleanup.
        ofStep = [];
        reported = false;
      } else if (GATE.test(body.trim())) {
        push(makeRecord({ ...common, attribution: 'gate', errorClass: 'JobGate', text: body.trim() }));
      } else {
        // Vitest repeats each error as an annotation without its test, so nothing owns this one.
        openBlock('vitest', [{ testKey: null, attribution: 'unknown' }], line, {
          annotation: true,
          stamped: Boolean(stamp),
        });
        startError({ ...line, text: body });
      }
      continue;
    }

    if (text.startsWith(SKIP_CHECK)) {
      closeBlock();
      const lines = [];
      let next = index;
      let following = text;
      while (next < rawLines.length && !following.startsWith('##[')) {
        lines.push(following);
        next += 1;
        following = stripAnsi((rawLines[next] ?? '').replace(/\r$/, '')).replace(TIMESTAMP, '');
      }
      const message = following.startsWith('##[error]Process completed with exit code')
        ? skipCheckMessage(lines)
        : null;
      const common = { start: line.n, end: next, step: line.step };
      push(
        message === null
          ? makeRecord({ ...common, attribution: 'unknown', text: text.trim() })
          : makeRecord({ ...common, attribution: 'check', errorClass: 'E2ESkipBaseline', text: message })
      );
      index = next - 1;
      continue;
    }
    const playwright = PLAYWRIGHT_HEADER.exec(text);
    if (playwright) {
      const ambiguous = block?.kind === 'playwright' && !block.annotation && !block.found && !block.error;
      const owner = { testKey: failureKey(playwright[2], playwright[3], playwright[1]), attribution: 'test' };
      closeBlock();
      // Two headings in a row: the error that follows may belong to either.
      openBlock('playwright', [owner], line, { ...testPlace(playwright[2]), ambiguous });
      continue;
    }
    const vitest = VITEST_HEADER.exec(text);
    if (vitest) {
      const title = vitest[3] ? vitest[3].replaceAll(' > ', ' › ') : SUITE_LOAD_TITLE;
      const owner = {
        testKey: failureKey(vitest[2], title, vitest[1] ?? ''),
        attribution: vitest[3] ? 'test' : 'suite',
      };
      // Vitest prints one error under all the headings it applies to, on consecutive lines.
      if (block?.kind === 'vitest' && !block.annotation && !block.error && !block.found && block.last === line.n - 1) {
        if (!block.owners.some(({ testKey }) => testKey === owner.testKey)) block.owners.push(owner);
        block.last = line.n;
      } else {
        closeBlock();
        openBlock('vitest', [owner], line, { last: line.n });
      }
      continue;
    }
    if (UNHANDLED_BANNER.test(text)) {
      if (block?.kind === 'unhandled') closeError();
      else {
        closeBlock();
        openBlock('unhandled', [{ testKey: null, attribution: 'unhandled' }], line);
      }
      continue;
    }
    if (
      RULE_LINE.test(text) ||
      SECTION_BANNER.test(text) ||
      (block?.kind === 'playwright' && SUMMARY_HEADING.test(text))
    ) {
      closeBlock();
      // Tests that never ran are not accounted for by the failures that are listed.
      if (/did not run\b/.test(text)) readLoose(line);
      continue;
    }
    if (block && consume(line)) continue;
    closeBlock();
    readLoose(line);
  }
  closeBlock();

  // Both reporters print each failure to the console and again as an annotation. An annotation that
  // repeats a console error adds nothing; one that does not is evidence of its own.
  const firstLine = (record) => record.message?.split('\n')[0] ?? null;
  const repeated = (annotation) =>
    records.some(
      (record) =>
        !record.fromAnnotation &&
        record.segment === annotation.segment &&
        record.attribution !== 'unknown' &&
        record.errorClass === annotation.errorClass &&
        firstLine(record) === firstLine(annotation) &&
        (annotation.testKey === null || record.testKey === annotation.testKey)
    );
  const result = records
    .filter((record) => !record.fromAnnotation || !repeated(record))
    .map(({ fromAnnotation: _, segment: __, ...record }) => record);
  if (overflow) {
    const end = rawLines.length;
    result.push({ ...makeRecord({ attribution: 'unknown', start: 1, end, step: null }), truncated: true });
  }
  return result;
}
