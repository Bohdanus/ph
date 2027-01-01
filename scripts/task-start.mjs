#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { ensureOwnerRecord, readOwnerRecord, currentGitDir, currentBranch } from './lib/ownership/index.mjs';
import { samePath } from './lib/path-identity.mjs';
import {
  convergeCheckout,
  ensureTaskWorktreeContainer,
  freezeCheckout,
  freezeStatus,
  thawCheckout,
} from './lib/landing/converge.mjs';
import {
  OPERATION_MARKERS,
  readOperations,
  resolveAdminDirFor,
  scanRepository,
  unmergedPaths,
} from './lib/git-operation-state.mjs';
import { probeOperationMarkers } from './lib/git-operation-marker-status.mjs';
import { acquire as acquirePhLock } from './lib/ph-lock/index.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';
import {
  assertNativeWslAdopt,
  assertNativeWslCaller,
  assertNativeWslFleet,
  isWslRuntime,
} from './lib/wsl-task-fleet.mjs';
import { resolvePaths } from './main-landing.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { publicationGraphEnv } from './lib/publication-git-graph.mjs';
import { readProfile } from './lib/protection-profile.mjs';
function run(command, args, { cwd, env = process.env, timeout = 60_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(command + ' ' + args.join(' ') + ': ' + result.error.message);
  return { status: result.status ?? 1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

function git(cwd, ...args) {
  const result = run('git', args, { cwd });
  if (result.status !== 0)
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  return result.stdout.trim();
}

/**
 * An Error for a child process that exited nonzero. It carries the command label and exit status (never the
 * arguments) so a report can say what failed without printing the child's output.
 */
export function commandFailure(command, result, fallbackMessage) {
  const error = new Error((result.stderr || result.stdout || fallbackMessage).trim());
  error.command = command;
  error.exitStatus = result.status;
  return error;
}

export const MAX_FAILURE_ERROR_CHARS = 500;
export const MAX_FAILURE_REPORT_BYTES = 4096;
/** Failure text past this many characters is ignored before any pattern runs, so the sanitiser's cost is bounded. */
export const MAX_SANITIZE_INPUT_CHARS = 8192;
const SENSITIVE_ENV_NAME = /token|secret|passw|credential|auth|cookie|private|session|key/i;
const SECRET_NAME = /token|secret|passw|passphrase|pwd|credential|auth|cookie|key/i;
const SECRET_SHORT_NAME = /^(?:pass|pw)$/i;
// A 40-character lowercase hex run is a commit id only in git context and away from nearby secret markers.
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const GIT_CONTEXT_BEFORE =
  /(?:\b(?:commit|HEAD|rev-parse|sha\d*|refs?|merge|cherry-pick|reset|checkout|at)\b|->|\.\.|\b[0-9a-f]{7,39}\.\.)/i;
const GIT_CONTEXT_AFTER = /^\.\.\.?[0-9a-f]{7}/i;
// Before a commit id any substring counts; after it only a whole word does, so ordinary prose there stays readable.
const SECRET_WORD_BEFORE = /token|secret|passw|pwd|key|auth|credential|login|bearer|api/i;
const SECRET_CONTEXT_WORD =
  /(?<![A-Za-z0-9])(?:(?:token|secret|pwd|key|auth|credential|login|bearer|api(?:[_-]?key)?)(?![A-Za-z0-9])|passw)/i;
const SECRET_CONTEXT_CHARS = 60;
// Let a marker starting at the 60-character boundary finish, including its trailing word boundary.
const SECRET_CONTEXT_WORD_MAX_CHARS = 10;
const GIT_LOOKBACK_CHARS = 120;
// mysql family clients (a trailing .exe is covered by the non-word boundary) whose glued -pSECRET (or -PSECRET) is a password.
const MYSQL_CLIENT = /(?<![\w.-])(?:mysql(?:admin|dump)?|mariadb(?:-dump)?|mycli)(?![\w-])/i;
function isGitContext(whole, offset, length) {
  const before = whole.slice(Math.max(0, offset - GIT_LOOKBACK_CHARS), offset);
  const after = whole.slice(
    offset + length,
    offset + length + SECRET_CONTEXT_CHARS + SECRET_CONTEXT_WORD_MAX_CHARS + 1
  );
  const secretAfter = SECRET_CONTEXT_WORD.exec(after);
  if (
    SECRET_WORD_BEFORE.test(before.slice(-SECRET_CONTEXT_CHARS)) ||
    (secretAfter !== null && secretAfter.index <= SECRET_CONTEXT_CHARS)
  ) {
    return false;
  }
  return GIT_CONTEXT_BEFORE.test(before) || GIT_CONTEXT_AFTER.test(whole.slice(offset + length, offset + length + 10));
}
// Where a secret's value starts: a name before = or :, a --flag, or a password option or auth scheme before a quote.
const SECRET_HEAD =
  /((?<![\w-])(?:-[pu]|--user)(?:\s{0,8}=)?\s{0,8}|\b(?:Bearer|Basic|Digest)(?:\s{0,8}:)?\s{0,8})(?=(?:[^\s:"'\\]{0,128}:)?\\?["'])|\b([\w-]{1,64})(?:\\?["'])?\s{0,8}([:=])\s{0,8}|--([\w-]{1,64})\s{1,8}/gi;
// Only after one of these commands is a quoted -p, -u or --user value taken for a password.
const PASSWORD_CLIENT = /(?<![\w.-])(?:mysql(?:admin|dump)?|mariadb(?:-dump)?|mycli|curl|sshpass)(?![\w-])/i;
// "Author" names a person, not a credential; "authorization" and "authorisation" are left in place.
const AUTHOR = /author(?!i[sz])/gi;
// The part of a Cookie value that the rules below are sure to redact.
const COOKIE_VALUE = /[^\s;]{1,512}(?:;\s{0,2}[^\s;]{1,512}){0,50}/y;
const TRUNCATION_MARKER = '...[truncated]';
// Private-use markers that shield text from the redactions below; stripped from the input first.
const KEEP = '';
const SCHEME = '';

/** Where the first secret head in `text` that `accept` allows ends, or -1. */
function secretHeadEnd(text, accept = () => true) {
  const client = text.search(PASSWORD_CLIENT);
  for (const match of text.matchAll(SECRET_HEAD)) {
    const [head, option, name, separator, flag] = match;
    // An upper-case name alone does not count here: NODE_ENV=test is an ordinary diagnostic.
    const word = (name ?? flag ?? '').replace(AUTHOR, '');
    let secret = SECRET_NAME.test(word) || (separator !== ':' && SECRET_SHORT_NAME.test(word));
    if (option !== undefined) secret = !option.startsWith('-') || (client >= 0 && client < match.index);
    const end = match.index + head.length;
    if (secret && accept(name ?? '', end)) return end;
  }
  return -1;
}

/**
 * Whether the rules below could leave part of a secret in `line`: it has an Authorization header, a quote or
 * backslash at or after a secret head, or Cookie parts past the ones they match. Their quoting is not parsed; the
 * caller drops everything after the first secret instead.
 */
function mayKeepTail(line) {
  const lastQuote = Math.max(line.lastIndexOf('"'), line.lastIndexOf("'"), line.lastIndexOf('\\'));
  const lastPart = Math.max(line.lastIndexOf(';'), line.lastIndexOf('='));
  const found = secretHeadEnd(line, (name, end) => {
    if (/authorization$/i.test(name) || end <= lastQuote) return true;
    if (!/cookie$/i.test(name)) return false;
    COOKIE_VALUE.lastIndex = end;
    return lastPart >= (COOKIE_VALUE.test(line) ? COOKIE_VALUE.lastIndex : end);
  });
  return found !== -1;
}

/**
 * Failure text that is safe to put in a machine-readable report: one line, no escape sequences, no credentials
 * or environment assignments, no filesystem paths except the preserved worktree, and bounded. Input past
 * MAX_SANITIZE_INPUT_CHARS is ignored and every pattern is anchored at word starts with bounded repeats, so the
 * cost stays linear.
 */
export function sanitizeFailureText(
  text,
  { worktreePath = null, env = process.env, maxChars = MAX_FAILURE_ERROR_CHARS } = {}
) {
  const line = String(text ?? '')
    .slice(0, MAX_SANITIZE_INPUT_CHARS)
    .replace(/[]/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ');
  let out = line;
  for (const [name, value] of Object.entries(env ?? {})) {
    if (SENSITIVE_ENV_NAME.test(name) && typeof value === 'string' && value.length >= 6) {
      out = out.split(value).join('<redacted>');
    }
  }
  // The preserved worktree is the one path the report may name; shield it from the redactions below.
  if (worktreePath) out = out.split(worktreePath).join(KEEP);
  const secretNamed = (name) =>
    /^[A-Z][A-Z0-9_]{2,}$/.test(name) || SECRET_NAME.test(name) || SECRET_SHORT_NAME.test(name);
  out = out
    .replace(/-----BEGIN [A-Z ]{1,40}-----.{0,6000}?(?:-----END [A-Z ]{1,40}-----|$)/g, '<redacted>')
    .replace(/\b(Bearer|Basic|Digest)(\s{0,8}:\s{0,8}|\s{1,8})\S+/gi, '$1$2<redacted>')
    // Every pair of a Cookie or Set-Cookie header, not just the first.
    .replace(/\b((?:Set-)?Cookie)(\s{0,8}:\s{0,8})[^\s;]{1,512}(?:;\s{0,2}[^\s;]{1,512}){0,50}/gi, '$1$2<redacted>')
    // sshpass -p x, curl -u user:pass and -u user:pass.
    .replace(
      /(\bsshpass(?:\s{1,8}-[A-Za-z]{1,8}){0,4}\s{1,8}-p)(\s{1,8}|(?=[^\s-]))("[^"]*"|'[^']*'|\S+)/g,
      '$1$2<redacted>'
    )
    // mysql -pSECRET and -PSECRET (glued; a spaced -p value is the database name, so it stays readable). The client
    // command may be anywhere earlier on the line, with any number of tokens in between.
    .replace(/(?<![\w-])(-[pP])(?=[^\s-])("[^"]*"|'[^']*'|\S+)/g, (match, flag, _value, offset, whole) =>
      MYSQL_CLIENT.test(whole.slice(0, offset)) ? flag + '<redacted>' : match
    )
    .replace(
      /(?<![\w-])(-u(?:\s{1,8}|=)?|--user(?:\s{1,8}|=))("[^"]{0,256}:[^"]*"|'[^']{0,256}:[^']*'|[^\s:/\\'"]{0,128}:\S+)/g,
      '$1<redacted>'
    )
    .replace(
      /\b((?:Proxy-)?Authorization)(\s{0,8}:\s{0,8})\S+(?:\s+\S+)?(?:[,\s]+\w{1,32}=(?:"[^"]*"|[^\s,]+))*/gi,
      '$1$2<redacted>'
    )
    // NAME=value and NAME = value: upper-case names (environment dumps) and any secret-looking name.
    .replace(/\b(\w+)(\s{0,8}=\s{0,8})("[^"]*"|'[^']*'|\S+)/g, (match, name, separator) =>
      secretNamed(name) ? name + separator + '<redacted>' : match
    )
    // --flag value for secret-looking flags (--password x).
    .replace(/(--[\w-]{1,64})(\s{1,8})(?!-)("[^"]*"|'[^']*'|\S+)/g, (match, name, separator) =>
      SECRET_NAME.test(name) || /^--(?:pass|pw)$/i.test(name) ? name + separator + '<redacted>' : match
    )
    // "name": "value" JSON members.
    .replace(/"(\w{1,64})"(\s{0,8}:\s{0,8})("(?:[^"\\]|\\.)*"|[^\s,}\]]+)/g, (match, name, separator) =>
      SECRET_NAME.test(name) ? '"' + name + '"' + separator + '"<redacted>"' : match
    )
    // name: value for secret-looking names (password: x, api_key: "x y").
    .replace(/\b(\w+)(\s{0,8}:\s{0,8})("[^"]*"|'[^']*'|\S+)/g, (match, name, separator) =>
      SECRET_NAME.test(name) ? name + separator + '<redacted>' : match
    )
    .replace(/\b([a-z][a-z0-9+.-]{0,31}):\/\//gi, '$1' + SCHEME)
    .replace(new RegExp(SCHEME + '[^\\s/@]+@', 'g'), SCHEME + '<redacted>@')
    // user:pass@host without a scheme.
    .replace(/(?<![\w.~:/@-])[^\s/@:'"]{1,64}:[^\s/@'"]{1,128}@(?=[\w.-])/g, '<redacted>@')
    .replace(/\bhooks\.slack\.com\/services\/\S+/g, 'hooks.slack.com/services/<redacted>')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|npm_|xox[baprs]-|glpat-|AKIA|ASIA)[A-Za-z0-9_-]{8,}/g, '<redacted>')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g, '<redacted>')
    .replace(/\bses_[A-Za-z0-9]{26}\b/g, '<redacted>')
    .replace(/(?<![\w.~\uE000-])(?:[A-Za-z]:[\\/]|\/)[^\s'"`<>|;,()]+/g, '<path>')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (match, offset, whole) =>
      COMMIT_SHA.test(match) && isGitContext(whole, offset, match.length) ? match : '<redacted>'
    )
    .split(SCHEME)
    .join('://')
    .split(KEEP)
    .join(worktreePath ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (mayKeepTail(line)) {
    // Only ever cuts what the rules produced, so nothing they redacted can come back.
    const cuts = [out.indexOf('<redacted>'), secretHeadEnd(out)].filter((at) => at >= 0);
    out = out.slice(0, cuts.length ? Math.min(...cuts) : 0) + '<redacted>';
  }
  if (out.length > maxChars) out = out.slice(0, maxChars).trimEnd() + TRUNCATION_MARKER;
  return out;
}

/** The text of whatever was thrown, without ever throwing: a getter or toString that throws is reported, not raised. */
function describeFailure(error) {
  try {
    if (error instanceof Error) return String(error.message);
    return 'non-Error value thrown: ' + String(error);
  } catch {
    return 'unprintable failure';
  }
}

/** The failing command label and exit status when the thrown error carries a plausible pair, else nulls. */
function failureInfo(error) {
  try {
    const command =
      typeof error?.command === 'string' && /^[A-Za-z][A-Za-z0-9 .-]{0,39}$/.test(error.command) ? error.command : null;
    const exitStatus =
      Number.isInteger(error?.exitStatus) && error.exitStatus >= 0 && error.exitStatus <= 255 ? error.exitStatus : null;
    return { command, exitStatus };
  } catch {
    return { command: null, exitStatus: null };
  }
}

/** `text` cut to at most `maxBytes` of JSON-escaped UTF-8, ending in the truncation marker when it was cut. */
function clipEscaped(text, maxBytes) {
  const escapedBytes = (value) => Buffer.byteLength(JSON.stringify(value)) - 2;
  if (escapedBytes(text) <= maxBytes) return text;
  const room = maxBytes - escapedBytes(TRUNCATION_MARKER);
  let used = 0;
  let out = '';
  for (const character of text) {
    used += escapedBytes(character);
    if (used > room) break;
    out += character;
  }
  return out + TRUNCATION_MARKER;
}

/**
 * The --json failure report as stdout text, within MAX_FAILURE_REPORT_BYTES: the error text shrinks first, then
 * the optional fields, and finally a minimal report with a clipped path and branch, so the bound holds
 * whatever the fields hold.
 */
export function serializeFailureReport(report) {
  const encode = (value) => JSON.stringify(value, null, 2) + '\n';
  const fits = (text) => Buffer.byteLength(text) <= MAX_FAILURE_REPORT_BYTES;
  const { releaseError, failure, ...core } = report;
  const attempts = [
    report,
    { ...report, error: String(report.error).slice(0, 120) + TRUNCATION_MARKER },
    { ...core, error: '[omitted: report size bound]' },
  ];
  for (const attempt of attempts) {
    const text = encode(attempt);
    if (fits(text)) return text;
  }
  const receipt = report.receipt;
  const minimal = encode({
    ok: false,
    error: '[omitted: report size bound]',
    stage: typeof report.stage === 'string' ? clipEscaped(report.stage, 64) : null,
    truncated: true,
    receipt: receipt
      ? {
          worktreePath: clipEscaped(String(receipt.worktreePath), 1000),
          branch: receipt.branch == null ? null : clipEscaped(String(receipt.branch), 250),
          nextAction: typeof receipt.nextAction === 'string' ? clipEscaped(receipt.nextAction, 64) : null,
        }
      : null,
  });
  return fits(minimal) ? minimal : '{"ok":false,"truncated":true}\n';
}

export function parseWorktrees(output) {
  const records = [];
  let record = null;
  for (const field of String(output).split('\0').filter(Boolean)) {
    if (field.startsWith('worktree ')) {
      if (record) records.push(record);
      record = { path: field.slice('worktree '.length), branch: null, head: null, locked: null, prunable: null };
      continue;
    }
    if (!record) throw new Error('git worktree list returned a field before its first worktree');
    if (field.startsWith('HEAD ')) record.head = field.slice(5);
    else if (field.startsWith('branch ')) record.branch = field.slice(7);
    else if (field === 'detached') record.detached = true;
    else if (field === 'bare') record.bare = true;
    else if (field === 'locked') record.locked = true;
    else if (field.startsWith('locked ')) record.locked = field.slice(7);
    else if (field === 'prunable') record.prunable = true;
    else if (field.startsWith('prunable ')) record.prunable = field.slice(9);
  }
  if (record) records.push(record);
  return records;
}

function currentWorktrees(cwd) {
  return parseWorktrees(git(cwd, 'worktree', 'list', '--porcelain', '-z'));
}

function sameExistingPath(left, right) {
  try {
    return samePath(realpathSync(left), realpathSync(right));
  } catch {
    return false;
  }
}

function mainStatus(paths) {
  // Read-only on purpose; see `mainGitState` in main-landing.mjs for why the unmerged
  // paths do not come from `git diff`.
  const status = run(
    'git',
    ['-C', paths.mainPath, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: paths.mainPath }
  );
  if (status.status !== 0) throw new Error((status.stderr || status.stdout || 'main status failed').trim());
  let unmerged;
  try {
    unmerged = unmergedPaths(paths.mainPath);
  } catch (error) {
    throw new Error(String(error?.stderr || error?.message || 'unmerged-path check failed').trim());
  }
  return {
    dirty: status.stdout.trim().length > 0,
    operations: readOperations(paths.mainGitDir),
    unmerged,
    occupied: existsSync(paths.lockDir),
  };
}

function ensureMainReady(cwd, paths, { beforeFreeze = () => {} } = {}) {
  const records = currentWorktrees(cwd);
  const mainRecords = records.filter((record) => record.branch === 'refs/heads/main' && !record.prunable);
  const designated = records.find((record) => sameExistingPath(record.path, paths.mainPath));
  if (!designated || !mainRecords.some((record) => sameExistingPath(record.path, paths.mainPath))) {
    throw new Error('registered designated main path is not a live refs/heads/main worktree');
  }
  const status = mainStatus(paths);
  if (status.dirty || status.operations.length > 0 || status.unmerged.length > 0) {
    throw new Error(
      'designated main has Git changes or an operation in progress; preserve it and resolve that state first'
    );
  }
  if (status.occupied)
    throw new Error('designated main has an existing landing owner record; resolve it before provisioning');

  const mainSha = git(paths.mainPath, 'rev-parse', '--verify', 'refs/heads/main^{commit}');
  const checkoutHead = git(paths.mainPath, 'rev-parse', '--verify', 'HEAD^{commit}');
  const freeze = freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  if (checkoutHead !== mainSha) {
    const converged = convergeCheckout({
      cwd: paths.mainPath,
      gitDir: paths.mainGitDir,
      commonDir: paths.commonDir,
      oldSha: checkoutHead,
      newSha: mainSha,
    });
    if (!converged.ok) throw new Error('main converge failed: ' + converged.reason);
    if (git(paths.mainPath, 'rev-parse', 'HEAD') !== git(paths.mainPath, 'rev-parse', 'refs/heads/main')) {
      throw new Error('main converge returned without updating the mirror');
    }
  }
  try {
    beforeFreeze({ freeze });
  } catch (error) {
    // The only expected temporary thaw is for creating the ignored task container
    // when .kilo itself does not exist. Restore the frozen mirror if setup fails.
    if (freeze === 'frozen' && freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir }) !== 'frozen') {
      try {
        freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
      } catch (freezeError) {
        throw new AggregateError([error, freezeError], 'task container setup and main mirror re-freeze both failed');
      }
    }
    throw error;
  }
  if (freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir }) !== 'frozen') {
    freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  }
  return { mainSha, status };
}
function validateSlug(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(slug)) {
    throw new Error(
      'slug must start with a lowercase letter or digit and contain only lowercase letters, digits, dot, underscore, or hyphen (max 48 characters)'
    );
  }
  return slug;
}

function resolveBaseSha(cwd, base, mainSha) {
  if (base === 'main') return mainSha;
  if (!/^[A-Za-z0-9._/-]+$/.test(base) || base.startsWith('-')) throw new Error('base must be a Git ref name');
  return git(cwd, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}');
}

function reviewedGit(cwd, ...args) {
  const result = run('git', args, { cwd, env: publicationGraphEnv() });
  if (result.status !== 0) throw commandFailure('git', result, 'could not verify the reviewed snapshot');
  return result.stdout.trim();
}

const REVIEWED_GIT_ROUTING =
  /^(?:GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH|IMPLICIT_WORK_TREE)|GIT_CONFIG(?:_.*)?)$/i;

const REVIEWED_OPERATION_MARKERS = [...OPERATION_MARKERS, { operation: null, dir: 'sequencer' }];

function assertReviewedGitEnvironment() {
  const name = Object.keys(process.env).find((key) => REVIEWED_GIT_ROUTING.test(key));
  if (name) throw new Error('reviewed task checkout refuses inherited Git routing: ' + name);
}

function assertRegisteredReviewedGitDir(repoRoot, commonDir, cwd, gitDir) {
  let expectedCommonDir;
  try {
    expectedCommonDir = realpathSync(commonDir);
  } catch {
    throw new Error('reviewed task checkout common Git directory could not be verified');
  }
  const actualCommonDir = realpathSync(reviewedGit(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (!samePath(actualCommonDir, expectedCommonDir)) {
    throw new Error('reviewed task checkout does not use the designated common Git directory');
  }
  const registeredGitDir = resolveAdminDirFor(expectedCommonDir, cwd);
  if (!registeredGitDir || !samePath(realpathSync(registeredGitDir), gitDir)) {
    throw new Error('reviewed task checkout private Git directory does not match its registration');
  }
  const inventory = scanRepository(repoRoot);
  const matches = inventory.worktrees.filter((worktree) => sameExistingPath(worktree.path, cwd));
  const unknownAdminRegistration = inventory.worktrees.some(
    (worktree) => worktree.path.startsWith('(administrative directory ') && worktree.readError !== null
  );
  if (
    !inventory.ok ||
    inventory.adminDirsReadError ||
    unknownAdminRegistration ||
    matches.length !== 1 ||
    !matches[0].present ||
    matches[0].readError !== null ||
    !matches[0].gitDir ||
    !samePath(realpathSync(matches[0].gitDir), gitDir)
  ) {
    throw new Error('reviewed task checkout private Git directory is not the unique registered directory');
  }
}

function assertReviewedCheckout(repoRoot, commonDir, cwd, branch, commit, tree, expectedGitDir) {
  assertReviewedGitEnvironment();
  const gitDir = realpathSync(reviewedGit(cwd, 'rev-parse', '--absolute-git-dir'));
  if (
    realpathSync(reviewedGit(cwd, 'rev-parse', '--show-toplevel')) !== cwd ||
    (expectedGitDir !== null && !samePath(gitDir, expectedGitDir))
  ) {
    throw new Error('reviewed task checkout Git directory or worktree changed');
  }
  assertRegisteredReviewedGitDir(repoRoot, commonDir, cwd, gitDir);
  if (
    reviewedGit(cwd, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + branch ||
    reviewedGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}') !== commit ||
    reviewedGit(cwd, 'rev-parse', '--verify', 'HEAD^{tree}') !== tree
  ) {
    throw new Error('task checkout no longer matches the reviewed branch, commit and tree');
  }
  const operations = probeOperationMarkers(gitDir, { markers: REVIEWED_OPERATION_MARKERS });
  if (operations.gitDirStatus.state !== 'readable' || operations.state === 'unknown') {
    throw new Error('reviewed task checkout Git operation state could not be verified');
  }
  if (operations.state === 'present' || unmergedPaths(cwd).length > 0) {
    throw new Error('reviewed task checkout has an unfinished Git operation or unmerged paths');
  }
  const index = reviewedGit(cwd, 'ls-files', '-v', '-z').split('\0');
  if (index.some((entry) => /^[a-zS] /.test(entry))) {
    throw new Error('reviewed task checkout has hidden index entries');
  }
  if (reviewedGit(cwd, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all')) {
    throw new Error('reviewed task checkout must be clean');
  }
  return gitDir;
}

const REVIEWED_OWNER_FIELDS = ['schema', 'id', 'token', 'worktreePath', 'branch', 'createdAt', 'host', 'nativeChatId'];

function sameReviewedOwner(actualOwner, expectedOwner) {
  return (
    actualOwner !== null &&
    expectedOwner !== null &&
    REVIEWED_OWNER_FIELDS.every((field) => actualOwner[field] === expectedOwner[field])
  );
}

function assertReviewedOwner(gitDir, worktreePath, branch, expectedOwner) {
  let actualOwner;
  try {
    actualOwner = readOwnerRecord(gitDir, { worktreePath, branch });
  } catch {
    actualOwner = null;
  }
  if (!sameReviewedOwner(actualOwner, expectedOwner)) {
    throw new Error(
      'reviewed task checkout owner receipt changed or is unreadable; preserve the worktree for its owner'
    );
  }
}

function installHooks(worktreePath) {
  const script = join(import.meta.dirname, 'install-git-hooks.js');
  const result = run(process.execPath, [script], { cwd: worktreePath });
  if (result.status !== 0) throw commandFailure('install-git-hooks', result, 'hook installation failed');
  return result.stdout.trim();
}

function installDependencies(worktreePath, mode) {
  if (mode === 'none') return;
  const wrapper = join(import.meta.dirname, 'ph-heavy.mjs');
  const result = run(process.execPath, [wrapper, 'task-start-deps', '--', 'npm', 'ci'], {
    cwd: worktreePath,
    timeout: 30 * 60_000,
  });
  if (result.status !== 0) throw commandFailure('npm ci', result, 'npm ci failed');
}

/** What identifies the designated main checkout: the clone, the checkout and its private identity marker. */
function designationOf(paths) {
  // Fail closed: without a generation identity two designations cannot be told apart.
  if (typeof paths.mainIdentity !== 'string' || paths.mainIdentity === '') {
    throw staleDesignation('the designated main has no identity marker; no task worktree was created.');
  }
  return {
    commonDir: paths.commonDir,
    mainGitDir: paths.mainGitDir,
    mainPath: paths.mainPath,
    mainIdentity: paths.mainIdentity,
  };
}

function staleDesignation(message) {
  const error = new Error(`ERR_STALE_DESIGNATION: ${message} Re-run task:start.`);
  error.code = 'ERR_STALE_DESIGNATION';
  return error;
}

function sameDesignation(left, right) {
  return (
    left.commonDir === right.commonDir &&
    left.mainGitDir === right.mainGitDir &&
    left.mainIdentity === right.mainIdentity &&
    (left.mainPath === right.mainPath || sameExistingPath(left.mainPath, right.mainPath))
  );
}

function assertDesignationUnchanged(resolveDesignation, repoRoot, expected) {
  if (!sameDesignation(designationOf(resolveDesignation(repoRoot)), expected)) {
    throw staleDesignation(
      'the designated main checkout changed while task:start held the land lock; no task worktree was created.'
    );
  }
}

// The lock handle may return after sending SIGTERM without observing keeper
// exit. Probe the single land slot with the same nonblocking keeper protocol.
// A busy or unreadable slot is inconclusive, including when another owner wins it. Another landing
// commonly takes the slot the moment this one lets go, so a busy slot is waited out for about 30
// seconds (the time a retry by hand needed) before release is reported as unconfirmed. It is
// still fail-closed: the slot must be seen free, and an unreadable probe never confirms.
const CONFIRM_RELEASE_ATTEMPTS = 20;
const CONFIRM_RELEASE_PAUSE_MS = 1_500;
async function confirmLandReleased(repoRoot) {
  try {
    const commonDir = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const lockRoot = process.env.PH_LOCK_DIR ? resolve(process.env.PH_LOCK_DIR) : join(commonDir, 'ph-locks');
    const slot = join(lockRoot, 'land-0.lock');
    const keeper = join(import.meta.dirname, 'lib', 'ph-lock', 'keeper.pl');
    for (let attempt = 0; attempt < CONFIRM_RELEASE_ATTEMPTS; attempt += 1) {
      const probe = run('perl', [keeper, '--probe-slot', slot], { cwd: repoRoot, timeout: 5_000 });
      if (probe.status === 0 && probe.stdout.trim() === 'FREE') return true;
      if (attempt < CONFIRM_RELEASE_ATTEMPTS - 1) {
        await new Promise((resolveWait) => setTimeout(resolveWait, attempt < 2 ? 100 : CONFIRM_RELEASE_PAUSE_MS));
      }
    }
  } catch {
    // An unavailable probe cannot confirm release.
  }
  return false;
}

// A failed setup may have left a real worktree behind. Only report facts that
// can be rechecked against Git's registration and the private owner record.
function partialReceipt(repoRoot, progress, host, nativeChatId, reviewed = null) {
  const { worktreePath, branch } = progress;
  if (!worktreePath || !branch) return null;
  try {
    const stat = lstatSync(worktreePath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const path = realpathSync(worktreePath);
    const record = currentWorktrees(repoRoot).find(
      (entry) => !entry.prunable && !entry.bare && sameExistingPath(entry.path, path)
    );
    if (!record) return null;
    let actualBranch = null;
    try {
      actualBranch = currentBranch(path);
    } catch {
      // A detached or unreadable HEAD is reported as drift below.
    }
    const headSha = git(path, 'rev-parse', '--verify', 'HEAD^{commit}');
    if (record.head !== headSha) return null;
    if (record.branch !== 'refs/heads/' + branch || actualBranch !== branch) {
      // Only a path this run accepted as its worktree may be reported; a registered stranger at the slug path is not.
      if (!progress.accepted) return null;
      // The checkout moved off the branch this run provisioned. Say where the preserved worktree is, but claim
      // nothing about ownership: the owner record is bound to the original branch.
      return {
        worktreePath: path,
        branch: actualBranch,
        expectedBranch: branch,
        branchDrift: true,
        baseSha: null,
        requestedBaseSha: progress.baseSha,
        headSha,
        ownerStatus: 'unknown',
        owner: null,
        completedStages: [...progress.completed],
        nextAction: 'preserve-for-actual-owner',
      };
    }
    let reviewedState = reviewed === null;
    if (reviewed !== null) {
      try {
        if (!reviewed.gitDir || !reviewed.commonDir || !reviewed.owner) {
          throw new Error('reviewed task receipt is incomplete');
        }
        assertReviewedCheckout(
          repoRoot,
          reviewed.commonDir,
          path,
          branch,
          reviewed.commit,
          reviewed.tree,
          reviewed.gitDir
        );
        assertReviewedOwner(reviewed.gitDir, path, branch, reviewed.owner);
        reviewedState = true;
      } catch {
        // A pinned task that drifted, changed private Git directory, or lost its owner receipt is never retryable here.
      }
    }
    let owner = null;
    let ownerStatus = 'unknown';
    if (reviewedState) {
      try {
        const existing = readOwnerRecord(currentGitDir(path), { worktreePath: path, branch });
        ownerStatus = existing ? 'verified' : 'absent';
        if (existing) {
          owner = {
            id: existing.id,
            host: existing.host,
            matchesRequestedOwner:
              nativeChatId !== null && existing.host === host && existing.nativeChatId === nativeChatId,
          };
        }
      } catch {
        // An unreadable or invalid record cannot authorize a retry.
      }
    }
    return {
      worktreePath: path,
      branch,
      baseSha: progress.created ? progress.baseSha : null,
      requestedBaseSha: progress.baseSha,
      headSha,
      ownerStatus,
      owner,
      completedStages: [...progress.completed],
      nextAction:
        reviewedState && owner?.matchesRequestedOwner
          ? 'retry-exact-worktree-with-same-owner'
          : 'preserve-for-actual-owner',
    };
  } catch {
    return null;
  }
}

export class TaskProvisionError extends Error {
  constructor(error, stage, receipt) {
    // Reporting a failure must never replace it: a message getter, toString or code getter that throws is
    // described, not raised, and the original value stays reachable as the cause.
    super(describeFailure(error), { cause: error });
    this.name = 'TaskProvisionError';
    try {
      if (error && typeof error === 'object' && 'code' in error) this.code = error.code;
    } catch {
      // An unreadable code is dropped.
    }
    this.stage = stage;
    this.receipt = receipt;
    this.releaseError = null;
    this.failure = failureInfo(error);
  }
}

// Read only the invoking repository's native Git configuration and private
// metadata. resolvePaths verifies the designation later, after the land lock;
// it runs Git in the designated checkout and therefore cannot be the first probe.
function checkTaskFleet(repoRoot) {
  if (!isWslRuntime()) return;
  const commonDir = git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const mainPath = git(repoRoot, 'config', '--local', '--get', 'ph.mainWorktreePath');
  const mainGitDir = git(repoRoot, 'config', '--local', '--get', 'ph.mainWorktreeGitDir');
  assertNativeWslFleet({ repoRoot, commonDir, mainPath, mainGitDir });
}

export async function provisionTask({
  cwd = process.cwd(),
  slug = null,
  base = 'main',
  expectTree = null,
  host = 'codex',
  nativeChatId = process.env.PH_NATIVE_CHAT_ID || null,
  adopt = null,
  deps = 'none',
  now = new Date(),
  install = installHooks,
  installDeps = installDependencies,
  acquireLock = acquirePhLock,
  verifyRelease = confirmLandReleased,
  resolveDesignation = resolvePaths,
  checkFleet = checkTaskFleet,
  checkAdopt = assertNativeWslAdopt,
} = {}) {
  assertSupportedPlatform({ commandName: 'task:start' });
  if (!['kilo', 'codex', 'copilot'].includes(host)) throw new Error('host must be kilo, codex, or copilot');
  if (!['ci', 'none'].includes(deps)) throw new Error('deps must be ci or none');
  if (adopt === null) validateSlug(slug);
  if (expectTree !== null && (adopt !== null || !COMMIT_SHA.test(base) || !COMMIT_SHA.test(expectTree))) {
    throw new Error('--expect-tree requires a new or reused task slug and full lowercase --base commit and tree IDs');
  }

  if (expectTree !== null) assertReviewedGitEnvironment();
  assertNativeWslCaller(cwd);
  const topLevel = git(cwd, 'rev-parse', '--show-toplevel');
  assertNativeWslCaller(topLevel);
  const repoRoot = realpathSync(topLevel);
  if (readProfile(repoRoot).mode === 'human') {
    throw new Error('standalone human clones cannot provision agent worktrees; use the agent clone');
  }
  // Reject known foreign mounts before acquiring the lock or running Git in
  // any registered checkout. Repeat under the lock in case the fleet rotated.
  if (adopt !== null) checkAdopt(repoRoot, adopt);
  checkFleet(repoRoot);
  const lock = await acquireLock('land', {
    cwd: repoRoot,
    command: 'task:start',
    log: (line) => process.stderr.write(line + '\n'),
  });
  if (!lock?.protected) {
    await lock?.release?.();
    throw new Error('land lock is unavailable; refusing to change the main mirror or provision a task');
  }

  let result;
  let reviewedGitDir = null;
  let reviewedCommonDir = null;
  let reviewedOwner = null;
  let primaryFailure = null;
  const progress = {
    stage: 'preflight',
    worktreePath: null,
    branch: null,
    baseSha: null,
    created: false,
    accepted: false,
    completed: [],
  };
  const currentReviewedReceipt = () =>
    expectTree === null
      ? null
      : {
          commonDir: reviewedCommonDir,
          gitDir: reviewedGitDir,
          commit: base,
          tree: expectTree,
          owner: reviewedOwner,
        };
  const makePartialReceipt = () => partialReceipt(repoRoot, progress, host, nativeChatId, currentReviewedReceipt());
  try {
    // Recovery may replace the registered main checkout while this task:start
    // invocation waits for the land lane. Resolve its path only after the lock
    // is ours, so provisioning cannot continue with a stale checkout path.
    if (!existsSync(repoRoot)) {
      throw new Error(
        'task:start was started from a checkout that no longer exists (the designated main may have rotated while it waited for the land lock). Re-run task:start from a live worktree.'
      );
    }
    if (expectTree !== null) assertReviewedGitEnvironment();
    if (adopt !== null) checkAdopt(repoRoot, adopt);
    checkFleet(repoRoot);
    const paths = resolveDesignation(repoRoot);
    reviewedCommonDir = paths.commonDir;
    const designation = designationOf(paths);
    if (
      expectTree !== null &&
      (reviewedGit(repoRoot, 'rev-parse', '--verify', base + '^{commit}') !== base ||
        reviewedGit(repoRoot, 'rev-parse', '--verify', base + '^{tree}') !== expectTree)
    ) {
      throw new Error('the requested commit does not match the reviewed tree');
    }
    // In a bare clone, every checkout is a linked worktree, so none has its
    // git-dir equal to the common dir. Anchor new task worktrees to the
    // registered main mirror instead of nesting them under the caller.
    const worktreeRoot = realpathSync(paths.mainPath);
    const { mainSha } = ensureMainReady(repoRoot, paths, {
      beforeFreeze: ({ freeze }) => {
        if (adopt !== null) return;
        const kiloRoot = join(worktreeRoot, '.kilo');
        if (!existsSync(kiloRoot) && freeze === 'frozen' && sameExistingPath(worktreeRoot, paths.mainPath)) {
          // The root directory itself is frozen; temporarily thaw it so the ignored .kilo parent can be created.
          thawCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
        }
        ensureTaskWorktreeContainer(worktreeRoot);
      },
    });
    // ensureMainReady and the container setup above run git; confirm the designation is still the one we resolved before creating anything.
    assertDesignationUnchanged(resolveDesignation, repoRoot, designation);
    const baseSha = expectTree === null ? resolveBaseSha(repoRoot, base, mainSha) : base;
    progress.baseSha = baseSha;
    const records = currentWorktrees(repoRoot);
    let worktreePath;
    let branch;
    let created = false;
    if (adopt !== null) {
      if (slug !== null) throw new Error('use either a slug or --adopt <path>, not both');
      if (!isAbsolute(adopt)) adopt = resolve(repoRoot, adopt);
      const requestedPath = isAbsolute(adopt) ? adopt : resolve(repoRoot, adopt);
      if (!existsSync(requestedPath)) throw new Error('--adopt path is not a live worktree in this Git repository');
      worktreePath = realpathSync(requestedPath);
      const record = records.find((entry) => sameExistingPath(entry.path, worktreePath));
      if (!record || record.prunable || record.bare)
        throw new Error('--adopt path is not a live worktree in this Git repository');
      if (!record.branch || record.branch === 'refs/heads/main')
        throw new Error('--adopt requires a non-main branch worktree');
      branch = record.branch.slice('refs/heads/'.length);
      Object.assign(progress, { stage: 'worktree', worktreePath, branch, accepted: true });
    } else {
      const date = now.toISOString().slice(0, 10).replace(/-/g, '');
      branch = 'task/' + slug + '-' + date;
      const parent = join(worktreeRoot, '.kilo', 'worktrees');
      worktreePath = join(parent, slug);
      Object.assign(progress, { stage: 'worktree', worktreePath, branch });
      if (existsSync(worktreePath)) {
        const metadata = lstatSync(worktreePath);
        if (!metadata.isDirectory() || metadata.isSymbolicLink())
          throw new Error('task worktree path exists and is not a real directory');
        const record = records.find((entry) => sameExistingPath(entry.path, worktreePath));
        const expectedPrefix = 'refs/heads/task/' + slug + '-';
        if (
          !record ||
          record.prunable ||
          !record.branch?.startsWith(expectedPrefix) ||
          !/^[0-9]{8}$/.test(record.branch.slice(expectedPrefix.length))
        ) {
          throw new Error('task path already exists but is not a registered task worktree for this slug');
        }
        branch = record.branch.slice('refs/heads/'.length);
        progress.branch = branch;
        progress.accepted = true;
      } else {
        const createdWorktree = run('git', ['worktree', 'add', '-b', branch, worktreePath, baseSha], {
          cwd: repoRoot,
          env: expectTree === null ? process.env : publicationGraphEnv(),
        });
        if (createdWorktree.status !== 0)
          throw commandFailure('git worktree add', createdWorktree, 'git worktree add failed');
        created = true;
        progress.created = true;
        progress.accepted = true;
      }
    }

    const canonicalWorktree = realpathSync(worktreePath);
    const worktreeBranch = currentBranch(canonicalWorktree);
    if (worktreeBranch !== branch) throw new Error('worktree branch changed during provisioning');
    if (expectTree !== null) {
      reviewedGitDir = assertReviewedCheckout(
        repoRoot,
        reviewedCommonDir,
        canonicalWorktree,
        branch,
        baseSha,
        expectTree,
        null
      );
    }
    progress.completed.push('worktree');
    progress.stage = 'owner';
    const worktreeGitDir = reviewedGitDir ?? currentGitDir(canonicalWorktree);
    if (!created) {
      const existingOwner = readOwnerRecord(worktreeGitDir, { worktreePath: canonicalWorktree, branch });
      if (!existingOwner && adopt === null) {
        throw new Error('existing task worktree has no verified owner record; preserve it for explicit recovery');
      }
      if (existingOwner && (!nativeChatId || !existingOwner.nativeChatId)) {
        throw new Error('existing task worktree has no verifiable chat identity; preserve it for its actual owner');
      }
    }
    const owner = ensureOwnerRecord({
      worktreePath: canonicalWorktree,
      gitDir: worktreeGitDir,
      branch: worktreeBranch,
      host,
      nativeChatId,
      now,
    });
    if (owner.host !== host || owner.nativeChatId !== nativeChatId)
      throw new Error('owner record does not match the requested chat');
    if (expectTree !== null) reviewedOwner = owner;
    progress.completed.push('owner');
    progress.stage = 'hooks';
    const hookOutput = await install(canonicalWorktree);
    progress.completed.push('hooks');
    result = {
      ok: true,
      worktreePath: canonicalWorktree,
      branch: worktreeBranch,
      baseSha: created ? baseSha : git(canonicalWorktree, 'rev-parse', 'HEAD'),
      ownerId: owner.id,
      host: owner.host,
      created,
      adopted: adopt !== null,
      dependencies: deps,
      hookOutput,
    };
    progress.stage = 'lock-release';
  } catch (error) {
    primaryFailure = new TaskProvisionError(error, progress.stage, makePartialReceipt());
    throw primaryFailure;
  } finally {
    try {
      const releaseConfirmed = await lock.release();
      if (releaseConfirmed === false || !(await verifyRelease(repoRoot)))
        throw new Error('land lock release could not be confirmed');
    } catch (error) {
      const failure = primaryFailure ?? new TaskProvisionError(error, 'lock-release', makePartialReceipt());
      if (failure.receipt) failure.receipt.nextAction = 'preserve-until-land-lock-is-verified';
      if (primaryFailure) {
        failure.releaseError = sanitizeFailureText(describeFailure(error), {
          worktreePath: failure.receipt?.worktreePath,
        });
      } else {
        throw failure;
      }
    }
  }
  progress.completed.push('lock-released');
  progress.stage = 'dependencies';
  // npm ci can take a long time; keep it outside the landing lane.
  // These are point-in-time checks around provisioning; they detect persistent drift but cannot prove
  // that another process did not temporarily change and restore a tracked input while npm ci was reading it.
  try {
    if (expectTree !== null) {
      assertReviewedCheckout(
        repoRoot,
        reviewedCommonDir,
        result.worktreePath,
        result.branch,
        base,
        expectTree,
        reviewedGitDir
      );
      assertReviewedOwner(reviewedGitDir, result.worktreePath, result.branch, reviewedOwner);
    }
    await installDeps(result.worktreePath, deps);
    if (expectTree !== null) {
      assertReviewedCheckout(
        repoRoot,
        reviewedCommonDir,
        result.worktreePath,
        result.branch,
        base,
        expectTree,
        reviewedGitDir
      );
      assertReviewedOwner(reviewedGitDir, result.worktreePath, result.branch, reviewedOwner);
    }
  } catch (error) {
    throw new TaskProvisionError(error, progress.stage, makePartialReceipt());
  }
  return result;
}

export function parseArgs(argv) {
  const options = { slug: null, base: 'main', host: 'codex', adopt: null, deps: 'none', json: false, chat: null };
  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const take = (name) => {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(name + ' needs a value');
      return value;
    };
    if (arg === '--help' || arg === '-h') return { ...options, help: true };
    if (arg === '--json') options.json = true;
    else if (arg === '--base') options.base = take(arg);
    else if (arg === '--expect-tree') options.expectTree = take(arg);
    else if (arg === '--host') options.host = take(arg);
    else if (arg === '--adopt') options.adopt = take(arg);
    else if (arg === '--deps') options.deps = take(arg);
    else if (arg === '--chat') options.chat = take(arg);
    else if (arg.startsWith('--')) throw new Error('unknown option: ' + arg);
    else if (options.slug === null) options.slug = arg;
    else throw new Error('unexpected argument: ' + arg);
  }
  if (options.adopt && options.slug) throw new Error('use either a slug or --adopt <path>, not both');
  if (!options.adopt && !options.slug) throw new Error('provide a slug or --adopt <path>');
  if (options.chat !== null) options.nativeChatId = options.chat;
  return options;
}

const USAGE = [
  'Usage: npm run task:start -- <slug> [--base main] [--expect-tree <sha>] [--host kilo|codex|copilot] [--deps ci|none] [--chat <native-id>] [--json]',
  '       npm run task:start -- --adopt <registered-worktree-path> [--host kilo|codex|copilot] [--deps ci|none] [--chat <native-id>] [--json]',
  '',
  '--expect-tree requires an exact --base commit and a clean checkout at that commit and tree. It is for named tasks, including reuse of a matching task.',
  'Creates or adopts a task worktree from the verified designated main SHA, installs shared Git hooks, and writes its owner record. Dependencies are not installed unless --deps ci is selected. PH_NATIVE_CHAT_ID or --chat may supply a validated host-native ID; IDs are never guessed.',
  '',
].join('\n');

export async function main(argv = process.argv.slice(2), { provision = provisionTask } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write('task:start: ' + describeFailure(error) + '\n' + USAGE);
    return 2;
  }
  try {
    const result = await provision({
      ...options,
      nativeChatId: options.nativeChatId ?? process.env.PH_NATIVE_CHAT_ID ?? null,
    });
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else {
      process.stdout.write('PH_WORKTREE=' + result.worktreePath + '\n');
      process.stdout.write('Branch=' + result.branch + '\nBase=' + result.baseSha + '\nOwner=' + result.ownerId + '\n');
      if (result.created) process.stdout.write('Created task worktree.\n');
      else if (result.adopted) process.stdout.write('Adopted registered worktree.\n');
      else process.stdout.write('Reused existing task worktree.\n');
      if (result.hookOutput) process.stdout.write(result.hookOutput + '\n');
    }
    return 0;
  } catch (error) {
    let stderrLine;
    try {
      const message = describeFailure(error);
      const partial = error instanceof TaskProvisionError ? error : null;
      const worktreePath = partial?.receipt?.worktreePath ?? null;
      const lines = [];
      let stdoutText = null;
      if (options.json) {
        const failureInfoOut = partial?.failure?.command ? { failure: partial.failure } : {};
        const report = {
          ok: false,
          error: sanitizeFailureText(message, { worktreePath }),
          stage: partial ? partial.stage : null,
          receipt: partial ? partial.receipt : null,
          ...(partial?.releaseError ? { releaseError: partial.releaseError } : {}),
          ...failureInfoOut,
        };
        stdoutText = serializeFailureReport(report);
      } else {
        if (partial?.receipt) {
          lines.push(
            'task:start: preserved worktree ' + partial.receipt.worktreePath + ' (' + partial.receipt.nextAction + ')\n'
          );
        }
        if (partial?.releaseError) lines.push('task:start: land lock release: ' + partial.releaseError + '\n');
      }
      // Text mode keeps the raw message (paths, multi-line git output) for the operator; only --json is sanitised.
      lines.push('task:start: ' + (options.json ? sanitizeFailureText(message, { worktreePath }) : message) + '\n');
      // Everything is built before anything is written, so a failure above cannot leave a half-written report.
      if (stdoutText !== null) process.stdout.write(stdoutText);
      stderrLine = lines.join('');
    } catch {
      // Describing the failure must not replace it: report a minimal, fixed-shape failure instead.
      if (options.json) {
        try {
          process.stdout.write('{"ok":false,"truncated":true}\n');
        } catch {
          // Nothing more can be reported on stdout.
        }
      }
      stderrLine = 'task:start: failed (details unavailable)\n';
    }
    try {
      process.stderr.write(stderrLine);
    } catch {
      // The exit code still reports the failure.
    }
    return 1;
  }
}
if (isEntryPoint(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
