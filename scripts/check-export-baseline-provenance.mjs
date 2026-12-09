#!/usr/bin/env node
/**
 * Post-push check that the export reference images were not left captured with a different browser
 * than the Chrome for Testing pin (PEWORK-65).
 *
 * The pin lives in `scripts/chrome-for-testing.ts`. Export baselines carry compact, checked-in capture
 * provenance: `<snapshot dir>/provenance.json`. The check is active for a push when any of these hold:
 *   - the pin changed between the push base and the tested commit;
 *   - any path under the snapshot directory (baselines or provenance.json) changed in that range, so a
 *     later push that adds or edits baselines or the record is verified even with an unchanged pin;
 *   - provenance.json exists at the tested commit and its `newPin` is the tested pin, so a record that
 *     claims the current browser keeps matching the tracked bytes on every later push.
 * Otherwise it is inactive, so legacy baselines need no backfill.
 *
 * Every byte it judges (the pin, provenance.json, the baselines) is read from Git objects at the tested
 * commit, never from the working tree, and a baseline or record counts only as a regular 100644 blob; a
 * symlink, a symlinked directory or an executable is treated as missing or invalid. Child Git runs with
 * every inherited GIT_* variable removed and replace objects disabled.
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
 * @param {string|null} facts.basePin    Pin at the push base, or null when unreadable or ambiguous.
 * @param {string|null} facts.headPin    Pin at the tested commit.
 * @param {string} facts.headSha         The tested commit.
 * @param {boolean|null} facts.snapshotsTouched  Some path under SNAPSHOT_DIR changed from base to tested commit
 *   (null when the diff could not be listed).
 * @param {unknown} facts.provenance     Parsed provenance.json at the tested commit, undefined when absent,
 *   null when present but not a regular file or not JSON.
 * @param {(platform: string, name: string) => Uint8Array|null} facts.readBaseline  Tracked PNG bytes.
 * @param {(sha: string) => boolean|null} facts.isAncestor  Is `sha` an ancestor of the commit that last
 *   wrote provenance.json.
 * @param {(sha: string) => string|null} facts.pinAt  Pin at an arbitrary commit.
 * @param {(sha: string) => string[]|null} facts.changedPathsSince  Paths changed from `sha` to the commit that
 *   last wrote provenance.json.
 */
export function evaluateExportBaselineProvenance(facts) {
  const {
    baseAvailable,
    basePin,
    headPin,
    headSha,
    snapshotsTouched,
    provenance,
    readBaseline,
    isAncestor,
    pinAt,
    changedPathsSince,
  } = facts;
  if (!baseAvailable) {
    return verdictFor([
      unverifiable(
        'the push base is unavailable or not an ancestor of the tested commit, so the pin comparison could not be made'
      ),
    ]);
  }
  if (basePin === null || headPin === null) {
    return verdictFor([
      unverifiable(
        `the Chrome for Testing pin in ${PIN_FILE} is missing or ambiguous at the ${basePin === null ? 'base' : 'tested commit'}`
      ),
    ]);
  }
  const pinChanged = basePin !== headPin;
  const recordClaimsPin = isPlainObject(provenance) && provenance.newPin === headPin;
  if (!pinChanged && !recordClaimsPin) {
    if (snapshotsTouched === null) {
      return verdictFor([unverifiable(`could not list the changes under ${SNAPSHOT_DIR} since the push base`)]);
    }
    if (!snapshotsTouched) return { status: 'inactive', problems: [] };
  }

  const problems = [];
  const reason = pinChanged
    ? `the pin changed (${basePin} -> ${headPin})`
    : recordClaimsPin
      ? `${PROVENANCE_PATH} claims the tested pin ${headPin}`
      : `export baselines or ${PROVENANCE_PATH} changed in this push`;
  if (provenance === undefined) {
    return verdictFor([fail(`${reason} but ${PROVENANCE_PATH} is missing`)]);
  }
  if (!isPlainObject(provenance)) {
    return verdictFor([
      fail(`${reason} but ${PROVENANCE_PATH} is not a regular file holding a JSON object (wrong type, mode or syntax)`),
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
        problems.push(unverifiable(`${platform}: could not verify that sourceSha is an ancestor of ${headSha}`));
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
 * them to redirect the repository, objects, config or refs), and replace objects are disabled so a
 * `refs/replace/*` entry cannot substitute the bytes being judged.
 */
export function gitEnv(source = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(source)) {
    if (!name.toUpperCase().startsWith('GIT_')) env[name] = value;
  }
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

function tryGit(args, cwd, encoding = 'utf8') {
  try {
    return execFileSync('git', args, {
      encoding: encoding === 'buffer' ? undefined : encoding,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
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
  const pinAtRev = (rev) => {
    const bytes = readBlobAt(rev, PIN_FILE, root);
    return bytes ? parsePin(bytes.toString('utf8')) : null;
  };
  const changedPaths = (from, to) => {
    const out = tryGit(['diff', '--name-only', '--no-renames', '-z', from, to, '--'], root);
    return out === null ? null : out.split('\0').filter(Boolean);
  };

  let provenance;
  const provenanceBytes = readBlobAt(headSha, PROVENANCE_PATH, root);
  if (provenanceBytes === undefined) {
    provenance = undefined;
  } else if (provenanceBytes === null) {
    provenance = null;
  } else {
    try {
      provenance = JSON.parse(provenanceBytes.toString('utf8'));
    } catch {
      provenance = null;
    }
  }
  // Receipts describe the tree as of the commit that wrote them; later pushes may change other files.
  const recordCommit = tryGit(['log', '-1', '--format=%H', headSha, '--', PROVENANCE_PATH], root)?.trim();
  const record = recordCommit && GIT_OBJECT_ID.test(recordCommit) ? recordCommit : null;

  const changedSinceBase = baseAvailable ? changedPaths(base, headSha) : null;
  return {
    baseAvailable,
    basePin: baseAvailable ? pinAtRev(base) : null,
    headPin: pinAtRev(headSha),
    headSha,
    snapshotsTouched: changedSinceBase === null ? null : changedSinceBase.some(isSnapshotPath),
    provenance,
    readBaseline: (platform, name) => readBlobAt(headSha, `${SNAPSHOT_DIR}/${platform}/${name}`, root) ?? null,
    isAncestor: (sha) => {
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
    },
    pinAt: pinAtRev,
    changedPathsSince: (sha) => (record === null ? null : changedPaths(sha, record)),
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
