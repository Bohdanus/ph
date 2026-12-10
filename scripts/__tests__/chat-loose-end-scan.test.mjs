import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PYTHON_TEST = resolve(REPO_ROOT, '.skills/chat-loose-end-scan/test_scan.py');

function runPythonTest() {
  const commands =
    process.platform === 'win32'
      ? [
          ['python', [PYTHON_TEST]],
          ['py', ['-3', PYTHON_TEST]],
        ]
      : [
          ['python3', [PYTHON_TEST]],
          ['python', [PYTHON_TEST]],
        ];
  let result;
  for (const [command, args] of commands) {
    result = spawnSync(command, args, {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (result.error?.code === 'ENOENT') continue;
    return result;
  }
  return result;
}

describe('chat loose-end scanner SQL', () => {
  it('keeps time-window and continuation filtering scoped and literal', () => {
    const result = runPythonTest();
    const detail = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');

    expect(result.error, detail).toBeUndefined();
    expect(result.status, detail).toBe(0);
  });
});
