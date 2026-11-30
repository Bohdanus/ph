import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CHROME_FOR_TESTING_VERSION = '156.0.8078.80';

export type ChromeForTestingTarget = Readonly<{
  platform: 'linux-arm64' | 'linux64' | 'mac-arm64' | 'mac-x64' | 'win64';
  archiveName: string;
  executablePathParts: readonly string[];
}>;

const targets: Record<string, ChromeForTestingTarget> = {
  'linux:arm64': {
    platform: 'linux-arm64',
    archiveName: 'chrome-linux-arm64.zip',
    executablePathParts: ['chrome-linux-arm64', 'chrome'],
  },
  'linux:x64': {
    platform: 'linux64',
    archiveName: 'chrome-linux64.zip',
    executablePathParts: ['chrome-linux64', 'chrome'],
  },
  'darwin:arm64': {
    platform: 'mac-arm64',
    archiveName: 'chrome-mac-arm64.zip',
    executablePathParts: [
      'chrome-mac-arm64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    ],
  },
  'darwin:x64': {
    platform: 'mac-x64',
    archiveName: 'chrome-mac-x64.zip',
    executablePathParts: [
      'chrome-mac-x64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    ],
  },
  'win32:x64': {
    platform: 'win64',
    archiveName: 'chrome-win64.zip',
    executablePathParts: ['chrome-win64', 'chrome.exe'],
  },
};

export function getChromeForTestingTarget(platform = process.platform, arch = process.arch): ChromeForTestingTarget {
  const target = targets[`${platform}:${arch}`];
  if (!target) throw new Error(`Chrome for Testing is unsupported on ${platform}/${arch}`);
  return target;
}

export function getChromeForTestingInstallDirectory(platform = process.platform, arch = process.arch): string {
  const target = getChromeForTestingTarget(platform, arch);
  return join(tmpdir(), 'photopea-chrome-for-testing', CHROME_FOR_TESTING_VERSION, target.platform);
}

export function getChromeForTestingExecutablePath(platform = process.platform, arch = process.arch): string {
  const target = getChromeForTestingTarget(platform, arch);
  return join(getChromeForTestingInstallDirectory(platform, arch), ...target.executablePathParts);
}

export function getChromeForTestingUrl(platform = process.platform, arch = process.arch): string {
  const target = getChromeForTestingTarget(platform, arch);
  return `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_FOR_TESTING_VERSION}/${target.platform}/${target.archiveName}`;
}
