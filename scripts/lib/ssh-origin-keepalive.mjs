/**
 * Per-invocation SSH keepalives for the protected origin transport (PEWORK-268, owner P0 of 14 Dec 2026).
 *
 * The publisher's `git push` opens its SSH connection, then the repository's pre-push gate runs, sometimes for minutes,
 * while the connection sits idle; the server may close it (`Connection to github.com closed by remote host`, exit 141).
 * That cause is a hypothesis recorded in docs/AGENT-GOTCHAS.md, not a verified one. This module only decides what to
 * add to ONE git invocation so the idle connection keeps being used, and when to add nothing:
 *
 *   - it appends `-o ServerAliveInterval=15 -o ServerAliveCountMax=6` to the SSH command Git would run anyway
 *     (GIT_SSH_COMMAND, else core.sshCommand, else plain `ssh`), so the binary, identity, proxy, host-key options and
 *     host aliases all stay exactly what they were. A dead peer is given up on after 15 x (6 + 1) = 105 s; a live idle
 *     one is never closed by this policy.
 *   - an option the command already carries is left to the command; an `ssh_config` value is overridden for this one
 *     invocation (a command-line `-o` wins in OpenSSH) and nothing in any user or global configuration is written.
 *   - a GIT_SSH wrapper program, any program that is not OpenSSH `ssh`, a variant other than ssh, an SSH command a shell
 *     would not simply extend, and every non-SSH URL (https, git, file, local paths) are left untouched.
 */

/** The policy. A frozen record so a caller cannot weaken it by accident. */
export const KEEPALIVE_OPTIONS = Object.freeze({ ServerAliveInterval: 15, ServerAliveCountMax: 6 });
/** After this long without an answer ssh gives up: one probe per interval, count-max misses, plus the first silence. */
export const DEAD_PEER_SECONDS = KEEPALIVE_OPTIONS.ServerAliveInterval * (KEEPALIVE_OPTIONS.ServerAliveCountMax + 1);

const MAX_FAILURE_LENGTH = 600;
const SCP_LIKE = /^(?:([^@/\\\s:]+)@)?(?:\[[0-9A-Fa-f:.]+\]|([^@/\\\s:[\]]+)):(?!:)/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const SSH_SCHEMES = new Set(['ssh', 'git+ssh', 'ssh+git']);

/** True when Git would run its ssh transport for this URL (ssh://, git+ssh://, ssh+git://, or scp-like `host:path`). */
export function isSshUrl(url) {
  if (typeof url !== 'string' || url === '') return false;
  const scheme = SCHEME.exec(url);
  if (scheme) return SSH_SCHEMES.has(scheme[1].toLowerCase());
  const scp = SCP_LIKE.exec(url);
  if (!scp) return false;
  // `C:\work` and `c:r.git` are drive-letter paths, which Git treats as local; `u@c:path` is a real host.
  return !(scp[1] === undefined && scp[2]?.length === 1);
}

/**
 * Walks a command string the way a POSIX shell would read its words, only far enough to know (a) the first word and
 * (b) whether appending more arguments leaves the command's meaning alone. A separator, redirection, comment, subshell,
 * backtick, newline, trailing backslash or unterminated quote outside quotes makes it unsafe to append to.
 * @returns {{ safe: boolean; program: string | null }}
 */
function scanCommand(command) {
  let quote = null;
  let word = '';
  let inWord = false;
  let program = null;
  const endWord = () => {
    if (inWord && program === null) program = word;
    inWord = false;
    word = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === '\n' || char === '\r' || char === '\0') return { safe: false, program: null };
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '\\' && '$`"\\'.includes(command[i + 1] ?? '')) {
        word += command[i + 1];
        i += 1;
      } else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === '\\') {
      if (i + 1 >= command.length) return { safe: false, program: null };
      word += command[i + 1];
      inWord = true;
      i += 1;
    } else if (';&|<>()`#'.includes(char)) {
      return { safe: false, program: null };
    } else if (char === ' ' || char === '\t') {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote !== null) return { safe: false, program: null };
  endWord();
  return { safe: true, program };
}

const programName = (program) => program.split(/[\\/]/).pop().toLowerCase();
const notApplied = (code, reason) => ({ applied: false, code, reason });

/**
 * What to run one git invocation's SSH with. Pure: the caller supplies the facts Git itself would consult.
 * @param {{ url: string; env?: Record<string, string | undefined>; configuredSshCommand?: string | null; configuredVariant?: string | null }} input
 * @returns {{ applied: true; source: 'default' | 'GIT_SSH_COMMAND' | 'core.sshCommand'; added: string[]; env: { GIT_SSH_COMMAND: string } }
 *   | { applied: false; code: string; reason: string }}
 */
export function planKeepalive({ url, env = {}, configuredSshCommand = null, configuredVariant = null }) {
  if (!isSshUrl(url)) return notApplied('not-ssh-url', 'the URL this operation uses is not an SSH URL');

  // Git's own precedence: GIT_SSH_COMMAND, then core.sshCommand, then GIT_SSH, then plain `ssh`.
  let base;
  let source;
  if (env.GIT_SSH_COMMAND !== undefined && env.GIT_SSH_COMMAND !== null) {
    base = env.GIT_SSH_COMMAND;
    source = 'GIT_SSH_COMMAND';
  } else if (typeof configuredSshCommand === 'string') {
    base = configuredSshCommand;
    source = 'core.sshCommand';
  } else if (env.GIT_SSH !== undefined && env.GIT_SSH !== null) {
    return notApplied('git-ssh-wrapper', 'GIT_SSH names a wrapper program; it is used as configured');
  } else {
    base = 'ssh';
    source = 'default';
  }

  const variant = env.GIT_SSH_VARIANT ?? configuredVariant;
  if (variant !== undefined && variant !== null && !['ssh', 'auto'].includes(String(variant).trim().toLowerCase())) {
    return notApplied('variant-not-ssh', `Git is told this transport is "${String(variant).trim()}", not OpenSSH ssh`);
  }
  if (base.trim() === '') return notApplied('ssh-command-empty', `${source} is empty; it is used as configured`);

  const scanned = scanCommand(base);
  if (!scanned.safe) {
    return notApplied('unsafe-command', `${source} is not a plain command line options can be appended to`);
  }
  if (!['ssh', 'ssh.exe'].includes(programName(scanned.program ?? ''))) {
    return notApplied('not-openssh', `${source} does not run OpenSSH ssh; it is used as configured`);
  }

  const lowered = base.toLowerCase();
  const added = Object.entries(KEEPALIVE_OPTIONS)
    .filter(([name]) => !lowered.includes(name.toLowerCase()))
    .map(([name, value]) => `${name}=${value}`);
  if (added.length === 0) {
    return notApplied('already-configured', `${source} already sets ServerAliveInterval and ServerAliveCountMax`);
  }
  return {
    applied: true,
    source,
    added,
    env: { GIT_SSH_COMMAND: `${base.trimEnd()} ${added.map((option) => `-o ${option}`).join(' ')}` },
  };
}

/**
 * The same decision with the facts read from git: the URL this operation uses (the push URL for a push, which can
 * differ from the fetch URL), core.sshCommand and ssh.variant. Never throws: a failure to find out is "not applied".
 * @param {{ remote: string; operation: 'push' | 'fetch'; cwd?: string; env?: Record<string, string | undefined>;
 *   gitResult: (args: string[], options: { cwd?: string; env?: Record<string, string | undefined> }) => { status: number | null; stdout: string; stderr?: string } }} input
 */
export function resolveKeepalive({ remote, operation, cwd, env = {}, gitResult }) {
  try {
    const options = { cwd, env };
    const urlArgs = operation === 'push' ? ['remote', 'get-url', '--push', remote] : ['remote', 'get-url', remote];
    const found = gitResult(urlArgs, options);
    if (found.status !== 0) return notApplied('url-unresolved', `could not read the ${operation} URL of ${remote}`);
    const urls = found.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    // A push can have several push URLs; one SSH URL among them is enough for the environment to matter.
    const url = urls.find(isSshUrl) ?? urls[0] ?? '';
    if (!isSshUrl(url)) return planKeepalive({ url, env });

    const read = (key) => {
      const result = gitResult(['config', '--get', key], options);
      return result.status === 0 ? result.stdout.replace(/\r?\n$/, '') : null;
    };
    const hasEnvCommand = env.GIT_SSH_COMMAND !== undefined && env.GIT_SSH_COMMAND !== null;
    return planKeepalive({
      url,
      env,
      configuredSshCommand: hasEnvCommand ? null : read('core.sshCommand'),
      configuredVariant: read('ssh.variant'),
    });
  } catch (error) {
    return notApplied('resolve-error', `could not determine the SSH command: ${sanitizeFailure(error)}`);
  }
}

/**
 * One line of text safe to record about a failure: terminal escapes and credentials removed, lines joined, bounded.
 * @param {unknown} value an Error or a string
 */
export function sanitizeFailure(value) {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  const clean = text
    // terminal escape sequences
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    // userinfo of any URL, so `https://user:token@host/` keeps only `https://host/`
    .replace(/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]*@/g, '$1')
    .replace(/\b(Authorization\s*:\s*)(?:Bearer\s+|Basic\s+|token\s+)?\S+/gi, '$1[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[redacted]')
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?token)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ');
  return clean.length > MAX_FAILURE_LENGTH ? `${clean.slice(0, MAX_FAILURE_LENGTH - 1)}…` : clean;
}
