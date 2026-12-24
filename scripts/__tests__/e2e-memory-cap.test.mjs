import { setTimeout as nodeTimeout } from 'node:timers';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// These tests may launch native processes or wait for an installer.
vi.setConfig({ testTimeout: 30_000 });

const cli = resolve('scripts/e2e-memory-cap.mjs');
const probe =
  process.platform === 'linux'
    ? spawnSync(
        'systemd-run',
        ['--user', '--wait', '--pipe', '--quiet', '-p', 'MemoryMax=64M', '-p', 'MemorySwapMax=0', '/bin/true'],
        { encoding: 'utf8', timeout: 10000 }
      )
    : { status: 1, stderr: 'Linux required' };
const available = probe.status === 0;
const suite = available ? describe : describe.skip;
if (!available)
  console.warn(
    'Memory cap tests skipped: user systemd memory delegation unavailable',
    probe.stderr || probe.error?.message || ''
  );

suite('cgroup memory cap', () => {
  function run(dir, code, limit = 96 * 1024 ** 2) {
    const receipt = join(dir, 'receipt.json');
    const result = spawnSync(
      process.execPath,
      [cli, '--limit-bytes', String(limit), '--receipt', receipt, '--', process.execPath, '-e', code],
      {
        encoding: 'utf8',
        timeout: 20000,
      }
    );
    return { result, receipt: existsSync(receipt) ? JSON.parse(readFileSync(receipt, 'utf8')) : null };
  }
  function temporary(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-cap-test-'));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  it('runs a small command with a verified memory and swap limit', () =>
    temporary((dir) => {
      const { result, receipt } = run(dir, "process.stdout.write('ok')");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('ok');
      expect(receipt).toMatchObject({
        version: 2,
        classification: 'success',
        limitBytes: 96 * 1024 ** 2,
        swapMaxBytes: 0,
      });
      expect(Number(receipt.memoryMaxBytes)).toBeLessThanOrEqual(96 * 1024 ** 2);
      expect(receipt.peakBytes).toBeGreaterThan(0);
    }));
  it(
    'classifies aggregate descendant OOM and returns failure',
    () =>
      temporary((dir) => {
        const child = 'Buffer.alloc(64 * 1024 * 1024, 1); setTimeout(() => {}, 2000)';
        const code = `const { spawn } = require('node:child_process'); const a = Buffer.alloc(40 * 1024 * 1024, 1); const c = spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' }); c.on('exit', n => process.exit(n ?? 1)); setTimeout(() => console.log(a.length), 3000);`;
        const { result, receipt } = run(dir, code);
        expect(result.status).not.toBe(0);
        expect(receipt?.classification).toBe('oom');
        expect(Number(receipt.eventsDelta?.oom_kill ?? receipt.eventsDelta?.oomKill)).toBeGreaterThan(0);
      }),
    30000
  );
  it('rejects invalid limits before launching the command', () =>
    temporary((dir) => {
      const marker = join(dir, 'launched');
      const result = spawnSync(
        process.execPath,
        [
          cli,
          '--limit-bytes',
          '-1',
          '--',
          process.execPath,
          '-e',
          `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`,
        ],
        { encoding: 'utf8', timeout: 10000 }
      );
      expect(result.status).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
    }));

  it('cleans up its own command on cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-cap-cancel-'));
    const marker = join(dir, 'pid');
    const receipt = join(dir, 'receipt.json');
    const child = spawn(
      process.execPath,
      [
        cli,
        '--limit-bytes',
        String(96 * 1024 ** 2),
        '--receipt',
        receipt,
        '--',
        process.execPath,
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`,
      ],
      { stdio: 'ignore' }
    );
    const ended = new Promise((resolveExit) => child.once('exit', resolveExit));
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(marker) && Date.now() < deadline && child.exitCode === null) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      }
      expect(existsSync(marker)).toBe(true);
      const pid = Number(readFileSync(marker, 'utf8'));
      child.kill('SIGTERM');
      await Promise.race([
        ended,
        new Promise((_, reject) => {
          const timer = nodeTimeout(() => reject(new Error('cancellation timed out')), 10000);
          timer.unref();
        }),
      ]);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(JSON.parse(readFileSync(receipt, 'utf8')).classification).toBe('cancelled');
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25000);

  it(
    'refuses success when a command leaves a descendant running and cleans it up',
    () =>
      temporary((dir) => {
        const marker = join(dir, 'descendant');
        const receiptPath = join(dir, 'receipt.json');
        const code = `const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(child.pid)); child.unref();`;
        const result = spawnSync(
          process.execPath,
          [cli, '--limit-bytes', String(96 * 1024 ** 2), '--receipt', receiptPath, '--', process.execPath, '-e', code],
          { encoding: 'utf8', timeout: 15000 }
        );
        expect(result.status).not.toBe(0);
        const pid = Number(readFileSync(marker, 'utf8'));
        expect(() => process.kill(pid, 0)).toThrow();
        expect(JSON.parse(readFileSync(receiptPath, 'utf8')).classification).not.toBe('success');
      }),
    20000
  );

  it('cleans up its own service when the supervisor is killed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-cap-watchdog-'));
    const marker = join(dir, 'pid');
    const child = spawn(
      process.execPath,
      [
        cli,
        '--limit-bytes',
        String(96 * 1024 ** 2),
        '--',
        process.execPath,
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`,
      ],
      { stdio: 'ignore' }
    );
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(marker) && Date.now() < deadline && child.exitCode === null)
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      expect(existsSync(marker)).toBe(true);
      const pid = Number(readFileSync(marker, 'utf8'));
      child.kill('SIGKILL');
      const stopDeadline = Date.now() + 10000;
      let alive = true;
      while (alive && Date.now() < stopDeadline) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        if (alive) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      }
      expect(alive).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25000);
});
