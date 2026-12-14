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
import { spawnSync } from 'node:child_process';

/** The policy. A frozen record so a caller cannot weaken it by accident. */
export const KEEPALIVE_OPTIONS = Object.freeze({ ServerAliveInterval: 15, ServerAliveCountMax: 6 });
/** After this long without an answer ssh gives up: one probe per interval, count-max misses, plus the first silence. */
export const DEAD_PEER_SECONDS = KEEPALIVE_OPTIONS.ServerAliveInterval * (KEEPALIVE_OPTIONS.ServerAliveCountMax + 1);

const MAX_FAILURE_LENGTH = 600;
/** Text longer than this is cut BEFORE any pattern runs; the record is 600 characters anyway. */
const MAX_FAILURE_INPUT = 4096;
const URL_HELPER = /^[A-Za-z0-9][A-Za-z0-9+.-]*::/;
const URL_SCHEME = /^([A-Za-z0-9][A-Za-z0-9+.-]*):\/\//;
const SSH_SCHEMES = new Set(['ssh', 'git+ssh', 'ssh+git']);

/**
 * True when Git would run its ssh transport for this URL, by Git's own rule (connect.c, transport.c): an
 * `ssh://`, `git+ssh://` or `ssh+git://` URL (the scheme is matched case-sensitively), or anything that is not a URL,
 * not a `scheme::` remote helper and has a colon before any slash (`host:path`, `user@host:path`, `[::1]:path`, and
 * the odd `a@b@h:p`). On Windows only, `C:` followed by anything is a drive-letter path, which Git keeps local.
 * @param {unknown} url
 * @param {{ platform?: string }} [options]
 */
export function isSshUrl(url, { platform = process.platform } = {}) {
  if (typeof url !== 'string' || url === '') return false;
  // Git reads a leading dash as an option, never as a remote URL.
  if (url.startsWith('-') || URL_HELPER.test(url)) return false;
  const scheme = URL_SCHEME.exec(url);
  if (scheme) return SSH_SCHEMES.has(scheme[1]);
  const colon = url.indexOf(':');
  if (colon < 0) return false;
  const slash = url.indexOf('/');
  if (slash >= 0 && slash < colon) return false;
  if (platform === 'win32' && /^[A-Za-z]:/.test(url)) return false;
  return true;
}

/**
 * Walks a command string the way a POSIX shell would read its words, only far enough to know (a) its words, quotes
 * removed, and (b) whether appending more arguments leaves the command's meaning alone. A separator, redirection,
 * comment, subshell, backtick, newline, trailing backslash or unterminated quote outside quotes makes it unsafe to
 * append to.
 * @returns {{ safe: boolean; words: string[] }}
 */
function scanCommand(command) {
  let quote = null;
  let word = '';
  let inWord = false;
  const words = [];
  const endWord = () => {
    if (inWord) words.push(word);
    inWord = false;
    word = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === '\n' || char === '\r' || char === '\0') return { safe: false, words: [] };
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
      if (i + 1 >= command.length) return { safe: false, words: [] };
      word += command[i + 1];
      inWord = true;
      i += 1;
    } else if (';&|<>()`#'.includes(char)) {
      return { safe: false, words: [] };
    } else if (char === ' ' || char === '\t') {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote !== null) return { safe: false, words: [] };
  endWord();
  return { safe: true, words };
}

const programName = (program) => program.split(/[\\/]/).pop().toLowerCase();

/** The option names the command ITSELF sets with `-o`, lower-cased: `-o K=v`, `-oK=v`, `-o "K v"`. Nested text does not count. */
function optionsSetBy(words) {
  const names = new Set();
  for (let i = 1; i < words.length; i += 1) {
    let setting = null;
    if (words[i] === '-o') {
      setting = words[i + 1] ?? '';
      i += 1;
    } else if (words[i].startsWith('-o')) {
      setting = words[i].slice(2);
    }
    const name = setting === null ? null : /^\s*([A-Za-z]+)/.exec(setting)?.[1];
    if (name) names.add(name.toLowerCase());
  }
  return names;
}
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
  if (!['ssh', 'ssh.exe'].includes(programName(scanned.words[0] ?? ''))) {
    return notApplied('not-openssh', `${source} does not run OpenSSH ssh; it is used as configured`);
  }

  const present = optionsSetBy(scanned.words);
  const added = Object.entries(KEEPALIVE_OPTIONS)
    .filter(([name]) => !present.has(name.toLowerCase()))
    .map(([name, value]) => `${name}=${value}`);
  if (added.length === 0) {
    return {
      ...notApplied('already-configured', `${source} already sets ServerAliveInterval and ServerAliveCountMax`),
      // for the effectiveness check only; the command text is never put in a report
      command: base,
    };
  }
  return {
    applied: true,
    source,
    added,
    // Verbatim: nothing is trimmed, because a trailing blank can belong to a word (`-i /keys/my\ `).
    env: { GIT_SSH_COMMAND: `${base} ${added.map((option) => `-o ${option}`).join(' ')}` },
  };
}

/**
 * The same decision with the facts read from git: the URLs this operation uses (every push URL for a push, which can
 * differ from the fetch URL), core.sshCommand and ssh.variant. Never throws: a failure to find out is "not applied".
 * @param {{ remote: string; operation: 'push' | 'fetch'; cwd?: string; env?: Record<string, string | undefined>;
 *   gitResult: (args: string[], options: { cwd?: string; env?: Record<string, string | undefined> }) => { status: number | null; stdout: string; stderr?: string } }} input
 */
export function resolveKeepalive(input) {
  try {
    const { remote, operation, cwd, env = {}, gitResult, probe } = input;
    const options = { cwd, env };
    // `--all`: a remote can have several push URLs and `git push` goes to every one of them.
    const urlArgs =
      operation === 'push' ? ['remote', 'get-url', '--push', '--all', remote] : ['remote', 'get-url', '--all', remote];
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
    const plan = planKeepalive({
      url,
      env,
      configuredSshCommand: hasEnvCommand ? null : read('core.sshCommand'),
      configuredVariant: read('ssh.variant'),
    });
    // Only a command we extended or found already configured can be asked what ssh would really use.
    const command = plan.applied ? plan.env.GIT_SSH_COMMAND : plan.code === 'already-configured' ? plan.command : null;
    if (typeof probe !== 'function' || command === null) return plan;
    const { command: _kept, ...reported } = plan;
    return {
      ...reported,
      effective: verifyEffectiveKeepalive({ command, urls: urls.filter(isSshUrl), env, cwd, probe }),
    };
  } catch (error) {
    return notApplied('resolve-error', `could not determine the SSH command: ${sanitizeFailure(error)}`);
  }
}

// Characters this module is willing to claim about. Git passes a URL's host through percent-decoding, a split at the
// first colon, port parsing of its own (`:022` is passed as written, `:99999` stays part of the host name) and
// verbatim userinfo, and these rules are not those of the URL standard. Whatever is not plainly one of the ordinary
// shapes below is "cannot tell", never a guess about which Host block ssh would match.
const DEST_USER = '[A-Za-z0-9][A-Za-z0-9._+-]*';
const DEST_HOST = '[A-Za-z0-9][A-Za-z0-9.-]*';
const DEST_V6 = '\\[([0-9A-Fa-f:.]+)\\]';
const DEST_PORT = '([1-9][0-9]{0,4})';
const SCP_DESTINATION = new RegExp(`^(?:(${DEST_USER})@)?(?:(${DEST_HOST})|${DEST_V6}):`);
const URL_AUTHORITY = new RegExp(`^(?:(${DEST_USER})@)?(?:(${DEST_HOST})|${DEST_V6})(?::${DEST_PORT})?$`);

/**
 * What `ssh` itself would be given for a URL: the `[user@]host` Git puts on the command line and, for an `ssh://` URL,
 * its `-p port`. Only the ordinary shapes are answered (alphanumeric user and host, a bracketed IPv6 address, a port
 * from 1 to 65535 written without a leading zero); every other URL is null, because a wrong destination would make the
 * probe describe another `Host` block than the one the push uses. Checked against real Git in publish-main-ssh.test.mjs.
 * @returns {string[] | null} the arguments for `ssh -G`
 */
export function destinationArgs(url) {
  if (!isSshUrl(url)) return null;
  const scheme = URL_SCHEME.exec(url);
  if (scheme) {
    if (!SSH_SCHEMES.has(scheme[1])) return null;
    const rest = url.slice(scheme[0].length);
    const slash = rest.indexOf('/');
    // no path: Git does not run ssh for it
    const match = slash < 0 ? null : URL_AUTHORITY.exec(rest.slice(0, slash));
    if (match === null) return null;
    const [, user, host, v6, port] = match;
    if (port !== undefined && Number(port) > 65535) return null;
    return [...(port === undefined ? [] : ['-p', port]), `${user === undefined ? '' : `${user}@`}${host ?? v6}`];
  }
  const match = SCP_DESTINATION.exec(url);
  if (match === null) return null;
  const [, user, host, v6] = match;
  return [`${user === undefined ? '' : `${user}@`}${host ?? v6}`];
}

/** One probe, and every probe made for one decision together, are bounded: a hanging `ssh -G` must not hold the lease. */
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_BUDGET_MS = 15_000;

/** The two keepalive settings out of `ssh -G` output (lower-case keys, one per line); null when a line is absent. */
export function parseEffectiveKeepalive(stdout) {
  const read = (key) => {
    const match = new RegExp(`^${key}\\s+(\\d+)\\s*$`, 'mi').exec(typeof stdout === 'string' ? stdout : '');
    return match === null ? null : Number(match[1]);
  };
  return { interval: read('serveraliveinterval'), countMax: read('serveralivecountmax') };
}

/**
 * Ask OpenSSH what it would use, without connecting: the command Git would run, with `-G` and the destination, under
 * the same shell Git uses and from the directory Git runs in (a relative `-F` means the same file). OpenSSH evaluates
 * the user's own `Match exec` commands for `-G` as it would for a connection (checked), and may resolve names when
 * `CanonicalizeHostname` is on; it opens no connection. Never throws; a failure is {status: null}.
 * @returns {{ status: number | null; stdout: string }}
 */
export function probeSshConfig({
  command,
  args,
  env = process.env,
  cwd,
  timeoutMs = PROBE_TIMEOUT_MS,
  spawn = spawnSync,
}) {
  try {
    const result = spawn('sh', ['-c', `${command} -G "$@"`, 'sh', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return {
      status: result.error ? null : result.status,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
    };
  } catch {
    return { status: null, stdout: '' };
  }
}

/**
 * Is the keepalive EFFECTIVE for the command Git will run, whatever else configures ssh (an earlier `-o` in the same
 * command, an ssh_config Host block)? OpenSSH keeps the first value it sees, so appending an option proves nothing:
 * `ssh -G` states the result. Effective means a positive interval and a positive miss count for every SSH endpoint;
 * one endpoint without it makes it ineffective; anything that cannot be read is unknown, never a claim.
 * @returns {{ status: 'effective' | 'ineffective' | 'unknown'; interval: number | null; countMax: number | null }}
 */
export function verifyEffectiveKeepalive({ command, urls, env, cwd, probe, now = Date.now }) {
  const unknown = { status: 'unknown', interval: null, countMax: null };
  try {
    const results = [];
    const deadline = now() + PROBE_BUDGET_MS;
    for (const url of [...new Set(urls)].slice(0, 4)) {
      const args = destinationArgs(url);
      if (args === null) return unknown;
      const timeoutMs = Math.min(PROBE_TIMEOUT_MS, deadline - now());
      if (timeoutMs <= 0) return unknown;
      const answer = probe({ command, args, env, cwd, timeoutMs });
      if (answer.status !== 0) return unknown;
      const { interval, countMax } = parseEffectiveKeepalive(answer.stdout);
      if (interval === null || countMax === null) return unknown;
      results.push({ interval, countMax });
    }
    if (results.length === 0) return unknown;
    const worst = results.find((r) => r.interval === 0 || r.countMax === 0) ?? results[0];
    const off = worst.interval === 0 || worst.countMax === 0;
    return { status: off ? 'ineffective' : 'effective', interval: worst.interval, countMax: worst.countMax };
  } catch {
    return unknown;
  }
}

const SECRET_NAME =
  '(?:password|passwd|pwd|token|secret|credential|api[_-]?key|apikey|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*';
const QUOTED_OR_WORD = '"[^"]*"|\'[^\']*\'|\\S+';
const REDACTIONS = [
  // terminal escape sequences: OSC (ended by BEL or ST), CSI, any other two-character escape
  [/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, ''],
  [/\u001b\[[0-?]*[ -/]*[@-~]/g, ''],
  [/\u001b[@-_]/g, ''],
  // userinfo of any URL, up to the LAST `@` of the authority, so `https://u:p@ss@host/` keeps only `https://host/`
  [/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#]*@/g, '$1'],
  // Digest carries several `key="value"` parameters, one of them a response derived from the password: the whole line goes
  [/\b(Authorization\s*:\s*)(?:Digest\s+[^\n]*|(?:(?:Bearer|Basic|token)\s+)?\S+)/gi, '$1[redacted]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]'],
  [/(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[redacted]'],
  // `NAME=value`, `name: value`, `"name":"value"`, whatever stands in front of the name; a quoted value goes whole
  [new RegExp(`(${SECRET_NAME})(["']?\\s*[:=]\\s*)(?:${QUOTED_OR_WORD})`, 'gi'), '$1$2[redacted]'],
  // `--password value`
  [/(--?(?:password|passwd|token|secret|api-key|apikey)\s+)\S+/gi, '$1[redacted]'],
];

/**
 * One line of text safe to record about a failure: terminal escapes, control characters and credentials removed,
 * lines joined, bounded. Text over a few thousand characters is cut before any pattern runs, so the cost is bounded.
 * It is deliberately conservative: a word such as `secret: x` is removed even when it was only prose.
 * @param {unknown} value an Error or a string
 */
export function sanitizeFailure(value) {
  let text = '';
  try {
    text = value instanceof Error ? String(value.message) : typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
  let clean = text.slice(0, MAX_FAILURE_INPUT);
  for (const [pattern, replacement] of REDACTIONS) clean = clean.replace(pattern, replacement);
  clean = clean
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ');
  if (clean.length <= MAX_FAILURE_LENGTH) return clean;
  let cut = clean.slice(0, MAX_FAILURE_LENGTH - 1);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}
