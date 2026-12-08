import { spawnSync } from 'node:child_process';

/** Signal the Playwright process tree, not only the runner that owns the Vite server. */
export function signalProcessTree(child, signal) {
  if (!child.pid) {
    child.kill(signal);
    return false;
  }

  if (process.platform === 'win32') {
    if (child.exitCode != null || child.signalCode != null) return false;
    try {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 10_000,
        windowsHide: true,
      });
      if (!result.error && result.status === 0) return true;
    } catch {
      // Fall back to stopping the direct child if the tree command is unavailable.
    }
    child.kill(signal);
    return false;
  }

  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    if (child.exitCode != null || child.signalCode != null) return false;
    child.kill(signal);
    return false;
  }
}

/**
 * Wait until nothing is left in the child's process group, force-stopping what remains at
 * `deadlineMs` (an epoch time).
 *
 * The group leader is the gate, and it can exit well before the Playwright process it started
 * does: with inherited stdio nothing else holds `close` back. So after a stop request the
 * runner waits here rather than treating the leader's exit as the end of the run. A group with
 * no live member answers `ESRCH` to a signal-0 probe; any other answer means something is
 * still running (or that we cannot tell, and waiting out the deadline is the safe default).
 */
export async function drainProcessGroup(child, { deadlineMs, pollMs = 50 } = {}) {
  if (process.platform === 'win32' || !child.pid) return;
  for (;;) {
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return;
    }
    if (Date.now() >= deadlineMs) {
      signalProcessTree(child, 'SIGKILL');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
