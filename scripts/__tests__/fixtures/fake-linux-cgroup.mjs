// Preload for node (`--import`) used by the fake-Linux memory supervisor tests. It presents the process as Linux and
// serves a synthetic /proc and /sys/fs/cgroup from the directory named by PH_FAKE_LINUX_ROOT, so the supervisor and
// the cgroup verifier can run on any developer machine. Nothing outside those two trees is touched, and a process
// started without PH_FAKE_LINUX_ROOT is left alone.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';

const root = process.env.PH_FAKE_LINUX_ROOT;
if (root) {
  Object.defineProperty(process, 'platform', { value: process.env.PH_FAKE_PLATFORM || 'linux' });
  const { readFileSync, realpathSync } = fs;
  const missing = (path) =>
    Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' });
  const isCgroupPath = (path) => typeof path === 'string' && path.startsWith('/sys/fs/cgroup');

  fs.readFileSync = (path, ...rest) => {
    if (path === '/proc/self/cgroup')
      return process.env.PH_FAKE_PROC_CGROUP ?? `0::${process.env.PH_FAKE_UNIT_CGROUP ?? '/'}\n`;
    const stat = typeof path === 'string' ? /^\/proc\/(\d+)\/stat$/.exec(path) : null;
    if (stat) {
      const pid = Number(stat[1]);
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code !== 'EPERM') throw missing(path);
      }
      const state = (process.env.PH_FAKE_ZOMBIE_PIDS ?? '').split(',').includes(String(pid)) ? 'Z' : 'S';
      const fields = [
        state,
        ...Array.from({ length: 18 }, () => '0'),
        String(1_000_000 + pid),
        ...Array.from({ length: 30 }, () => '0'),
      ];
      return `${pid} (node) ${fields.join(' ')}\n`;
    }
    if (isCgroupPath(path) && path.endsWith('/cgroup.procs') && process.argv[2] === '--worker') {
      // The unit is the worker's own process group (the fake systemd-run starts it detached).
      try {
        return execFileSync('pgrep', ['-g', String(process.pid)], { encoding: 'utf8' });
      } catch {
        return '';
      }
    }
    return readFileSync(isCgroupPath(path) ? join(root, path) : path, ...rest);
  };
  fs.realpathSync = Object.assign(
    (path, ...rest) => {
      if (!isCgroupPath(path)) return realpathSync(path, ...rest);
      // Follow links inside the synthetic tree; a path that leads out of it is reported as the real location.
      const real = realpathSync(join(root, path));
      const base = realpathSync(join(root, '/sys/fs/cgroup'));
      return real === base || real.startsWith(base + '/') ? '/sys/fs/cgroup' + real.slice(base.length) : real;
    },
    { native: realpathSync.native }
  );
  // A scratch directory that cannot be removed: every recursive removal of a matching name throws.
  const refused = process.env.PH_FAKE_RM_FAILS;
  if (refused) {
    const { rmSync } = fs;
    fs.rmSync = (path, options) => {
      if (options?.recursive && basename(String(path)).startsWith(refused))
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: 'EBUSY' });
      return rmSync(path, options);
    };
  }
  syncBuiltinESMExports();
}
