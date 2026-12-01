import { describe, expect, it, vi } from 'vitest';
import { assertSupportedPlatform, evaluatePlatform, parseGitVersion, versionAtLeast } from '../lib/platform.mjs';
import { collectPlatformChecks, inspectFilesystem } from '../doctor-platform.mjs';

describe('orchestration platform checks', () => {
  it('rejects Windows-native orchestration with the WSL2/Linux-filesystem fix', () => {
    const result = evaluatePlatform({ platform: 'win32', env: {} });
    expect(result.supported).toBe(false);
    expect(result.message).toContain('WSL2');
    expect(result.message).toContain('/home/<user>/src/ph');
  });

  it('logs the explicit Windows bypass', () => {
    const log = vi.fn();
    expect(assertSupportedPlatform({ platform: 'win32', env: { PH_ALLOW_WIN32: '1' }, log })).toMatchObject({
      supported: true,
      bypassed: true,
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('PH_ALLOW_WIN32=1'));
  });

  it('compares Git versions numerically and enforces Git 2.38', () => {
    expect(parseGitVersion('git version 2.38.0.windows.1')).toEqual([2, 38, 0]);
    expect(versionAtLeast([2, 38, 0])).toBe(true);
    expect(versionAtLeast([2, 37, 9])).toBe(false);
    expect(
      collectPlatformChecks({
        platform: 'linux',
        nodeVersion: '24.22.3',
        gitOutput: 'git version 2.37.9',
        perlAvailable: true,
        filesystem: { ok: true, detail: 'ext4' },
      }).checks.find(({ name }) => name === 'git')
    ).toMatchObject({ ok: false });
  });

  it('rejects Windows-mounted and accepts local Linux checkout filesystems', () => {
    const mountInfo = [
      '40 30 8:1 / / rw,relatime - ext4 /dev/sda rw',
      '41 40 0:42 / /mnt/c rw,relatime - 9p C:\\ rw',
    ].join('\n');
    expect(inspectFilesystem({ platform: 'linux', cwd: '/home/dev/src/ph', mountInfo })).toMatchObject({ ok: true });
    expect(inspectFilesystem({ platform: 'linux', cwd: '/mnt/c/ph', mountInfo })).toMatchObject({ ok: false });
  });
});
