// PROPOSED NEW FILE (passes at HEAD): scripts/__tests__/e2e-memory-cap.fake-linux.test.mjs
// Needs scripts/__tests__/fixtures/{fake-linux-cgroup,fake-linux-world,fake-systemd-run,fake-systemctl}.mjs.
//
// Why: every test in e2e-memory-cap.test.mjs needs a user systemd with the memory controller delegated and is
// skipped everywhere else, so on a developer machine without it (and on macOS) none of the supervisor's decisions
// are exercised: how the receipt is classified, that an OOM the command hides by exiting 0 still fails the run, that
// a unit the manager did not cap is refused before the command starts, that cancellation stops only its own unit.
// Here the real supervisor, worker and cgroup verifier run against a synthetic /proc and /sys/fs/cgroup and fake
// `systemd-run` and `systemctl` commands. What the kernel itself enforces (the OOM kill, descendants staying in the
// group) is NOT proven here; that stays with the real-systemd file.
//
// Mutants it kills that the macOS-runnable tests of the memory boundary do not (ids from the review report):
//   verifier (scripts/lib/e2e-memory-cap.mjs): L01 L03 L04 L05 L06 L07 L08 L09 L10 L12 L14 L16 L17 L18
//   config guard: G04 G05 G06 G07
//   supervisor and worker (scripts/e2e-memory-cap.mjs): S01-S21 S23-S50 S52-S57
//   e2e-run entry: R02-R07; npm scripts: P01-P03; Playwright configs: C02
// Equivalent or untestable and therefore not killed: L11 L13 S22 S51 R08.
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLI,
  E2E_RUN,
  GIB8,
  GUARD,
  LIB,
  PRELOAD,
  alive,
  createWorld,
  evaluate,
  setUnit,
  waitUntil,
  writeEvents,
  writePeak,
  FIND_UNIT,
} from './fixtures/fake-linux-world.mjs';

// Each case starts several node processes; allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const MIB = 1024 ** 2;
const worlds = [];
const world = (options) => {
  const created = createWorld(options);
  worlds.push(created);
  return created;
};
afterEach(() => {
  for (const created of worlds.splice(0)) created.dispose();
});

/** Child code: record this process and the fake unit it runs in. */
const touch = (path) =>
  `{ ${FIND_UNIT} fs.writeFileSync(${JSON.stringify(path + '.part')}, JSON.stringify({ pid: process.pid, unit })); fs.renameSync(${JSON.stringify(path + '.part')}, ${JSON.stringify(path)}); }`;
/** Child code for a run that has no unit (a platform with no boundary): record this process only. */
const mark = (path) =>
  `{ const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(path + '.part')}, JSON.stringify({ pid: process.pid })); fs.renameSync(${JSON.stringify(path + '.part')}, ${JSON.stringify(path)}); }`;
const marked = (path) => JSON.parse(readFileSync(path, 'utf8'));
const idle = 'setInterval(() => {}, 1000);';

describe.skipIf(process.platform === 'win32')('E2E memory supervisor against a fake Linux', () => {
  describe('a run that completes', () => {
    it('asks the manager for the cap, no swap and a control-group kill, and records what it measured', () => {
      const w = world();
      const marker = w.path('ran');
      const { result, receipt, receiptPath, stderrReceipt } = w.run({
        code: touch(marker) + "process.stdout.write('ok');",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('ok');
      expect(existsSync(marker)).toBe(true);
      const [run] = w.runs();
      expect(run.properties).toEqual({
        MemoryMax: String(96 * MIB),
        MemorySwapMax: '0',
        KillMode: 'control-group',
        OOMPolicy: 'continue',
      });
      expect(run.args.slice(0, 4)).toEqual(['--user', '--quiet', '--wait', '--pipe']);
      expect(run.unit).toMatch(/^ph-e2e-cap-[0-9a-f-]{36}\.service$/);
      // toMatchObject: the receipt may carry more fields over time; these are the ones that prove the cap.
      expect(receipt).toMatchObject({
        version: expect.any(Number),
        classification: 'success',
        limitBytes: 96 * MIB,
        memoryMaxBytes: 96 * MIB,
        swapMaxBytes: 0,
        peakBytes: 1048576,
        eventsDelta: { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0, oom_group_kill: 0 },
        exitCode: 0,
      });
      expect(JSON.parse(stderrReceipt)).toEqual(receipt);
      expect(statSync(receiptPath).mode & 0o777).toBe(0o600);
    });

    it('hands the command, its arguments and its working directory to the worker unchanged', () => {
      const w = world();
      const code = 'process.exit(0) /* "quoted" \'single\' $HOME spaces */';
      const { result } = w.run({ code });
      expect(result.status, result.stderr).toBe(0);
      const [request] = w.requests();
      expect(request).toMatchObject({
        limitBytes: 96 * MIB,
        command: process.execPath,
        args: ['-e', code],
        cwd: process.cwd(),
      });
      expect(request.supervisorPid).toEqual(expect.any(Number));
      expect(request.supervisorStart).toEqual(expect.any(String));
    });

    it('passes the command exit status through and classifies a nonzero one as a failure', () => {
      const w = world();
      const { result, receipt } = w.run({ code: 'process.exit(7)' });
      expect(result.status).toBe(7);
      expect(receipt).toMatchObject({ classification: 'failure', exitCode: 7 });
    });

    it('reports a command killed by a signal as 128 plus the signal', () => {
      const w = world();
      const { result, receipt } = w.run({ code: "process.kill(process.pid, 'SIGKILL')" });
      expect(result.status).toBe(137);
      expect(receipt).toMatchObject({ classification: 'failure', exitCode: 137 });
    });

    it('records the highest peak it saw even when the counter later reads lower', () => {
      const w = world();
      const { result, receipt } = w.run({
        code: writePeak(5 * MIB) + 'setTimeout(() => {' + writePeak(2 * MIB) + '}, 700);',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(receipt.peakBytes).toBe(5 * MIB);
    });

    it('records a lower cap set by an ancestor as the effective limit, and still succeeds', () => {
      const w = world({ ancestor: { memoryMax: String(48 * MIB) + '\n' } });
      const { result, receipt } = w.run({ code: '' });
      expect(result.status, result.stderr).toBe(0);
      expect(receipt).toMatchObject({
        classification: 'success',
        limitBytes: 96 * MIB,
        memoryMaxBytes: 48 * MIB,
        swapMaxBytes: 0,
      });
    });

    it('accepts exactly the 8 GiB ceiling', () => {
      const w = world();
      const { result, receipt } = w.run({ limit: GIB8, code: '' });
      expect(result.status, result.stderr).toBe(0);
      expect(receipt).toMatchObject({ classification: 'success', limitBytes: GIB8, memoryMaxBytes: GIB8 });
      expect(w.runs()[0].properties.MemoryMax).toBe(String(GIB8));
    });
  });

  describe('what the supervisor cannot measure', () => {
    it('runs the command in the directory the supervisor was started in, not where the manager starts units', () => {
      const w = world();
      const out = w.path('cwd');
      const where = w.path('elsewhere');
      mkdirSync(where);
      const { result } = w.run({
        code: `require('node:fs').writeFileSync(${JSON.stringify(out)}, process.cwd())`,
        cwd: where,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(out, 'utf8')).toBe(realpathSync(where));
    });

    it('classifies a command that cannot be started as a failure', () => {
      const w = world();
      const result = w.supervise(['--receipt', w.path('r.json'), '--', join(w.root, 'no-such-command')]);
      expect(result.status).toBe(1);
      expect(JSON.parse(readFileSync(w.path('r.json'), 'utf8'))).toMatchObject({
        classification: 'failure',
        exitCode: 1,
      });
    });

    it('does not report success when the manager says the unit failed after the command finished cleanly', () => {
      const w = world({ serviceExit: 3 });
      const { result, receipt } = w.run({ code: '' });
      expect(result.status).toBe(3);
      expect(receipt).toMatchObject({ classification: 'failure', exitCode: 3 });
    });

    it('refuses a run whose cgroup has no memory.peak (kernel older than 5.19), because nothing was measured', () => {
      const w = world({ initialPeak: 'absent' });
      const { result, receipt } = w.run({ code: '' });
      expect(result.status).toBe(1);
      expect(receipt).toMatchObject({ classification: 'unsupported', exitCode: 1, peakBytes: null, eventsDelta: null });
    });

    it('refuses a run whose memory.peak never rises above zero, because nothing was measured', () => {
      const w = world({ initialPeak: 0 });
      const { result, receipt } = w.run({ code: '' });
      expect(result.status).toBe(1);
      expect(receipt).toMatchObject({ classification: 'unsupported', exitCode: 1 });
      // Recorded as zero, or as not measured at all: either way never a positive peak.
      expect([0, null]).toContain(receipt.peakBytes);
    });

    it('still names an OOM as an OOM when the peak could not be measured', () => {
      const w = world({ initialPeak: 0 });
      const { result, receipt } = w.run({ code: writeEvents({ oom_kill: 1 }) });
      expect(result.status).toBe(1);
      expect(receipt.classification).toBe('oom');
    });
  });

  describe('memory events', () => {
    it('fails and classifies an OOM kill even when the command hides it by exiting 0', () => {
      const w = world();
      const { result, receipt } = w.run({ code: writeEvents({ oom_kill: 1 }) });
      expect(result.status).toBe(1);
      expect(receipt).toMatchObject({ classification: 'oom', exitCode: 1 });
      expect(receipt.eventsDelta).toMatchObject({ oom_kill: 1, oom: 0 });
    });

    it('treats an oom event with no kill as an OOM too', () => {
      const w = world();
      const { result, receipt } = w.run({ code: writeEvents({ oom: 1 }) });
      expect(result.status).toBe(1);
      expect(receipt.classification).toBe('oom');
    });

    it('reports an OOM as 1 and as an OOM when the command also exited with its own failure', () => {
      const w = world();
      const { result, receipt } = w.run({ code: writeEvents({ oom_kill: 1 }) + 'process.exit(9)' });
      expect(result.status).toBe(1);
      expect(receipt).toMatchObject({ classification: 'oom', exitCode: 1 });
    });

    it('does not fail a run that only reached the limit and was reclaimed', () => {
      const w = world();
      const { result, receipt } = w.run({ code: writeEvents({ max: 9, high: 3 }) });
      expect(result.status, result.stderr).toBe(0);
      expect(receipt).toMatchObject({
        classification: 'success',
        eventsDelta: { max: 9, high: 3, oom: 0, oom_kill: 0 },
      });
    });

    it('counts only the events that happened after the command started', () => {
      const w = world({ initialEvents: 'low 0\nhigh 0\nmax 4\noom 2\noom_kill 2\noom_group_kill 0\n' });
      const quiet = w.run({ code: '' });
      expect(quiet.result.status, quiet.result.stderr).toBe(0);
      expect(quiet.receipt.eventsDelta).toEqual({ low: 0, high: 0, max: 0, oom: 0, oom_kill: 0, oom_group_kill: 0 });
      const killed = w.run({ code: writeEvents({ max: 4, oom: 2, oom_kill: 3 }) });
      expect(killed.receipt).toMatchObject({ classification: 'oom', eventsDelta: { oom_kill: 1, oom: 0, max: 0 } });
    });
  });

  describe('descendants left behind', () => {
    it('refuses success while a descendant is still running, and the descendant is gone afterwards', async () => {
      const w = world();
      const pidFile = w.path('descendant');
      const { result, receipt } = w.run({
        code: `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
          require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`,
      });
      expect(result.status).toBe(1);
      expect(receipt).toMatchObject({ classification: 'lingering-descendants', exitCode: 1 });
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(await waitUntil(() => !alive(pid), { timeout: 10000 })).toBe(true);
    });

    it('allows a descendant that finishes within the shutdown grace', () => {
      const w = world();
      const { result, receipt } = w.run({
        code: `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' }).unref();`,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(receipt.classification).toBe('success');
    });
  });

  describe('a boundary that is not there', () => {
    const refused = ({ result, receipt }, marker, message) => {
      expect(result.status).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(receipt).toMatchObject({
        classification: 'unsupported',
        memoryMaxBytes: null,
        swapMaxBytes: null,
        peakBytes: null,
        eventsDelta: null,
        exitCode: 1,
      });
      if (message) expect(result.stderr).toMatch(message);
    };

    it('refuses when the user manager cannot be reached, without starting the command', () => {
      const w = world({ mode: 'bus-unavailable' });
      const marker = w.path('ran');
      refused(w.run({ code: touch(marker) }), marker, /Failed to connect to bus/);
    });

    it('refuses when systemd-run is not installed', () => {
      const w = world();
      const marker = w.path('ran');
      const empty = w.path('empty-bin');
      mkdirSync(empty);
      refused(w.run({ code: mark(marker), env: { PATH: empty } }), marker);
      expect(w.runs()).toEqual([]);
    });

    it('refuses when the manager does not apply the memory cap, before the command starts', () => {
      const w = world({ mode: 'ignore-properties' });
      const marker = w.path('ran');
      refused(w.run({ code: touch(marker) }), marker, /memory or swap limit is not enforced/);
    });

    it('refuses when the manager applies the memory cap but leaves swap on', () => {
      const w = world({ mode: 'ignore-swap' });
      const marker = w.path('ran');
      refused(w.run({ code: touch(marker) }), marker, /memory or swap limit is not enforced/);
    });
  });

  describe('the supervisor is cancelled', () => {
    it.each([
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ])('stops only its own unit on %s and exits %i', async (signal, status) => {
      const w = world();
      const marker = w.path('child');
      const sentinel = w.sentinel();
      const run = w.start({ code: touch(marker) + idle });
      expect(await waitUntil(() => existsSync(marker))).toBe(true);
      const { pid, unit } = marked(marker);
      run.child.kill(signal);
      expect(await run.exited).toEqual({ status, signal: null });
      expect(run.receipt()).toMatchObject({ classification: 'cancelled', exitCode: status });
      expect(await waitUntil(() => !alive(pid), { timeout: 10000 })).toBe(true);
      expect(w.stops().length).toBeGreaterThan(0);
      expect(w.stops().every((args) => args.join(' ') === `--user stop ${unit}`)).toBe(true);
      expect(alive(sentinel)).toBe(true);
    });

    it('still ends promptly when the manager cannot stop the unit, and the unit then ends by itself', async () => {
      const w = world({ systemctl: 'fails' });
      const marker = w.path('child');
      const run = w.start({ code: touch(marker) + idle });
      expect(await waitUntil(() => existsSync(marker))).toBe(true);
      const { pid } = marked(marker);
      run.child.kill('SIGTERM');
      expect(await run.exited).toEqual({ status: 143, signal: null });
      expect(run.receipt()).toMatchObject({ classification: 'cancelled', exitCode: 143 });
      // The supervisor is gone, so the worker's watchdog must take the unit down.
      expect(await waitUntil(() => !alive(pid), { timeout: 15000 })).toBe(true);
    });

    it('leaves a concurrent run in its own unit untouched', async () => {
      const w = world();
      const aMarker = w.path('a');
      const bMarker = w.path('b');
      const release = w.path('release');
      const waiting = (marker) =>
        touch(marker) +
        `const wait = () => (require('node:fs').existsSync(${JSON.stringify(release)}) ? process.exit(0) : setTimeout(wait, 25)); wait();`;
      const a = w.start({ code: waiting(aMarker) });
      const b = w.start({ code: waiting(bMarker) });
      expect(await waitUntil(() => existsSync(aMarker) && existsSync(bMarker))).toBe(true);
      const [aRun, bRun] = [marked(aMarker), marked(bMarker)];
      expect(aRun.unit).not.toBe(bRun.unit);
      expect(new Set(w.requests().map((request) => request.supervisorPid)).size).toBe(2);
      expect(new Set(w.runs().map((run) => run.workerDirectory)).size).toBe(2);
      a.child.kill('SIGTERM');
      expect((await a.exited).status).toBe(143);
      expect(alive(bRun.pid)).toBe(true);
      expect(new Set(w.stops().map((args) => args[2]))).toEqual(new Set([aRun.unit]));
      writeFileSync(release, '');
      expect(await b.exited).toEqual({ status: 0, signal: null });
      expect(b.receipt()).toMatchObject({ classification: 'success', exitCode: 0 });
      // The finished run stops its own (already ended) unit as well, and never the other one.
      expect(w.stops().filter((args) => args[2] === bRun.unit).length).toBeGreaterThan(0);
      expect(w.stops().every((args) => args.length === 3 && args[0] === '--user' && args[1] === 'stop')).toBe(true);
    });

    it('ends its command and removes the request files when the supervisor itself is killed', async () => {
      const w = world();
      const marker = w.path('child');
      const run = w.start({ code: touch(marker) + idle });
      expect(await waitUntil(() => existsSync(marker))).toBe(true);
      const { pid } = marked(marker);
      const [{ workerDirectory }] = w.runs();
      expect(existsSync(join(workerDirectory, 'request.json'))).toBe(true);
      run.child.kill('SIGKILL');
      await run.exited;
      expect(await waitUntil(() => !alive(pid), { timeout: 15000 })).toBe(true);
      expect(await waitUntil(() => !existsSync(workerDirectory), { timeout: 5000 })).toBe(true);
    });
  });

  describe('the worker', () => {
    const workerEnv = (w) => ({
      ...process.env,
      PH_FAKE_LINUX_ROOT: w.root,
      PH_FAKE_UNIT_CGROUP: '/user.slice/ph-fake.service',
    });
    const requestDirectory = (w, overrides) => {
      const dir = w.track(mkdtempSync(join(tmpdir(), 'e2e-memory-cap-')));
      writeFileSync(
        join(dir, 'request.json'),
        JSON.stringify({
          limitBytes: 96 * MIB,
          command: process.execPath,
          args: ['-e', ''],
          cwd: process.cwd(),
          env: {},
          supervisorPid: process.pid,
          supervisorStart: String(1_000_000 + process.pid),
          ...overrides,
        })
      );
      return dir;
    };
    const runWorker = (w, dir, { ack = false, env = {} } = {}) =>
      new Promise((done) => {
        const child = spawn(process.execPath, ['--import', PRELOAD, CLI, '--worker', dir], {
          env: { ...workerEnv(w), ...env },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        if (ack) writeFileSync(join(dir, 'ack'), '');
        child.once('exit', (status) => done({ status, stderr }));
      });

    it('refuses to run for a supervisor whose process start time does not match, as after a PID reuse', async () => {
      const w = world();
      setUnit(w, { memoryMax: String(96 * MIB) });
      const marker = w.path('ran');
      const dir = requestDirectory(w, { supervisorStart: 'a-different-process', args: ['-e', mark(marker)] });
      expect((await runWorker(w, dir)).status).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(dir)).toBe(false);
    });

    it('refuses to run for a supervisor that no longer exists', async () => {
      const w = world();
      setUnit(w, { memoryMax: String(96 * MIB) });
      const marker = w.path('ran');
      const gone = spawnSync(process.execPath, ['-e', '']).pid;
      const dir = requestDirectory(w, {
        supervisorPid: gone,
        supervisorStart: String(1_000_000 + gone),
        args: ['-e', mark(marker)],
      });
      expect((await runWorker(w, dir)).status).toBe(1);
      expect(existsSync(marker)).toBe(false);
    });

    it('refuses to run for a supervisor that is a zombie', async () => {
      const w = world();
      setUnit(w, { memoryMax: String(96 * MIB) });
      const marker = w.path('ran');
      const dir = requestDirectory(w, { args: ['-e', mark(marker)] });
      const outcome = await runWorker(w, dir, { env: { PH_FAKE_ZOMBIE_PIDS: String(process.pid) } });
      expect(outcome.status).toBe(1);
      expect(existsSync(marker)).toBe(false);
    });

    it('runs the command, after verifying its own cgroup, for a live supervisor whose identity matches', async () => {
      const w = world();
      setUnit(w, { memoryMax: String(96 * MIB) });
      const marker = w.path('ran');
      const dir = requestDirectory(w, { args: ['-e', mark(marker)] });
      const outcome = await runWorker(w, dir, { ack: true });
      expect(outcome.status, outcome.stderr).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, 'ready.json'), 'utf8'))).toMatchObject({
        cgroup: '/sys/fs/cgroup/user.slice/ph-fake.service',
        memoryMaxBytes: 96 * MIB,
        swapMaxBytes: 0,
        events: { oom_kill: 0 },
      });
      expect(JSON.parse(readFileSync(join(dir, 'done.json'), 'utf8'))).toMatchObject({ exitCode: 0, lingering: false });
    });

    it('does not run the command when its cgroup is capped, but above the limit it was asked to enforce', async () => {
      const w = world();
      setUnit(w, { memoryMax: String(GIB8) });
      const marker = w.path('ran');
      const dir = requestDirectory(w, { args: ['-e', mark(marker)] });
      const outcome = await runWorker(w, dir);
      expect(outcome.status).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
    });

    it('does not run the command when its own cgroup is not capped', async () => {
      const w = world();
      setUnit(w, { memoryMax: 'max' });
      const marker = w.path('ran');
      const dir = requestDirectory(w, { args: ['-e', mark(marker)] });
      const outcome = await runWorker(w, dir);
      expect(outcome.status).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(dir, 'ready.json'))).toBe(false);
    });

    it('refuses a directory whose name is not one the supervisor makes', async () => {
      const w = world();
      const dir = w.track(mkdtempSync(join(tmpdir(), 'not-a-supervisor-')));
      const outcome = await runWorker(w, dir);
      expect(outcome.status).not.toBe(0);
      expect(outcome.stderr).toMatch(/Invalid memory supervisor directory/);
    });

    it('refuses a correctly named directory that is not directly in the temp directory', async () => {
      const w = world();
      const nested = w.track(mkdtempSync(join(tmpdir(), 'nest-')));
      const dir = join(nested, 'e2e-memory-cap-abcdef');
      mkdirSync(dir);
      const outcome = await runWorker(w, dir);
      expect(outcome.status).not.toBe(0);
      expect(outcome.stderr).toMatch(/Invalid memory supervisor directory/);
    });

    it.each([
      ['a longer random part', 'e2e-memory-cap-abcdefg'],
      ['a shorter random part', 'e2e-memory-cap-abcde'],
      ['a prefix before the expected name', 'x-e2e-memory-cap-abcdef'],
      ['a character outside letters and digits', 'e2e-memory-cap-abc-ef'],
    ])('refuses a directory with %s', async (_label, name) => {
      const w = world();
      setUnit(w, { memoryMax: String(96 * MIB) });
      const marker = w.path('ran');
      const dir = w.track(join(tmpdir(), name));
      mkdirSync(dir);
      writeFileSync(
        join(dir, 'request.json'),
        JSON.stringify({
          limitBytes: 96 * MIB,
          command: process.execPath,
          args: ['-e', mark(marker)],
          cwd: process.cwd(),
          env: {},
          supervisorPid: process.pid,
          supervisorStart: String(1_000_000 + process.pid),
        })
      );
      const outcome = await runWorker(w, dir);
      expect(outcome.status).not.toBe(0);
      expect(outcome.stderr).toMatch(/Invalid memory supervisor directory/);
      expect(existsSync(marker)).toBe(false);
    });

    it('refuses a correctly named symlink that points somewhere else', async () => {
      const w = world();
      const elsewhere = w.track(mkdtempSync(join(tmpdir(), 'elsewhere-')));
      const link = w.track(join(tmpdir(), 'e2e-memory-cap-Zz9Yy8'));
      symlinkSync(elsewhere, link);
      const outcome = await runWorker(w, link);
      expect(outcome.status).not.toBe(0);
      expect(outcome.stderr).toMatch(/Invalid memory supervisor directory/);
    });
  });

  describe('platforms that have no boundary to enforce', () => {
    it('passes the command through unchanged, with its full environment, and says so', () => {
      const w = world();
      const { result, receipt } = w.run({
        code: "process.stdout.write(process.env.PH_PASSTHROUGH_PROBE + ':' + process.env.GITHUB_TOKEN); process.exit(3)",
        env: { PH_FAKE_PLATFORM: 'freebsd', PH_PASSTHROUGH_PROBE: 'kept', GITHUB_TOKEN: 'present' },
      });
      expect(result.stdout).toBe('kept:present');
      expect(result.status).toBe(3);
      expect(receipt).toMatchObject({
        classification: 'not-applicable',
        exitCode: 3,
        memoryMaxBytes: null,
        peakBytes: null,
      });
      expect(w.runs()).toEqual([]);
    });

    it.each([
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ])('forwards %s to the command and exits with its signal status', async (signal, status) => {
      const w = world();
      const marker = w.path('child');
      const run = w.start({ code: mark(marker) + idle, env: { PH_FAKE_PLATFORM: 'freebsd' } });
      expect(await waitUntil(() => existsSync(marker))).toBe(true);
      const { pid } = marked(marker);
      run.child.kill(signal);
      expect(await run.exited).toEqual({ status, signal: null });
      expect(run.receipt()).toMatchObject({ classification: 'not-applicable', exitCode: status });
      expect(await waitUntil(() => !alive(pid))).toBe(true);
    });
  });

  describe('the environment the command receives', () => {
    const exact = [
      'PATH',
      'HOME',
      'USER',
      'SHELL',
      'CI',
      'LANG',
      'TMPDIR',
      'DISPLAY',
      'CODEX_THREAD_ID',
      'XDG_CACHE_HOME',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'NODE_EXTRA_CA_CERTS',
    ];
    const prefixed = [
      'NODE_PROBE',
      'npm_probe',
      'NPM_PROBE',
      'PLAYWRIGHT_PROBE',
      'PW_PROBE',
      'VITEST_PROBE',
      'DEBUG',
      'E2E_PROBE',
      'PH_PROBE',
      'VITE_PROBE',
      'GITHUB_PROBE',
      'RUNNER_PROBE',
      'LC_PROBE',
    ];
    const sensitive = [
      'TOKEN',
      'SECRET',
      'PASSWORD',
      'PASSWD',
      'CREDENTIAL',
      'PRIVATE',
      'AUTH',
      'API_KEY',
      'ACCESS_KEY',
    ];
    const unrelated = ['UNRELATED_VARIABLE', 'DEBUG_OTHER', 'XPH_PROBE', 'MY_NODE_PROBE', 'AWS_REGION', 'TZ', 'EDITOR'];

    it('keeps what a run needs and drops credentials and unrelated variables', () => {
      const w = world();
      const out = w.path('env.json');
      const env = {};
      for (const key of [...exact, ...prefixed]) if (key !== 'PATH' && key !== 'TMPDIR') env[key] = 'value';
      for (const word of sensitive) {
        env['PH_PROBE_' + word] = 'secret';
        env['PH_PROBE_' + word.toLowerCase()] = 'secret';
      }
      for (const key of unrelated) env[key] = 'value';
      const { result } = w.run({
        code: `require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`,
        env,
      });
      expect(result.status, result.stderr).toBe(0);
      const received = JSON.parse(readFileSync(out, 'utf8'));
      const present = (keys) => keys.filter((key) => key in received);
      const expected = [...exact, ...prefixed].filter((key) => key === 'PATH' || key in env);
      expect(present(expected)).toEqual(expected);
      expect(
        present([...sensitive.flatMap((word) => ['PH_PROBE_' + word, 'PH_PROBE_' + word.toLowerCase()]), ...unrelated])
      ).toEqual([]);
      for (const key of expected) if (key !== 'PATH' && key !== 'TMPDIR') expect(received[key], key).toBe('value');
    });
  });

  describe('the command line', () => {
    it.each([
      ['a limit of zero', ['--limit-bytes', '0']],
      ['a negative limit', ['--limit-bytes', '-1']],
      ['a fractional limit', ['--limit-bytes', '1.5']],
      ['a non-numeric limit', ['--limit-bytes', 'abc']],
      ['an empty limit', ['--limit-bytes', '']],
      ['one byte over 8 GiB', ['--limit-bytes', String(GIB8 + 1)]],
      ['an unsafe integer', ['--limit-bytes', '9007199254740993']],
      ['an unknown option', ['--bogus', '1']],
      ['a receipt with no path', ['--receipt']],
    ])('refuses %s before starting anything', (_label, options) => {
      const w = world();
      const marker = w.path('ran');
      const result = w.supervise([
        '--limit-bytes',
        String(96 * MIB),
        ...options,
        '--',
        process.execPath,
        '-e',
        mark(marker),
      ]);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^E2E memory cap: /m);
      expect(existsSync(marker)).toBe(false);
      expect(w.runs()).toEqual([]);
    });

    it('refuses a command line with no command after the separator', () => {
      const w = world();
      const result = w.supervise(['--limit-bytes', String(96 * MIB), '--']);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/A command and a valid limit no larger than 8 GiB are required/);
      expect(w.runs()).toEqual([]);
    });

    it('refuses a command line with no separator', () => {
      const w = world();
      const marker = w.path('ran');
      const result = w.supervise(['--limit-bytes', String(96 * MIB), process.execPath, '-e', mark(marker)]);
      expect(result.status).toBe(1);
      expect(existsSync(marker)).toBe(false);
      expect(w.runs()).toEqual([]);
    });
  });

  describe('the cgroup verifier', () => {
    const verify = (w, options = '', environment) =>
      evaluate(
        w,
        `import { verifyE2eMemoryCap } from ${JSON.stringify(LIB)};
         try { console.log(JSON.stringify(verifyE2eMemoryCap(${options}))); } catch (error) { console.error(error.message); process.exitCode = 1; }`,
        environment
      );

    it('accepts a delegated cgroup capped at the ceiling with swap off, and reports where and how much', () => {
      const w = world();
      setUnit(w);
      const result = verify(w);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        cgroup: '/sys/fs/cgroup/user.slice/ph-fake.service',
        memoryMaxBytes: GIB8,
        swapMaxBytes: 0,
      });
    });

    it.each([
      ['memory.max one byte over the ceiling', { memoryMax: String(GIB8 + 1) }, false],
      ['memory.max unlimited', { memoryMax: 'max' }, false],
      ['swap unlimited', { swapMax: 'max' }, false],
      ['swap bounded but not zero', { swapMax: '1' }, false],
      ['memory.max exactly the ceiling', { memoryMax: String(GIB8) }, true],
    ])('%s', (_label, limits, accepted) => {
      const w = world();
      setUnit(w, limits);
      const result = verify(w);
      expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
      if (!accepted) expect(result.stderr).toMatch(/memory or swap limit is not enforced/);
    });

    it('takes the smallest limit along the ancestors, for memory and for swap', () => {
      const lowerMemory = world({ ancestor: { memoryMax: String(512 * MIB) + '\n' } });
      setUnit(lowerMemory, { memoryMax: 'max', swapMax: '0' });
      expect(JSON.parse(verify(lowerMemory).stdout)).toMatchObject({ memoryMaxBytes: 512 * MIB, swapMaxBytes: 0 });
      const swapOffAbove = world({ ancestor: { swapMax: '0\n' } });
      setUnit(swapOffAbove, { memoryMax: String(GIB8), swapMax: 'max' });
      expect(JSON.parse(verify(swapOffAbove).stdout)).toMatchObject({ memoryMaxBytes: GIB8, swapMaxBytes: 0 });
    });

    it('honours a lower limit asked for by the caller, and never a higher one', () => {
      const w = world();
      setUnit(w, { memoryMax: String(96 * MIB) });
      expect(verify(w, `{ limitBytes: ${96 * MIB} }`).status).toBe(0);
      setUnit(w, { memoryMax: String(GIB8) });
      expect(verify(w, `{ limitBytes: ${96 * MIB} }`).status).toBe(1);
      for (const limit of ['0', '-1', '1.5', String(GIB8 + 1), 'Number.NaN', 'Infinity', "'8589934592'"]) {
        const result = verify(w, `{ limitBytes: ${limit} }`);
        expect(result.status, limit).toBe(1);
        expect(result.stderr, limit).toMatch(/Invalid E2E memory limit/);
      }
    });

    it('refuses the hierarchy root, a cgroup outside it, a host without the memory controller and a v1-only host', () => {
      const root = world();
      expect(verify(root, '', { unitCgroup: '/' }).stderr).toMatch(/delegated non-root cgroup is required/);
      const outside = world();
      mkdirSync(outside.path('sys/fs/cgroup-evil'), { recursive: true });
      expect(verify(outside, '', { unitCgroup: '/../cgroup-evil' }).stderr).toMatch(
        /delegated non-root cgroup is required/
      );
      const noMemory = world({ ancestor: { controllers: 'cpu pids\n' } });
      setUnit(noMemory);
      expect(verify(noMemory).stderr).toMatch(/Unified cgroup v2 memory controller is required/);
      const legacy = world();
      setUnit(legacy);
      expect(verify(legacy, '', { procCgroup: '12:memory:/user.slice\n1:name=systemd:/user.slice\n' }).stderr).toMatch(
        /Unified cgroup v2 memory controller is required/
      );
    });

    it('judges the cgroup by where it really is, so a link out of the hierarchy is refused', () => {
      const w = world();
      const outside = w.path('outside');
      mkdirSync(outside);
      for (const [name, value] of [
        ['memory.max', String(96 * MIB)],
        ['memory.swap.max', '0'],
        ['memory.events', 'oom 0\n'],
        ['memory.peak', '1'],
      ])
        writeFileSync(join(outside, name), value + '\n');
      symlinkSync(outside, w.path('sys/fs/cgroup/user.slice/linked'));
      const result = verify(w, '', { unitCgroup: '/user.slice/linked' });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/delegated non-root cgroup is required/);
    });

    it.each(['lots', '-1', '1e9', '12abc', '0x10', '1.5', '', '99999999999999999999'])(
      'refuses memory.max reading %j',
      (value) => {
        const w = world();
        setUnit(w, { memoryMax: value });
        const result = verify(w);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/Invalid cgroup limit|memory or swap limit is not enforced/);
      }
    );

    it.each(['lots', '-1', '12abc', '0x10'])('refuses memory.swap.max reading %j', (value) => {
      const w = world();
      setUnit(w, { swapMax: value });
      const result = verify(w);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Invalid cgroup limit/);
    });

    it('exempts macOS only after validating the limit, and refuses an unknown platform', () => {
      const w = world();
      expect(JSON.parse(verify(w, '', { platform: 'darwin' }).stdout)).toEqual({ backend: 'not-applicable' });
      expect(verify(w, `{ limitBytes: ${GIB8 + 1} }`, { platform: 'darwin' }).status).toBe(1);
      expect(verify(w, '', { platform: 'freebsd' }).stderr).toMatch(/Unsupported E2E memory boundary platform/);
    });
  });

  describe('the Playwright config guard', () => {
    const guard = (w, argv) =>
      evaluate(
        w,
        `import { guardPlaywrightExecution } from ${JSON.stringify(GUARD)};
         try { guardPlaywrightExecution(${JSON.stringify(['node', 'playwright', ...argv])}); console.log('allowed'); } catch (error) { console.log('refused: ' + error.message); }`
      ).stdout.trim();

    it('refuses a test run outside the boundary and allows it inside', () => {
      const outside = world();
      setUnit(outside, { memoryMax: 'max', swapMax: 'max' });
      expect(guard(outside, ['test'])).toMatch(/^refused: E2E cgroup memory or swap limit is not enforced/);
      expect(guard(outside, ['test', '--workers=1', 'e2e/a.spec.ts'])).toMatch(/^refused/);
      const inside = world();
      setUnit(inside);
      expect(guard(inside, ['test'])).toBe('allowed');
      expect(guard(inside, ['test', '--shard=1/8'])).toBe('allowed');
    });

    it('is called as a statement before the configuration is exported, by every config that does not import a guarded one', () => {
      const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
      const read = (file) => readFileSync(join(root, file), 'utf8');
      for (const file of ['playwright.config.ts', 'e2e/bench/playwright.bench.config.ts']) {
        const source = read(file);
        expect(source, file).toMatch(
          /^import \{ guardPlaywrightExecution \} from '[./]+\/scripts\/lib\/e2e-memory-config-guard\.mjs';$/m
        );
        const call = source.search(/^guardPlaywrightExecution\(\);$/m);
        expect(call, file).toBeGreaterThan(-1);
        expect(call, file).toBeLessThan(source.indexOf('export default'));
      }
      for (const file of ['playwright.gpu.config.ts', 'playwright.filters-gpu.config.ts'])
        expect(read(file), file).toMatch(/^import baseConfig from '\.\/playwright\.config\.ts';$/m);
    });

    it('reads the real command line when it is called with no argument list, as the Playwright config does', () => {
      const outside = world();
      setUnit(outside, { memoryMax: 'max', swapMax: 'max' });
      const script = outside.path('call-guard.mjs');
      writeFileSync(
        script,
        `import { guardPlaywrightExecution } from ${JSON.stringify(GUARD)};
         try { guardPlaywrightExecution(); console.log('allowed'); } catch (error) { console.log('refused: ' + error.message); }`
      );
      const call = (...args) =>
        spawnSync(process.execPath, ['--import', PRELOAD, script, ...args], {
          encoding: 'utf8',
          env: { ...process.env, PH_FAKE_LINUX_ROOT: outside.root, PH_FAKE_UNIT_CGROUP: '/user.slice/ph-fake.service' },
        }).stdout.trim();
      expect(call('test', '--workers=1')).toMatch(/^refused/);
      expect(call('test', '--list')).toBe('allowed');
      expect(call('show-report')).toBe('allowed');
    });

    it('lets inventory and other commands run without the boundary, but not a listing that opens a UI or debugger', () => {
      const w = world();
      setUnit(w, { memoryMax: 'max', swapMax: 'max' });
      for (const argv of [
        ['test', '--list'],
        ['test', '--list', '--reporter=json'],
        ['show-report'],
        ['install'],
        ['codegen'],
        [],
      ])
        expect(guard(w, argv), argv.join(' ')).toBe('allowed');
      for (const flag of ['--ui', '--ui-host=0.0.0.0', '--ui-port=0', '--debug', '--debug=cli'])
        expect(guard(w, ['test', '--list', flag]), flag).toMatch(/^refused/);
    });
  });

  describe('the npm scripts that start Playwright directly', () => {
    const packageScripts = () =>
      JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'))
        .scripts;

    it('start the supervisor, then the separator, then the Playwright wrapper', () => {
      const scripts = packageScripts();
      const words = (name) => scripts[name].split(/\s+/);
      expect(words('test:e2e:raw').slice(0, 6)).toEqual([
        'node',
        'scripts/e2e-memory-cap.mjs',
        '--',
        'node',
        'scripts/e2e-playwright.mjs',
        'test',
      ]);
      const stress = words('stress:filters');
      const at = stress.indexOf('scripts/e2e-memory-cap.mjs');
      expect(stress.slice(at - 1, at + 5)).toEqual([
        'node',
        'scripts/e2e-memory-cap.mjs',
        '--',
        'node',
        'scripts/e2e-playwright.mjs',
        'test',
      ]);
    });

    it('leave no script that starts Playwright without the supervisor or the e2e-run entry point', () => {
      const starts = /playwright(?:\.mjs)?\s+test|e2e-playwright\.mjs|@playwright\/test\/cli/;
      const offenders = Object.entries(packageScripts())
        .filter(([, script]) => starts.test(script) && !/e2e-memory-cap\.mjs/.test(script))
        .map(([name]) => name);
      expect(offenders).toEqual([]);
      for (const name of [
        'test:e2e',
        'test:e2e:verbose',
        'test:e2e:ui',
        'test:e2e:debug',
        'test:e2e:leak-audit',
        'test:e2e:headed',
        'test:e2e:update-baselines',
      ])
        expect(packageScripts()[name], name).toMatch(/scripts\/e2e-run\.mjs/);
    });
  });

  describe('the entry points', () => {
    it('puts a plain e2e-run invocation inside the boundary before it does anything else', () => {
      const w = world();
      const result = spawnSync(process.execPath, [E2E_RUN, '--e2e-run-help'], {
        encoding: 'utf8',
        timeout: 25000,
        env: w.supervisorEnv({ CI: '', NODE_OPTIONS: '--import=' + PRELOAD }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/e2e-run/);
      const [run] = w.runs();
      expect(run.properties).toMatchObject({ MemoryMax: String(GIB8), MemorySwapMax: '0' });
      const [request] = w.requests();
      expect(request.command).toBe(process.execPath);
      expect(request.args[0]).toMatch(/e2e-run[\\/]cli\.mjs$/);
      expect(request.args.slice(1)).toEqual(['--e2e-run-help']);
      expect(JSON.parse(/E2E_MEMORY_CAP_RECEIPT (.*)/.exec(result.stderr)[1])).toMatchObject({
        classification: 'success',
        memoryMaxBytes: GIB8,
      });
    });

    describe('e2e-run.mjs next to a stand-in supervisor', () => {
      // The real entry file is copied beside stubs, so what it hands the supervisor and how it treats the supervisor's
      // exit and signals can be seen without starting servers or browsers.
      const setup = (w) => {
        const scripts = w.track(join(tmpdir(), 'e2e-entry-' + Math.random().toString(36).slice(2)));
        mkdirSync(join(scripts, 'lib'), { recursive: true });
        mkdirSync(join(scripts, 'e2e-run'));
        const source = join(dirname(fileURLToPath(import.meta.url)), '..');
        copyFileSync(join(source, 'e2e-run.mjs'), join(scripts, 'e2e-run.mjs'));
        copyFileSync(join(source, 'lib', 'entrypoint.mjs'), join(scripts, 'lib', 'entrypoint.mjs'));
        const exports = {
          'port.mjs': ['findFreePort', 'isPortFree', 'reservePort', 'resolvePort'],
          'lock.mjs': ['acquireE2ELocks'],
          'output.mjs': ['runOutputPaths', 'resolvePlaywrightCli'],
          'index.mjs': ['assertOwnServer', 'runPlaywright', 'run', 'main'],
          'cli.mjs': [],
        };
        for (const [file, names] of Object.entries(exports))
          writeFileSync(
            join(scripts, 'e2e-run', file),
            names.map((name) => `export const ${name} = undefined;`).join('\n') + '\n'
          );
        writeFileSync(
          join(scripts, 'e2e-memory-cap.mjs'),
          `import { writeFileSync } from 'node:fs';
           writeFileSync(process.env.STUB_OUT, JSON.stringify(process.argv.slice(2)));
           const mode = process.env.STUB_MODE;
           if (mode.startsWith('exit:')) process.exit(Number(mode.slice(5)));
           if (mode.startsWith('kill:')) process.kill(process.pid, mode.slice(5));
           for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { writeFileSync(process.env.STUB_OUT + '.signal', signal); process.exit(0); });
           writeFileSync(process.env.STUB_OUT + '.ready', '');
           setInterval(() => {}, 1000);`
        );
        return scripts;
      };
      const start = (w, mode, args = ['e2e/a.spec.ts', '--workers=1']) => {
        const scripts = setup(w);
        const out = w.path('stub-' + Math.random().toString(36).slice(2));
        const child = spawn(process.execPath, [join(scripts, 'e2e-run.mjs'), ...args], {
          env: { ...process.env, STUB_OUT: out, STUB_MODE: mode },
          stdio: 'ignore',
        });
        const exited = new Promise((done) => child.once('exit', (status, signal) => done({ status, signal })));
        return { child, exited, out, scripts };
      };

      it('hands the supervisor the separator, the node binary and the run script, then the original arguments', async () => {
        const w = world();
        const run = start(w, 'exit:0');
        expect(await run.exited).toEqual({ status: 0, signal: null });
        const argv = JSON.parse(readFileSync(run.out, 'utf8'));
        expect(argv).toEqual([
          '--',
          process.execPath,
          join(realpathSync(run.scripts), 'e2e-run', 'cli.mjs'),
          'e2e/a.spec.ts',
          '--workers=1',
        ]);
      });

      it.each([
        ['exit:0', 0],
        ['exit:1', 1],
        ['exit:7', 7],
        ['kill:SIGTERM', 143],
        ['kill:SIGKILL', 137],
      ])('exits like the supervisor does: %s gives %i', async (mode, status) => {
        const w = world();
        expect(await start(w, mode).exited).toEqual({ status, signal: null });
      });

      it.each([['SIGINT'], ['SIGTERM'], ['SIGHUP']])(
        'forwards %s to the supervisor instead of ending without it',
        async (signal) => {
          const w = world();
          const run = start(w, 'wait');
          expect(await waitUntil(() => existsSync(run.out + '.ready'))).toBe(true);
          run.child.kill(signal);
          expect(await run.exited).toEqual({ status: 0, signal: null });
          expect(readFileSync(run.out + '.signal', 'utf8')).toBe(signal);
        }
      );

      it('exits with the failure status when the supervisor script cannot be loaded', async () => {
        const w = world();
        const run = start(w, 'exit:0');
        await run.exited;
        rmSync(join(run.scripts, 'e2e-memory-cap.mjs'));
        const result = spawnSync(process.execPath, [join(run.scripts, 'e2e-run.mjs')], {
          encoding: 'utf8',
          env: { ...process.env, STUB_OUT: run.out, STUB_MODE: 'exit:0' },
        });
        expect(result.status).toBe(1);
      });
    });
  });
});
