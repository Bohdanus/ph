// A stand-in for `systemd-run --user --wait --pipe`: it records its arguments, applies MemoryMax and MemorySwapMax to
// a synthetic unit cgroup the way the user manager would, runs the command as the unit's main process in its own
// process group, and, like KillMode=control-group, kills what is left of that group when the main process ends.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';

const root = process.env.PH_FAKE_LINUX_ROOT;
const args = process.argv.slice(2);
appendFileSync(join(root, 'systemd-run.log'), JSON.stringify(args) + '\n');
if (process.env.PH_FAKE_SYSTEMD_MODE === 'bus-unavailable') {
  console.error('Failed to connect to bus: No medium found');
  process.exit(1);
}

const properties = {};
// A unit does not inherit the caller's environment: it gets the manager's (here: the bare minimum) plus --setenv.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => ['PATH', 'HOME'].includes(key) || key.startsWith('PH_FAKE_'))
);
let unit = '';
let index = 0;
for (; index < args.length && args[index].startsWith('--'); index += 1) {
  const [name, ...value] = args[index].split('=');
  if (name === '--unit') unit = value.join('=');
  else if (name === '--property') properties[value[0]] = value.slice(1).join('=');
  else if (name === '--setenv') env[value[0]] = value.slice(1).join('=');
}
const command = args.slice(index);
try {
  appendFileSync(
    join(root, 'requests.log'),
    readFileSync(join(command[command.indexOf('--worker') + 1], 'request.json'), 'utf8') + '\n'
  );
} catch {
  // A request the supervisor never wrote leaves no record.
}
const applied = process.env.PH_FAKE_SYSTEMD_MODE !== 'ignore-properties';
const cgroup = '/user.slice/' + unit;
const directory = join(root, 'sys/fs/cgroup', cgroup);
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, 'memory.max'), (applied && properties.MemoryMax) || 'max');
const swapApplied = applied && process.env.PH_FAKE_SYSTEMD_MODE !== 'ignore-swap';
writeFileSync(join(directory, 'memory.swap.max'), (swapApplied && properties.MemorySwapMax) || 'max');
writeFileSync(
  join(directory, 'memory.events'),
  process.env.PH_FAKE_INITIAL_EVENTS || 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n'
);
if (process.env.PH_FAKE_INITIAL_PEAK !== 'absent')
  writeFileSync(join(directory, 'memory.peak'), process.env.PH_FAKE_INITIAL_PEAK || '1048576');
env.PH_FAKE_UNIT_CGROUP = cgroup;
env.NODE_OPTIONS = '--import=' + process.env.PH_FAKE_LINUX_PRELOAD;

// A user unit does not start in the caller's directory.
const main = spawn(command[0], command.slice(1), { env, cwd: root, stdio: 'inherit', detached: true });
mkdirSync(join(root, 'units'), { recursive: true });
writeFileSync(join(root, 'units', unit), String(main.pid));
// Like the real client, a signal ends this process but leaves the unit running until it is stopped.
// The manager, not the client, owns the unit: leave a reaper that ends the unit's group once its main process is gone.
const leaveManager = (status) => () => {
  spawn(
    process.execPath,
    [
      '-e',
      `const pid = ${main.pid}; const timer = setInterval(() => { try { process.kill(pid, 0); } catch { try { process.kill(-pid, 'SIGKILL'); } catch {} process.exit(0); } }, 50);`,
    ],
    { detached: true, stdio: 'ignore' }
  ).unref();
  process.exit(status);
};
process.on('SIGTERM', leaveManager(143));
process.on('SIGINT', leaveManager(130));
main.once('error', () => process.exit(1));
main.once('exit', (code, signal) => {
  try {
    process.kill(-main.pid, 'SIGKILL');
  } catch {
    // Nothing left in the unit.
  }
  if (!signal && !code && process.env.PH_FAKE_SERVICE_EXIT) process.exit(Number(process.env.PH_FAKE_SERVICE_EXIT));
  process.exit(signal ? 128 + (constants.signals[signal] || 1) : (code ?? 1));
});
