import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

vi.setConfig({ testTimeout: 20_000 });

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === 'win32')('runPlaywright cancellation', () => {
  it('lets Playwright finish its own shutdown instead of force-killing the group when the gate exits first', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-grace-'));
    const cli = join(dir, 'fake-playwright.mjs');
    const wrapper = join(dir, 'wrapper.mjs');
    const reportFile = join(dir, 'report-written');
    const serverPidFile = join(dir, 'server-pid');
    const readyFile = join(dir, 'ready');

    // Stands in for Playwright: a detached web server of its own, and a SIGTERM handler that
    // takes a moment to write the report and stop that server before exiting.
    writeFileSync(
      cli,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
        `writeFileSync(${JSON.stringify(serverPidFile)}, String(server.pid));`,
        "process.on('SIGTERM', () => {",
        '  setTimeout(() => {',
        `    writeFileSync(${JSON.stringify(reportFile)}, 'written');`,
        "    try { process.kill(server.pid, 'SIGTERM'); } catch {}",
        '    process.exit(0);',
        '  }, 800);',
        '});',
        `writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
        'setInterval(() => {}, 1000);',
      ].join('\n')
    );
    writeFileSync(
      wrapper,
      [
        `import { runPlaywright } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'scripts/e2e-run/index.mjs')).href)};`,
        `process.exitCode = await runPlaywright(['x'], { cli: ${JSON.stringify(cli)}, quiet: true });`,
      ].join('\n')
    );

    const root = spawn(process.execPath, [wrapper], { stdio: 'ignore' });
    const closed = new Promise((resolve) => root.once('close', (code) => resolve(code)));
    let serverPid;
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(readyFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(existsSync(readyFile), 'the fake Playwright started').toBe(true);
      serverPid = Number(readFileSync(serverPidFile, 'utf8'));

      root.kill('SIGTERM');
      const code = await closed;

      expect(code).toBe(128 + 15);
      expect(existsSync(reportFile), 'Playwright was allowed to finish its shutdown').toBe(true);
      const gone = Date.now() + 3_000;
      while (isAlive(serverPid) && Date.now() < gone) await new Promise((r) => setTimeout(r, 25));
      expect(isAlive(serverPid), 'the web server it owned was stopped').toBe(false);
    } finally {
      if (serverPid && isAlive(serverPid)) process.kill(serverPid, 'SIGKILL');
      if (root.exitCode == null && root.signalCode == null) root.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
