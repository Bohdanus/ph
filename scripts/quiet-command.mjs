#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { resolveCommandShim } from './lib/windows-command-shim.mjs';

const GIT_REPOSITORY_CONTEXT = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];
const MAX_CAPTURE_BYTES = 1024 * 1024;
// A failing run's cause is usually at the END of its output (the summary, the last error), so
// keeping only the first megabyte discards exactly the part that is needed. Keep the start for
// context and the end for the cause; what falls between is dropped and counted.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = MAX_CAPTURE_BYTES - HEAD_BYTES - 512;

const MAX_FAILED_FILES = 200;
// Vitest's default reporter prints ` FAIL  path/to/file.test.ts > suite > name` per failing test.
const FAIL_LINE = /^\s*FAIL\s+(\S+\.(?:test|spec)\.\S+?)(?:\s+>|\s*$)/;
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Collects the distinct test files named on `FAIL` lines across the WHOLE stream, line by line, so a
 * failure that falls in the part BoundedCapture drops is still listed at the end of a failing run.
 */
export class FailedFileCollector {
  constructor() {
    this.files = new Set();
    this.carry = '';
  }

  append(chunk) {
    const text = this.carry + chunk.toString('utf8');
    const lines = text.split('\n');
    this.carry = lines.pop() ?? '';
    if (this.carry.length > 4096) this.carry = '';
    for (const line of lines) this.#scan(line);
  }

  #scan(line) {
    if (this.files.size >= MAX_FAILED_FILES) return;
    const match = FAIL_LINE.exec(line.replace(ANSI, ''));
    if (match) this.files.add(match[1]);
  }

  /** The summary block for a failing run, or an empty string when no failing file was named. */
  summary() {
    if (this.carry !== '') this.#scan(this.carry);
    this.carry = '';
    if (this.files.size === 0) return '';
    const more = this.files.size >= MAX_FAILED_FILES ? ' (list capped)' : '';
    return `\nquiet-command: failing test files (${this.files.size})${more}:\n${[...this.files].map((f) => `  ${f}`).join('\n')}\n`;
  }
}

/** Bounded capture: the first HEAD_BYTES, then a ring holding the most recent TAIL_BYTES. */
export class BoundedCapture {
  constructor() {
    this.head = Buffer.allocUnsafe(HEAD_BYTES);
    this.headLength = 0;
    this.tail = Buffer.allocUnsafe(TAIL_BYTES);
    this.tailLength = 0;
    this.tailStart = 0;
    this.total = 0;
  }

  append(chunk) {
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.total += bytes.length;
    const intoHead = Math.min(bytes.length, HEAD_BYTES - this.headLength);
    if (intoHead > 0) {
      bytes.copy(this.head, this.headLength, 0, intoHead);
      this.headLength += intoHead;
      bytes = bytes.subarray(intoHead);
    }
    if (bytes.length === 0) return;
    if (bytes.length >= TAIL_BYTES) {
      bytes.copy(this.tail, 0, bytes.length - TAIL_BYTES);
      this.tailLength = TAIL_BYTES;
      this.tailStart = 0;
      return;
    }
    let writeAt = (this.tailStart + this.tailLength) % TAIL_BYTES;
    for (let offset = 0; offset < bytes.length;) {
      const count = Math.min(bytes.length - offset, TAIL_BYTES - writeAt);
      bytes.copy(this.tail, writeAt, offset, offset + count);
      offset += count;
      writeAt = (writeAt + count) % TAIL_BYTES;
    }
    const overflow = this.tailLength + bytes.length - TAIL_BYTES;
    if (overflow > 0) {
      this.tailStart = (this.tailStart + overflow) % TAIL_BYTES;
      this.tailLength = TAIL_BYTES;
    } else {
      this.tailLength += bytes.length;
    }
  }

  get truncated() {
    return this.total > this.headLength + this.tailLength;
  }

  /** Everything kept, in order, with a marker where bytes were dropped. */
  toBuffer() {
    const tail = Buffer.concat([
      this.tail.subarray(this.tailStart, Math.min(this.tailStart + this.tailLength, TAIL_BYTES)),
      this.tail.subarray(0, Math.max(0, this.tailStart + this.tailLength - TAIL_BYTES)),
    ]);
    const head = this.head.subarray(0, this.headLength);
    if (!this.truncated) return Buffer.concat([head, tail]);
    const dropped = this.total - this.headLength - this.tailLength;
    const marker = Buffer.from(
      `\n[quiet-command: output truncated after ${MAX_CAPTURE_BYTES} bytes]\n` +
        `[quiet-command: ${dropped} bytes omitted here; the end of the output follows]\n`
    );
    return Buffer.concat([head, marker, tail]);
  }
}

export function runQuiet(command, args, { cwd = process.cwd(), env = process.env } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...env };
    for (const key of GIT_REPOSITORY_CONTEXT) delete childEnv[key];

    // Git exports these for hooks; nested test repositories must resolve their own git dirs and indexes.
    let invocation;
    try {
      invocation = resolveCommandShim(command, args, { env: childEnv, cwd });
    } catch (error) {
      process.stderr.write(`quiet-command: ${error.message}\n`);
      resolve(2);
      return;
    }
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env: childEnv,
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: false,
      ...invocation.spawnOptions,
    });
    const output = new BoundedCapture();
    const failed = new FailedFileCollector();
    let finished = false;

    const capture = (chunk) => {
      output.append(chunk);
      failed.append(chunk);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);

    const finish = (code, signal, error) => {
      if (finished) return;
      finished = true;
      const status = code ?? (signal ? 1 : 0);
      if (error) capture(Buffer.from(`${error.message}\n`));
      if (status !== 0) {
        process.stderr.write(output.toBuffer());
        process.stderr.write(failed.summary());
      }
      resolve(status);
    };

    child.once('error', (error) => finish(1, 1, error));
    child.once('close', (code, signal) => finish(code ?? (signal ? 1 : 0), signal));
  });
}

if (isEntryPoint(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    process.stderr.write('quiet-command: expected a command\n');
    process.exitCode = 2;
  } else {
    const status = await runQuiet(command, args);
    process.exitCode = status > 255 ? 1 : status;
  }
}
