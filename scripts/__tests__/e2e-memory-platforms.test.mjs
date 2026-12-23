import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const moduleUrl = pathToFileURL(resolve('scripts/lib/e2e-memory-cap.mjs')).href;

function check(platform, limit = 8589934592) {
  const script = [
    "Object.defineProperty(process, 'platform', { value: " + JSON.stringify(platform) + ' });',
    'delete process.env.PH_E2E_WINDOWS_JOB_HELPER;',
    'const { verifyE2eMemoryCap } = await import(' + JSON.stringify(moduleUrl) + ');',
    'try { console.log(JSON.stringify(verifyE2eMemoryCap({ limitBytes: ' + limit + ' }))); }',
    'catch (error) { console.error(error.message); process.exitCode = 1; }',
  ].join(' ');
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
}

describe('E2E memory platform policy', () => {
  it('explicitly exempts macOS while still validating limits', () => {
    const result = check('darwin');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).backend).toBe('not-applicable');
    expect(check('darwin', 8589934593).status).toBe(1);
  });

  it('refuses Windows execution without the native supervisor', () => {
    const result = check('win32');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Windows job supervisor is required/);
  });
});
