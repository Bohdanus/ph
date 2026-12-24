import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import {
  CHROME_FOR_TESTING_VERSION,
  getChromeForTestingExecutablePath,
  getChromeForTestingInstallDirectory,
  getChromeForTestingTarget,
  getChromeForTestingUrl,
  getChromeForTestingVersionProbe,
} from './chrome-for-testing.ts';
import { isEntryPoint } from './lib/entrypoint.mjs';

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

async function downloadArchive(url, archivePath) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) {
    throw new Error('Chrome for Testing download failed (' + response.status + ') from ' + url);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath, { flags: 'wx' }));
}

async function extractArchive(archivePath, directory) {
  if (process.platform === 'win32') {
    await execFileAsync('tar', ['-xf', archivePath, '-C', directory], { timeout: 180_000 });
  } else {
    await execFileAsync('unzip', ['-q', '-o', archivePath, '-d', directory], { timeout: 180_000 });
  }
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function removeMarker(directory, marker) {
  try {
    await unlink(join(directory, marker));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return;
  }
  try {
    await rmdir(directory);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

// PID checks are meaningful only in the same process namespace. On Linux,
// include the kernel boot ID and PID namespace; otherwise leave recovery
// disabled when the namespace cannot be established.
async function processScope() {
  if (process.platform !== 'linux') return process.platform;
  try {
    const [boot, namespace] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readlink('/proc/self/ns/pid'),
    ]);
    return boot.trim() + ':' + namespace;
  } catch {
    return null;
  }
}

// Windows can briefly answer EPERM or EACCES while another contender holds or
// deletes the same marker. Tolerate this many consecutive failures, about one
// second at the lock poll interval, before treating the error as persistent.
const MAX_TRANSIENT_PERMISSION_FAILURES = 4;

// Publish a nonempty directory atomically. Each owner has a unique marker, so a
// delayed release or stale-owner cleanup cannot unlink a successor's marker.
async function acquireInstallLock(installDirectory, waitMs) {
  const parent = dirname(installDirectory);
  const lock = installDirectory + '.install-lock';
  await mkdir(parent, { recursive: true });
  const candidate = await mkdtemp(join(parent, '.' + basename(installDirectory) + '.lock-candidate-'));
  const marker = 'owner-' + process.pid + '-' + randomUUID() + '.json';
  const deadline = Date.now() + waitMs;
  const scope = await processScope();
  let missingPermissionFailures = 0;
  let observedPermissionFailures = 0;
  try {
    await writeFile(join(candidate, marker), JSON.stringify({ pid: process.pid, host: hostname(), scope }), {
      flag: 'wx',
    });
    for (;;) {
      try {
        await rename(candidate, lock);
        return () => removeMarker(lock, marker);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        let present;
        try {
          present = await exists(lock);
        } catch (inspection) {
          // The holder may be removing the directory while we look at it.
          if (!['EPERM', 'EACCES'].includes(inspection.code)) throw inspection;
          if (++observedPermissionFailures > MAX_TRANSIENT_PERMISSION_FAILURES || Date.now() >= deadline) {
            throw inspection;
          }
          await delay(10);
          continue;
        }
        if (!present) {
          // A holder can release between rename and inspection. Retry that
          // race, while surfacing persistent permission failures promptly.
          if (['EPERM', 'EACCES'].includes(error.code) && ++missingPermissionFailures > 2) throw error;
          if (Date.now() >= deadline) throw new Error('Timed out waiting for Chrome install lock: ' + lock);
          await delay(10);
          continue;
        }
        missingPermissionFailures = 0;
      }

      // Never reclaim a lock belonging to another host or a live process.
      // A dead owner's exact marker can be removed safely even if another
      // contender already recovered the lock.
      try {
        const lockInfo = await lstat(lock);
        if (!lockInfo.isDirectory() || lockInfo.isSymbolicLink()) {
          throw new Error('Chrome install lock is not a real directory: ' + lock);
        }
        const entries = await readdir(lock, { withFileTypes: true });
        if (entries.length === 0) {
          try {
            await rmdir(lock);
          } catch (error) {
            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
          }
        } else if (entries.length === 1 && entries[0].isFile()) {
          const name = entries[0].name;
          const owner = JSON.parse(await readFile(join(lock, name), 'utf8'));
          const match = /^owner-(\d+)-[0-9a-f-]+\.json$/.exec(name);
          if (
            match &&
            Number.isSafeInteger(owner.pid) &&
            owner.pid > 0 &&
            String(owner.pid) === match[1] &&
            owner.host === hostname() &&
            scope !== null &&
            owner.scope === scope
          ) {
            let dead = false;
            try {
              process.kill(owner.pid, 0);
            } catch (error) {
              if (error.code === 'ESRCH') dead = true;
              else if (error.code !== 'EPERM') throw error;
            }
            if (dead) await removeMarker(lock, name);
          }
        }
        observedPermissionFailures = 0;
      } catch (error) {
        if (['EPERM', 'EACCES'].includes(error.code)) {
          // Never retry the removal itself: the next pass reads the lock again
          // and must prove afresh that whichever owner it finds is dead.
          if (++observedPermissionFailures > MAX_TRANSIENT_PERMISSION_FAILURES || Date.now() >= deadline) throw error;
        } else if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
          // ENOENT and partial JSON mean a concurrent release removed the
          // directory or its marker.
          throw error;
        }
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for Chrome install lock: ' + lock);
      await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    }
  } finally {
    await rm(candidate, { recursive: true, force: true });
  }
}

// Dependencies are injectable so concurrent installers can be tested without
// network access or touching the host's browser cache.
export async function installChromeForTesting({
  installDirectory,
  executablePathParts,
  archiveName,
  version,
  url,
  probe = installedVersion,
  download = downloadArchive,
  extract = extractArchive,
  lockWaitMs = 600_000,
}) {
  const executablePath = join(installDirectory, ...executablePathParts);
  async function checkExisting() {
    if (!(await exists(installDirectory))) return false;
    let actual;
    try {
      actual = await probe(executablePath);
    } catch (error) {
      throw new Error('Existing Chrome install could not be verified; preserved at ' + installDirectory, {
        cause: error,
      });
    }
    if (actual !== version) {
      throw new Error('Existing Chrome install has an unexpected version; preserved at ' + installDirectory);
    }
    return true;
  }
  // A verified cache is usable even when its parent is read-only. Only a
  // missing installation needs the writer lock; recheck after acquiring it.
  if (await checkExisting()) return { executablePath, version, installed: false };
  const release = await acquireInstallLock(installDirectory, lockWaitMs);
  let staging;
  try {
    if (await checkExisting()) return { executablePath, version, installed: false };
    staging = await mkdtemp(join(dirname(installDirectory), '.' + basename(installDirectory) + '.stage-'));
    const archivePath = join(staging, archiveName);
    await download(url, archivePath);
    await extract(archivePath, staging);
    await rm(archivePath, { force: true });
    const actual = await probe(join(staging, ...executablePathParts));
    if (actual !== version) {
      throw new Error('Expected Chrome for Testing ' + version + ', found ' + (actual ?? 'an unknown version'));
    }
    // A legacy or external installer may have appeared while we staged.
    if (await checkExisting()) return { executablePath, version, installed: false };
    await rename(staging, installDirectory);
    staging = undefined;
    return { executablePath, version, installed: true };
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
}

async function main() {
  const target = getChromeForTestingTarget();
  const result = await installChromeForTesting({
    installDirectory: getChromeForTestingInstallDirectory(),
    executablePathParts: target.executablePathParts,
    archiveName: target.archiveName,
    version: CHROME_FOR_TESTING_VERSION,
    url: getChromeForTestingUrl(),
  });
  const executablePath = getChromeForTestingExecutablePath();
  process.stdout.write(
    (result.installed ? 'Installed' : 'Ready') +
      ' Chrome for Testing ' +
      result.version +
      ' at ' +
      executablePath +
      '\n'
  );
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? (error.stack ?? error.message) : String(error)) + '\n');
    process.exitCode = 1;
  });
}
