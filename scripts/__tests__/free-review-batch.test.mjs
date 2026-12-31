import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  JOB_HARD_TIMEOUT_MS,
  MAX_CONCURRENCY,
  assignJobNames,
  buildJobEnv,
  buildPoolArgs,
  withFindingsFormat,
  classifyOutput,
  formatTable,
  main,
  parseArgs,
  resolvePromptFiles,
  runBatch,
  runJob,
  runWithConcurrency,
  sha256,
  spawnPoolProcess,
} from '../free-review-batch.mjs';
import { SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS } from '../lib/free-model-policy.mjs';

const HEADER = [
  '[kilo/upstage/solar-mini-4-5-free]',
  'Finish reason: stop',
  'Usage: {"total_tokens":10}',
  'Requests attempted (this run): {"kilo":1}',
  '',
].join('\n');
const goodStdout = `${HEADER}\n${'Finding: the loop never terminates when the list is empty. '.repeat(4)}\n`;
const ok = (stdout = goodStdout) => ({ code: 0, signal: null, stdout, stderr: '', timedOut: false, spawnError: null });

describe('parseArgs', () => {
  it('applies defaults and accepts multiple prompt values', () => {
    const { options } = parseArgs(['--prompts', 'a', 'b.txt', '--out-dir', 'out']);
    expect(options).toMatchObject({
      prompts: ['a', 'b.txt'],
      outDir: 'out',
      concurrency: DEFAULT_CONCURRENCY,
      retries: 1,
      provider: 'kilo',
      model: DEFAULT_MODEL,
      maxTokens: DEFAULT_MAX_TOKENS,
      responseFormat: 'text',
    });
  });

  it('accepts --flag=value and explicit overrides', () => {
    const { options } = parseArgs([
      '--prompts=a',
      '--out-dir=o',
      '--concurrency=6',
      '--retries',
      '0',
      '--max-tokens=100',
      '--response-format=findings',
    ]);
    expect(options).toMatchObject({
      prompts: ['a'],
      concurrency: 6,
      retries: 0,
      maxTokens: 100,
      responseFormat: 'findings',
    });
  });

  it('rejects out-of-range, missing and unknown arguments', () => {
    expect(
      parseArgs(['--prompts', 'a', '--out-dir', 'o', '--concurrency', String(MAX_CONCURRENCY + 1)]).errors
    ).toEqual([expect.stringContaining('--concurrency')]);
    expect(parseArgs(['--prompts', 'a', '--out-dir', 'o', '--concurrency', '0']).errors).toEqual([
      expect.stringContaining('--concurrency'),
    ]);
    expect(parseArgs(['--prompts', 'a', '--out-dir', 'o', '--retries', '-1']).errors).toEqual([
      expect.stringContaining('--retries'),
    ]);
    expect(parseArgs(['--prompts', 'a']).errors).toEqual([expect.stringContaining('--out-dir')]);
    expect(parseArgs(['--out-dir', 'o']).errors).toEqual([expect.stringContaining('--prompts')]);
    expect(parseArgs(['--prompts', 'a', '--out-dir', 'o', '--bogus', 'x']).errors).toEqual([
      expect.stringContaining('--bogus'),
    ]);
    expect(parseArgs(['--prompts', 'a', '--out-dir']).errors).toContain('--out-dir needs a value.');
    expect(parseArgs(['--prompts', 'a', '--out-dir', 'o', '--response-format', 'json']).errors).toEqual([
      '--response-format must be text or findings.',
    ]);
  });

  it('returns help without validating', () => {
    expect(parseArgs(['--help'])).toEqual({ help: true });
  });
});

describe('resolvePromptFiles and assignJobNames', () => {
  const fakeFs = (tree) => ({
    stat: async (path) => {
      if (!(path in tree)) throw new Error('ENOENT');
      return { isDirectory: () => Array.isArray(tree[path]) };
    },
    readdir: async (path) => tree[path],
  });

  it('expands directories to sorted .txt files and removes duplicates', async () => {
    const dir = resolve('/prompts');
    const tree = { [dir]: ['b.txt', 'a.txt', 'notes.md'], [join(dir, 'a.txt')]: 'file' };
    const files = await resolvePromptFiles([dir, join(dir, 'a.txt')], fakeFs(tree));
    expect(files).toEqual([join(dir, 'a.txt'), join(dir, 'b.txt')]);
  });

  it('fails for a missing path and for an empty directory', async () => {
    await expect(resolvePromptFiles(['/nope'], fakeFs({}))).rejects.toThrow('does not exist');
    await expect(resolvePromptFiles(['/empty'], fakeFs({ [resolve('/empty')]: [] }))).rejects.toThrow('No .txt prompt');
  });

  it('keeps names unique and filesystem-safe', () => {
    const jobs = assignJobNames(['/x/a.txt', '/y/a.txt', '/z/we ird?.txt']);
    expect(jobs.map((job) => job.name)).toEqual(['a', 'a-2', 'we_ird_']);
  });
});

describe('withFindingsFormat', () => {
  it('appends a clear output contract after the supplied review instructions', () => {
    expect(withFindingsFormat('Review this diff.\n')).toMatch(
      /^Review this diff\.\n\nOutput contract: begin with a first line exactly `FINDINGS: N`/
    );
    expect(withFindingsFormat('Review this diff.')).toContain(
      'Do not include unnumbered top-level prose or a preamble.'
    );
  });
});

describe('buildJobEnv and buildPoolArgs', () => {
  it('gives each job a distinct pair of state files and keeps the rest of the env', () => {
    const a = buildJobEnv({ KEEP: '1' }, '/tmp/run', 'a');
    const b = buildJobEnv({ KEEP: '1' }, '/tmp/run', 'b');
    expect(a.KEEP).toBe('1');
    expect(a.FREE_MODEL_QUARANTINE_FILE).not.toBe(b.FREE_MODEL_QUARANTINE_FILE);
    expect(a.FREE_MODEL_POOL_STATE_FILE).not.toBe(b.FREE_MODEL_POOL_STATE_FILE);
    expect(a.FREE_MODEL_QUARANTINE_FILE).not.toBe(a.FREE_MODEL_POOL_STATE_FILE);
  });

  it('passes the pool exactly the documented flags', () => {
    const args = buildPoolArgs(
      { promptFile: '/p/x.txt', provider: 'kilo', model: 'm:free', maxTokens: 8192 },
      '/pool.mjs'
    );
    expect(args).toEqual([
      '/pool.mjs',
      '--prompt-file',
      '/p/x.txt',
      '--provider',
      'kilo',
      '--model',
      'm:free',
      '--max-tokens',
      '8192',
    ]);
  });
});

describe('classifyOutput', () => {
  it('accepts a real completion', () => {
    expect(classifyOutput(ok())).toMatchObject({ ok: true });
  });

  it('accepts a NONE-style short answer after the header but not other short text', () => {
    expect(classifyOutput(ok(`${HEADER}\nNONE\n`))).toMatchObject({ ok: true });
    expect(classifyOutput(ok(`${HEADER}\nNo findings.\n`))).toMatchObject({ ok: true });
    expect(classifyOutput(ok(`${HEADER}\nlooks fine\n`))).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('rejects a completion that is only a tool call', () => {
    const call = `${HEADER}\n\n{"tool": "read", "path": "/tmp/project/src/util/fft2d.mjs"}\n`;
    expect(classifyOutput(ok(call))).toMatchObject({ ok: false, reason: 'tool-call' });
  });

  it('accepts a review that quotes the pool error text, and a short real review', () => {
    const quoting = `${HEADER}\n\n1. Medium - runJob: when the pool prints "No free model completed the request" the batch retries.\n`;
    expect(classifyOutput(ok(quoting))).toMatchObject({ ok: true });
    const review = '1. Low - parseArgs: --retries 0 is accepted but the usage text says min 1. Fix the text.';
    expect(Buffer.byteLength(review)).toBeLessThan(100);
    const short = `${HEADER}\n\n${review}\n`;
    expect(classifyOutput(ok(short))).toMatchObject({ ok: true });
  });

  it('rejects generic preambles and explicit length-truncated output in findings mode', () => {
    const preamble = `${HEADER}\n\nHere is my review of the requested changes:\n\nI will analyze the code and provide feedback.`;
    expect(classifyOutput({ ...ok(preamble), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
    });

    const findings = `${HEADER}\n\nFINDINGS: 1\n\n1. Medium — parser: the branch misses the empty input case. Add a regression test.`;
    expect(classifyOutput({ ...ok(findings), responseFormat: 'findings' })).toMatchObject({ ok: true });

    const findings2 = `${HEADER}\n\nFINDINGS: 2\n\n1. Medium — parser: the branch misses the empty input case. Add a regression test.\n2. Low — CLI: reject a future start time. Add a window test.`;
    expect(classifyOutput({ ...ok(findings2), responseFormat: 'findings' })).toMatchObject({ ok: true });

    const wrappedFinding = `${findings}\n   Additional evidence is indented as a continuation.`;
    expect(classifyOutput({ ...ok(wrappedFinding), responseFormat: 'findings' })).toMatchObject({ ok: true });

    const crlfFindings = findings.replace(/\n/g, '\r\n');
    expect(classifyOutput({ ...ok(crlfFindings), responseFormat: 'findings' })).toMatchObject({ ok: true });

    const loneCrFindings = findings.replace(/\n/g, '\r');
    expect(classifyOutput({ ...ok(loneCrFindings), responseFormat: 'findings' })).toMatchObject({ ok: true });

    const malformedCarriageReturn = findings.replace('1. Medium', '1.\rMedium');
    expect(classifyOutput({ ...ok(malformedCarriageReturn), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
    });

    const wrongCount = `${HEADER}\n\nFINDINGS: 2\n\n1. Medium — parser: the branch misses the empty input case. Add a regression test.`;
    expect(classifyOutput({ ...ok(wrongCount), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'declared 2 findings but found 1 numbered entries',
    });

    const nonCanonicalCount = `${HEADER}\n\nFINDINGS: 01\n\n1. Medium — parser: reject leading zeroes.`;
    expect(classifyOutput({ ...ok(nonCanonicalCount), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'N must be a canonical safe integer',
    });

    const nonCanonicalEntry = `${HEADER}\n\nFINDINGS: 1\n\n01. Medium — parser: reject leading zeroes.`;
    expect(classifyOutput({ ...ok(nonCanonicalEntry), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'numbered findings must run sequentially from 1 to 1',
    });

    const zeroEntries = `${HEADER}\n\nFINDINGS: 2\n\nNo findings listed.`;
    expect(classifyOutput({ ...ok(zeroEntries), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'declared 2 findings but found 0 numbered entries',
    });

    const unnumberedTopLevel = `${findings}\n\n- Low — another actionable issue.`;
    expect(classifyOutput({ ...ok(unnumberedTopLevel), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'findings mode permits only numbered top-level entries and indented continuations',
    });

    const wrongSequence = `${HEADER}\n\nFINDINGS: 1\n\n5. Medium — parser: the branch misses the empty input case. Add a regression test.`;
    expect(classifyOutput({ ...ok(wrongSequence), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'numbered findings must run sequentially from 1 to 1',
    });

    const noChecks = `${HEADER}\n\nFINDINGS: 0\n\nNo problems were found after a careful review of the implementation.`;
    expect(classifyOutput({ ...ok(noChecks), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
    });

    const wrongSpacing = `${HEADER}\n\nFINDINGS:0\n\n${'This is a sufficiently long answer. '.repeat(5)}`;
    expect(classifyOutput({ ...ok(wrongSpacing), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
    });

    const checkedNoFindings = `${HEADER}\n\nFINDINGS: 0\n\n1. Inspected prompt format handling.\n2. Checked truncation rejection.\n3. Verified retry behavior.`;
    expect(classifyOutput({ ...ok(checkedNoFindings), responseFormat: 'findings' })).toMatchObject({ ok: true });

    const indentedCheck = `${HEADER}\n\nFINDINGS: 0\n\n1. Inspected prompt format handling.\n2. Checked truncation rejection.\n  3. Indented text is not a top-level check.`;
    expect(classifyOutput({ ...ok(indentedCheck), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'FINDINGS: 0 requires checks numbered 1, 2, and 3',
    });

    const fourChecks = `${HEADER}\n\nFINDINGS: 0\n\n1. Check one.\n2. Check two.\n3. Check three.\n4. Check four.`;
    expect(classifyOutput({ ...ok(fourChecks), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'FINDINGS: 0 requires checks numbered 1, 2, and 3',
    });

    const wrongCheckSequence = `${HEADER}\n\nFINDINGS: 0\n\n1. Inspected prompt format handling.\n2. Checked truncation rejection.\n4. Verified retry behavior.`;
    expect(classifyOutput({ ...ok(wrongCheckSequence), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'incomplete-format',
      detail: 'FINDINGS: 0 requires checks numbered 1, 2, and 3',
    });

    const truncatedHeader = HEADER.replace('Finish reason: stop', 'Finish reason: length');
    const truncated = `${truncatedHeader}\n\nFINDINGS: 1\n\n1. Medium — parser: the branch misses`;
    expect(classifyOutput({ ...ok(truncated), responseFormat: 'findings' })).toMatchObject({
      ok: false,
      reason: 'truncated',
    });
  });

  it('still fails on a genuine transport error, malformed output and a body without words', () => {
    expect(
      classifyOutput({
        ...ok(''),
        code: 1,
        stderr: 'Error: No free model completed the request. Requests attempted: {}',
      })
    ).toMatchObject({ ok: false, reason: 'error-line' });
    expect(classifyOutput(ok('No free model completed the request.\n'))).toMatchObject({
      ok: false,
      reason: 'error-line',
    });
    expect(classifyOutput(ok('garbage without a header but long enough to look like text\n'))).toMatchObject({
      ok: false,
      reason: 'error',
    });
    expect(classifyOutput(ok(`${HEADER}\n\n${'-'.repeat(200)}\n`))).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('treats a header-only output as empty', () => {
    expect(classifyOutput(ok(`${HEADER}\n`))).toMatchObject({ ok: false, reason: 'empty' });
    expect(classifyOutput(ok(''))).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('recognises the no-completion error line, timeouts and locks', () => {
    const errorLine = 'No free model completed the request. Requests attempted: {}. Kilo failed';
    expect(classifyOutput({ code: 1, stderr: errorLine })).toMatchObject({ ok: false, reason: 'error-line' });
    expect(classifyOutput({ code: 1, stderr: `${errorLine}: Kilo completion exceeded 1800000 ms` })).toMatchObject({
      ok: false,
      reason: 'timeout',
    });
    expect(
      classifyOutput({ code: 1, stderr: 'Quarantine state lock is held by process 12 at /x.lock.' })
    ).toMatchObject({
      ok: false,
      reason: 'lock',
    });
    expect(classifyOutput({ timedOut: true, code: null })).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('reports a length cutoff apart from other route failures', () => {
    const errorLine =
      'No free model completed the request. Requests attempted: {}. openrouter/x:free: empty completion (finish_reason=length)';
    expect(classifyOutput({ code: 1, stderr: errorLine })).toMatchObject({ ok: false, reason: 'truncated' });
  });

  it('fails on a non-zero exit or a spawn error even when stdout looks fine', () => {
    expect(classifyOutput({ ...ok(), code: 1 })).toMatchObject({ ok: false, reason: 'error' });
    expect(classifyOutput({ ...ok(), code: null, signal: 'SIGKILL' })).toMatchObject({ ok: false, reason: 'error' });
    expect(classifyOutput({ spawnError: 'ENOENT' })).toMatchObject({ ok: false, reason: 'error' });
  });
});

describe('runWithConcurrency', () => {
  it('never exceeds the limit, keeps result order and survives a throwing worker', async () => {
    let active = 0;
    let peak = 0;
    const results = await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((done) => setTimeout(done, 5));
      active -= 1;
      if (item === 4) throw new Error('boom');
      return item * 2;
    });
    expect(peak).toBe(3);
    expect(results).toEqual([2, 4, 6, { error: 'boom' }, 10, 12, 14]);
  });

  it('handles an empty list', async () => {
    expect(await runWithConcurrency([], 3, async () => 1)).toEqual([]);
  });
});

describe('runJob', () => {
  const base = (spawnJob) => ({
    options: { retries: 1, provider: 'kilo', model: 'm', maxTokens: 10 },
    stateDir: '/tmp/run',
    baseEnv: {},
    spawnJob,
    retryDelayMs: 0,
    now: () => 0,
  });
  const job = { name: 'a', promptFile: '/p/a.txt' };

  it('retries a failure and stops at the first success', async () => {
    const outputs = [{ ...ok(''), code: 1, stderr: 'No free model completed the request.' }, ok()];
    const calls = [];
    const result = await runJob(
      job,
      base(async (request) => (calls.push(request), outputs.shift()))
    );
    expect(result.attempts).toBe(2);
    expect(result.verdict.ok).toBe(true);
    expect(calls[0].env.FREE_MODEL_QUARANTINE_FILE).toBe(calls[1].env.FREE_MODEL_QUARANTINE_FILE);
    expect(calls[0].timeoutMs).toBe(JOB_HARD_TIMEOUT_MS);
  });

  it('retries a completion that misses the requested findings envelope', async () => {
    const outputs = [
      ok(`${HEADER}\n\nHere is my review. I will provide feedback.`),
      ok(`${HEADER}\n\nFINDINGS: 1\n\n1. Medium — parseArgs: the mode needs validation.`),
    ];
    const settings = base(async () => outputs.shift());
    settings.options.responseFormat = 'findings';

    const result = await runJob(job, settings);

    expect(result.attempts).toBe(2);
    expect(result.verdict).toMatchObject({ ok: true });
  });

  it('gives up after retries + 1 attempts and reports the last reason', async () => {
    let count = 0;
    const result = await runJob(
      job,
      base(async () => ((count += 1), { ...ok(''), code: 1, stderr: 'Quarantine state lock is held by process 1' }))
    );
    expect(count).toBe(2);
    expect(result.verdict).toMatchObject({ ok: false, reason: 'lock' });
  });

  it('treats a rejecting spawner as a failed attempt', async () => {
    const result = await runJob(
      job,
      base(async () => Promise.reject(new Error('no node')))
    );
    expect(result.verdict).toMatchObject({ ok: false, reason: 'error' });
    expect(result.attempts).toBe(2);
  });
});

describe('invariants', () => {
  it('the outer per-job cap exceeds the inner Solar completion timeout', () => {
    expect(JOB_HARD_TIMEOUT_MS).toBeGreaterThan(SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS);
  });
});

describe('runBatch and main with an injected spawner and filesystem', () => {
  const memoryFs = (tree) => {
    const files = new Map();
    const removed = [];
    return {
      files,
      removed,
      stat: async (path) => {
        if (!(path in tree)) throw new Error('ENOENT');
        return { isDirectory: () => Array.isArray(tree[path]) };
      },
      readdir: async (path) => tree[path],
      mkdir: async () => {},
      mkdtemp: async (prefix) => `${prefix}XYZ`,
      readFile: async (path) => {
        if (files.has(path)) return files.get(path);
        if (path.endsWith('.txt')) return `prompt ${path}`;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      writeFile: async (path, data, opts) => {
        if (opts?.flag === 'wx' && files.has(path)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        files.set(path, data);
        order.push(path);
      },
      rm: async (path) => {
        removed.push(path);
        files.delete(path);
      },
    };
  };
  let order = [];
  const prompts = resolve('/prompts');
  const tree = () => ({ [prompts]: ['a.txt', 'b.txt', 'c.txt'] });

  it('writes outputs, summary and a last done.flag, and removes the state directory', async () => {
    order = [];
    const fs = memoryFs(tree());
    const envs = [];
    const spawnJob = async ({ args, env }) => {
      envs.push(env);
      return args.includes(join(prompts, 'b.txt'))
        ? { ...ok(''), code: 1, stderr: 'No free model completed the request.' }
        : ok();
    };
    const { options } = parseArgs(['--prompts', prompts, '--out-dir', '/out', '--retries', '0']);
    const { summary } = await runBatch(options, {
      spawnJob,
      fs,
      baseEnv: {},
      tempRoot: '/tmp',
      retryDelayMs: 0,
      runId: 'run-1',
    });

    expect(summary).toMatchObject({ total: 3, ok: 2, failed: 1 });
    expect(summary.jobs.map((job) => job.status)).toEqual(['ok', 'failed', 'ok']);
    expect(summary.jobs[1]).toMatchObject({ reason: 'error-line', attempts: 1 });
    expect(fs.files.get(resolve('/out/a.out'))).toBe(goodStdout);
    expect(fs.files.get(resolve('/out/b.err'))).toContain('No free model completed');
    expect(order.at(-1)).toBe(resolve('/out/done.flag'));
    expect(fs.files.get(resolve('/out/done.flag'))).toBe('done failed=1 run=run-1\n');
    expect(summary.runId).toBe('run-1');
    expect(summary.jobs[0].promptSha256).toBe(sha256(`prompt ${join(prompts, 'a.txt')}`));
    expect(summary.jobs[0].submittedPromptSha256).toBe(summary.jobs[0].promptSha256);
    expect(summary.jobs[0].outputSha256).toBe(sha256(goodStdout));
    expect(fs.files.has(resolve('/out/.batch.lock'))).toBe(false);
    expect(new Set(envs.map((env) => env.FREE_MODEL_QUARANTINE_FILE)).size).toBe(3);
    expect(new Set(envs.map((env) => env.FREE_MODEL_POOL_STATE_FILE)).size).toBe(3);
    expect(fs.removed).toContain(join('/tmp', 'free-review-batch-XYZ'));
    // Stale flags from an earlier run are removed before any job starts.
    expect(fs.removed.slice(0, 2)).toEqual([resolve('/out/done.flag'), resolve('/out/summary.json')]);
  });

  it('sends and records the findings output contract when requested', async () => {
    order = [];
    const fs = memoryFs(tree());
    const submittedFiles = [];
    const { options } = parseArgs([
      '--prompts',
      prompts,
      '--out-dir',
      '/out',
      '--retries',
      '0',
      '--response-format',
      'findings',
    ]);
    const { summary } = await runBatch(options, {
      spawnJob: async ({ args }) => {
        const promptFile = args[args.indexOf('--prompt-file') + 1];
        const submitted = fs.files.get(promptFile);
        submittedFiles.push(submitted);
        expect(submitted).toContain('Output contract: begin with a first line exactly `FINDINGS: N`');
        return ok(
          `${HEADER}\nFINDINGS: 0\n\n1. Checked the relevant edge cases.\n2. Verified the expected failure handling.\n3. Reviewed the persisted summary fields.`
        );
      },
      fs,
      tempRoot: '/tmp',
      retryDelayMs: 0,
      runId: 'findings-run',
    });

    expect(summary).toMatchObject({ responseFormat: 'findings', total: 3, ok: 3, failed: 0 });
    expect(submittedFiles).toHaveLength(3);
    expect(summary.jobs[0].promptSha256).not.toBe(summary.jobs[0].submittedPromptSha256);
    expect(summary.jobs[0].submittedPromptSha256).toBe(sha256(submittedFiles[0]));
  });

  it("refuses an output directory another run holds, and leaves that run's files alone", async () => {
    order = [];
    const fs = memoryFs(tree());
    fs.files.set(resolve('/out/.batch.lock'), '{"runId":"other"}\n');
    fs.files.set(resolve('/out/a.out'), 'the other run');
    let spawned = 0;
    const { options } = parseArgs(['--prompts', prompts, '--out-dir', '/out']);
    await expect(
      runBatch(options, { spawnJob: async () => (spawned++, ok()), fs, tempRoot: '/tmp', retryDelayMs: 0 })
    ).rejects.toThrow(/in use by another batch run/);
    expect(spawned).toBe(0);
    expect(fs.files.get(resolve('/out/a.out'))).toBe('the other run');
    expect(fs.files.get(resolve('/out/.batch.lock'))).toBe('{"runId":"other"}\n');
  });

  it('fails a job whose output or prompt changed before the summary (competing writer controls)', async () => {
    order = [];
    const fs = memoryFs(tree());
    const spawnJob = async ({ args }) => {
      // A competing writer replaces a.out after it is written, and c.txt is edited mid-run.
      if (args.includes(join(prompts, 'c.txt'))) {
        fs.files.set(resolve('/out/a.out'), `${goodStdout}\nappended by another run`);
        fs.files.set(join(prompts, 'c.txt'), 'edited prompt');
      }
      return ok();
    };
    const { options } = parseArgs(['--prompts', prompts, '--out-dir', '/out', '--concurrency', '1']);
    const { summary } = await runBatch(options, { spawnJob, fs, tempRoot: '/tmp', retryDelayMs: 0, runId: 'r' });
    expect(summary.jobs.map((job) => [job.name, job.status, job.reason])).toEqual([
      ['a', 'failed', 'output-changed'],
      ['b', 'ok', null],
      ['c', 'failed', 'prompt-changed'],
    ]);
    expect(fs.files.get(resolve('/out/done.flag'))).toBe('done failed=2 run=r\n');
  });

  it('main prints a table without prompt text and exits non-zero on failure', async () => {
    order = [];
    const fs = memoryFs(tree());
    let out = '';
    let err = '';
    const code = await main(['--prompts', prompts, '--out-dir', '/out', '--retries', '0'], {
      stdout: { write: (text) => (out += text) },
      stderr: { write: (text) => (err += text) },
      spawnJob: async () => ({ ...ok(''), code: 1, stderr: 'No free model completed the request.' }),
      fs,
      retryDelayMs: 0,
    });
    expect(code).toBe(1);
    expect(out).toContain('error-line');
    expect(out).toContain('0/3 ok, 3 failed');
    expect(err).toBe('');
  });

  it('main exits zero when every job succeeds and 2 for bad arguments', async () => {
    order = [];
    const fs = memoryFs(tree());
    const sink = { write: () => {} };
    expect(
      await main(['--prompts', prompts, '--out-dir', '/out'], {
        stdout: sink,
        stderr: sink,
        spawnJob: async () => ok(),
        fs,
        retryDelayMs: 0,
      })
    ).toBe(0);
    expect(await main(['--prompts', prompts], { stdout: sink, stderr: sink })).toBe(2);
  });

  it('formatTable has one line per job plus a header', () => {
    const table = formatTable([
      { name: 'a', status: 'ok', reason: null, attempts: 1, bytes: 300, durationMs: 1200 },
      { name: 'b', status: 'failed', reason: 'timeout', attempts: 2, bytes: 0, durationMs: 5000 },
    ]);
    expect(table.split('\n')).toHaveLength(3);
    expect(table).toContain('timeout');
  });
});

describe('spawnPoolProcess with a fake child', () => {
  const fakeChild = () => {
    const listeners = {};
    const stream = () => {
      const handlers = {};
      return { on: (event, handler) => (handlers[event] = handler), emit: (event, value) => handlers[event]?.(value) };
    };
    return {
      pid: 1,
      stdout: stream(),
      stderr: stream(),
      once: (event, handler) => (listeners[event] = handler),
      fire: (event, ...value) => listeners[event]?.(...value),
    };
  };

  it('captures output and resolves with the exit code', async () => {
    const child = fakeChild();
    const promise = spawnPoolProcess(
      { command: 'node', args: [], env: {}, timeoutMs: 1000 },
      { spawnImpl: () => child, platform: 'win32' }
    );
    child.stdout.emit('data', Buffer.from('hello'));
    child.stderr.emit('data', Buffer.from('warn'));
    child.fire('close', 0, null);
    expect(await promise).toMatchObject({ code: 0, stdout: 'hello', stderr: 'warn', timedOut: false });
  });

  it('reports a spawn failure without rejecting', async () => {
    const result = await spawnPoolProcess(
      { command: 'node', args: [], env: {}, timeoutMs: 1000 },
      {
        spawnImpl: () => {
          throw new Error('EACCES');
        },
      }
    );
    expect(result).toMatchObject({ spawnError: 'EACCES', code: null });
  });
});
