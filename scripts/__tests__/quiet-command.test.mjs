import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', 'quiet-command.mjs');

vi.setConfig({ testTimeout: 15_000 });

function run(command, ...args) {
  return spawnSync(process.execPath, [SCRIPT, command, ...args], {
    encoding: 'buffer',
    maxBuffer: 3 * 1024 * 1024,
  });
}

describe('quiet-command', () => {
  it('discards stdout and stderr from a successful command', () => {
    const result = run(process.execPath, '-e', "process.stdout.write('out'); process.stderr.write('err')");

    expect(result.status).toBe(0);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe('');
  });

  it('preserves the exact nonzero exit code of a failing command', () => {
    const result = run(process.execPath, '-e', 'process.exit(7)');

    expect(result.status).toBe(7);
    expect(result.stderr.toString()).toBe('');
  });

  it('replays captured output when a command fails', () => {
    const result = run(
      process.execPath,
      '-e',
      "process.stdout.write('out'); process.stderr.write('err'); process.exit(7)"
    );

    expect(result.status).toBe(7);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('out');
    expect(result.stderr.toString()).toContain('err');
  });

  it('bounds combined failure output and reports when it is truncated', () => {
    const maxCaptureBytes = 1024 * 1024;
    const code =
      'process.stdout.write(Buffer.alloc(600 * 1024, 97)); ' +
      'process.stderr.write(Buffer.alloc(600 * 1024, 98)); ' +
      'process.exitCode = 1;';
    const result = run(process.execPath, '-e', code);

    expect(result.status).toBe(1);
    expect(result.stdout).toEqual(Buffer.alloc(0));
    expect(result.stderr.byteLength).toBeLessThanOrEqual(maxCaptureBytes + 100);
    expect(result.stderr.toString('utf8')).toContain(
      `[quiet-command: output truncated after ${maxCaptureBytes} bytes]`
    );
  });

  it('replays failure diagnostics with byte-exact UTF-8', () => {
    const result = run(process.execPath, '-e', 'process.stderr.write(Buffer.from([0xe2,0x82,0xac])); process.exit(1)');

    expect(result.status).toBe(1);
    expect(result.stderr).toEqual(Buffer.from([0xe2, 0x82, 0xac]));
  });

  it('preserves split UTF-8 sequences across chunks', () => {
    const result = run(
      process.execPath,
      '-e',
      'process.stderr.write(Buffer.from([0xe2])); setImmediate(() => { process.stderr.write(Buffer.from([0x82,0xac])); process.exit(1); })'
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toEqual(Buffer.from([0xe2, 0x82, 0xac]));
  });

  it('clears repository context inherited from a git hook before starting a gate', () => {
    const variables = [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_COMMON_DIR',
      'GIT_PREFIX',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    ];
    const env = {
      ...process.env,
      ...Object.fromEntries(variables.map((key) => [key, `/fixture/${key}`])),
    };
    const script =
      `const keys = ${JSON.stringify(variables)}; ` +
      'process.stdout.write(JSON.stringify(keys.filter((key) => process.env[key] !== undefined))); ' +
      'process.exit(1);';
    const result = spawnSync(process.execPath, [SCRIPT, process.execPath, '-e', script], {
      encoding: 'buffer',
      maxBuffer: 1024 * 1024,
      env,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toEqual(Buffer.from('[]'));
  });

  it('reports spawn errors with a nonzero status', () => {
    const result = run('this-command-does-not-exist-xyz');

    expect(result.status).toBe(1);
  });

  it.skipIf(process.platform !== 'win32')('preserves .cmd argument boundaries without enabling shell parsing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quiet command (test)-'));
    const command = join(directory, 'fake.cmd');
    const script = join(directory, 'fake.cjs');
    const args = ['argument with spaces', 'C:\\tmp\\'];
    writeFileSync(script, `process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(7);\n`);
    writeFileSync(command, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);

    try {
      const result = run(command, ...args);
      expect(result.status).toBe(7);
      expect(result.stderr.toString()).toContain(JSON.stringify(args));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('rejects shell metacharacters before a .cmd shim can run', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quiet command injection-'));
    const command = join(directory, 'fake.cmd');
    const marker = join(directory, 'launched.txt');
    writeFileSync(command, `@echo off\r\necho launched > "${marker}"\r\n`);

    try {
      const result = run(command, '& echo injected');
      expect(result.status).toBe(2);
      expect(result.stderr.toString()).toContain('cannot be passed safely');
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('routes failure output to stderr and leaves stdout empty', () => {
    const result = run(
      process.execPath,
      '-e',
      "process.stdout.write('stdout-msg'); process.stderr.write('stderr-msg'); process.exit(2)"
    );

    expect(result.status).toBe(2);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('stdout-msg');
    expect(result.stderr.toString()).toContain('stderr-msg');
  });
});

describe('quiet-command failure output past the capture limit', () => {
  it('keeps the END of the output, where a failing run reports its cause', () => {
    const code =
      "process.stdout.write('FIRST-LINE\\n'); " +
      'for (let i = 0; i < 40; i++) process.stdout.write(Buffer.alloc(64 * 1024, 120)); ' +
      "process.stdout.write('\\nROOT-CAUSE: the final summary line\\n'); " +
      'process.exitCode = 1;';
    const result = run(process.execPath, '-e', code);
    const text = result.stderr.toString('utf8');

    expect(result.status).toBe(1);
    expect(text).toContain('FIRST-LINE');
    expect(text).toContain('ROOT-CAUSE: the final summary line');
    expect(text).toContain('output truncated after 1048576 bytes');
    expect(result.stderr.byteLength).toBeLessThanOrEqual(1024 * 1024 + 100);
  });

  it('replays output exactly, in order, when it fits', () => {
    // One stream: stdout and stderr are separate pipes, so their relative order is not defined.
    const code =
      "process.stdout.write('a'); process.stdout.write('b'); process.stdout.write('c'); process.exitCode = 3;";
    const result = run(process.execPath, '-e', code);

    expect(result.status).toBe(3);
    expect(result.stderr.toString('utf8')).toBe('abc');
  });

  it('lists each failing test file once, after the replayed output of a failing run', () => {
    const script = [
      "console.log(' FAIL  src/a/one.test.ts > suite > first');",
      "console.log('\\u001b[31m FAIL \\u001b[39m src/a/one.test.ts > suite > second');",
      "console.log(' FAIL  scripts/__tests__/two.test.mjs');",
      "console.log('not a failure line: FAIL  src/x.test.ts mentioned mid-line');",
      'process.exit(1)',
    ].join(';');
    const result = run(process.execPath, '-e', script);
    const text = result.stderr.toString();

    expect(result.status).toBe(1);
    expect(text).toContain('quiet-command: failing test files (2):');
    const summary = text.slice(text.indexOf('quiet-command: failing test files'));
    expect(summary).toBe(
      'quiet-command: failing test files (2):\n  src/a/one.test.ts\n  scripts/__tests__/two.test.mjs\n'
    );
  });

  it('prints no failing-files block for a failure that names no test file', () => {
    const result = run(process.execPath, '-e', "console.log('boom'); process.exit(3)");

    expect(result.status).toBe(3);
    expect(result.stderr.toString()).not.toContain('failing test files');
  });

  it('still lists a failure that the bounded capture dropped from the middle of a long run', () => {
    const script =
      "const line = 'y'.repeat(1000); for (let i = 0; i < 200; i++) console.log(line); console.log(' FAIL  src/middle.test.ts > x'); for (let i = 0; i < 4000; i++) console.log(line); process.exitCode = 1";
    const result = run(process.execPath, '-e', script);
    const text = result.stderr.toString();

    expect(text).toContain('bytes omitted here');
    expect(text).not.toContain(' FAIL  src/middle.test.ts');
    expect(text.endsWith('  src/middle.test.ts\n')).toBe(true);
  });
});
