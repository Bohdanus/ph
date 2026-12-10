import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PYTHON_TEST = resolve(REPO_ROOT, '.skills/chat-loose-end-scan/test_scan.py');
const PYTHON_VERSION_CHECK = 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)';

function runPythonTest() {
  const commands =
    process.platform === 'win32'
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
    const probe = spawnSync(command, [...prefixArgs, '-c', PYTHON_VERSION_CHECK], options);
    if (probe.error?.code === 'ENOENT' || probe.error?.code === 'EACCES') {
      lastFailure = probe;
      continue;
    }
    if (probe.error) return probe;
    if (probe.status !== 0) {
      lastFailure = {
        ...probe,
        stderr: `${probe.stderr ?? ''}\n${command} did not provide Python 3.7 or newer.`,
      };
      continue;
    }
    const result = spawnSync(command, [...prefixArgs, PYTHON_TEST], options);
    if (result.error?.code === 'ENOENT' || result.error?.code === 'EACCES') {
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
  it('keeps time-window and continuation filtering scoped and literal', () => {
    const result = runPythonTest();
    const detail = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');

    expect(result.error, detail).toBeUndefined();
    expect(result.status, detail).toBe(0);
    expect(detail).toMatch(/\bRan\s+[1-9]\d*\s+tests?\b/);
  });
});
