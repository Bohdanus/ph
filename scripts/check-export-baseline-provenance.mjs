#!/usr/bin/env node
/**
 * Post-push check that the export reference images were not left captured with a different browser
 * than the Chrome for Testing pin (PEWORK-65).
 *
 * The pin lives in `scripts/chrome-for-testing.ts`. Export baselines carry compact, checked-in capture
 * provenance: `<snapshot dir>/provenance.json`. Whether the check is active is decided from the tested
 * commit alone, so a failure stays failing on every later push until it is repaired, whatever else the
 * intervening pushes touch:
 *   - provenance.json exists at the tested commit (in any state): the record is always verified, so a
 *     garbage or stale record (newPin is not the current pin) fails on every push, and a valid record
 *     keeps matching the tracked bytes on every push;
 *   - no record exists: the check fails if the tested pin differs from the first pin value in the pin
 *     file's history, or if any of the 21 baseline PNGs (darwin, linux, win32 x the seven formats; not
 *     provenance.json or other files in the directory) differs in mode or content from the commit where
 *     that first pin value was recorded. Otherwise it is inactive.
 * Legacy: baselines that predate the pin file are treated as captured under the first pin, so a
 * repository whose pin never changed and whose baselines are unchanged since the pin file appeared stays
 * inactive and needs no backfill. Historical pin values that cannot be parsed are skipped when finding
 * the first pin. With no record, an unreadable pin at the tested commit, or a shallow clone (which cannot
 * see the first pin), is `unverified`.
 *
 * The push base is used only to check `oldPin`: when it is available, readable and carries a different
 * pin, `oldPin` must equal it; otherwise only its four-part shape is checked. An unavailable base
 * (all-zero, unknown, malformed or not an ancestor, e.g. a force push) therefore changes nothing else.
 *
 * The receipts describe the tree as of the record commit: the newest commit whose record changed its
 * evidence (newPin, or any platform's sourceSha or file digests) relative to its first parent. Later
 * reformatting or annotation of provenance.json does not move it. Only baselines and the record may
 * change between a capture's sourceSha and the record commit, so capture, then commit the record, and
 * only then merge main: a merge between capture and record puts main's files in that range.
 *
 * Every byte it judges (the pin, provenance.json, the baselines) is read from Git objects at the tested
 * commit, never from the working tree, and a baseline or record counts only as a regular 100644 blob; a
 * symlink, a symlinked directory or an executable is treated as missing or invalid. Child Git runs with
 * every inherited GIT_* variable removed, replace objects disabled, system and global config ignored,
 * and history commands run with --no-follow and diffs with --no-renames.
 *
 * It never fetches, evaluates or executes anything named in a record. The record is self-asserted, not
 * authenticated: the check is offline by design, so it cannot prove a run id exists or that the digests
 * came from that run. It proves only that the record is complete, self-consistent, tied to a source
 * commit carrying the pin, and matches the tracked bytes.
 *
 * Statuses: `inactive`, `pass`, `fail`, `unverified` (a comparison could not be made; never certified),
 * `skipped` (not a push event). Only `inactive`, `pass` and `skipped` exit 0. Each problem is
 * `{ kind: 'fail' | 'unverified', message }`; any `fail` problem makes the status `fail`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PIN_FILE = 'scripts/chrome-for-testing.ts';
export const SNAPSHOT_DIR = 'e2e/export/visual-regression.spec.ts-snapshots/export-baselines';
export const PROVENANCE_PATH = `${SNAPSHOT_DIR}/provenance.json`;
export const PLATFORMS = Object.freeze(['darwin', 'linux', 'win32']);
export const BASELINE_FILES = Object.freeze([
  'drawing.avif.png',
  'drawing.bmp.png',
  'drawing.gif.png',
  'drawing.jpeg.png',
  'drawing.png.png',
  'drawing.svg.png',
  'drawing.webp.png',
]);

const PIN_SHAPE = '\\d+\\.\\d+\\.\\d+\\.\\d+';
const PIN_PATTERN = new RegExp(`^export const CHROME_FOR_TESTING_VERSION = '(${PIN_SHAPE})';$`, 'gm');
const PIN_VALUE = new RegExp(`^${PIN_SHAPE}$`);
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;

const fail = (message) => ({ kind: 'fail', message });
const unverifiable = (message) => ({ kind: 'unverified', message });

/** Read the pin as bounded data. Anything but exactly one well-formed declaration is ambiguous. */
export function parsePin(source) {
  if (typeof source !== 'string') return null;
  const matches = [...source.matchAll(PIN_PATTERN)];
  return matches.length === 1 ? matches[0][1] : null;
}

const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameSet = (actual, expected) =>
  actual.length === expected.length && [...actual].sort().join('\0') === [...expected].sort().join('\0');
const isSnapshotPath = (path) => path.startsWith(`${SNAPSHOT_DIR}/`);

/** Problems with any `fail` entry fail; otherwise any `unverified` entry leaves the result unverified. */
function verdictFor(problems) {
  if (problems.length === 0) return { status: 'pass', problems: [] };
  return { status: problems.some((p) => p.kind === 'fail') ? 'fail' : 'unverified', problems };
}

/**
 * Pure decision. Every host fact is an argument so tests can drive each shape.
 *
 * @param {object} facts
 * @param {boolean} facts.baseAvailable  The push base resolved to a commit that is an ancestor of the tested one.
 * @param {string|null} facts.basePin    Pin at the push base, or null when unavailable, unreadable or ambiguous.
 * @param {string|null} facts.headPin    Pin at the tested commit.
 * @param {string|null} facts.firstPin   First readable pin value in the pin file's history; null when unknown.
 * @param {boolean|null} facts.baselinesChangedSinceFirstPin  Some baseline PNG differs (mode or content)
 *   between the commit that recorded the first pin and the tested commit; null when unknown.
 * @param {unknown} facts.provenance     Parsed provenance.json at the tested commit, undefined when absent,
 *   null when present but not a regular file or not JSON.
 * @param {(platform: string, name: string) => Uint8Array|null} facts.readBaseline  Tracked PNG bytes.
 * @param {(sha: string) => boolean|null} facts.isAncestor  Is `sha` an ancestor of the record commit.
 * @param {(sha: string) => string|null} facts.pinAt  Pin at an arbitrary commit.
 * @param {(sha: string) => string[]|null} facts.changedPathsSince  Paths changed from `sha` to the record commit.
 */
export function evaluateExportBaselineProvenance(facts) {
  const {
    baseAvailable,
    basePin,
    headPin,
    firstPin,
    baselinesChangedSinceFirstPin,
    provenance,
    readBaseline,
    isAncestor,
    pinAt,
    changedPathsSince,
  } = facts;
  if (headPin === null) {
    return verdictFor([
      unverifiable(`the Chrome for Testing pin in ${PIN_FILE} is missing or ambiguous at the tested commit`),
    ]);
  }
  const pinChanged = baseAvailable && basePin !== null && basePin !== headPin;

  if (provenance === undefined) {
    if (firstPin === null) {
      return verdictFor([
        unverifiable(
          `could not find the first Chrome for Testing pin in the history of ${PIN_FILE} (for example, a shallow clone has no full history)`
        ),
      ]);
    }
    if (firstPin !== headPin) {
      return verdictFor([
        fail(
          `the pin changed from ${firstPin} to ${headPin} since the baselines were captured but ${PROVENANCE_PATH} is missing`
        ),
      ]);
    }
    if (baselinesChangedSinceFirstPin === null) {
      return verdictFor([
        unverifiable(`could not compare the export baselines with those recorded under pin ${firstPin}`),
      ]);
    }
    if (baselinesChangedSinceFirstPin) {
      return verdictFor([
        fail(`export baselines changed since pin ${firstPin} was recorded but ${PROVENANCE_PATH} is missing`),
      ]);
    }
    return { status: 'inactive', problems: [] };
  }

  const problems = [];
  if (!isPlainObject(provenance)) {
    return verdictFor([
      fail(`${PROVENANCE_PATH} is not a regular file holding a JSON object (wrong type, mode or syntax)`),
    ]);
  }
  if (provenance.schema !== 1)
    problems.push(fail(`provenance schema must be 1, found ${JSON.stringify(provenance.schema)}`));
  if (pinChanged) {
    if (provenance.oldPin !== basePin) {
      problems.push(fail(`provenance oldPin ${JSON.stringify(provenance.oldPin)} is not the base pin ${basePin}`));
    }
  } else if (typeof provenance.oldPin !== 'string' || !PIN_VALUE.test(provenance.oldPin)) {
    // The bump this record describes landed in an earlier push, so only the shape can be checked here.
    problems.push(fail(`provenance oldPin ${JSON.stringify(provenance.oldPin)} is not a four-part version`));
  }
  if (provenance.newPin !== headPin) {
    problems.push(fail(`provenance newPin ${JSON.stringify(provenance.newPin)} is not the tested pin ${headPin}`));
  }
  const captures = isPlainObject(provenance.captures) ? provenance.captures : null;
  if (!captures) {
    problems.push(fail('provenance has no captures object'));
  } else if (!sameSet(Object.keys(captures), PLATFORMS)) {
    problems.push(
      fail(`captures must be exactly ${PLATFORMS.join(', ')}; found ${Object.keys(captures).join(', ') || 'none'}`)
    );
  }

  for (const platform of PLATFORMS) {
    const capture = captures?.[platform];
    if (!isPlainObject(capture)) {
      problems.push(fail(`${platform}: capture record is missing`));
      continue;
    }
    if (capture.browserVersion !== headPin) {
      problems.push(
        fail(`${platform}: browserVersion ${JSON.stringify(capture.browserVersion)} is not the pin ${headPin}`)
      );
    }
    for (const field of ['sourceSha', 'workflowSha']) {
      if (typeof capture[field] !== 'string' || !GIT_OBJECT_ID.test(capture[field])) {
        problems.push(fail(`${platform}: ${field} must be a full lowercase Git object ID`));
      }
    }
    for (const field of ['runId', 'runAttempt']) {
      if (!isPositiveInteger(capture[field])) problems.push(fail(`${platform}: ${field} must be a positive integer`));
    }
    if (typeof capture.sourceSha === 'string' && GIT_OBJECT_ID.test(capture.sourceSha)) {
      const ancestor = isAncestor(capture.sourceSha);
      if (ancestor === null) {
        problems.push(unverifiable(`${platform}: could not verify that sourceSha is an ancestor of the record commit`));
      } else if (ancestor === false) {
        problems.push(fail(`${platform}: sourceSha is not an ancestor of the commit that wrote the provenance`));
      } else {
        const sourcePin = pinAt(capture.sourceSha);
        if (sourcePin !== headPin) {
          problems.push(
            fail(`${platform}: the captured source carries pin ${JSON.stringify(sourcePin)}, not ${headPin}`)
          );
        }
        const changed = changedPathsSince(capture.sourceSha);
        if (changed === null) {
          problems.push(unverifiable(`${platform}: could not list changes since sourceSha`));
        } else {
          const stray = changed.filter((path) => !isSnapshotPath(path));
          if (stray.length > 0) {
            problems.push(
              fail(
                `${platform}: files other than baselines and provenance changed after the captured source: ${stray.slice(0, 5).join(', ')}`
              )
            );
          }
        }
      }
    }
    const files = isPlainObject(capture.files) ? capture.files : null;
    if (!files || !sameSet(Object.keys(files), BASELINE_FILES)) {
      problems.push(fail(`${platform}: files must be exactly the ${BASELINE_FILES.length} export formats`));
      continue;
    }
    for (const name of BASELINE_FILES) {
      const recorded = files[name];
      if (typeof recorded !== 'string' || !SHA256.test(recorded)) {
        problems.push(fail(`${platform}/${name}: digest must be lowercase SHA-256 hex`));
        continue;
      }
      const bytes = readBaseline(platform, name);
      if (bytes === null) {
        problems.push(fail(`${platform}/${name}: tracked PNG is missing or not a regular 100644 file`));
      } else if (createHash('sha256').update(bytes).digest('hex') !== recorded) {
        problems.push(fail(`${platform}/${name}: tracked PNG does not match the recorded digest`));
      }
    }
  }
  return verdictFor(problems);
}

/**
 * Environment for child Git: every inherited GIT_* variable is removed (a hook or caller could use any of
 * them to redirect the repository, objects, config or refs), replace objects are disabled so a
 * `refs/replace/*` entry cannot substitute the bytes being judged, and system and global config are
 * ignored so a user's log or diff settings cannot change the output. Ignoring global config also drops
 * any `safe.directory` entry: a job whose checkout is owned by another user (for example a container
 * job) must make the directory trusted some other way, or every read fails and the check reports
 * `unverified`.
 */
export function gitEnv(source = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(source)) {
    if (!name.toUpperCase().startsWith('GIT_')) env[name] = value;
  }
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return env;
}

function tryGit(args, cwd, encoding = 'utf8', input = undefined) {
  try {
    return execFileSync('git', args, {
      encoding: encoding === 'buffer' ? undefined : encoding,
      maxBuffer: 64 * 1024 * 1024,
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      cwd,
      env: gitEnv(),
    });
  } catch {
    return null;
  }
}

/**
 * Bytes of `path` in the tree of `rev`, only when it is a regular 100644 blob. A symlink (120000), an
 * executable (100755), a submodule, or a path reached through a symlinked directory reads as null.
 * `undefined` means the path is absent; null means present but not acceptable.
 */
function readBlobAt(rev, path, root) {
  const listing = tryGit(['ls-tree', '-z', '--full-tree', rev, '--', path], root);
  if (listing === null) return null;
  const entry = listing.split('\0').find((line) => line.endsWith(`\t${path}`));
  if (entry === undefined) return undefined;
  const match = /^(\d{6}) (\w+) ([a-f0-9]+)\t/.exec(entry);
  if (!match || match[1] !== '100644' || match[2] !== 'blob') return null;
  return tryGit(['cat-file', 'blob', match[3]], root, 'buffer');
}

/**
 * Bytes of every regular 100644 blob under SNAPSHOT_DIR at `rev`, keyed by path, from one `ls-tree -r`
 * and one `cat-file --batch`. Symlinks (including symlinked directories, whose contents are not in the
 * tree) and other modes are left out. Null when Git cannot be read.
 */
function readSnapshotBlobs(rev, root) {
  const listing = tryGit(['ls-tree', '-r', '-z', '--full-tree', rev, '--', SNAPSHOT_DIR], root);
  if (listing === null) return null;
  const entries = [];
  for (const line of listing.split('\0')) {
    const match = /^(\d{6}) (\w+) ([a-f0-9]+)\t(.*)$/s.exec(line);
    if (match && match[1] === '100644' && match[2] === 'blob') entries.push({ oid: match[3], path: match[4] });
  }
  const blobs = new Map();
  if (entries.length === 0) return blobs;
  const out = tryGit(['cat-file', '--batch'], root, 'buffer', entries.map((entry) => `${entry.oid}\n`).join(''));
  if (out === null) return null;
  let offset = 0;
  for (const entry of entries) {
    const newline = out.indexOf(0x0a, offset);
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(out.subarray(offset, newline).toString('utf8'));
    if (newline === -1 || !header || header[1] !== entry.oid) return null;
    const size = Number(header[2]);
    blobs.set(entry.path, out.subarray(newline + 1, newline + 1 + size));
    offset = newline + 1 + size + 1;
  }
  return blobs;
}

const memo = (fn) => {
  const cache = new Map();
  return (key) => {
    if (!cache.has(key)) cache.set(key, fn(key));
    return cache.get(key);
  };
};

/** The parts of a record that bind it to a capture; formatting and other fields do not count. */
function recordEvidence(record) {
  if (record === undefined) return 'absent';
  if (!isPlainObject(record)) return 'invalid';
  const captures = isPlainObject(record.captures) ? record.captures : {};
  return JSON.stringify([
    record.newPin,
    Object.keys(captures)
      .sort()
      .map((platform) => {
        const capture = isPlainObject(captures[platform]) ? captures[platform] : {};
        const files = isPlainObject(capture.files) ? capture.files : {};
        return [
          platform,
          capture.sourceSha,
          Object.keys(files)
            .sort()
            .map((name) => [name, files[name]]),
        ];
      }),
  ]);
}

const RECORD_HISTORY_LIMIT = 500;

/**
 * The newest commit whose provenance.json changed its evidence relative to its first parent. A commit
 * that only reformats or annotates the record does not count. Null when it cannot be found.
 */
function findRecordCommit(headSha, recordAt, root) {
  const out = tryGit(
    ['log', '--no-follow', `--max-count=${RECORD_HISTORY_LIMIT}`, '--format=%H', headSha, '--', PROVENANCE_PATH],
    root
  );
  if (out === null) return null;
  for (const commit of out.split('\n').filter((line) => GIT_OBJECT_ID.test(line))) {
    const here = recordEvidence(recordAt(commit));
    const parent = tryGit(['rev-parse', '--verify', '-q', `${commit}^1`], root)?.trim();
    const before = parent ? recordEvidence(recordAt(parent)) : 'absent';
    if (here === 'invalid' || here !== before) return commit;
  }
  return null;
}

/**
 * The oldest commit in the pin file's history with a readable pin, and that pin. Null when not found,
 * and always null in a shallow clone: the graft boundary would otherwise look like the first pin and
 * compare the tested commit with itself, a false pass. `--topo-order` keeps an old-dated side branch
 * merged later from being taken as the first pin.
 */
function findFirstPin(headSha, pinAtRev, root) {
  if (tryGit(['rev-parse', '--is-shallow-repository'], root)?.trim() !== 'false') return null;
  const history = tryGit(
    ['log', '--no-follow', '--topo-order', '--reverse', '--format=%H', headSha, '--', PIN_FILE],
    root
  );
  if (history === null) return null;
  for (const commit of history.split('\n')) {
    if (!GIT_OBJECT_ID.test(commit)) continue;
    const pin = pinAtRev(commit);
    if (pin !== null) return { commit, pin };
  }
  return null;
}

/** Mode and object id of each baseline PNG at `rev`, one line per path; null when Git cannot be read. */
function baselineEntries(rev, root) {
  const paths = PLATFORMS.flatMap((platform) => BASELINE_FILES.map((name) => `${SNAPSHOT_DIR}/${platform}/${name}`));
  const listing = tryGit(['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', rev, '--', ...paths], root);
  if (listing === null) return null;
  return listing
    .split('\0')
    .filter(Boolean)
    .map((line) => line.replace(/^(\d{6}) \w+ /, '$1 '))
    .sort()
    .join('\n');
}

function baselinesDiffer(fromRev, toRev, root) {
  const before = baselineEntries(fromRev, root);
  const after = baselineEntries(toRev, root);
  return before === null || after === null ? null : before !== after;
}

/** Collect host facts from Git objects for a push of `headSha` over `base`. */
export function collectFacts({ base, headSha, root = '.' }) {
  const baseAvailable =
    typeof base === 'string' &&
    GIT_OBJECT_ID.test(base) &&
    !/^0+$/.test(base) &&
    tryGit(['cat-file', '-e', `${base}^{commit}`], root) !== null &&
    // A force push or rebase can leave a base that is not in the tested history; comparing pins across
    // unrelated commits certifies nothing.
    tryGit(['merge-base', '--is-ancestor', base, headSha], root) !== null;
  const pinAtRev = memo((rev) => {
    const bytes = readBlobAt(rev, PIN_FILE, root);
    return bytes ? parsePin(bytes.toString('utf8')) : null;
  });
  const changedPaths = (from, to) => {
    const out = tryGit(['diff', '--name-only', '--no-renames', '-z', from, to, '--'], root);
    return out === null ? null : out.split('\0').filter(Boolean);
  };

  const recordAt = memo((rev) => {
    const bytes = readBlobAt(rev, PROVENANCE_PATH, root);
    if (bytes === undefined || bytes === null) return bytes;
    try {
      return JSON.parse(bytes.toString('utf8'));
    } catch {
      return null;
    }
  });
  const provenance = recordAt(headSha);
  const record = provenance === undefined ? null : findRecordCommit(headSha, recordAt, root);

  const first = provenance === undefined ? findFirstPin(headSha, pinAtRev, root) : null;
  let snapshotBlobs;
  return {
    baseAvailable,
    basePin: baseAvailable ? pinAtRev(base) : null,
    headPin: pinAtRev(headSha),
    headSha,
    firstPin: first?.pin ?? null,
    baselinesChangedSinceFirstPin: first ? baselinesDiffer(first.commit, headSha, root) : null,
    provenance,
    readBaseline: (platform, name) => {
      if (snapshotBlobs === undefined) snapshotBlobs = readSnapshotBlobs(headSha, root);
      return snapshotBlobs?.get(`${SNAPSHOT_DIR}/${platform}/${name}`) ?? null;
    },
    isAncestor: memo((sha) => {
      if (record === null) return null;
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', sha, record], {
          stdio: 'ignore',
          cwd: root,
          env: gitEnv(),
        });
        return true;
      } catch (error) {
        return error?.status === 1 ? false : null;
      }
    }),
    pinAt: pinAtRev,
    changedPathsSince: memo((sha) => (record === null ? null : changedPaths(sha, record))),
  };
}

export function run(argv, env = process.env, root = '.') {
  const flag = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const event = flag('--event') ?? env.GITHUB_EVENT_NAME;
  if (event !== 'push') {
    return {
      status: 'skipped',
      problems: [],
      message: `skipped: only push events are checked (got ${event ?? 'none'})`,
    };
  }
  const head = flag('--head') ?? 'HEAD';
  const headSha = tryGit(['rev-parse', '--verify', `${head}^{commit}`], root)?.trim();
  if (!headSha || !GIT_OBJECT_ID.test(headSha)) {
    return verdictFor([unverifiable(`could not resolve the tested commit ${head}`)]);
  }
  return evaluateExportBaselineProvenance(collectFacts({ base: flag('--base'), headSha, root }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = run(process.argv.slice(2));
  const ok = result.status === 'inactive' || result.status === 'pass' || result.status === 'skipped';
  console.log(`export baseline provenance: ${result.status}${result.message ? ` (${result.message})` : ''}`);
  for (const problem of result.problems) console.error(`::error::${problem.kind}: ${problem.message}`);
  process.exit(ok ? 0 : 1);
}
