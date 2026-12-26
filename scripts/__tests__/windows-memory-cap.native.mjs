import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { superviseWindowsMemory } from '../e2e-run/windows-memory-cap.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 60_000 };
const limit = 512 * 1024 ** 2;

test('Windows cap reports the verified job and preserves command exit status', windows, async () => {
  const success = await superviseWindowsMemory([process.execPath, '-e', 'process.exit(0)'], limit);
  assert.equal(success.classification, 'success');
  assert.equal(success.exitCode, 0);
  assert.equal(success.memoryMaxBytes, limit);
  assert.equal(success.metric, 'job-committed-bytes');
  assert.ok(success.peakBytes > 0);
  const failure = await superviseWindowsMemory([process.execPath, '-e', 'process.exit(7)'], limit);
  assert.equal(failure.classification, 'failure');
  assert.equal(failure.exitCode, 7);
});

test('Windows cap refuses missing commands and excessive limits', windows, async () => {
  const missing = await superviseWindowsMemory(['ph-missing-executable-1245'], limit);
  assert.equal(missing.classification, 'unsupported');
  assert.notEqual(missing.exitCode, 0);
  const excessive = await superviseWindowsMemory([process.execPath, '-e', 'process.exit(0)'], 8 * 1024 ** 3 + 1);
  assert.equal(excessive.classification, 'unsupported');
  assert.notEqual(excessive.exitCode, 0);
});

test('Windows cap cancels the supervised tree', windows, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ph-job-cancel-test-'));
  const marker = path.join(directory, 'pid');
  const fixture = fileURLToPath(new URL('./fixtures/windows-job-worker.mjs', import.meta.url));
  let finished = false;
  const running = superviseWindowsMemory([process.execPath, fixture, 'hold', marker], limit).finally(() => {
    finished = true;
  });
  try {
    for (let i = 0; i < 400 && !finished && !existsSync(marker); i++) await delay(50);
    assert.ok(existsSync(marker), 'contained process did not start');
    process.emit('SIGTERM');
    const result = await running;
    assert.equal(result.classification, 'cancelled');
    assert.equal(result.exitCode, 143);
    await assertProcessGone(Number(readFileSync(marker, 'utf8')));
  } finally {
    if (!finished) process.emit('SIGTERM');
    await running;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Windows cap rejects lingering detached descendants', windows, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ph-job-lingering-test-'));
  const marker = path.join(directory, 'pid');
  const fixture = fileURLToPath(new URL('./fixtures/windows-job-worker.mjs', import.meta.url));
  let pid;
  try {
    const result = await superviseWindowsMemory([process.execPath, fixture, 'orphan', marker], limit);
    pid = Number(readFileSync(marker, 'utf8'));
    assert.equal(result.classification, 'lingering-descendants');
    assert.notEqual(result.exitCode, 0);
    await assertProcessGone(pid);
    pid = undefined;
  } finally {
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

async function assertProcessGone(pid) {
  assert.ok(Number.isInteger(pid) && pid > 0);
  for (let i = 0; i < 200; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(50);
  }
  assert.fail('contained process survived');
}

test('Windows cap cleans up when its Node wrapper is abruptly terminated', windows, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ph-job-wrapper-test-'));
  const marker = path.join(directory, 'pid');
  const fixture = fileURLToPath(new URL('./fixtures/windows-job-worker.mjs', import.meta.url));
  const moduleUrl = new URL('../e2e-run/windows-memory-cap.mjs', import.meta.url).href;
  const script =
    'import(' +
    JSON.stringify(moduleUrl) +
    ').then(m => m.superviseWindowsMemory(' +
    JSON.stringify([process.execPath, fixture, 'tree', marker]) +
    ',' +
    limit +
    '))';
  const logPath = path.join(directory, 'wrapper.log');
  const log = openSync(logPath, 'w');
  const wrapper = spawn(process.execPath, ['-e', script], { stdio: ['ignore', log, log], windowsHide: true });
  closeSync(log);
  let pid;
  try {
    for (let i = 0; i < 800 && !existsSync(marker) && wrapper.exitCode === null; i++) await delay(50);
    assert.ok(existsSync(marker), 'contained process did not start: ' + readFileSync(logPath, 'utf8'));
    pid = Number(readFileSync(marker, 'utf8'));
    wrapper.kill('SIGKILL');
    await assertProcessGone(pid);
    pid = undefined;
  } finally {
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Windows cap fails a combined child allocation above the limit', windows, async () => {
  const fixture = fileURLToPath(new URL('./fixtures/windows-job-worker.mjs', import.meta.url));
  const result = await superviseWindowsMemory([process.execPath, fixture, 'allocate', '128'], 256 * 1024 ** 2);
  assert.notEqual(result.exitCode, 0);
  assert.notEqual(result.classification, 'success');
  assert.ok(['observed', 'not-observed'].includes(result.limitSignal));
  if (result.limitSignal === 'observed') assert.equal(result.classification, 'memory-limit');
});

test('shared CLI dispatches Windows commands through the job backend', windows, () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ph-job-dispatch-test-'));
  const cli = fileURLToPath(new URL('../e2e-memory-cap.mjs', import.meta.url));
  try {
    for (const code of [0, 7]) {
      const receiptPath = path.join(directory, 'receipt-' + code + '.json');
      const result = spawnSync(
        process.execPath,
        [
          cli,
          '--limit-bytes',
          String(limit),
          '--receipt',
          receiptPath,
          '--',
          process.execPath,
          '-e',
          'process.exit(' + code + ')',
        ],
        { encoding: 'utf8', timeout: 60_000 }
      );
      assert.ifError(result.error);
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      assert.equal(result.status, code, result.stderr);
      assert.equal(receipt.backend, 'windows-job-object');
      assert.equal(receipt.classification, code === 0 ? 'success' : 'failure');
      assert.equal(receipt.exitCode, code);
      assert.ok(receipt.peakBytes > 0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Windows Playwright guard verifies the inherited job through the native API', windows, () => {
  const cli = fileURLToPath(new URL('../e2e-memory-cap.mjs', import.meta.url));
  const moduleUrl = new URL('../lib/e2e-memory-cap.mjs', import.meta.url).href;
  const code =
    'import { verifyE2eMemoryCap } from ' +
    JSON.stringify(moduleUrl) +
    '; console.log(JSON.stringify(verifyE2eMemoryCap()))';
  const env = { ...process.env };
  delete env.PH_E2E_WINDOWS_JOB_HELPER;
  const outside = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  assert.notEqual(outside.status, 0);
  // A Node child can have an additional libuv job. The verifier must still
  // observe the enclosing memory boundary through that job.
  const nested =
    "const r = require('node:child_process').spawnSync(process.execPath, " +
    JSON.stringify(['--input-type=module', '-e', code]) +
    ", {stdio:'inherit'}); process.exit(r.status ?? 1)";
  for (const command of [
    ['--input-type=module', '-e', code],
    ['-e', nested],
  ]) {
    const inside = spawnSync(
      process.execPath,
      [cli, '--limit-bytes', String(limit), '--', process.execPath, ...command],
      { encoding: 'utf8', timeout: 60_000 }
    );
    assert.ifError(inside.error);
    assert.equal(inside.status, 0, inside.stderr);
    const verified = JSON.parse(inside.stdout.trim());
    assert.equal(verified.backend, 'windows-job-object');
    assert.equal(verified.memoryMaxBytes, limit);
  }
});
