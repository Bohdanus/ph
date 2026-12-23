import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

// These tests may launch native processes or wait for an installer.
vi.setConfig({ testTimeout: 30_000 });

function runNative(file) {
  let result;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      result = spawnSync(process.execPath, [file], {
        encoding: 'utf8',
        timeout: 180_000,
        windowsHide: true,
      });
    } catch (error) {
      result = { error };
    }
    if (!result.error || result.pid || !['UNKNOWN', 'EBUSY', 'EACCES', 'EPERM'].includes(result.error.code)) break;
    // A failed spawn never ran the test. Do not retry a completed test.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
  }
  return result;
}

// Keep node:test outside Vitest discovery while exercising the actual Windows
// process APIs in a separate native Node process.
it.skipIf(process.platform !== 'win32')(
  'qualifies the native Windows job supervisor',
  () => {
    for (const name of [
      'windows-job-supervisor.native.mjs',
      'windows-memory-cap.native.mjs',
      'e2e-memory-cap-dispatch.native.mjs',
    ]) {
      const file = fileURLToPath(new URL(name, import.meta.url));
      const result = runNative(file);
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stdout + '\n' + result.stderr).toBe(0);
    }
  },
  400_000
);
