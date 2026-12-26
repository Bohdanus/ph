// Shared setup for the fake-Linux memory supervisor tests: a throwaway directory holding a synthetic cgroup tree, fake
// `systemd-run` and `systemctl` commands on a private PATH, and helpers to run the real supervisor against them.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const directory = import.meta.dirname;
export const PRELOAD = join(directory, 'fake-linux-cgroup.mjs');
export const CLI = join(directory, '..', '..', 'e2e-memory-cap.mjs');
export const LIB = pathToFileURL(join(directory, '..', '..', 'lib', 'e2e-memory-cap.mjs')).href;
export const GUARD = pathToFileURL(join(directory, '..', '..', 'lib', 'e2e-memory-config-guard.mjs')).href;
export const E2E_RUN = join(directory, '..', '..', 'e2e-run.mjs');
export const GIB8 = 8589934592;

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

export async function waitUntil(condition, { timeout = 15000, step = 25 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(step);
  }
  return condition();
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** `ancestor` is what the unit's parent slice reports; the unit itself gets whatever the supervisor asks systemd for. */
export function createWorld({
  ancestor = {},
  mode = 'ok',
  initialEvents,
  initialPeak,
  serviceExit,
  systemctl = 'ok',
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'e2e-fake-linux-'));
  const cgroups = join(root, 'sys/fs/cgroup');
  const bin = join(root, 'bin');
  mkdirSync(join(cgroups, 'user.slice'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(cgroups, 'cgroup.controllers'), ancestor.controllers ?? 'cpu memory pids\n');
  writeFileSync(join(cgroups, 'user.slice/memory.max'), ancestor.memoryMax ?? 'max\n');
  writeFileSync(join(cgroups, 'user.slice/memory.swap.max'), ancestor.swapMax ?? 'max\n');
  for (const [name, fixture] of [
    ['systemd-run', 'fake-systemd-run.mjs'],
    ['systemctl', 'fake-systemctl.mjs'],
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(directory, fixture)}" "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const sentinels = [];
  const tracked = [];
  mkdirSync(join(root, 'tmp'));
  const world = {
    root,
    tmp: join(root, 'tmp'),
    bin,
    env: {
      PH_FAKE_LINUX_ROOT: root,
      PH_FAKE_LINUX_PRELOAD: PRELOAD,
      PH_FAKE_SYSTEMD_MODE: mode,
      PH_FAKE_SYSTEMCTL_MODE: systemctl,
      ...(initialEvents ? { PH_FAKE_INITIAL_EVENTS: initialEvents } : {}),
      ...(initialPeak === undefined ? {} : { PH_FAKE_INITIAL_PEAK: String(initialPeak) }),
      ...(serviceExit === undefined ? {} : { PH_FAKE_SERVICE_EXIT: String(serviceExit) }),
    },
    path: (...parts) => join(root, ...parts),
    lines: (name) =>
      existsSync(join(root, name))
        ? readFileSync(join(root, name), 'utf8')
            .trim()
            .split('\n')
            .filter((line) => line.trim() !== '')
            .map((line) => JSON.parse(line))
        : [],
    /** Units the fake manager started, mapped to the process group of each. */
    units: () => (existsSync(join(root, 'units')) ? readdirSync(join(root, 'units')) : []),
    /** The fake `systemd-run` argument lists, each with the unit name pulled out. */
    runs: () =>
      world.lines('systemd-run.log').map((args) => ({
        args,
        unit: args.find((arg) => arg.startsWith('--unit='))?.slice(7),
        properties: Object.fromEntries(
          args.filter((arg) => arg.startsWith('--property=')).map((arg) => arg.slice(11).split('='))
        ),
        workerDirectory: args[args.indexOf('--worker') + 1],
      })),
    /** What the supervisor asked the worker to run: command, arguments, cwd and the filtered environment. */
    requests: () => world.lines('requests.log'),
    stops: () => world.lines('systemctl.log').filter((args) => args[1] === 'stop'),
    /** A process outside every unit, for proving that cleanup leaves it alone. */
    sentinel() {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
      child.unref();
      sentinels.push(child.pid);
      return child.pid;
    },
    supervisorArgs: (args) => ['--import', PRELOAD, CLI, ...args],
    /** Run the real supervisor with a raw argument list. */
    supervise: (args, env = {}) =>
      spawnSync(process.execPath, world.supervisorArgs(args), {
        encoding: 'utf8',
        timeout: 25000,
        env: world.supervisorEnv(env),
      }),
    /** A directory under the real temp directory that is removed with the world. */
    track(path) {
      tracked.push(path);
      return path;
    },
    supervisorEnv: (extra = {}) => ({
      ...process.env,
      // Not the real temp directory, so a worker that is not told the supervisor's TMPDIR cannot find its request.
      TMPDIR: world.tmp,
      PATH: extra.PATH ?? bin + delimiter + process.env.PATH,
      ...world.env,
      ...extra,
    }),
    /** Run the real supervisor to completion. `command` is node code for the supervised child. */
    run({ args = [], limit = 96 * 1024 ** 2, code = '', env = {}, receipt = true, timeout = 25000, cwd } = {}) {
      const receiptPath = join(root, 'receipt-' + Math.random().toString(36).slice(2) + '.json');
      const result = spawnSync(
        process.execPath,
        world.supervisorArgs([
          '--limit-bytes',
          String(limit),
          ...(receipt ? ['--receipt', receiptPath] : []),
          ...args,
          '--',
          process.execPath,
          '-e',
          code,
        ]),
        { encoding: 'utf8', timeout, env: world.supervisorEnv(env), cwd }
      );
      return {
        result,
        receipt: existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null,
        receiptPath,
        stderrReceipt: /E2E_MEMORY_CAP_RECEIPT (.*)/.exec(result.stderr)?.[1],
      };
    },
    /** The same, asynchronously, so a test can signal the supervisor. */
    start({ limit = 96 * 1024 ** 2, code = '', env = {}, receipt = true } = {}) {
      const receiptPath = join(root, 'receipt-' + Math.random().toString(36).slice(2) + '.json');
      const child = spawn(
        process.execPath,
        world.supervisorArgs([
          '--limit-bytes',
          String(limit),
          ...(receipt ? ['--receipt', receiptPath] : []),
          '--',
          process.execPath,
          '-e',
          code,
        ]),
        { env: world.supervisorEnv(env), stdio: ['ignore', 'ignore', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise((done) => child.once('exit', (status, signal) => done({ status, signal })));
      return {
        child,
        exited,
        receiptPath,
        stderr: () => stderr,
        receipt: () => (existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null),
      };
    },
    dispose() {
      for (const unit of world.units()) {
        try {
          process.kill(-Number(readFileSync(join(root, 'units', unit), 'utf8')), 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      for (const pid of sentinels) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      for (const path of tracked) rmSync(path, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
  return world;
}

/**
 * Child code that finds the fake unit it runs in: the fake manager records each unit's main process (the worker), and
 * the supervised command is that worker's child. Defines `unit` and `unitDir` for the code that follows.
 */
export const FIND_UNIT =
  "const fs = require('node:fs'); const root = process.env.PH_FAKE_LINUX_ROOT;" +
  " const unit = fs.readdirSync(root + '/units').find((name) => fs.readFileSync(root + '/units/' + name, 'utf8') === String(process.ppid));" +
  " const unitDir = root + '/sys/fs/cgroup/user.slice/' + unit;";

/** Child code that writes a memory.events file into its own unit cgroup. */
export function writeEvents(events) {
  const body = Object.entries({ low: 0, high: 0, max: 0, oom: 0, oom_kill: 0, oom_group_kill: 0, ...events })
    .map(([key, value]) => `${key} ${value}`)
    .join('\\n');
  return `{ ${FIND_UNIT} fs.writeFileSync(unitDir + '/memory.events', '${body}\\n'); }`;
}

/** Child code that writes a memory.peak value into its own unit cgroup. */
export function writePeak(bytes) {
  return `{ ${FIND_UNIT} fs.writeFileSync(unitDir + '/memory.peak', '${bytes}'); }`;
}

/** Evaluate `script` (an ES module body) in a node process that sees the fake Linux of `world`. */
export function evaluate(world, script, { unitCgroup = '/user.slice/ph-fake.service', platform, procCgroup } = {}) {
  return spawnSync(process.execPath, ['--import', PRELOAD, '--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      PH_FAKE_LINUX_ROOT: world.root,
      PH_FAKE_UNIT_CGROUP: unitCgroup,
      ...(platform ? { PH_FAKE_PLATFORM: platform } : {}),
      ...(procCgroup === undefined ? {} : { PH_FAKE_PROC_CGROUP: procCgroup }),
    },
  });
}

/** Give the cgroup at `unitCgroup` the limits `verifyE2eMemoryCap` reads. */
export function setUnit(
  world,
  { memoryMax = String(GIB8), swapMax = '0', cgroup = 'user.slice/ph-fake.service' } = {}
) {
  const dir = join(world.root, 'sys/fs/cgroup', cgroup);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'memory.max'), memoryMax + '\n');
  writeFileSync(join(dir, 'memory.swap.max'), swapMax + '\n');
  writeFileSync(join(dir, 'memory.events'), 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n');
  writeFileSync(join(dir, 'memory.peak'), '1048576');
  return dir;
}
