/**
 * Review dossier S0: exact, offline, read-only Git facts about one base/candidate pair.
 * -----------------------------------------------------------------------------------
 * PEWORK-230 (King document 20 stage R3, document 19 R2 section C and oracles D01-D04, D09).
 *
 * WHAT THIS IS
 * ------------
 * Given a repository, a full base commit id and a full candidate commit id, this reads the
 * committed objects and writes down what is true of them: which commits, which trees, which
 * merge base(s), how far each side has moved, and two complete file inventories. The feature
 * delta is merge-base to candidate, the tip delta is base tree to candidate tree. They are
 * different questions and both are kept, because a base that moved on (or reverted something)
 * makes the tip delta list files the candidate never touched.
 *
 * WHAT IT DELIBERATELY DOES NOT SAY
 * ---------------------------------
 * Nothing here says a change landed, survives, is wired, is complete, passes a test or is safe
 * to merge. Ancestry, patch identity and a test filename are not evidence of any of those, and
 * the output carries an `inference` string that says so, so a reader cannot take silence for a
 * green light. `status` is `complete` or `hold`: complete means every inventory is exact and no
 * unsupported condition was met, not that the change is good.
 *
 * THE SAFETY RULES, AND WHERE EACH IS ENFORCED
 * --------------------------------------------
 * - Only committed objects. No working tree, no index, no status, no fetch: `runGit` refuses
 *   every git subcommand that is not in READ_ONLY_GIT_COMMANDS, and none of those touches a
 *   working tree. Every call carries `--no-optional-locks`, `GIT_OPTIONAL_LOCKS=0` and a
 *   `-c core.fsmonitor=false`.
 * - No replacement refs or grafts: `--no-replace-objects` and `GIT_NO_REPLACE_OBJECTS=1` make
 *   Git read the real objects; the presence of replace refs or a grafts file is reported as a
 *   risk instead of silently changing the answer.
 * - No network and no lazy fetch: a partial clone is a hold (a missing blob could be fetched by
 *   a command that reads it), and `GIT_NO_LAZY_FETCH=1`, `GIT_TERMINAL_PROMPT=0` are set.
 * - No external programs from configuration: the diff commands are plumbing with
 *   `--no-ext-diff --no-textconv`, global and system configuration are not read, and the
 *   environment is rebuilt from a short allow-list rather than inherited.
 * - Argument vectors only (`shell: false`), never a shell string. The object ids are validated
 *   as full lowercase hex before any process is started, so nothing from the caller can be read
 *   by Git as an option, a revision expression or a path.
 * - Paths are bytes. Output is NUL-delimited and parsed by position, never by searching for
 *   something that looks like a record separator, so a path that contains a newline, a tab or the
 *   text of a raw diff line is one path. A path that is not valid UTF-8 is kept as base64 with
 *   `enc: 'b64'`, never as a lossy string.
 * - Every command has a time limit and an output cap. Hitting either is a hold, never a short
 *   list that looks complete.
 * - Unsupported cases are unknown or hold, never a guess: a shallow repository, a partial clone,
 *   a missing object, an incomplete graph, an object that is not a commit, an object-format
 *   mismatch. Several merge bases mean the feature delta is ambiguous; the first is not picked.
 *
 * THE OUTPUT
 * ----------
 * `manifest` holds everything, exactly. `summary` is at most SUMMARY_BYTE_CAP bytes of JSON: the
 * mandatory facts and every risk with sample paths are always present; as many inventory entries
 * as fit follow, and the rest are counted in `omitted` with a pointer to the manifest. If the
 * mandatory part alone does not fit, the summary is a HOLD that names every risk code and the
 * pointer, never a shortened green summary.
 *
 * `digest` is a SHA-256 over the canonical JSON of `semantic`, which is a function of the
 * committed objects, the (optional) scope manifest and this module's classifier version, and of
 * nothing else: the clock is `generatedAt`, outside it.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DOSSIER_SCHEMA = 'review-dossier-v1';
export const SUMMARY_SCHEMA = 'review-dossier-summary-v1';
/** Bumped when a path category or a risk rule changes, so an old cached manifest cannot be mistaken for a new one. */
export const CLASSIFIER_VERSION = 1;
export const SUMMARY_BYTE_CAP = 8192;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** Sample paths kept with each risk. They are exact, never truncated: see `buildSummary`. */
export const SAMPLE_LIMIT = 3;
export const SCOPE_MAX_ENTRIES = 1000;

export const INFERENCE_NOTICE =
  'none: no claim that a change landed, survives, is wired, is complete, passes a test or is safe to merge; ancestry, patch identity and file names are not evidence of any of these';

/** The only git subcommands this module may start. Every one reads objects, refs or configuration and writes nothing. */
export const READ_ONLY_GIT_COMMANDS = Object.freeze([
  'cat-file',
  'config',
  'diff-tree',
  'for-each-ref',
  'ls-tree',
  'merge-base',
  'rev-list',
  'rev-parse',
]);

/** A mistake by the caller, as opposed to a property of the repository: thrown, never turned into a hold. */
export class DossierInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DossierInputError';
  }
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function requireObjectId(value, label) {
  if (typeof value !== 'string' || !OBJECT_ID.test(value)) {
    throw new DossierInputError(
      `${label} must be a full lowercase object id (40 or 64 hex digits), not a name, an abbreviation or an expression`
    );
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Running git
// ---------------------------------------------------------------------------------------------

/**
 * The file Git reads as its global configuration instead of the user's. `os.devNull` is `\\.\nul` on
 * Windows, which Git for Windows cannot open as a configuration file; `NUL` is what it accepts there.
 */
export const EMPTY_CONFIG_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

const PASSED_ENVIRONMENT = ['PATH', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP'];

/** A short allow-list: nothing about the caller's configuration, proxies, editors or credentials reaches Git. */
function gitEnvironment() {
  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: EMPTY_CONFIG_PATH,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
    LANG: 'C',
  };
  // Only these are passed on, under the spelling the system uses (Windows spells them PATH or Path, SystemRoot...).
  for (const [name, value] of Object.entries(process.env)) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    if (value !== undefined && PASSED_ENVIRONMENT.includes(key)) env[name] = value;
  }
  return env;
}

/**
 * Runs one read-only git command and says how it ended.
 *
 * `kind` is `null` for a normal exit (look at `status`), or one of `timeout`, `output-cap`,
 * `spawn`. A command that did not finish normally has no usable output, and the caller turns the
 * kind into a hold rather than reading a partial result.
 */
export function runGit(repo, args, options = {}) {
  const command = args[0];
  // `config` can write; this module only ever asks it to list matching keys.
  if (command === 'config' && !(args.length === 4 && args[1] === '--null' && args[2] === '--get-regexp')) {
    throw new Error('review-dossier refuses to run git config except as: config --null --get-regexp <pattern>');
  }
  if (!READ_ONLY_GIT_COMMANDS.includes(command)) {
    throw new Error(
      `review-dossier refuses to run git ${String(command)}: not one of ${READ_ONLY_GIT_COMMANDS.join(', ')}`
    );
  }
  const argv = [
    '--no-optional-locks',
    '--no-replace-objects',
    '--no-pager',
    '-c',
    'core.fsmonitor=false',
    '-C',
    repo,
    ...args,
  ];
  options.onCommand?.(argv.slice());
  const result = spawnSync(options.gitPath ?? 'git', argv, {
    shell: false,
    env: gitEnvironment(),
    encoding: 'buffer',
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    killSignal: 'SIGKILL',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = (result.stderr ?? Buffer.alloc(0)).toString('utf8').slice(0, 1000);
  if (result.error) {
    const code = result.error.code;
    const kind = code === 'ETIMEDOUT' ? 'timeout' : code === 'ENOBUFS' ? 'output-cap' : 'spawn';
    return {
      ok: false,
      kind,
      status: null,
      stdout: Buffer.alloc(0),
      stderr: kind === 'spawn' ? String(result.error.message) : stderr,
    };
  }
  if (result.signal) return { ok: false, kind: 'timeout', status: null, stdout: Buffer.alloc(0), stderr };
  return {
    ok: result.status === 0,
    kind: null,
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr,
  };
}

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A path as bytes becomes `{ path, enc }`: the text when it is exactly valid UTF-8, else the base64 of the bytes. */
export function describePath(bytes) {
  try {
    const text = UTF8.decode(bytes);
    if (Buffer.from(text, 'utf8').equals(bytes)) return { path: text, enc: 'utf8' };
  } catch {
    // Not valid UTF-8: falls through to the byte-exact form.
  }
  return { path: Buffer.from(bytes).toString('base64'), enc: 'b64' };
}

/** The bytes a `{ path, enc }` pair stands for. */
export function pathBytes(path, enc) {
  return enc === 'b64' ? Buffer.from(path, 'base64') : Buffer.from(path, 'utf8');
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

const CATEGORY_RULES = [
  ['dependency', /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/],
  ['workflow', /^\.github\//],
  ['hook', /^\.husky\//],
  [
    'config',
    /(^|\/)(tsconfig[^/]*\.json|(vite|vitest|playwright)[^/]*\.config\.[cm]?[jt]s|eslint\.config\.[cm]?[jt]s|\.eslintrc[^/]*|\.prettierrc[^/]*|\.gitattributes|\.gitignore|\.npmrc|\.nvmrc)$/,
  ],
  ['test', /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$|^e2e\//],
  ['docs', /^docs\/|\.md$/],
  ['source', /^src\//],
  ['script', /^scripts\//],
];

/**
 * A hint for a reader, from the path alone. It is never policy: the doc says not to trust a
 * filename category for approval, and nothing in the output treats it as more than a count.
 */
export function classifyPath(text) {
  if (text === null) return 'undecodable';
  for (const [category, pattern] of CATEGORY_RULES) if (pattern.test(text)) return category;
  return 'other';
}

const GATE_CATEGORIES = new Set(['workflow', 'hook', 'config']);

// ---------------------------------------------------------------------------------------------
// Parsing git's NUL-delimited output, by position
// ---------------------------------------------------------------------------------------------

class ParseError extends Error {}

function splitNul(buffer) {
  // git ends every record with a NUL, so a stream that stops mid-record (a cut pipe, a killed child)
  // ends on something else. Reading that last token as a record would let two streams cut at the same
  // place agree on a path and pass for a complete inventory.
  if (buffer.length > 0 && buffer[buffer.length - 1] !== 0) {
    throw new ParseError('git output is not NUL-terminated, so it was cut short');
  }
  const tokens = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      tokens.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  return tokens;
}

/**
 * `diff-tree --raw -z`: `:oldmode newmode oldoid newoid STATUS NUL path NUL` and, for a rename or
 * a copy, `... NUL oldpath NUL newpath NUL`. The meta token fixes how many path tokens follow, so
 * a path that starts with a colon is still a path.
 */
export function parseRaw(buffer) {
  const tokens = splitNul(buffer);
  const entries = [];
  for (let index = 0; index < tokens.length;) {
    const meta = tokens[index].toString('latin1');
    // An object id is exactly 40 (SHA-1) or 64 (SHA-256) hex digits, and both ids of a record have the same
    // length. All-zero ids are legitimate: they stand for an absent side of an add or a delete.
    const match =
      /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([ACDMRTUX])(\d*)$/.exec(meta);
    if (!match || match[3].length !== match[4].length) throw new ParseError(`unexpected raw record at token ${index}`);
    const status = match[5];
    if (match[6] !== '' && status !== 'R' && status !== 'C')
      throw new ParseError('a similarity score on a status that has none');
    const paired = status === 'R' || status === 'C';
    // A rename or a copy always prints its similarity score, 0 to 100.
    if (paired && (!/^\d{3}$/.test(match[6]) || Number(match[6]) > 100))
      throw new ParseError('a rename or copy without a valid score');
    const needed = paired ? 2 : 1;
    const first = tokens[index + 1];
    const second = paired ? tokens[index + 2] : null;
    if (first === undefined || (paired && second === undefined)) throw new ParseError('raw record is missing its path');
    if (first.length === 0 || (paired && second.length === 0)) throw new ParseError('raw record has an empty path');
    entries.push({
      status,
      score: match[6] === '' ? null : Number(match[6]),
      oldMode: match[1],
      newMode: match[2],
      oldOid: match[3],
      newOid: match[4],
      oldPathBytes: paired ? first : null,
      pathBytes: paired ? second : first,
    });
    index += 1 + needed;
  }
  return entries;
}

/**
 * `diff-tree --numstat -z`: `added TAB deleted TAB path NUL`, or for a rename `added TAB deleted
 * TAB NUL oldpath NUL newpath NUL`. Only the first two tabs are separators; the rest is the path.
 */
export function parseNumstat(buffer) {
  const tokens = splitNul(buffer);
  const rows = [];
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    const firstTab = token.indexOf(0x09);
    const secondTab = firstTab < 0 ? -1 : token.indexOf(0x09, firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new ParseError(`unexpected numstat record at token ${index}`);
    const added = token.subarray(0, firstTab).toString('latin1');
    const deleted = token.subarray(firstTab + 1, secondTab).toString('latin1');
    // Both counts are numbers, or both are `-` (a binary file); git never prints one of each.
    if (!/^(0|[1-9]\d*|-)$/.test(added) || !/^(0|[1-9]\d*|-)$/.test(deleted) || (added === '-') !== (deleted === '-')) {
      throw new ParseError('numstat counts are not numbers');
    }
    const rest = token.subarray(secondTab + 1);
    const binary = added === '-' && deleted === '-';
    // A count past 2^53 would be rounded by Number(), and two different counts would then compare equal.
    if (!binary && (!Number.isSafeInteger(Number(added)) || !Number.isSafeInteger(Number(deleted)))) {
      throw new ParseError('a numstat count is not a safe integer');
    }
    if (rest.length === 0) {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (oldPath === undefined || newPath === undefined) throw new ParseError('numstat rename is missing a path');
      if (oldPath.length === 0 || newPath.length === 0) throw new ParseError('numstat rename has an empty path');
      rows.push({
        binary,
        added: binary ? null : Number(added),
        deleted: binary ? null : Number(deleted),
        oldPathBytes: oldPath,
        pathBytes: newPath,
      });
      index += 3;
    } else {
      rows.push({
        binary,
        added: binary ? null : Number(added),
        deleted: binary ? null : Number(deleted),
        oldPathBytes: null,
        pathBytes: rest,
      });
      index += 1;
    }
  }
  return rows;
}

/** Raw and numstat records describe the same entries in the same order; anything else is a hold. */
export function joinInventory(rawBuffer, numstatBuffer) {
  const raw = parseRaw(rawBuffer);
  const numstat = parseNumstat(numstatBuffer);
  if (raw.length !== numstat.length) throw new ParseError('raw and numstat disagree on the number of entries');
  return raw.map((record, index) => {
    const counts = numstat[index];
    const sameOldPath =
      record.oldPathBytes === null || counts.oldPathBytes === null
        ? record.oldPathBytes === counts.oldPathBytes
        : counts.oldPathBytes.equals(record.oldPathBytes);
    if (!counts.pathBytes.equals(record.pathBytes) || !sameOldPath) {
      throw new ParseError('raw and numstat disagree on a path');
    }
    const current = describePath(record.pathBytes);
    const entry = {
      status: record.status,
      score: record.score,
      oldMode: record.oldMode,
      newMode: record.newMode,
      oldOid: record.oldOid,
      newOid: record.newOid,
      path: current.path,
      enc: current.enc,
      oldPath: null,
      oldEnc: null,
      binary: counts.binary,
      added: counts.added,
      deleted: counts.deleted,
    };
    if (record.oldPathBytes) {
      const previous = describePath(record.oldPathBytes);
      entry.oldPath = previous.path;
      entry.oldEnc = previous.enc;
    }
    return entry;
  });
}

// ---------------------------------------------------------------------------------------------
// Facts about entries
// ---------------------------------------------------------------------------------------------

const textOf = (path, enc) => (enc === 'utf8' ? path : null);
const entryKey = (path, enc) => `${enc}:${path}`;

function entryCategory(entry) {
  return classifyPath(textOf(entry.path, entry.enc));
}

function isModeChange(entry) {
  return entry.status === 'M' && entry.oldMode !== entry.newMode;
}

function touchedKeys(entry) {
  const keys = [entryKey(entry.path, entry.enc)];
  if (entry.oldPath !== null) keys.push(entryKey(entry.oldPath, entry.oldEnc));
  return keys;
}

const ENTRY_RISKS = [
  ['binary-files', (entry) => entry.binary],
  ['mode-changes', isModeChange],
  ['type-changes', (entry) => entry.status === 'T'],
  ['symlinks', (entry) => entry.oldMode === '120000' || entry.newMode === '120000'],
  ['submodules', (entry) => entry.oldMode === '160000' || entry.newMode === '160000'],
  ['renames-or-copies', (entry) => entry.status === 'R' || entry.status === 'C'],
  ['deleted-files', (entry) => entry.status === 'D'],
  ['non-utf8-paths', (entry) => entry.enc === 'b64' || entry.oldEnc === 'b64'],
  [
    'control-character-paths',
    (entry) =>
      (entry.enc === 'utf8' && CONTROL_CHARACTER.test(entry.path)) ||
      (entry.oldEnc === 'utf8' && CONTROL_CHARACTER.test(entry.oldPath)),
  ],
  ['touches-gate-or-config', (entry) => GATE_CATEGORIES.has(entryCategory(entry))],
  ['touches-dependencies', (entry) => entryCategory(entry) === 'dependency'],
  ['deleted-tests', (entry) => entry.status === 'D' && entryCategory(entry) === 'test'],
];

function sampleOf(entries) {
  return entries.slice(0, SAMPLE_LIMIT).map((entry) => ({ path: entry.path, enc: entry.enc }));
}

function entryRisks(deltaName, entries, notes) {
  const risks = [];
  for (const [code, test] of ENTRY_RISKS) {
    const matching = entries.filter(test);
    if (matching.length > 0)
      risks.push({ code, delta: deltaName, severity: 'risk', count: matching.length, sample: sampleOf(matching) });
  }
  if (notes.renameDetectionSkipped) {
    risks.push({ code: 'rename-detection-skipped', delta: deltaName, severity: 'risk', count: 1, sample: [] });
  }
  return risks;
}

function countsOf(entries) {
  const byStatus = {};
  const byCategory = {};
  for (const entry of entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
    const category = entryCategory(entry);
    byCategory[category] = (byCategory[category] ?? 0) + 1;
  }
  return {
    entries: entries.length,
    byStatus,
    byCategory,
    added: entries.reduce((sum, entry) => sum + (entry.added ?? 0), 0),
    deleted: entries.reduce((sum, entry) => sum + (entry.deleted ?? 0), 0),
    binary: entries.filter((entry) => entry.binary).length,
  };
}

// ---------------------------------------------------------------------------------------------
// Scope manifest
// ---------------------------------------------------------------------------------------------

/**
 * An immutable list of paths the work was approved to touch: an exact path, or a directory prefix
 * written with a trailing slash. Returns the normalized scope and its digest.
 */
export function normalizeScope(scope) {
  if (scope === null || scope === undefined) return null;
  const paths = scope?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > SCOPE_MAX_ENTRIES) {
    throw new DossierInputError(`scope.paths must be a list of 1 to ${SCOPE_MAX_ENTRIES} paths`);
  }
  const clean = new Set();
  for (const path of paths) {
    if (
      typeof path !== 'string' ||
      path === '' ||
      path.includes('\0') ||
      path.startsWith('/') ||
      path.split('/').includes('..')
    ) {
      throw new DossierInputError('every scope path must be a non-empty relative path without NUL or ".." segments');
    }
    clean.add(path);
  }
  const sorted = [...clean].sort();
  return { paths: sorted, digest: sha256(canonicalJson({ paths: sorted })) };
}

function inScope(scopePaths, text) {
  if (text === null) return false;
  return scopePaths.some((entry) => (entry.endsWith('/') ? text.startsWith(entry) : text === entry));
}

function evaluateScope(scope, basisName, entries) {
  const outside = [];
  const touchedTexts = new Set();
  for (const entry of entries) {
    for (const [path, enc] of [
      [entry.path, entry.enc],
      ...(entry.oldPath === null ? [] : [[entry.oldPath, entry.oldEnc]]),
    ]) {
      const text = textOf(path, enc);
      if (text !== null) touchedTexts.add(text);
      if (!inScope(scope.paths, text)) outside.push({ path, enc });
    }
  }
  const untouched = scope.paths.filter((entry) =>
    entry.endsWith('/') ? ![...touchedTexts].some((text) => text.startsWith(entry)) : !touchedTexts.has(entry)
  );
  return { basis: basisName, digest: scope.digest, entries: scope.paths.length, outside, untouched };
}

// ---------------------------------------------------------------------------------------------
// Canonical JSON and digests
// ---------------------------------------------------------------------------------------------

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new TypeError('canonicalJson cannot encode a non-finite number');
    // JSON has no such values: left alone they would turn into a hole in an array or vanish from the digest.
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol')
      throw new TypeError(`canonicalJson cannot encode ${typeof value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function semanticDigest(semantic) {
  return sha256(canonicalJson(semantic));
}

// ---------------------------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------------------------

const decodeText = (buffer) => buffer.toString('utf8').trim();

/**
 * The absolute location, as bytes, of a path that `git rev-parse --git-path` printed: relative to
 * the repository directory unless it is already absolute, with only the final newline removed (a
 * path may start or end with a space) and no decoding (a path need not be UTF-8).
 */
export function gitPathBytes(repo, output) {
  const relative = output.subarray(0, output.length - (output.at(-1) === 0x0a ? 1 : 0));
  const absolute = relative[0] === 0x2f || /^[A-Za-z]:[\\/]/.test(relative.subarray(0, 3).toString('latin1'));
  return absolute ? relative : Buffer.concat([Buffer.from(`${repo}/`, 'utf8'), relative]);
}

/** What git says when an object the command needs is not in the store. Only used to pick a hold code. */
const MISSING_OBJECT_MESSAGE =
  /unable to read|bad object|could not read|missing (blob|tree|commit)|not a valid object/i;

/**
 * Reads the facts for one pair. Throws `DossierInputError` for a malformed call; every property of
 * the repository that stops a complete answer is a hold in the result instead.
 */
export function collectDossier(options) {
  const { base, candidate } = options;
  requireObjectId(base, 'base');
  requireObjectId(candidate, 'candidate');
  if (base.length !== candidate.length)
    throw new DossierInputError('base and candidate must be the same object format');
  if (typeof options.repo !== 'string' || options.repo === '' || options.repo.includes('\0')) {
    throw new DossierInputError('repo must be a path to a repository');
  }
  const repo = resolve(options.repo);
  if (!existsSync(repo) || !statSync(repo).isDirectory())
    throw new DossierInputError('repo must be an existing directory');
  const scope = normalizeScope(options.scope);
  const now = options.now ?? (() => new Date().toISOString());
  const runOptions = {
    gitPath: options.gitPath,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    onCommand: options.onCommand,
  };

  const holds = [];
  const hold = (code, detail = null) => {
    if (!holds.some((existing) => existing.code === code && existing.detail === detail)) holds.push({ code, detail });
  };
  const risks = [];

  /** One git call; a timeout, a cap or a missing binary is recorded as a hold and returned as a failure. */
  const diagnostics = [];
  const call = (args) => {
    const result = runGit(repo, args, runOptions);
    // Exit status 1 is the answer "no such key" from config and "no common ancestor" from merge-base.
    const answeredNo =
      result.kind === null && result.status === 1 && (args[0] === 'config' || args[0] === 'merge-base');
    if (!result.ok && !answeredNo)
      diagnostics.push({
        command: args[0],
        status: result.status,
        kind: result.kind,
        stderr: result.stderr.slice(0, 300),
      });
    if (result.kind === 'timeout') hold('git-timeout', args[0]);
    else if (result.kind === 'output-cap') hold('output-cap', args[0]);
    else if (result.kind === 'spawn') hold('git-unavailable');
    return result;
  };

  const facts = {
    objectFormat: null,
    shallow: null,
    partialClone: null,
    replaceRefs: null,
    graftsFile: null,
    baseTree: null,
    candidateTree: null,
    mergeBases: null,
    divergence: null,
  };
  let featureDelta = { status: 'unknown', reason: 'not collected' };
  let tipDelta = { status: 'unknown', reason: 'not collected' };

  const finish = () => assemble();

  // 1. Is this a repository, and which object format?
  const format = call(['rev-parse', '--show-object-format']);
  if (format.ok) {
    facts.objectFormat = decodeText(format.stdout);
  } else if (format.kind === null) {
    const gitDir = call(['rev-parse', '--git-dir']);
    if (!gitDir.ok) {
      if (gitDir.kind === null) hold('not-a-repository');
      return finish();
    }
    facts.objectFormat = base.length === 64 ? 'sha256' : 'sha1';
  } else {
    return finish();
  }
  if ((facts.objectFormat === 'sha256' ? 64 : 40) !== base.length) {
    hold('object-format-mismatch', facts.objectFormat);
    return finish();
  }

  // 2. Conditions that make a graph answer unreliable.
  const shallow = call(['rev-parse', '--is-shallow-repository']);
  facts.shallow = shallow.ok ? decodeText(shallow.stdout) === 'true' : null;
  if (facts.shallow !== false) hold(facts.shallow === true ? 'shallow-repository' : 'shallow-unknown');
  const promisor = call(['config', '--null', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$']);
  // Status 1 is how `git config` says "no such key"; any other failure leaves the fact unknown, not false.
  facts.partialClone = promisor.status === 0 ? promisor.stdout.length > 0 : promisor.status === 1 ? false : null;
  if (facts.partialClone) hold('partial-clone');
  else if (facts.partialClone === null) hold('partial-clone-unknown');
  const replace = call(['for-each-ref', '--format=%(refname)', 'refs/replace/']);
  facts.replaceRefs = replace.ok
    ? decodeText(replace.stdout)
        .split('\n')
        .filter((line) => line !== '').length
    : null;
  if (facts.replaceRefs === null && replace.kind === null) hold('replace-refs-unknown');
  if (facts.replaceRefs !== null && facts.replaceRefs > 0)
    risks.push({ code: 'replace-refs', delta: 'repository', severity: 'risk', count: facts.replaceRefs, sample: [] });
  const graftsPath = call(['rev-parse', '--git-path', 'info/grafts']);
  if (graftsPath.ok) {
    facts.graftsFile = existsSync(gitPathBytes(repo, graftsPath.stdout));
    if (facts.graftsFile) {
      risks.push({ code: 'grafts-file', delta: 'repository', severity: 'risk', count: 1, sample: [] });
    }
  } else if (graftsPath.kind === null) {
    hold('grafts-unknown');
  }

  // 3. The two commits and their trees.
  let missing = false;
  for (const [role, oid] of [
    ['base', base],
    ['candidate', candidate],
  ]) {
    const type = call(['cat-file', '-t', oid]);
    if (!type.ok) {
      if (type.kind === null) hold('object-missing', role);
      missing = true;
    } else if (decodeText(type.stdout) !== 'commit') {
      hold('not-a-commit', role);
      missing = true;
    }
  }
  if (missing) return finish();
  for (const [role, oid] of [
    ['base', base],
    ['candidate', candidate],
  ]) {
    const tree = call(['rev-parse', `${oid}^{tree}`]);
    if (!tree.ok) {
      if (tree.kind === null) hold('object-missing', `${role} tree`);
      missing = true;
    } else {
      facts[role === 'base' ? 'baseTree' : 'candidateTree'] = decodeText(tree.stdout);
    }
  }
  if (missing) return finish();

  // 4. The graph: merge bases and how far apart the two sides are.
  const graphReliable = facts.shallow === false;
  if (graphReliable) {
    const bases = call(['merge-base', '--all', base, candidate]);
    if (bases.ok) {
      facts.mergeBases = decodeText(bases.stdout)
        .split('\n')
        .filter((line) => line !== '')
        .sort();
    } else if (bases.kind === null && bases.status === 1 && bases.stdout.length === 0) {
      facts.mergeBases = [];
    } else if (bases.kind === null) {
      hold(MISSING_OBJECT_MESSAGE.test(bases.stderr) ? 'object-missing' : 'graph-incomplete', 'merge-base');
    }
    const counts = call(['rev-list', '--count', '--left-right', `${base}...${candidate}`]);
    if (counts.ok) {
      const [left, right] = decodeText(counts.stdout).split('\t').map(Number);
      facts.divergence = {
        baseOnly: left,
        candidateOnly: right,
        relation:
          left === 0 && right === 0
            ? 'same-commit'
            : right === 0
              ? 'candidate-is-ancestor-of-base'
              : left === 0
                ? 'base-is-ancestor-of-candidate'
                : 'diverged',
      };
    } else if (counts.kind === null) {
      hold(MISSING_OBJECT_MESSAGE.test(counts.stderr) ? 'object-missing' : 'graph-incomplete', 'rev-list');
    }
  }
  if (facts.mergeBases !== null && facts.mergeBases.length === 0) {
    risks.push({ code: 'no-merge-base', delta: 'graph', severity: 'risk', count: 1, sample: [] });
  }
  if (facts.mergeBases !== null && facts.mergeBases.length > 1) {
    risks.push({
      code: 'multiple-merge-bases',
      delta: 'graph',
      severity: 'risk',
      count: facts.mergeBases.length,
      sample: [],
    });
  }

  // 5. The two inventories.
  const inventory = (from, to) => {
    const common = ['diff-tree', '--no-ext-diff', '--no-textconv', '-r', '-z', '-M50%'];
    const raw = call([...common, '--no-abbrev', '--raw', from, to, '--']);
    const numstat = call([...common, '--numstat', from, to, '--']);
    if (!raw.ok || !numstat.ok) {
      if (raw.kind === null && numstat.kind === null) {
        hold(MISSING_OBJECT_MESSAGE.test(raw.stderr + numstat.stderr) ? 'object-missing' : 'git-failed', 'diff-tree');
      }
      return { status: 'unknown', reason: 'diff-tree did not complete' };
    }
    try {
      const entries = joinInventory(raw.stdout, numstat.stdout);
      const renameDetectionSkipped = /rename detection was skipped/.test(raw.stderr + numstat.stderr);
      return { status: 'complete', entries, renameDetectionSkipped };
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      hold('inventory-mismatch', error.message);
      return { status: 'unknown', reason: error.message };
    }
  };

  tipDelta = inventory(base, candidate);
  if (!graphReliable) {
    featureDelta = { status: 'unknown', reason: 'the graph is not reliable in a shallow repository' };
  } else if (facts.mergeBases === null) {
    featureDelta = { status: 'unknown', reason: 'the merge base could not be determined' };
  } else if (facts.mergeBases.length === 0) {
    featureDelta = { status: 'none', reason: 'the commits share no history', mergeBases: [] };
  } else if (facts.mergeBases.length > 1) {
    featureDelta = {
      status: 'ambiguous',
      reason: 'several merge bases: the feature delta is not defined',
      mergeBases: facts.mergeBases,
    };
  } else {
    const [mergeBase] = facts.mergeBases;
    featureDelta = { ...inventory(mergeBase, candidate), mergeBase };
  }
  return finish();

  function assemble() {
    const deltaRisks = [];
    for (const [name, delta] of [
      ['feature', featureDelta],
      ['tip', tipDelta],
    ]) {
      if (delta.status === 'complete') deltaRisks.push(...entryRisks(name, delta.entries, delta));
    }
    if (featureDelta.status === 'complete' && featureDelta.entries.length === 0) {
      deltaRisks.push({ code: 'empty-feature-delta', delta: 'feature', severity: 'risk', count: 1, sample: [] });
    }
    if (featureDelta.status === 'complete' && tipDelta.status === 'complete') {
      const featureKeys = new Set(featureDelta.entries.flatMap(touchedKeys));
      const tipOnly = tipDelta.entries.filter((entry) => !touchedKeys(entry).some((key) => featureKeys.has(key)));
      if (tipOnly.length > 0) {
        deltaRisks.push({
          code: 'tip-only-paths',
          delta: 'tip',
          severity: 'risk',
          count: tipOnly.length,
          sample: sampleOf(tipOnly),
        });
      }
    }
    let scopeResult = null;
    if (scope !== null) {
      const basis =
        featureDelta.status === 'complete'
          ? ['feature', featureDelta.entries]
          : tipDelta.status === 'complete'
            ? ['tip', tipDelta.entries]
            : null;
      if (basis === null) {
        scopeResult = { basis: null, digest: scope.digest, entries: scope.paths.length, outside: [], untouched: [] };
        hold('scope-not-evaluated');
      } else {
        scopeResult = evaluateScope(scope, basis[0], basis[1]);
        if (scopeResult.outside.length > 0) {
          deltaRisks.push({
            code: 'scope-mismatch',
            delta: 'scope',
            severity: 'risk',
            count: scopeResult.outside.length,
            sample: scopeResult.outside.slice(0, SAMPLE_LIMIT),
          });
        }
      }
    }
    const allRisks = [...risks, ...deltaRisks].sort((a, b) => (a.delta + a.code).localeCompare(b.delta + b.code));
    const sortedHolds = [...holds].sort((a, b) => (a.code + (a.detail ?? '')).localeCompare(b.code + (b.detail ?? '')));
    const semantic = {
      schema: DOSSIER_SCHEMA,
      classifierVersion: CLASSIFIER_VERSION,
      objectFormat: facts.objectFormat,
      base,
      candidate,
      baseTree: facts.baseTree,
      candidateTree: facts.candidateTree,
      repository: {
        shallow: facts.shallow,
        partialClone: facts.partialClone,
        replaceRefs: facts.replaceRefs,
        graftsFile: facts.graftsFile,
      },
      graph: { mergeBases: facts.mergeBases, divergence: facts.divergence },
      featureDelta: deltaView(featureDelta),
      tipDelta: deltaView(tipDelta),
      scope: scopeResult,
      risks: allRisks,
      holds: sortedHolds,
      inference: INFERENCE_NOTICE,
    };
    const manifest = {
      schema: DOSSIER_SCHEMA,
      status: sortedHolds.length > 0 ? 'hold' : 'complete',
      generatedAt: now(),
      digest: semanticDigest(semantic),
      semantic,
      diagnostics,
    };
    return { manifest, summary: buildSummary(manifest, options.expand ?? null) };
  }
}

function deltaView(delta) {
  if (delta.status !== 'complete') {
    return { status: delta.status, reason: delta.reason, mergeBases: delta.mergeBases ?? undefined };
  }
  return {
    status: 'complete',
    mergeBase: delta.mergeBase ?? undefined,
    counts: countsOf(delta.entries),
    entries: delta.entries,
  };
}

// ---------------------------------------------------------------------------------------------
// The compact summary
// ---------------------------------------------------------------------------------------------

const byteLength = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

function compactEntry(entry) {
  const out = { s: entry.score === null ? entry.status : `${entry.status}${entry.score}`, p: entry.path };
  if (entry.enc === 'b64') out.e = 'b64';
  if (entry.oldPath !== null) {
    out.o = entry.oldPath;
    if (entry.oldEnc === 'b64') out.oe = 'b64';
  }
  if (isModeChange(entry)) out.m = `${entry.oldMode}>${entry.newMode}`;
  else if (entry.status !== 'D' && entry.newMode !== '100644') out.m = entry.newMode;
  else if (entry.status === 'D' && entry.oldMode !== '100644') out.m = entry.oldMode;
  if (entry.binary) out.b = 1;
  return out;
}

/** The scope result with its two lists reduced to a count and a sample; the lists are in the manifest. */
function summaryScope(scope) {
  if (scope === null) return null;
  return {
    basis: scope.basis,
    digest: scope.digest,
    entries: scope.entries,
    outsideCount: scope.outside.length,
    outsideSample: scope.outside.slice(0, SAMPLE_LIMIT),
    untouchedCount: scope.untouched.length,
    untouchedSample: scope.untouched.slice(0, SAMPLE_LIMIT),
  };
}

function deltaCounts(delta) {
  if (delta.status !== 'complete') return { status: delta.status, reason: delta.reason };
  const { entries, byStatus, byCategory, added, deleted, binary } = delta.counts;
  return {
    status: 'complete',
    entries,
    byStatus,
    byCategory,
    added,
    deleted,
    binary,
    ...(delta.mergeBase ? { mergeBase: delta.mergeBase } : {}),
  };
}

/**
 * At most `cap` bytes of JSON. The skeleton (identity, graph, counts, every risk with its sample
 * paths, every hold, the scope result) is mandatory and never shortened; entries are added in
 * order while they fit. A skeleton that does not fit becomes a HOLD that still names every risk
 * code, so the reader is told to open the manifest instead of being shown a green page.
 */
export function buildSummary(manifest, expand, cap = SUMMARY_BYTE_CAP) {
  const { semantic } = manifest;
  const skeleton = {
    schema: SUMMARY_SCHEMA,
    status: manifest.status,
    digest: manifest.digest,
    generatedAt: manifest.generatedAt,
    base: semantic.base,
    candidate: semantic.candidate,
    baseTree: semantic.baseTree,
    candidateTree: semantic.candidateTree,
    objectFormat: semantic.objectFormat,
    repository: semantic.repository,
    graph: semantic.graph,
    feature: deltaCounts(semantic.featureDelta),
    tip: deltaCounts(semantic.tipDelta),
    risks: semantic.risks,
    holds: semantic.holds,
    scope: summaryScope(semantic.scope),
    inference: semantic.inference,
    expand,
  };
  const featureEntries = semantic.featureDelta.status === 'complete' ? semantic.featureDelta.entries : [];
  const tipEntries = semantic.tipDelta.status === 'complete' ? semantic.tipDelta.entries : [];
  const total = { feature: featureEntries.length, tip: tipEntries.length };

  const shown = { feature: [], tip: [] };
  const build = () => ({
    ...skeleton,
    entries: shown,
    omitted: { feature: total.feature - shown.feature.length, tip: total.tip - shown.tip.length },
  });
  let summary = build();
  if (byteLength(summary) > cap) {
    const codes = [...new Set(semantic.risks.map((risk) => `${risk.delta}:${risk.code}`))];
    const holdSummary = {
      schema: SUMMARY_SCHEMA,
      status: 'hold',
      reason: 'mandatory-facts-exceed-the-summary-cap',
      digest: manifest.digest,
      base: semantic.base,
      candidate: semantic.candidate,
      riskCount: semantic.risks.length,
      riskCodes: codes,
      holdCodes: semantic.holds.map((entry) => entry.code),
      entries: { feature: total.feature, tip: total.tip },
      inference: semantic.inference,
      expand,
    };
    return holdSummary;
  }
  for (const [name, list] of [
    ['feature', featureEntries],
    ['tip', tipEntries],
  ]) {
    for (const entry of list) {
      shown[name].push(compactEntry(entry));
      if (byteLength(build()) > cap) {
        shown[name].pop();
        return build();
      }
    }
  }
  summary = build();
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Cached manifests
// ---------------------------------------------------------------------------------------------

/**
 * Whether a manifest read back from disk may stand in for a fresh run. It must carry the schema
 * and classifier version of this module, its digest must be the digest of its own semantic
 * fields (an edited file fails here), and its inputs must be exactly the ones expected.
 */
export function checkCachedManifest(cached, expected) {
  if (
    cached === null ||
    typeof cached !== 'object' ||
    cached.schema !== DOSSIER_SCHEMA ||
    typeof cached.semantic !== 'object' ||
    cached.semantic === null
  ) {
    return { ok: false, reason: 'schema' };
  }
  if (cached.semantic.classifierVersion !== CLASSIFIER_VERSION) return { ok: false, reason: 'classifier-version' };
  let recomputed;
  try {
    recomputed = semanticDigest(cached.semantic);
  } catch {
    return { ok: false, reason: 'tampered' };
  }
  if (recomputed !== cached.digest) return { ok: false, reason: 'tampered' };
  if (cached.semantic.base !== expected.base || cached.semantic.candidate !== expected.candidate)
    return { ok: false, reason: 'stale-inputs' };
  const cachedScope = cached.semantic.scope?.digest ?? null;
  if (cachedScope !== (expected.scopeDigest ?? null)) return { ok: false, reason: 'scope-mismatch' };
  return { ok: true, reason: null };
}

// ---------------------------------------------------------------------------------------------
// Writing the run
// ---------------------------------------------------------------------------------------------

export const MANIFEST_FILE = 'manifest.json';
export const SUMMARY_FILE = 'summary.json';

/**
 * Writes `manifest.json` and `summary.json` into a directory that is new or empty, each with
 * exclusive create, and returns the summary with the manifest's file hash filled into `expand`.
 * An existing non-empty directory is refused: a previous result must never be mistaken for this
 * one.
 */
export function writeDossierRun(outDir, options) {
  const target = resolve(outDir);
  if (existsSync(target)) {
    if (!statSync(target).isDirectory() || readdirSync(target).length > 0) {
      throw new DossierInputError('the output directory must not exist or must be empty');
    }
  } else {
    mkdirSync(target);
  }
  const first = collectDossier({ ...options, expand: null });
  const manifestText = `${canonicalJson(first.manifest)}\n`;
  const expand = {
    file: MANIFEST_FILE,
    bytes: Buffer.byteLength(manifestText, 'utf8'),
    sha256: sha256(manifestText),
    digest: first.manifest.digest,
  };
  const summary = buildSummary(first.manifest, expand);
  writeFileSync(join(target, MANIFEST_FILE), manifestText, { flag: 'wx' });
  writeFileSync(join(target, SUMMARY_FILE), `${JSON.stringify(summary)}\n`, { flag: 'wx' });
  return { manifest: first.manifest, summary, directory: target };
}
