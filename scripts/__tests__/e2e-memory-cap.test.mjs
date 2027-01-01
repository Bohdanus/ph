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

function readIfPresent(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

function workerState({ pid, start }) {
  const stat = readIfPresent('/proc/' + pid + '/stat');
  if (stat === null) return 'gone';
  const fields = stat
    .slice(stat.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  if (!/^\d+$/.test(fields[19] ?? '')) throw new Error('Unrecognized worker stat');
  if (fields[19] !== start) return 'reused';
  if (fields[0] === 'Z' || fields[0] === 'X') return 'exited';
  return 'running';
}

function serviceState(unit) {
  const result = spawnSync(
    'systemctl',
    ['--user', 'show', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'ControlGroup', '--', unit],
    { encoding: 'utf8', timeout: 1000 }
  );
  if (result.error) throw result.error;
  const fields = Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  if (!fields.ActiveState || !fields.LoadState || (result.status !== 0 && fields.LoadState !== 'not-found')) {
    throw new Error('Cannot observe fixture service: ' + result.stderr);
  }
  return fields;
}

function terminalSnapshot(identity) {
  const worker = workerState(identity);
  const service = serviceState(identity.unit);
  const events = readIfPresent(join('/sys/fs/cgroup', identity.group, 'cgroup.events'));
  const populated = events === null ? null : /^populated ([01])$/m.exec(events)?.[1];
  if (populated === undefined) throw new Error('Cannot observe fixture cgroup population');
  return {
    worker,
    service: service.ActiveState,
    populated,
    terminal:
      worker !== 'running' &&
      ['inactive', 'failed'].includes(service.ActiveState) &&
      (populated === null || populated === '0'),
  };
}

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
    const marker = join(dir, 'identity.json');
    const pending = marker + '.tmp';
    const child = spawn(
      process.execPath,
      [
        cli,
        '--limit-bytes',
        String(96 * 1024 ** 2),
        '--',
        process.execPath,
        '-e',
        `const fs = require('node:fs');
          const stat = fs.readFileSync('/proc/self/stat', 'utf8');
          const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
          const groups = fs.readFileSync('/proc/self/cgroup', 'utf8');
          const group = groups.split('\\n').find(line => line.startsWith('0::'))?.slice(3);
          fs.writeFileSync(${JSON.stringify(pending)}, JSON.stringify({ pid: process.pid, start, group }));
          fs.renameSync(${JSON.stringify(pending)}, ${JSON.stringify(marker)});
          setInterval(() => {}, 1000)`,
      ],
      { stdio: 'ignore' }
    );
    let identity;
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(marker) && Date.now() < deadline && child.exitCode === null)
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      expect(existsSync(marker)).toBe(true);
      const recorded = JSON.parse(readFileSync(marker, 'utf8'));
      const unit = typeof recorded.group === 'string' ? recorded.group.split('/').at(-1) : '';
      expect(unit).toMatch(/^ph-e2e-cap-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.service$/);
      expect(recorded.group).toMatch(/^\/(?:[\w@.:\\-]+\/)*[\w.-]+$/);
      expect(recorded.group.split('/')).not.toContain('..');
      expect(Number.isSafeInteger(recorded.pid) && recorded.pid > 1).toBe(true);
      expect(recorded.start).toMatch(/^\d+$/);
      expect(workerState(recorded)).toBe('running');
      const membership = readIfPresent('/proc/' + recorded.pid + '/cgroup');
      expect(membership?.split('\n')).toContain('0::' + recorded.group);
      expect(serviceState(unit)).toMatchObject({ ActiveState: 'active', ControlGroup: recorded.group });
      identity = { ...recorded, unit };

      expect(child.kill('SIGKILL')).toBe(true);
      const stopDeadline = Date.now() + 10000;
      let snapshot = terminalSnapshot(identity);
      while (!snapshot.terminal && Date.now() < stopDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
        snapshot = terminalSnapshot(identity);
      }
      expect(snapshot.terminal, JSON.stringify(snapshot)).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      if (identity) {
        // Cleanup is idempotent and only targets the service verified while its worker was running.
        spawnSync('systemctl', ['--user', 'stop', '--', identity.unit], { timeout: 3000, stdio: 'ignore' });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25000);
});
