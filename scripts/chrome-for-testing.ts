import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

export const CHROME_FOR_TESTING_VERSION = '156.0.8078.80';

export type ChromeForTestingTarget = Readonly<{
  platform: 'linux-arm64' | 'linux64' | 'mac-arm64' | 'mac-x64' | 'win64';
  archiveName: string;
  executablePathParts: readonly string[];
}>;

type ChromeForTestingEnvironment = Readonly<{
  CI?: string;
  LOCALAPPDATA?: string;
  ProgramFiles?: string;
}>;

type ChromeForTestingProcessEnvironment = Readonly<Record<string, string | undefined>>;

type ChromeForTestingVersionProbe = Readonly<{
  command: string;
  args: readonly string[];
  env?: Record<string, string | undefined>;
}>;

const WINDOWS_CHROME_EXECUTABLE_ENV = 'PHOTOPEA_CHROME_FOR_TESTING_EXECUTABLE';
const WINDOWS_CHROME_VERSION_PROBE_SCRIPT = [
  '$version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:PHOTOPEA_CHROME_FOR_TESTING_EXECUTABLE).ProductVersion',
  '$match = [regex]::Match([string]$version, "\\d+\\.\\d+\\.\\d+\\.\\d+")',
  'if (-not $match.Success) { [Console]::Error.WriteLine("Chrome executable has no four-part product version"); exit 1 }',
  '[Console]::Out.Write($match.Value)',
].join('; ');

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

export function getChromeForTestingVersionProbe(
  executablePath: string,
  platform = process.platform,
  environment: ChromeForTestingProcessEnvironment = process.env
): ChromeForTestingVersionProbe {
  if (platform !== 'win32') return { command: executablePath, args: ['--version'] };
  return {
    command: 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_CHROME_VERSION_PROBE_SCRIPT],
    env: { ...environment, [WINDOWS_CHROME_EXECUTABLE_ENV]: executablePath },
  };
}

export function getChromeForTestingInstallDirectory(
  platform = process.platform,
  arch = process.arch,
  environment: ChromeForTestingEnvironment = process.env
): string {
  const target = getChromeForTestingTarget(platform, arch);
  const isCi = environment.CI === 'true' || environment.CI === '1';
  const installRoot = platform === 'win32' ? (isCi ? environment.ProgramFiles : environment.LOCALAPPDATA) : tmpdir();
  if (!installRoot) {
    const requiredVariable = platform === 'win32' ? (isCi ? 'ProgramFiles' : 'LOCALAPPDATA') : 'system temp directory';
    throw new Error(`${requiredVariable} is required to install Chrome for Testing`);
  }
  const joinPath = platform === 'win32' ? win32.join : join;
  return joinPath(installRoot, 'photopea-chrome-for-testing', CHROME_FOR_TESTING_VERSION, target.platform);
}

export function getChromeForTestingExecutablePath(
  platform = process.platform,
  arch = process.arch,
  environment: ChromeForTestingEnvironment = process.env
): string {
  const target = getChromeForTestingTarget(platform, arch);
  const joinPath = platform === 'win32' ? win32.join : join;
  return joinPath(getChromeForTestingInstallDirectory(platform, arch, environment), ...target.executablePathParts);
}

export function getChromeForTestingUrl(platform = process.platform, arch = process.arch): string {
  const target = getChromeForTestingTarget(platform, arch);
  return `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_FOR_TESTING_VERSION}/${target.platform}/${target.archiveName}`;
}
