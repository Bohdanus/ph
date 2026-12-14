/**
 * SSH keepalive for the repository's git transport.
 *
 * `git push` opens its SSH connection and then runs the pre-push gate, which
 * runs the full suite. The connection sits idle for that whole time, and the
 * remote drops it ("Connection closed by remote host"). An OpenSSH
 * ServerAliveInterval makes the client send probes while idle, so the
 * connection survives the gate. A hook cannot add this to a connection git has
 * already opened, so the setting is written as `core.sshCommand` at gate
 * install time, which every later git-over-SSH operation in this repository
 * then uses.
 *
 * `core.sshCommand` is written only when no value is configured at any scope.
 * A value the user set is left alone; the installer then only reports that it
 * is not keep-alive, so an explicit choice is never overwritten.
 */

export const KEEPALIVE_SSH_COMMAND = 'ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=40';

/**
 * ssh accepts `-oServerAliveInterval=30`, `-o ServerAliveInterval 30` and
 * `-o "ServerAliveInterval = 30"`, case-insensitively. A value of 0 turns
 * keepalive off, so it does not count.
 */
const KEEPALIVE_OPTION = /ServerAliveInterval(?:\s*=\s*|\s+)(\d+)/i;

/** git exits 1 from `config --get` exactly when the key is unset at every scope. */
const GIT_UNSET_EXIT = 1;

/**
 * Decide what to do given the effective `core.sshCommand`: null only when the
 * key is unset at every scope. An explicitly empty or whitespace value counts
 * as configured, so it is reported and never overwritten. Pure; no I/O.
 */
export function planSshKeepAlive(effective) {
  if (effective === null || effective === undefined) {
    return { action: 'set', value: KEEPALIVE_SSH_COMMAND };
  }
  const match = KEEPALIVE_OPTION.exec(effective);
  if (match && Number(match[1]) > 0) {
    return { action: 'keep', value: effective };
  }
  return { action: 'warn', value: effective };
}

/**
 * Read the effective value through `git` (an injected runner that returns
 * trimmed stdout and throws an error carrying `status` on nonzero exit), apply
 * the plan, and return it. Writes only to the repository-local config, never
 * global config. Any failure other than "unset" propagates, so a broken git
 * or an unreadable config stops the install instead of writing blindly.
 */
export function applySshKeepAlive(git) {
  let effective = null;
  try {
    effective = git(['config', '--get', 'core.sshCommand']);
  } catch (error) {
    if (error?.status !== GIT_UNSET_EXIT) throw error;
    effective = null;
  }
  const plan = planSshKeepAlive(effective);
  if (plan.action === 'set') {
    git(['config', '--local', 'core.sshCommand', plan.value]);
  }
  return plan;
}
