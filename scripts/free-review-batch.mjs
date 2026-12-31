import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entrypoint.mjs';
import {
  MAX_FREE_COMPLETION_MAX_TOKENS,
  SOLAR_MINI_4_5_MODEL,
  SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
} from './lib/free-model-policy.mjs';

/**
 * Parallel batch runner for read-only free-model review prompts.
 *
 * Several `free-model-pool.mjs` runs that share one quarantine file collide on its
 * lock ("Quarantine state lock is held by process ..."). Each job here therefore gets its
 * own pair of state files in a per-run temporary directory, passed through the
 * environment variables the pool already reads. Jobs start from empty state: the shared
 * quarantine and cooldown data are neither read nor updated by a batch.
 */

export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 6;
export const DEFAULT_RETRIES = 1;
export const MAX_RETRIES = 5;
export const DEFAULT_PROVIDER = 'kilo';
export const DEFAULT_MODEL = SOLAR_MINI_4_5_MODEL;
export const DEFAULT_MAX_TOKENS = 8192;
export const DEFAULT_RETRY_DELAY_MS = 5_000;
/**
 * Shortest completion accepted without matching a short "no findings" answer. Usefulness is the
 * reader's call; this only rejects fragments, so a terse but real review of a few lines passes.
 */
export const MIN_COMPLETION_BODY_BYTES = 24;
/** Lock file that gives one run exclusive use of its output directory. */
export const OUT_DIR_LOCK = '.batch.lock';
/**
 * Outer per-attempt cap. It must stay above the inner completion timeout, or the batch
 * would kill a run the pool is still entitled to wait for and report it as a hang.
 */
export const JOB_HARD_TIMEOUT_MS = SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS + 5 * 60 * 1000;
export const MAX_CAPTURED_STDOUT_BYTES = 4 * 1024 * 1024;
export const MAX_CAPTURED_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 5_000;
const MAX_DETAIL_CHARS = 160;
const PROMPT_EXTENSION = '.txt';
const POOL_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'free-model-pool.mjs');
const SHORT_ANSWER = /^(?:none|no findings?|no issues?|no problems?|n\/a)[.!\s]*$/i;
const LOCK_PATTERN = /state lock is held/i;
const ERROR_LINE_PATTERN = /No free model completed[^\n]*/;
const TIMEOUT_PATTERN = /exceeded \d+ ms|timed out|timeout/i;
const LENGTH_CUTOFF_PATTERN = /(?:finish reason|finish_reason)\s*[:=]\s*length\b/i;
const FINDINGS_FORMAT_INSTRUCTION =
  'Output contract: begin with a first line exactly `FINDINGS: N`, where N is the number of actionable findings. Use one space after the colon. Then give exactly N unindented numbered findings, one per entry, numbered sequentially from 1 through N; any continuation lines must be indented. Do not include unnumbered top-level prose or a preamble. If there are no actionable findings, write `FINDINGS: 0` followed by exactly three unindented numbered checks performed, numbered 1 through 3, one per line, with no other text.';

export function usage() {
  return (
    'Usage: node scripts/free-review-batch.mjs --prompts <dir-or-files...> --out-dir <dir>\n' +
    `       [--concurrency N (default ${DEFAULT_CONCURRENCY}, max ${MAX_CONCURRENCY})] [--retries R (default ${DEFAULT_RETRIES}, max ${MAX_RETRIES})]\n` +
    `       [--provider ID (default ${DEFAULT_PROVIDER})] [--model ID (default ${DEFAULT_MODEL})] [--max-tokens N (default ${DEFAULT_MAX_TOKENS})]\n` +
    '       [--response-format text|findings (default text); findings appends and validates a FINDINGS: N output contract]\n' +
    `A directory contributes its ${PROMPT_EXTENSION} files. Each prompt X runs through scripts/free-model-pool.mjs and writes X.out in --out-dir.\n` +
    'Writes summary.json and, last, done.flag, both carrying a run id. Takes --out-dir exclusively (use a fresh one per run).\n' +
    'Exits non-zero if any job failed. Prompt contents are never printed.\n'
  );
}

function parseInteger(value, name, min, max, errors) {
  if (!/^\d+$/.test(value ?? '')) {
    errors.push(`${name} must be an integer from ${min} to ${max}.`);
    return undefined;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    errors.push(`${name} must be an integer from ${min} to ${max}.`);
    return undefined;
  }
  return number;
}

/** Pure argument parsing. Returns `{ help }` or `{ errors }` or `{ options }`. */
export function parseArgs(argv) {
  const errors = [];
  const options = {
    prompts: [],
    outDir: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    retries: DEFAULT_RETRIES,
    provider: DEFAULT_PROVIDER,
    model: DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    responseFormat: 'text',
  };
  const scalarFlags = new Set([
    '--out-dir',
    '--concurrency',
    '--retries',
    '--provider',
    '--model',
    '--max-tokens',
    '--response-format',
  ]);
  const tokens = [];
  for (const arg of argv) {
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (equals > 0) tokens.push(arg.slice(0, equals), arg.slice(equals + 1));
    else tokens.push(arg);
  }
  if (tokens.includes('--help') || tokens.includes('-h')) return { help: true };

  const seen = new Set();
  for (let index = 0; index < tokens.length; index += 1) {
    const flag = tokens[index];
    if (flag === '--prompts') {
      while (index + 1 < tokens.length && !tokens[index + 1].startsWith('--')) {
        index += 1;
        options.prompts.push(tokens[index]);
      }
      seen.add(flag);
      continue;
    }
    if (!scalarFlags.has(flag)) {
      errors.push(`Unknown argument: ${flag.startsWith('--') ? flag : 'positional values need --prompts'}.`);
      // Skip the unknown flag's own value so it is not reported a second time.
      if (flag.startsWith('--') && tokens[index + 1] !== undefined && !tokens[index + 1].startsWith('--')) index += 1;
      continue;
    }
    if (seen.has(flag)) errors.push(`${flag} was given more than once.`);
    seen.add(flag);
    const value = tokens[index + 1];
    if (value === undefined || (value.startsWith('--') && value.length > 2)) {
      errors.push(`${flag} needs a value.`);
      continue;
    }
    index += 1;
    switch (flag) {
      case '--out-dir':
        options.outDir = value;
        break;
      case '--concurrency':
        options.concurrency = parseInteger(value, '--concurrency', 1, MAX_CONCURRENCY, errors) ?? options.concurrency;
        break;
      case '--retries':
        options.retries = parseInteger(value, '--retries', 0, MAX_RETRIES, errors) ?? options.retries;
        break;
      case '--max-tokens':
        options.maxTokens =
          parseInteger(value, '--max-tokens', 1, MAX_FREE_COMPLETION_MAX_TOKENS, errors) ?? options.maxTokens;
        break;
      case '--provider':
        if (!/^[A-Za-z0-9_-]+$/.test(value)) errors.push('--provider must be a provider ID such as kilo.');
        else options.provider = value;
        break;
      case '--model':
        if (!/^[A-Za-z0-9_./:-]+$/.test(value)) errors.push('--model must be a model ID.');
        else options.model = value;
        break;
      case '--response-format':
        if (value !== 'text' && value !== 'findings') {
          errors.push('--response-format must be text or findings.');
        } else options.responseFormat = value;
        break;
      default:
        break;
    }
  }
  if (options.prompts.length === 0) errors.push('--prompts needs at least one directory or file.');
  if (!options.outDir) errors.push('--out-dir is required.');
  return errors.length > 0 ? { errors } : { options };
}

/**
 * Expands directories into their prompt files, in sorted order, and drops duplicates.
 * `fs` is injectable: `{ stat, readdir }` from node:fs/promises.
 */
export async function resolvePromptFiles(inputs, { stat = fsPromises.stat, readdir = fsPromises.readdir } = {}) {
  const files = [];
  const seen = new Set();
  for (const input of inputs) {
    const absolute = resolve(input);
    let info;
    try {
      info = await stat(absolute);
    } catch {
      throw new Error(`Prompt path does not exist: ${input}`);
    }
    const found = [];
    if (info.isDirectory()) {
      const names = (await readdir(absolute)).filter((name) => extname(name) === PROMPT_EXTENSION).sort();
      for (const name of names) found.push(join(absolute, name));
    } else {
      found.push(absolute);
    }
    for (const file of found) {
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
    }
  }
  if (files.length === 0) throw new Error(`No ${PROMPT_EXTENSION} prompt files were found.`);
  return files;
}

/** One unique, filesystem-safe job name per prompt file (`X.txt` becomes `X`). */
export function assignJobNames(files) {
  const used = new Set();
  return files.map((file) => {
    const extension = extname(file);
    const raw = basename(file, extension).replace(/[^A-Za-z0-9._-]/g, '_') || 'prompt';
    let name = raw;
    for (let suffix = 2; used.has(name); suffix += 1) name = `${raw}-${suffix}`;
    used.add(name);
    return { name, promptFile: file };
  });
}

export function withFindingsFormat(prompt) {
  return `${String(prompt ?? '').trimEnd()}\n\n${FINDINGS_FORMAT_INSTRUCTION}\n`;
}

/** The environment for one job: private copies of both state files that the pool reads. */
export function buildJobEnv(baseEnv, stateDir, jobName) {
  return {
    ...baseEnv,
    FREE_MODEL_QUARANTINE_FILE: join(stateDir, `${jobName}.quarantine.json`),
    FREE_MODEL_POOL_STATE_FILE: join(stateDir, `${jobName}.pool-state.json`),
  };
}

export function buildPoolArgs({ promptFile, provider, model, maxTokens }, poolScript = POOL_SCRIPT) {
  return [
    poolScript,
    '--prompt-file',
    promptFile,
    '--provider',
    provider,
    '--model',
    model,
    '--max-tokens',
    String(maxTokens),
  ];
}

const truncate = (value) => (value.length > MAX_DETAIL_CHARS ? `${value.slice(0, MAX_DETAIL_CHARS)}...` : value);

/**
 * Splits the pool's stdout into header and completion body. The header is the `[source/model]`
 * line through the first blank line; a header with nothing after it has no body.
 */
export function splitCompletion(stdout) {
  const text = String(stdout ?? '').replace(/\r\n?/g, '\n');
  if (!text.startsWith('[')) return { header: null, body: text.trim() };
  const blank = text.indexOf('\n\n');
  if (blank < 0) return { header: text.trim(), body: '' };
  return { header: text.slice(0, blank).trim(), body: text.slice(blank + 2).trim() };
}

/**
 * Decides whether one attempt produced a usable completion.
 * Returns `{ ok: true, bytes }` or `{ ok: false, reason, detail }` with reason one of
 * `timeout`, `lock`, `error-line`, `error`, `tool-call`, `empty`, `truncated` or
 * `incomplete-format`.
 */
export function classifyOutput({
  code = 0,
  signal = null,
  stdout = '',
  stderr = '',
  timedOut = false,
  spawnError = null,
  responseFormat = 'text',
} = {}) {
  if (spawnError) return { ok: false, reason: 'error', detail: truncate(`could not start: ${spawnError}`) };
  if (timedOut) return { ok: false, reason: 'timeout', detail: 'killed after the batch hard timeout' };
  const { header, body } = splitCompletion(stdout);
  // Only transport text is scanned for pool errors: a review that quotes an error message is
  // still a review. With a completion header that is the header and stderr; without one, all output.
  const transport = header === null ? `${stdout}\n${stderr}` : `${header}\n${stderr}`;
  if (LOCK_PATTERN.test(transport)) return { ok: false, reason: 'lock', detail: 'quarantine or pool state lock held' };
  if (header !== null && LENGTH_CUTOFF_PATTERN.test(header)) {
    return { ok: false, reason: 'truncated', detail: 'provider reported a length-limited completion' };
  }
  const errorLine = ERROR_LINE_PATTERN.exec(transport);
  if (errorLine) {
    if (LENGTH_CUTOFF_PATTERN.test(errorLine[0])) {
      return { ok: false, reason: 'truncated', detail: truncate(errorLine[0]) };
    }
    return {
      ok: false,
      reason: TIMEOUT_PATTERN.test(errorLine[0]) ? 'timeout' : 'error-line',
      detail: truncate(errorLine[0]),
    };
  }
  if (code !== 0 || signal) {
    return { ok: false, reason: 'error', detail: signal ? `terminated by ${signal}` : `exit code ${code}` };
  }
  if (header === null) {
    return String(stdout ?? '').trim() === ''
      ? { ok: false, reason: 'empty', detail: 'no output' }
      : { ok: false, reason: 'error', detail: 'output has no completion header' };
  }
  if (body === '') return { ok: false, reason: 'empty', detail: 'header only, no completion text' };
  // A model that answered with a tool call (it cannot run tools here) produced no review.
  if (/^\s*\{\s*"tool"\s*:/.test(body)) {
    return { ok: false, reason: 'tool-call', detail: 'completion is a tool call, not a review' };
  }
  if (responseFormat === 'findings') {
    const headerLine = body.split('\n', 1)[0] ?? '';
    const match = /^FINDINGS: (\d+)$/.exec(headerLine);
    if (!match) return { ok: false, reason: 'incomplete-format', detail: 'expected first line: FINDINGS: N' };
    const declaredCount = Number(match[1]);
    if (!Number.isSafeInteger(declaredCount) || String(declaredCount) !== match[1]) {
      return { ok: false, reason: 'incomplete-format', detail: 'N must be a canonical safe integer' };
    }
    const lines = body
      .split('\n')
      .slice(1)
      .filter((line) => line.trim() !== '');
    const numberedEntry = /^(\d+)[.)] \S/;
    if (declaredCount === 0) {
      const checks = lines.map((line) => numberedEntry.exec(line));
      if (checks.length !== 3 || checks.some((check, index) => !check || check[1] !== String(index + 1))) {
        return {
          ok: false,
          reason: 'incomplete-format',
          detail: 'FINDINGS: 0 requires checks numbered 1, 2, and 3',
        };
      }
    } else {
      const numberedFindings = [];
      let hasMalformedTopLevelLine = false;
      for (const line of lines) {
        const finding = numberedEntry.exec(line);
        if (finding) numberedFindings.push(finding[1]);
        else if (!/^[ \t]/.test(line) || numberedFindings.length === 0) hasMalformedTopLevelLine = true;
      }
      if (numberedFindings.length !== declaredCount) {
        return {
          ok: false,
          reason: 'incomplete-format',
          detail: `declared ${match[1]} findings but found ${numberedFindings.length} numbered entries`,
        };
      }
      if (numberedFindings.some((number, index) => number !== String(index + 1))) {
        return {
          ok: false,
          reason: 'incomplete-format',
          detail: `numbered findings must run sequentially from 1 to ${declaredCount}`,
        };
      }
      if (hasMalformedTopLevelLine) {
        return {
          ok: false,
          reason: 'incomplete-format',
          detail: 'findings mode permits only numbered top-level entries and indented continuations',
        };
      }
    }
  }
  const bytes = Buffer.byteLength(body, 'utf8');
  if (!/\p{L}/u.test(body) || (bytes < MIN_COMPLETION_BODY_BYTES && !SHORT_ANSWER.test(body))) {
    return { ok: false, reason: 'empty', detail: `completion is ${bytes} bytes` };
  }
  return { ok: true, bytes };
}

/** Runs `worker(item, index)` over `items` with at most `limit` in flight; results keep input order. */
export async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        try {
          results[index] = await worker(items[index], index);
        } catch (error) {
          results[index] = { error: error instanceof Error ? error.message : String(error) };
        }
      }
    })
  );
  return results;
}

/** Runs one job, retrying failed attempts. `spawnJob` is injectable and must not reject. */
export async function runJob(
  job,
  {
    options,
    stateDir,
    baseEnv,
    spawnJob,
    sleep = () => Promise.resolve(),
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    now = Date.now,
  }
) {
  const started = now();
  const env = buildJobEnv(baseEnv, stateDir, job.name);
  const args = buildPoolArgs({ promptFile: job.poolPromptFile ?? job.promptFile, ...options });
  const maxAttempts = options.retries + 1;
  let last = { code: null, signal: null, stdout: '', stderr: '', timedOut: false, spawnError: null };
  let verdict;
  let attempts = 0;
  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      last = await spawnJob({ command: process.execPath, args, env, timeoutMs: JOB_HARD_TIMEOUT_MS });
    } catch (error) {
      last = { ...last, stdout: '', stderr: '', spawnError: error instanceof Error ? error.message : String(error) };
    }
    verdict = classifyOutput({ ...last, responseFormat: options.responseFormat ?? 'text' });
    if (verdict.ok) break;
    if (attempts < maxAttempts) await sleep(retryDelayMs);
  }
  return { job, attempts, verdict, output: last, durationMs: now() - started };
}

export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function summarizeResult(result, outFile) {
  const { job, attempts, verdict, durationMs } = result;
  return {
    name: job.name,
    promptFile: job.promptFile,
    promptSha256: job.promptSha256 ?? null,
    submittedPromptSha256: job.submittedPromptSha256 ?? job.promptSha256 ?? null,
    outFile,
    outputSha256: sha256(result.output.stdout ?? ''),
    status: verdict.ok ? 'ok' : 'failed',
    reason: verdict.ok ? null : verdict.reason,
    detail: verdict.ok ? null : verdict.detail,
    attempts,
    bytes: verdict.ok ? verdict.bytes : Buffer.byteLength(result.output.stdout ?? '', 'utf8'),
    durationMs,
  };
}

export function formatTable(entries) {
  const rows = entries.map((entry) => [
    entry.name,
    entry.status,
    entry.reason ?? '-',
    String(entry.attempts),
    `${entry.bytes}B`,
    `${(entry.durationMs / 1000).toFixed(1)}s`,
  ]);
  const header = ['job', 'status', 'reason', 'attempts', 'output', 'time'];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  const render = (row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column]))
      .join('  ')
      .trimEnd();
  return [render(header), ...rows.map(render)].join('\n');
}

/**
 * Runs the whole batch. Everything with a side effect is injectable: `spawnJob`, the
 * filesystem operations, the clock, the sleep and the run id, so tests need no process or network.
 *
 * BINDING. A run takes `--out-dir` exclusively through `OUT_DIR_LOCK` (created with `wx`), so a
 * second run on the same directory refuses to start instead of overwriting this one's outputs.
 * Every prompt and output is recorded by SHA-256 with the run id; before the summary is written,
 * each prompt and output file is read back and compared, and a mismatch fails that job
 * (`prompt-changed` or `output-changed`). `summary.json` and `done.flag` carry the run id, so a
 * reader can check that a summary belongs to the run it started.
 */
export async function runBatch(
  options,
  {
    spawnJob,
    fs = fsPromises,
    baseEnv = process.env,
    tempRoot = tmpdir(),
    now = Date.now,
    sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    log = () => {},
    runId = randomUUID(),
    pid = process.pid,
  } = {}
) {
  const outDir = resolve(options.outDir);
  const files = await resolvePromptFiles(options.prompts, fs);
  const jobs = assignJobNames(files);
  await fs.mkdir(outDir, { recursive: true });
  const lockFile = join(outDir, OUT_DIR_LOCK);
  try {
    await fs.writeFile(lockFile, `${JSON.stringify({ runId, pid })}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    throw new Error(
      `Output directory ${outDir} is in use by another batch run (${lockFile} exists). ` +
        'Use a fresh --out-dir per run; delete the lock only after checking that no run is still writing there.'
    );
  }
  let stateDir;
  try {
    // A flag or summary from an earlier run would otherwise read as this run's completion.
    await fs.rm(join(outDir, 'done.flag'), { force: true });
    await fs.rm(join(outDir, 'summary.json'), { force: true });
    for (const job of jobs) {
      const prompt = await fs.readFile(job.promptFile, 'utf8');
      job.promptSha256 = sha256(prompt);
      job.sourcePrompt = prompt;
    }
    stateDir = await fs.mkdtemp(join(tempRoot, 'free-review-batch-'));
    for (const job of jobs) {
      const submittedPrompt =
        options.responseFormat === 'findings' ? withFindingsFormat(job.sourcePrompt) : job.sourcePrompt;
      job.submittedPromptSha256 = sha256(submittedPrompt);
      if (options.responseFormat === 'findings') {
        job.poolPromptFile = join(stateDir, `${job.name}.prompt.txt`);
        await fs.writeFile(job.poolPromptFile, submittedPrompt, 'utf8');
      }
    }
    const started = now();
    const results = await runWithConcurrency(jobs, options.concurrency, async (job) => {
      const result = await runJob(job, { options, stateDir, baseEnv, spawnJob, sleep, retryDelayMs, now });
      const outFile = join(outDir, `${job.name}.out`);
      await fs.writeFile(outFile, result.output.stdout ?? '', 'utf8');
      const stderrText = result.verdict.ok ? '' : (result.output.stderr ?? '');
      if (stderrText) await fs.writeFile(join(outDir, `${job.name}.err`), stderrText, 'utf8');
      const entry = summarizeResult(result, outFile);
      log(entry);
      return entry;
    });
    const entries = results.map((entry, index) =>
      entry.error === undefined
        ? entry
        : {
            name: jobs[index].name,
            promptFile: jobs[index].promptFile,
            promptSha256: jobs[index].promptSha256 ?? null,
            outFile: join(outDir, `${jobs[index].name}.out`),
            outputSha256: null,
            status: 'failed',
            reason: 'error',
            detail: truncate(entry.error),
            attempts: 0,
            bytes: 0,
            durationMs: 0,
          }
    );
    for (const entry of entries) {
      if (entry.status !== 'ok') continue;
      const job = jobs.find((candidate) => candidate.name === entry.name);
      const readBack = async (path) => {
        try {
          return sha256(await fs.readFile(path, 'utf8'));
        } catch {
          return null;
        }
      };
      if ((await readBack(entry.promptFile)) !== entry.promptSha256) {
        Object.assign(entry, {
          status: 'failed',
          reason: 'prompt-changed',
          detail: 'prompt file changed during the run',
        });
      } else if (job.poolPromptFile && (await readBack(job.poolPromptFile)) !== job.submittedPromptSha256) {
        Object.assign(entry, {
          status: 'failed',
          reason: 'submitted-prompt-changed',
          detail: 'submitted prompt file changed during the run',
        });
      } else if ((await readBack(entry.outFile)) !== entry.outputSha256) {
        Object.assign(entry, {
          status: 'failed',
          reason: 'output-changed',
          detail: "output file no longer holds this run's completion",
        });
      }
    }
    const failed = entries.filter((entry) => entry.status !== 'ok').length;
    const summary = {
      runId,
      model: options.model,
      provider: options.provider,
      concurrency: options.concurrency,
      retries: options.retries,
      responseFormat: options.responseFormat ?? 'text',
      total: entries.length,
      ok: entries.length - failed,
      failed,
      durationMs: now() - started,
      jobs: entries,
    };
    await fs.writeFile(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    // Written last: its presence means every other file in the directory is final.
    await fs.writeFile(
      join(outDir, 'done.flag'),
      failed === 0 ? `done ok run=${runId}\n` : `done failed=${failed} run=${runId}\n`,
      'utf8'
    );
    return { summary, entries };
  } finally {
    if (stateDir) await fs.rm(stateDir, { recursive: true, force: true });
    await fs.rm(lockFile, { force: true });
  }
}

/**
 * Default spawner: runs `command args` with captured, size-capped output, and kills the
 * whole process group when `timeoutMs` passes. Never rejects.
 */
export function spawnPoolProcess(
  { command, args, env, timeoutMs },
  { spawnImpl = spawn, platform = process.platform } = {}
) {
  return new Promise((resolveResult) => {
    const chunks = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    const limits = { stdout: MAX_CAPTURED_STDOUT_BYTES, stderr: MAX_CAPTURED_STDERR_BYTES };
    let timedOut = false;
    let settled = false;
    let killTimer;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolveResult({
        code: null,
        signal: null,
        timedOut,
        spawnError: null,
        ...result,
        stdout: Buffer.concat(chunks.stdout).toString('utf8'),
        stderr: Buffer.concat(chunks.stderr).toString('utf8'),
      });
    };
    let child;
    try {
      child = spawnImpl(command, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      finish({ spawnError: error.message });
      return;
    }
    const signalGroup = (signal) => {
      try {
        if (platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch {
        // The process is already gone.
      }
    };
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', (chunk) => {
        const room = limits[stream] - sizes[stream];
        if (room > 0) chunks[stream].push(chunk.byteLength <= room ? chunk : chunk.subarray(0, room));
        sizes[stream] += chunk.byteLength;
      });
    }
    timer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS);
    }, timeoutMs);
    child.once('error', (error) => finish({ spawnError: error.message }));
    child.once('close', (code, signal) => finish({ code, signal }));
  });
}

export async function main(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, ...deps } = {}
) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    stdout.write(usage());
    return 0;
  }
  if (parsed.errors) {
    stderr.write(`${parsed.errors.join('\n')}\n${usage()}`);
    return 2;
  }
  let outcome;
  try {
    outcome = await runBatch(parsed.options, { spawnJob: spawnPoolProcess, ...deps });
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const { summary, entries } = outcome;
  stdout.write(`${formatTable(entries)}\n`);
  stdout.write(
    `${summary.ok}/${summary.total} ok, ${summary.failed} failed. Summary: ${join(resolve(parsed.options.outDir), 'summary.json')}\n`
  );
  return summary.failed === 0 ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
