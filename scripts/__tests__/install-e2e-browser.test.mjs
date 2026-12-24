import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

// These tests may launch native processes or wait for an installer.
vi.setConfig({ testTimeout: 30_000 });

// Hooks run before the real call, so a test can inject a Windows sharing error
// into the in-process installer. Child-process installers are unaffected.
const fsHooks = vi.hoisted(() => ({ unlink: null, readFile: null, lstat: null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const hooked =
    (name) =>
    async (path, ...args) => {
      await fsHooks[name]?.(path, actual);
      return actual[name](path, ...args);
    };
  return { ...actual, unlink: hooked('unlink'), readFile: hooked('readFile'), lstat: hooked('lstat') };
});

import { installChromeForTesting } from '../install-e2e-browser.mjs';

const installerUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../install-e2e-browser.mjs')).href;
const roots = [];
const children = [];

// Each process uses the real installer and lock, with a local fake archive.
const worker = [
  "import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises';",
  "import { join } from 'node:path';",
  "import { setTimeout as delay } from 'node:timers/promises';",
  'const { installChromeForTesting } = await import(process.env.INSTALLER_URL);',
  'const root = process.env.FIXTURE_ROOT;',
  'const result = await installChromeForTesting({',
  "  installDirectory: join(root, 'cache'), executablePathParts: ['browser', 'chrome'],",
  "  archiveName: 'chrome.zip', version: '123.4.5.6', url: 'fixture:', lockWaitMs: 10000,",
  "  probe: async (path) => (await readFile(path, 'utf8')).trim(),",
  '  download: async (_url, path) => {',
  "    await appendFile(join(root, 'downloads'), process.env.WORKER_ID + '\\n');",
  "    await writeFile(path, 'archive');",
  "    if (process.env.BLOCK === '1') {",
  "      await writeFile(join(root, 'started'), 'yes');",
  "      for (;;) { try { await readFile(join(root, 'continue')); break; } catch { await delay(20); } }",
  '    }',
  '  },',
  '  extract: async (_archive, dir) => {',
  "    await mkdir(join(dir, 'browser'));",
  "    await writeFile(join(dir, 'browser', 'chrome'), process.env.BAD_VERSION === '1' ? 'wrong' : '123.4.5.6');",
  '  },',
  '});',
  'process.stdout.write(JSON.stringify(result));',
].join('\n');

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'chrome-install-test-'));
  roots.push(root);
  return root;
}

function start(root, id, extra = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
    env: { ...process.env, INSTALLER_URL: installerUrl, FIXTURE_ROOT: root, WORKER_ID: id, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, exit };
}

async function waitForContender(root) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await readdir(root)).some((name) => name.includes('.lock-candidate-'))) return;
    await delay(20);
  }
  throw new Error('Second installer did not reach the lock');
}

async function waitForFile(path) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      await readFile(path);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(20);
    }
  }
  throw new Error('Timed out waiting for fixture: ' + path);
}

function permissionError(code, operation) {
  return Object.assign(new Error(code + ': operation not permitted, ' + operation), { code });
}

function installOptions(root, extra = {}) {
  return {
    installDirectory: join(root, 'cache'),
    executablePathParts: ['chrome'],
    archiveName: 'chrome.zip',
    version: '123.4.5.6',
    url: 'fixture:',
    lockWaitMs: 10_000,
    probe: async (path) => (await readFile(path, 'utf8')).trim(),
    download: async (_url, path) => writeFile(path, 'archive'),
    extract: async (_archive, dir) => writeFile(join(dir, 'chrome'), '123.4.5.6'),
    ...extra,
  };
}

// Leaves the genuine lock of a killed installer, including its process scope.
async function deadOwnerLock(root) {
  const owner = start(root, 'dead', { BLOCK: '1' });
  await waitForFile(join(root, 'started'));
  owner.child.kill('SIGKILL');
  await owner.exit;
  const lock = join(root, 'cache.install-lock');
  const [name] = await readdir(lock);
  return { lock, name, marker: join(lock, name) };
}

// Swap in a lock owned by this live process, as a successor would publish.
async function replaceWithLiveOwner(lock, scopeSource) {
  const { host, scope } = JSON.parse(scopeSource);
  const successor = join(lock, 'owner-' + process.pid + '-0000.json');
  await rm(lock, { recursive: true });
  await mkdir(lock);
  await writeFile(successor, JSON.stringify({ pid: process.pid, host, scope }));
  return successor;
}

afterEach(async () => {
  fsHooks.unlink = null;
  fsHooks.readFile = null;
  fsHooks.lstat = null;
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('Chrome installer ownership', () => {
  it('serializes processes and reuses the verified install after waiting', async () => {
    const root = await fixture();
    const first = start(root, 'first', { BLOCK: '1' });
    await waitForFile(join(root, 'started'));
    const second = start(root, 'second');
    await waitForContender(root);
    expect((await readFile(join(root, 'downloads'), 'utf8')).trim()).toBe('first');
    await writeFile(join(root, 'continue'), 'go');
    const results = await Promise.all([first.exit, second.exit]);
    expect(results.map((result) => [result.code, result.stderr])).toEqual([
      [0, ''],
      [0, ''],
    ]);
    expect(results.map((result) => JSON.parse(result.stdout).installed)).toEqual([true, false]);
    expect((await readFile(join(root, 'downloads'), 'utf8')).trim()).toBe('first');
    expect(await readFile(join(root, 'cache', 'browser', 'chrome'), 'utf8')).toBe('123.4.5.6');
    expect((await readdir(root)).filter((name) => name.includes('.stage-') || name.includes('.lock'))).toEqual([]);
  }, 15000);

  it('recovers after the creator dies without exposing its partial staging directory', async () => {
    const root = await fixture();
    const first = start(root, 'first', { BLOCK: '1' });
    await waitForFile(join(root, 'started'));
    expect(await readdir(root)).not.toContain('cache');
    first.child.kill('SIGKILL');
    await first.exit;
    const second = start(root, 'second');
    const third = start(root, 'third');
    const results = await Promise.all([second.exit, third.exit]);
    expect(results.map((result) => [result.code, result.stderr])).toEqual([
      [0, ''],
      [0, ''],
    ]);
    expect(results.map((result) => JSON.parse(result.stdout).installed).sort()).toEqual([false, true]);
    expect(await readFile(join(root, 'cache', 'browser', 'chrome'), 'utf8')).toBe('123.4.5.6');
    const downloads = (await readFile(join(root, 'downloads'), 'utf8')).trim().split('\n');
    expect(downloads[0]).toBe('first');
    expect(downloads).toHaveLength(2);
  }, 15000);

  it('rejects a wrong version before publishing and cleans its own staging', async () => {
    const root = await fixture();
    const result = await start(root, 'bad', { BAD_VERSION: '1' }).exit;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Expected Chrome for Testing');
    expect(await readdir(root)).toEqual(['downloads']);
  }, 15000);

  it.each(['download', 'extract'])(
    'cleans private staging and releases the lock after %s fails',
    async (failure) => {
      const root = await fixture();
      const options = {
        installDirectory: join(root, 'cache'),
        executablePathParts: ['chrome'],
        archiveName: 'chrome.zip',
        version: '123.4.5.6',
        url: 'fixture:',
        download: async (_url, path) => {
          await writeFile(path, 'partial');
          if (failure === 'download') throw new Error('download failed');
        },
        extract: async (_archive, dir) => {
          await writeFile(join(dir, 'chrome'), 'partial');
          throw new Error('extract failed');
        },
      };
      await expect(installChromeForTesting(options)).rejects.toThrow(failure + ' failed');
      expect(await readdir(root)).toEqual([]);
    },
    15000
  );

  it('preserves a concurrently published install when its probe fails', async () => {
    const root = await fixture();
    const directory = join(root, 'cache');
    await expect(
      installChromeForTesting({
        installDirectory: directory,
        executablePathParts: ['chrome'],
        archiveName: 'chrome.zip',
        version: '123.4.5.6',
        url: 'fixture:',
        download: async (_url, path) => writeFile(path, 'archive'),
        extract: async (_archive, dir) => {
          await writeFile(join(dir, 'chrome'), '123.4.5.6');
          await mkdir(directory);
          await writeFile(join(directory, 'sentinel'), 'active');
        },
        probe: async (path) => {
          if (path === join(directory, 'chrome')) throw new Error('transient');
          return (await readFile(path, 'utf8')).trim();
        },
      })
    ).rejects.toThrow('preserved');
    expect(await readFile(join(directory, 'sentinel'), 'utf8')).toBe('active');
    expect(await readdir(root)).toEqual(['cache']);
  }, 15000);

  it('reuses a verified cache without requiring the writer lock', async () => {
    const root = await fixture();
    const directory = join(root, 'cache');
    await mkdir(directory);
    await writeFile(join(directory, 'chrome'), '123.4.5.6');
    await writeFile(directory + '.install-lock', 'unavailable');
    const result = await installChromeForTesting({
      installDirectory: directory,
      executablePathParts: ['chrome'],
      archiveName: 'chrome.zip',
      version: '123.4.5.6',
      url: 'fixture:',
      lockWaitMs: 100,
      probe: async (path) => (await readFile(path, 'utf8')).trim(),
    });
    expect(result.installed).toBe(false);
    expect(await readFile(directory + '.install-lock', 'utf8')).toBe('unavailable');
  }, 15000);

  it('does not steal a lock belonging to another host', async () => {
    const root = await fixture();
    const directory = join(root, 'cache');
    const lock = directory + '.install-lock';
    const marker = 'owner-' + process.pid + '-0000.json';
    await mkdir(lock);
    await writeFile(join(lock, marker), JSON.stringify({ pid: process.pid, host: 'another-host' }));
    await expect(
      installChromeForTesting({
        installDirectory: directory,
        executablePathParts: ['chrome'],
        archiveName: 'chrome.zip',
        version: '123.4.5.6',
        url: 'fixture:',
        lockWaitMs: 100,
      })
    ).rejects.toThrow('Timed out waiting');
    expect(await readFile(join(lock, marker), 'utf8')).toContain('another-host');
  }, 15000);

  it('preserves an existing install when its version probe fails or disagrees', async () => {
    const root = await fixture();
    const directory = join(root, 'cache');
    await mkdir(directory);
    await writeFile(join(directory, 'sentinel'), 'active');
    const options = {
      installDirectory: directory,
      executablePathParts: ['chrome'],
      archiveName: 'chrome.zip',
      version: '123.4.5.6',
      url: 'fixture:',
      download: async () => {
        throw new Error('must not download');
      },
    };
    await expect(
      installChromeForTesting({
        ...options,
        probe: async () => {
          throw new Error('transient');
        },
      })
    ).rejects.toThrow('preserved');
    await expect(installChromeForTesting({ ...options, probe: async () => 'wrong' })).rejects.toThrow('preserved');
    expect(await readFile(join(directory, 'sentinel'), 'utf8')).toBe('active');
  });

  it.each([
    ['unlink', 'EPERM'],
    ['unlink', 'EACCES'],
    ['readFile', 'EPERM'],
  ])('recovers a dead owner after transient %s %s on its marker', async (operation, code) => {
    const root = await fixture();
    const { marker } = await deadOwnerLock(root);
    let failures = 0;
    fsHooks[operation] = (path) => {
      if (path === marker && failures < 2) {
        failures++;
        throw permissionError(code, operation);
      }
    };
    expect((await installChromeForTesting(installOptions(root))).installed).toBe(true);
    expect(failures).toBe(2);
    expect(await readdir(root)).not.toContain('cache.install-lock');
  });

  it('retries when the lock cannot even be inspected after a refused rename', async () => {
    const root = await fixture();
    const { lock } = await deadOwnerLock(root);
    let failures = 0;
    fsHooks.lstat = (path) => {
      if (path === lock && failures < 2) {
        failures++;
        throw permissionError('EPERM', 'lstat');
      }
    };
    expect((await installChromeForTesting(installOptions(root))).installed).toBe(true);
    expect(failures).toBe(2);
  });

  it('lets both contenders finish when they unlink the same dead marker together', async () => {
    const root = await fixture();
    const { marker } = await deadOwnerLock(root);
    let arrivals = 0;
    let bothArrived;
    const barrier = new Promise((resolve) => (bothArrived = resolve));
    fsHooks.unlink = async (path) => {
      if (path !== marker) return;
      const arrival = ++arrivals;
      if (arrival === 2) bothArrived();
      await barrier;
      // Windows reports a delete-pending file to the second deleter this way.
      if (arrival === 2) throw permissionError('EPERM', 'unlink');
    };
    let downloads = 0;
    const options = installOptions(root, {
      download: async (_url, path) => {
        downloads++;
        await writeFile(path, 'archive');
      },
    });
    const results = await Promise.all([installChromeForTesting(options), installChromeForTesting(options)]);
    expect(results.map((result) => result.installed).sort()).toEqual([false, true]);
    expect(downloads).toBe(1);
    expect(arrivals).toBeGreaterThanOrEqual(2);
    expect(await readdir(root)).not.toContain('cache.install-lock');
  });

  it('never removes a live successor that replaced the dead marker during a failed unlink', async () => {
    const root = await fixture();
    const { lock, marker } = await deadOwnerLock(root);
    const deadOwner = await readFile(marker, 'utf8');
    const unlinked = [];
    let successor;
    fsHooks.unlink = async (path) => {
      unlinked.push(path);
      successor = await replaceWithLiveOwner(lock, deadOwner);
      throw permissionError('EPERM', 'unlink');
    };
    await expect(installChromeForTesting(installOptions(root, { lockWaitMs: 600 }))).rejects.toThrow(
      'Timed out waiting'
    );
    expect(unlinked).toEqual([marker]);
    expect(await readFile(successor, 'utf8')).toContain(String(process.pid));
  });

  it('reports a persistent permission error long before the lock deadline', async () => {
    const root = await fixture();
    const { lock, name, marker } = await deadOwnerLock(root);
    let attempts = 0;
    fsHooks.unlink = (path) => {
      if (path !== marker) return;
      attempts++;
      throw permissionError('EPERM', 'unlink');
    };
    await expect(installChromeForTesting(installOptions(root, { lockWaitMs: 600_000 }))).rejects.toMatchObject({
      code: 'EPERM',
    });
    expect(attempts).toBe(5);
    expect(await readdir(lock)).toEqual([name]);
    expect(await readdir(root)).not.toContain('cache');
  });

  it('keeps a successor marker when a superseded owner releases late', async () => {
    const root = await fixture();
    const lock = join(root, 'cache.install-lock');
    let successor;
    const options = installOptions(root, {
      download: async (_url, path) => {
        const [name] = await readdir(lock);
        successor = await replaceWithLiveOwner(lock, await readFile(join(lock, name), 'utf8'));
        await writeFile(path, 'archive');
      },
    });
    expect((await installChromeForTesting(options)).installed).toBe(true);
    expect(await readFile(successor, 'utf8')).toContain(String(process.pid));
  });
});
