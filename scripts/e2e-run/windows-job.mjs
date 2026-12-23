import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.join(path.dirname(fileURLToPath(import.meta.url)), 'windows-job-supervisor.cs');

/**
 * Start an entire command tree inside a Windows job. The supervisor gates its
 * worker until assignment, and closing the supervisor kills the job. A fresh
 * receipt path is required so a failed launch cannot reuse old evidence.
 */
export function startWindowsJob({
  executable,
  args,
  cwd,
  env = process.env,
  stdio = 'inherit',
  receiptPath,
  limitBytes,
}) {
  if (process.platform !== 'win32') throw new Error('Windows job enforcement is unavailable on this platform');
  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0 || limitBytes > 8 * 1024 ** 3)
    throw new RangeError('Invalid Windows job limit');
  if (!receiptPath || existsSync(receiptPath)) throw new Error('A fresh Windows job receipt path is required');
  const root = env.WINDIR ?? env.SystemRoot ?? process.env.WINDIR;
  if (!root) throw new Error('Windows job enforcement is unavailable without the .NET Framework compiler');
  const compiler = path.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const directory = mkdtempSync(path.join(tmpdir(), 'ph-windows-job-'));
  const cleanup = () => {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.error('Windows job supervisor cleanup failed:', error.message);
    }
  };
  try {
    const supervisor = path.join(directory, 'supervisor.exe');
    const compile = spawnSync(compiler, ['/nologo', '/platform:x64', '/target:exe', `/out:${supervisor}`, source], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    if (compile.error || compile.status !== 0) {
      throw new Error(
        `Windows job supervisor compilation failed: ${compile.error?.message || compile.stderr || compile.stdout || 'unknown compiler error'}`
      );
    }
    const child = spawn(
      supervisor,
      [
        '--parent-pid',
        String(process.pid),
        '--limit-bytes',
        String(limitBytes),
        '--receipt',
        path.resolve(receiptPath),
        '--',
        executable,
        ...args,
      ],
      {
        cwd,
        env,
        stdio,
        windowsHide: true,
      }
    );
    child.once('close', cleanup);
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}
