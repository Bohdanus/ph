import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CHROME_FOR_TESTING_VERSION,
  getChromeForTestingExecutablePath,
  getChromeForTestingInstallDirectory,
  getChromeForTestingTarget,
  getChromeForTestingUrl,
  getChromeForTestingVersionProbe,
} from '../chrome-for-testing.ts';

describe('pinned Chrome for Testing target', () => {
  it.each([
    ['linux', '/usr/bin/chrome'],
    ['darwin', '/Applications/Google Chrome for Testing'],
  ])('uses the browser version command on %s', (platform, executablePath) => {
    expect(getChromeForTestingVersionProbe(executablePath, platform)).toEqual({
      command: executablePath,
      args: ['--version'],
    });
  });

  it('reads Windows executable version metadata without launching Chrome', () => {
    const executablePath = "C:\\Program Files\\O'Brien & Co\\chrome.exe";
    const probe = getChromeForTestingVersionProbe(executablePath, 'win32', { Path: 'C:\\Windows' });

    expect(probe.command).toBe('powershell.exe');
    expect(probe.args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
    expect(probe.args[4]).toContain('FileVersionInfo');
    expect(probe.args[4]).toContain('ProductVersion');
    expect(probe.args[4]).not.toContain(executablePath);
    expect(probe.env).toEqual({
      Path: 'C:\\Windows',
      PHOTOPEA_CHROME_FOR_TESTING_EXECUTABLE: executablePath,
    });
  });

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
    ['linux', 'x64', 'linux64', ['chrome-linux64', 'chrome'], {}, tmpdir()],
    ['linux', 'arm64', 'linux-arm64', ['chrome-linux-arm64', 'chrome'], {}, tmpdir()],
    [
      'darwin',
      'arm64',
      'mac-arm64',
      ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
      {},
      tmpdir(),
    ],
    [
      'darwin',
      'x64',
      'mac-x64',
      ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
      {},
      tmpdir(),
    ],
    [
      'win32',
      'x64',
      'win64',
      ['chrome-win64', 'chrome.exe'],
      { LOCALAPPDATA: 'C:\\Users\\runneradmin\\AppData\\Local' },
      'C:\\Users\\runneradmin\\AppData\\Local',
    ],
    [
      'win32',
      'x64',
      'win64',
      ['chrome-win64', 'chrome.exe'],
      {
        CI: 'true',
        LOCALAPPDATA: 'C:\\Users\\runneradmin\\AppData\\Local',
        ProgramFiles: 'C:\\Program Files',
      },
      'C:\\Program Files',
    ],
  ])('derives the executable path for %s/%s', (platform, arch, browserPlatform, executableParts, environment, root) => {
    const joinPath = platform === 'win32' ? win32.join : join;
    const installDirectory = joinPath(root, 'photopea-chrome-for-testing', CHROME_FOR_TESTING_VERSION, browserPlatform);

    expect(getChromeForTestingTarget(platform, arch).platform).toBe(browserPlatform);
    expect(getChromeForTestingInstallDirectory(platform, arch, environment)).toBe(installDirectory);
    expect(getChromeForTestingExecutablePath(platform, arch, environment)).toBe(
      joinPath(installDirectory, ...executableParts)
    );
    if (platform === 'win32') expect(installDirectory).not.toContain('\\Temp\\');
    if (platform === 'win32' && environment.CI === 'true') expect(installDirectory).toContain('\\Program Files\\');
  });

  it('requires LOCALAPPDATA for local Windows installs', () => {
    expect(() => getChromeForTestingInstallDirectory('win32', 'x64', {})).toThrow('LOCALAPPDATA is required');
  });

  it('requires ProgramFiles for Windows CI instead of falling back to LOCALAPPDATA', () => {
    expect(() =>
      getChromeForTestingInstallDirectory('win32', 'x64', {
        CI: 'true',
        LOCALAPPDATA: 'C:\\Users\\runneradmin\\AppData\\Local',
      })
    ).toThrow('ProgramFiles is required');
  });

  it('fails closed on unknown runner platforms', () => {
    expect(() => getChromeForTestingTarget('freebsd', 'x64')).toThrow('Chrome for Testing is unsupported');
  });
});
