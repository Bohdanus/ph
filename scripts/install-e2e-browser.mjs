import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  CHROME_FOR_TESTING_VERSION,
  getChromeForTestingExecutablePath,
  getChromeForTestingInstallDirectory,
  getChromeForTestingTarget,
  getChromeForTestingUrl,
  getChromeForTestingVersionProbe,
} from './chrome-for-testing.ts';

const execFileAsync = promisify(execFile);

async function installedVersion(executablePath) {
  await access(executablePath);
  const probe = getChromeForTestingVersionProbe(executablePath);
  const { stdout } = await execFileAsync(probe.command, probe.args, {
    env: probe.env,
    timeout: 30_000,
    windowsHide: process.platform === 'win32',
  });
  return stdout.trim().split(/\s+/).at(-1);
}

async function install() {
  const target = getChromeForTestingTarget();
  const installDirectory = getChromeForTestingInstallDirectory();
  const executablePath = getChromeForTestingExecutablePath();

  try {
    const version = await installedVersion(executablePath);
    if (version === CHROME_FOR_TESTING_VERSION) {
      process.stdout.write(`Chrome for Testing ${version} is ready at ${executablePath}\n`);
      return;
    }
  } catch {
    // A missing or incomplete install is replaced below.
  }

  await rm(installDirectory, { recursive: true, force: true });
  await mkdir(installDirectory, { recursive: true });

  const archivePath = join(installDirectory, target.archiveName);
  const url = getChromeForTestingUrl();
  process.stdout.write(`Downloading Chrome for Testing ${CHROME_FOR_TESTING_VERSION} for ${target.platform}\n`);
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) {
    throw new Error(`Chrome for Testing download failed (${response.status}) from ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath));

  if (process.platform === 'win32') {
    await execFileAsync('tar', ['-xf', archivePath, '-C', installDirectory], { timeout: 180_000 });
  } else {
    await execFileAsync('unzip', ['-q', '-o', archivePath, '-d', installDirectory], { timeout: 180_000 });
  }
  await rm(archivePath, { force: true });

  const actualVersion = await installedVersion(executablePath);
  if (actualVersion !== CHROME_FOR_TESTING_VERSION) {
    throw new Error(
      `Expected Chrome for Testing ${CHROME_FOR_TESTING_VERSION}, found ${actualVersion ?? 'an unknown version'} at ${executablePath}`
    );
  }
  process.stdout.write(`Installed Chrome for Testing ${actualVersion} at ${executablePath}\n`);
}

install().catch((error) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
