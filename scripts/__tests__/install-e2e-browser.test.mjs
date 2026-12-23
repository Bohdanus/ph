import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

// These tests may launch native processes or wait for an installer.
vi.setConfig({ testTimeout: 30_000 });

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

afterEach(async () => {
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
});
