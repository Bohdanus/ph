import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { superviseTestSync, validateTestCommand } from '../lib/supervised-test.mjs';

vi.setConfig({ testTimeout: 30_000 });

describe.skipIf(process.platform === 'win32')('test supervision', () => {
  it('preserves command output and exit status', () => {
    const result = superviseTestSync([process.execPath, '-e', "console.log('hello'); process.exitCode = 7"]);
    expect(result).toMatchObject({ status: 7, stdout: 'hello\n', drained: true, timedOut: false });
  });

  it('kills a hanging grandchild even when the immediate command exits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervised-test-'));
    try {
      const pidFile = join(dir, 'pid');
      const grandchild = "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000)";
      const parent = `const {spawn}=require('node:child_process'); const fs=require('node:fs');
        const c=spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:['ignore','ignore','ignore','ipc']});
        c.once('message',()=>{fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid)); c.disconnect(); c.unref();});`;
      const result = superviseTestSync([process.execPath, '-e', parent], { timeoutMs: 5000 });
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(result.drained).toBe(true);
      const stat = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).stdout.trim();
      expect(stat === '' || stat.startsWith('Z')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('times out a blocked command and drains it', () => {
    const result = superviseTestSync([process.execPath, '-e', 'while (true) {}'], { timeoutMs: 300 });
    expect(result).toMatchObject({ status: null, timedOut: true, drained: true });
  });

  it('rejects invalid limits before launching', () => {
    expect(() => validateTestCommand(['node'], 0)).toThrow();
    expect(() => validateTestCommand(['node'], Infinity)).toThrow();
    expect(() => validateTestCommand([], 100)).toThrow();
  });
});
