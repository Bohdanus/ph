import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { startWindowsJob } from '../e2e-run/windows-job.mjs';

const MiB = 1024 * 1024;
const source = fileURLToPath(new URL('../e2e-run/windows-job-supervisor.cs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/windows-job-worker.mjs', import.meta.url));

async function startForTest(create) {
  for (let attempt = 0; ; attempt++) {
    let child;
    try {
      child = create();
      await once(child, 'spawn');
      return child;
    } catch (error) {
      if (child?.pid || attempt >= 4 || !['UNKNOWN', 'EBUSY', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      await delay(200 * (attempt + 1));
    }
  }
}

async function startWindowsJobForTest(options) {
  return startForTest(() => startWindowsJob(options));
}

describe('native Windows job supervisor', { skip: process.platform !== 'win32' }, () => {
  let directory, supervisor, compiler;
  before(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'ph-job-test-'));
    supervisor = path.join(directory, 'supervisor.exe');
    compiler = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    for (const [input, output] of [[source, supervisor]]) {
      const result = spawnSync(compiler, ['/nologo', '/platform:x64', '/target:exe', `/out:${output}`, input], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(result.status, 0, result.stderr + result.stdout + String(result.error ?? ''));
    }
  });
  after(() => {
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function run(limit, executable, args, name) {
    const receiptPath = path.join(directory, `${name}.json`);
    let result;
    for (let attempt = 0; attempt < 4; attempt++) {
      result = spawnSync(
        supervisor,
        [
          '--parent-pid',
          String(process.pid),
          '--limit-bytes',
          String(limit),
          '--receipt',
          receiptPath,
          '--',
          executable,
          ...args,
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        }
      );
      if (!result.error || result.pid || result.status !== null) break;
      // Retry only when Windows never created the supervisor.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
    assert.ifError(result.error);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    return { ...result, receipt };
  }

  it('runs a command with exact arguments and records the configured job', () => {
    const args = ['space here', 'quote"here', 'trailing\\', '', 'plain'];
    const result = run(
      512 * MiB,
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...args],
      'normal'
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
    assert.equal(result.receipt.backend, 'windows-job-object');
    assert.equal(result.receipt.metric, 'job-committed-bytes');
    assert.equal(result.receipt.configuredBytes, 512 * MiB);
    assert.ok(result.receipt.peakBytes > 0);
    assert.equal(result.receipt.rootExitCode, 0);
    assert.equal(result.receipt.completed, true);
  });

  it('forwards the gated command standard input through the adapter', async () => {
    const receiptPath = path.join(directory, 'adapter.json');
    const child = await startWindowsJobForTest({
      executable: process.execPath,
      args: ['-e', "process.stdout.write(require('node:fs').readFileSync(0, 'utf8'))"],
      cwd: directory,
      stdio: ['pipe', 'pipe', 'pipe'],
      receiptPath,
      limitBytes: 512 * MiB,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const closed = once(child, 'close');
    child.stdin.end('gate input');
    const [code] = await closed;
    assert.equal(code, 0, stderr);
    assert.equal(stdout, 'gate input');
    assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).completed, true);
    assert.throws(
      () =>
        startWindowsJob({
          executable: process.execPath,
          args: [],
          receiptPath,
          limitBytes: 512 * MiB,
        }),
      /fresh Windows job receipt/
    );
  });

  it('contains combined child and grandchild allocations under a small limit', () => {
    const control = run(512 * MiB, process.execPath, [fixture, 'allocate', '128'], 'control');
    assert.equal(control.status, 0, control.stderr + control.stdout);
    assert.match(control.stdout, /allocation-ok/);
    const limited = run(256 * MiB, process.execPath, [fixture, 'allocate', '128'], 'limited');
    assert.notEqual(limited.status, 0, limited.stderr + limited.stdout);
    assert.ok(
      limited.receipt.memoryLimitNotifications > 0 ||
        /allocation-failed|allocation failed|out of memory|out-of-memory|array buffer/i.test(limited.stderr),
      limited.stderr + limited.stdout
    );
    assert.equal(limited.receipt.configuredBytes, 256 * MiB);
    assert.equal(limited.receipt.completed, true);
    // Windows does not guarantee delivery of ordinary job completion notifications.
    assert.ok(limited.receipt.memoryLimitNotifications >= 0);
  });

  it('fails closed when the requested command cannot start', () => {
    const result = run(512 * MiB, path.join(directory, 'missing.exe'), [], 'missing');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /windows-job-supervisor/);
    assert.ok(result.receipt.completed === false || result.receipt.rootExitCode !== 0);
  });

  it('kills descendants when the supervisor is cancelled without affecting another process', async () => {
    const marker = path.join(directory, 'child.pid');
    const receipt = path.join(directory, 'cancelled.json');
    const unrelated = await startForTest(() =>
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    );
    unrelated.unref();
    let child;
    try {
      child = await startForTest(() =>
        spawn(
          supervisor,
          [
            '--parent-pid',
            String(process.pid),
            '--limit-bytes',
            String(512 * MiB),
            '--receipt',
            receipt,
            '--',
            process.execPath,
            fixture,
            'tree',
            marker,
          ],
          {
            windowsHide: true,
            stdio: 'ignore',
          }
        )
      );
      const closed = new Promise((resolve) => child.once('close', resolve));
      let descendant;
      for (let i = 0; i < 200 && !existsSync(marker); i++) await delay(50);
      assert.ok(existsSync(marker), 'contained descendant did not start');
      descendant = Number(readFileSync(marker, 'utf8'));
      assert.ok(descendant > 0);
      child.kill('SIGKILL');
      await Promise.race([
        closed,
        delay(10_000, undefined, { ref: false }).then(() => {
          throw new Error('supervisor did not close');
        }),
      ]);
      let alive = true;
      for (let i = 0; i < 200 && alive; i++) {
        try {
          process.kill(descendant, 0);
          await delay(50);
        } catch (error) {
          if (error.code === 'ESRCH') alive = false;
          else throw error;
        }
      }
      assert.equal(alive, false, 'contained descendant survived supervisor cancellation');
      assert.equal(unrelated.exitCode, null, 'unrelated process was terminated');
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill('SIGKILL');
    }
  });
});
