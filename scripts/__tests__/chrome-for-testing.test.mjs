import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CHROME_FOR_TESTING_VERSION,
  getChromeForTestingExecutablePath,
  getChromeForTestingInstallDirectory,
  getChromeForTestingTarget,
  getChromeForTestingUrl,
} from '../chrome-for-testing.ts';

describe('pinned Chrome for Testing target', () => {
  it('uses the reviewed exact browser version in every platform URL', () => {
    expect(CHROME_FOR_TESTING_VERSION).toBe('156.0.8078.80');
    expect(getChromeForTestingUrl('linux', 'x64')).toBe(
      'https://storage.googleapis.com/chrome-for-testing-public/156.0.8078.80/linux64/chrome-linux64.zip'
    );
    expect(getChromeForTestingUrl('darwin', 'arm64')).toBe(
      'https://storage.googleapis.com/chrome-for-testing-public/156.0.8078.80/mac-arm64/chrome-mac-arm64.zip'
    );
    expect(getChromeForTestingUrl('win32', 'x64')).toBe(
      'https://storage.googleapis.com/chrome-for-testing-public/156.0.8078.80/win64/chrome-win64.zip'
    );
  });

  it.each([
    ['linux', 'x64', 'linux64', ['chrome-linux64', 'chrome']],
    ['linux', 'arm64', 'linux-arm64', ['chrome-linux-arm64', 'chrome']],
    [
      'darwin',
      'arm64',
      'mac-arm64',
      ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ],
    [
      'darwin',
      'x64',
      'mac-x64',
      ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ],
    ['win32', 'x64', 'win64', ['chrome-win64', 'chrome.exe']],
  ])('derives the executable path for %s/%s', (platform, arch, browserPlatform, executableParts) => {
    const installDirectory = join(tmpdir(), 'photopea-chrome-for-testing', CHROME_FOR_TESTING_VERSION, browserPlatform);

    expect(getChromeForTestingTarget(platform, arch).platform).toBe(browserPlatform);
    expect(getChromeForTestingInstallDirectory(platform, arch)).toBe(installDirectory);
    expect(getChromeForTestingExecutablePath(platform, arch)).toBe(join(installDirectory, ...executableParts));
  });

  it('fails closed on unknown runner platforms', () => {
    expect(() => getChromeForTestingTarget('freebsd', 'x64')).toThrow('Chrome for Testing is unsupported');
  });
});
