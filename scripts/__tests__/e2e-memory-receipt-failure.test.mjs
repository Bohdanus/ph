// What the memory supervisor does when its receipt cannot be published or its scratch cannot be removed. The real
// supervisor runs against the shared fake Linux; the Windows route runs against a fake compiler whose "supervisor"
// starts no job and no memory-capped workload.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorld, waitUntil, writeEvents } from './fixtures/fake-linux-world.mjs';

// Each case starts several node processes; allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const LIMIT = String(96 * 1024 ** 2);
const worlds = [];
const world = () => {
  const created = createWorld();
  worlds.push(created);
  return created;
};
afterEach(() => {
  for (const created of worlds.splice(0)) created.dispose();
});

/** Child code: put a directory where the receipt goes, so that only the final rename can fail. */
const block = (path) => `require('node:fs').mkdirSync(${JSON.stringify(path)});`;
const emitted = (stderr) => JSON.parse(/E2E_MEMORY_CAP_RECEIPT (.*)/.exec(stderr)[1]);
const NOT_WRITTEN = /receipt could not be written/;
const NOT_REMOVED = /could not remove .*e2e-memory-cap-/;

/** A receipt destination in a directory of its own, so that anything left beside it shows. */
function destination(w) {
  const path = w.path('out', 'receipt.json');
  mkdirSync(dirname(path));
  return path;
}

function supervise(w, path, code, env) {
  return w.supervise(['--limit-bytes', LIMIT, '--receipt', path, '--', process.execPath, '-e', code], env);
}

/** Cancel a run once its command is up. `before` is child code that runs ahead of the signal. */
async function cancel(w, { before = '', env } = {}) {
  const marker = w.path('child');
  const at = w.path('at');
  // The harness picks the receipt path, so the child waits to be told it.
  const run = w.start({
    code: `const fs = require('node:fs'); const at = ${JSON.stringify(at)};
      const go = () => { if (!fs.existsSync(at)) return setTimeout(go, 25); const path = fs.readFileSync(at, 'utf8'); ${before} fs.writeFileSync(${JSON.stringify(marker)}, ''); }; go(); setInterval(() => {}, 1000);`,
    env,
  });
  writeFileSync(at + '.part', run.receiptPath);
  renameSync(at + '.part', at);
  expect(await waitUntil(() => existsSync(marker))).toBe(true);
  run.child.kill('SIGTERM');
  return { exit: await run.exited, run, path: run.receiptPath };
}

describe.skipIf(process.platform === 'win32')('E2E memory supervisor receipt failures', () => {
  describe.each([
    ['linux', undefined],
    ['a platform without a boundary', { PH_FAKE_PLATFORM: 'freebsd' }],
  ])('a destination that cannot be written, on %s', (_platform, env) => {
    it.each([
      ['has no parent directory', (w) => w.path('missing', 'receipt.json')],
      [
        'has a file for a parent',
        (w) => {
          writeFileSync(w.path('plain'), 'kept');
          return w.path('plain', 'receipt.json');
        },
      ],
      [
        'is a directory',
        (w) => {
          mkdirSync(w.path('taken'));
          return w.path('taken');
        },
      ],
    ])('refuses one that %s, before any command starts', (_label, make) => {
      const w = world();
      const marker = w.path('ran');
      const path = make(w);
      const result = supervise(w, path, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`, env);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Receipt path is not writable, no command was started/);
      expect(existsSync(marker)).toBe(false);
      expect(w.runs()).toEqual([]);
      expect(readdirSync(w.tmp)).toEqual([]);
    });
  });

  describe('the atomic rename fails after the command ran', () => {
    it.each([
      ['success', '', 1, 'success', 0],
      ['a command failure', 'process.exitCode = 7;', 7, 'failure', 7],
      ['an OOM', writeEvents({ oom_kill: 1 }), 1, 'oom', 1],
    ])('after %s keeps the outcome and leaves no scratch', (_label, code, status, classification, exitCode) => {
      const w = world();
      const path = destination(w);
      const result = supervise(w, path, block(path) + code);
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr).toMatch(NOT_WRITTEN);
      expect(emitted(result.stderr)).toMatchObject({ classification, exitCode });
      expect(readdirSync(w.tmp)).toEqual([]);
      // What the command put there is not the supervisor's to delete, and no half-written file stays beside it.
      expect(readdirSync(dirname(path))).toEqual(['receipt.json']);
      expect(readdirSync(path)).toEqual([]);
    });

    it('after a cancellation keeps the signal status and leaves no scratch', async () => {
      const w = world();
      const { exit, run, path } = await cancel(w, { before: 'fs.mkdirSync(path);' });
      expect(exit, run.stderr()).toEqual({ status: 143, signal: null });
      expect(run.stderr()).toMatch(NOT_WRITTEN);
      expect(emitted(run.stderr())).toMatchObject({ classification: 'cancelled', exitCode: 143 });
      expect(readdirSync(w.tmp)).toEqual([]);
      expect(readdirSync(path)).toEqual([]);
    });

    it.each([
      ['success', '', 1],
      ['a command failure', 'process.exitCode = 7;', 7],
    ])('after %s on a platform without a boundary', (_label, code, status) => {
      const w = world();
      const path = destination(w);
      const result = supervise(w, path, block(path) + code, { PH_FAKE_PLATFORM: 'freebsd' });
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr).toMatch(NOT_WRITTEN);
      expect(readdirSync(dirname(path))).toEqual(['receipt.json']);
    });
  });

  describe('the scratch directory cannot be removed', () => {
    const env = { PH_FAKE_RM_FAILS: 'e2e-memory-cap-' };

    it.each([
      ['success', '', 0, 'success'],
      ['a command failure', 'process.exitCode = 7;', 7, 'failure'],
      ['an OOM', writeEvents({ oom_kill: 1 }), 1, 'oom'],
    ])('after %s reports it without replacing the outcome', (_label, code, status, classification) => {
      const w = world();
      const path = destination(w);
      const result = supervise(w, path, code, env);
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr).toMatch(NOT_REMOVED);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ classification, exitCode: status });
    });

    it('after a cancellation keeps the signal status', async () => {
      const w = world();
      const { exit, run } = await cancel(w, { env });
      expect(exit, run.stderr()).toEqual({ status: 143, signal: null });
      expect(run.stderr()).toMatch(NOT_REMOVED);
      expect(run.receipt()).toMatchObject({ classification: 'cancelled', exitCode: 143 });
    });

    it('together with a failed rename still reports both and keeps the command status', () => {
      const w = world();
      const path = destination(w);
      const result = supervise(w, path, block(path) + 'process.exitCode = 7;', env);
      expect(result.status, result.stderr).toBe(7);
      expect(result.stderr).toMatch(NOT_WRITTEN);
      expect(result.stderr).toMatch(NOT_REMOVED);
    });
  });

  describe('the Windows route', () => {
    // The compiler writes a stand-in supervisor that runs the command and then writes a completed job receipt.
    const fakeSupervisor = `#!${process.execPath}
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const command = args.slice(args.indexOf('--') + 1);
const rootExitCode = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' }).status;
const limit = Number(value('--limit-bytes'));
require('node:fs').writeFileSync(value('--receipt'), JSON.stringify({
  backend: 'windows-job-object', metric: 'job-committed-bytes', requestedBytes: limit, configuredBytes: limit,
  peakBytes: 1, memoryLimitNotifications: 0, completed: true, rootExitCode, lingeringDescendants: false, error: null,
}));
process.exit(rootExitCode);
`;
    function windows(w, extra = {}) {
      const directory = w.path('windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
      mkdirSync(directory, { recursive: true });
      const compiler = w.path('windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
      writeFileSync(
        compiler,
        `#!${process.execPath}
const out = process.argv.find((arg) => arg.startsWith('/out:')).slice(5);
require('node:fs').writeFileSync(out, ${JSON.stringify(fakeSupervisor)}, { mode: 0o700 });
`
      );
      chmodSync(compiler, 0o755);
      return { PH_FAKE_PLATFORM: 'win32', WINDIR: w.path('windows'), ...extra };
    }

    it.each([
      ['success', '', 1, 0],
      ['a command failure', 'process.exitCode = 7;', 7, 7],
    ])('keeps the outcome of %s when the rename fails, and retires its scratch', (_label, code, status, exitCode) => {
      const w = world();
      const path = destination(w);
      const result = supervise(w, path, block(path) + code, windows(w));
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr).toMatch(NOT_WRITTEN);
      expect(emitted(result.stderr)).toMatchObject({ backend: 'windows-job-object', exitCode });
      expect(readdirSync(w.tmp)).toEqual([]);
      expect(readdirSync(dirname(path))).toEqual(['receipt.json']);
    });

    it('keeps the command status when its own scratch cannot be removed', () => {
      const w = world();
      const path = destination(w);
      const env = windows(w, { PH_FAKE_RM_FAILS: 'ph-windows-memory-' });
      const result = supervise(w, path, 'process.exitCode = 7;', env);
      expect(result.status, result.stderr).toBe(7);
      expect(result.stderr).toMatch(/Windows memory cap cleanup failed/);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ classification: 'failure', exitCode: 7 });
    });
  });
});
