import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const GATED_COMMAND = path.join(REPO_ROOT, 'scripts/lib/ph-lock/gated-command.mjs');

vi.setConfig({ testTimeout: 15_000 });

it('launches the platform command shim through gated-command', () => {
  const result = spawnSync(process.execPath, [GATED_COMMAND, '--', 'vitest', '--version'], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
    input: 'START\n',
    timeout: 10_000,
    windowsHide: true,
  });

  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(/vitest\/\d+/i);
});
