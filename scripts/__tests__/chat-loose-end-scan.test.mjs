import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

// Spawns the Python scanner tests: the cost is a Python start-up per run, not computation.
// About 0.3 s on a warm macOS machine (2026-12-10); a cold Windows Python start is far slower.
vi.setConfig({ testTimeout: 30_000 });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PYTHON_TEST = resolve(REPO_ROOT, '.skills/chat-loose-end-scan/test_scan.py');
const PYTHON_VERSION_CHECK = 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)';

function runPythonTest({ spawn, platform = process.platform } = {}) {
  const commands =
    platform === 'win32'
      ? [
          ['py', ['-3']],
          ['python', []],
        ]
      : [
          ['python3', []],
          ['python', []],
        ];
  let lastFailure;
  const options = {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  };
  for (const [command, prefixArgs] of commands) {
    const probeArgs = [...prefixArgs, '-c', PYTHON_VERSION_CHECK];
    const probe = spawn ? spawn(command, probeArgs, options) : spawnSync(command, probeArgs, options);
    if (probe.error?.code === 'ENOENT' || probe.error?.code === 'EACCES') {
      lastFailure = probe;
      continue;
    }
    if (probe.error) {
      lastFailure = probe;
      continue;
    }
    if (probe.status !== 0) {
      const reason = probe.signal
        ? `${command} was terminated by ${probe.signal}.`
        : `${command} did not provide Python 3.7 or newer.`;
      lastFailure = {
        ...probe,
        stderr: `${probe.stderr ?? ''}\n${reason}`,
      };
      continue;
    }
    const testArgs = [...prefixArgs, PYTHON_TEST];
    const result = spawn ? spawn(command, testArgs, options) : spawnSync(command, testArgs, options);
    if (result.error?.code === 'ENOENT' || result.error?.code === 'EACCES') {
      lastFailure = result;
      continue;
    }
    if (result.error) {
      lastFailure = result;
      continue;
    }
    return result;
  }
  return (
    lastFailure ?? {
      error: new Error('No usable Python 3.7 or newer interpreter found.'),
      status: null,
      stdout: '',
      stderr: '',
    }
  );
}

describe('chat loose-end scanner SQL', () => {
  it('tries another interpreter when the preferred executable cannot start', () => {
    const calls = [];
    const spawn = (command, args) => {
      calls.push({ command, args });
      if (command === 'py') {
        return { error: Object.assign(new Error('blocked'), { code: 'EPERM' }), status: null, stdout: '', stderr: '' };
      }
      if (args.includes('-c')) return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: 'Ran 19 tests in 0.1s', stderr: '' };
    };

    const result = runPythonTest({ spawn, platform: 'win32' });

    expect(result.status).toBe(0);
    expect(calls.map(({ command }) => command)).toEqual(['py', 'python', 'python']);
  });

  it('preserves signal diagnostics from a terminated Python version probe', () => {
    const spawn = () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' });

    const result = runPythonTest({ spawn, platform: 'win32' });

    expect(result.status).toBeNull();
    expect(result.signal).toBe('SIGKILL');
    expect(result.stderr).toContain('python was terminated by SIGKILL.');
  });

  it('does not retry Python tests that ran and failed', () => {
    const calls = [];
    const spawn = (command, args) => {
      calls.push({ command, args });
      if (args.includes('-c')) return { status: 0, stdout: '', stderr: '' };
      return { status: 1, signal: null, stdout: 'Ran 19 tests', stderr: 'one failed' };
    };

    const result = runPythonTest({ spawn, platform: 'win32' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('one failed');
    expect(calls.map(({ command }) => command)).toEqual(['py', 'py']);
  });

  it('keeps the canonical and generated runtime copies byte-identical', () => {
    const copies = [
      ['.skills/chat-loose-end-scan.md', '.agents/skills/chat-loose-end-scan/SKILL.md'],
      ['.skills/chat-loose-end-scan/scan.py', '.agents/skills/chat-loose-end-scan/scan.py'],
      ['.skills/copilot-chat-history.md', '.agents/skills/copilot-chat-history/SKILL.md'],
    ];

    for (const [canonicalPath, runtimePath] of copies) {
      expect(readFileSync(resolve(REPO_ROOT, runtimePath))).toEqual(readFileSync(resolve(REPO_ROOT, canonicalPath)));
    }
  });

  it('keeps time-window and continuation filtering scoped and literal', () => {
    const result = runPythonTest();
    const detail = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');

    expect(result.error, detail).toBeUndefined();
    expect(result.status, detail).toBe(0);
    expect(detail).toMatch(/\bRan\s+[1-9]\d*\s+tests?\b/);
  });
});
