#!/usr/bin/env node
/**
 * Post-push check that a deliberate Chrome for Testing bump did not leave the export reference images
 * captured with a different browser (PEWORK-65).
 *
 * The pin lives in `scripts/chrome-for-testing.ts`. When a push to main changes it, every platform's
 * export baselines must carry compact, checked-in capture provenance:
 * `<snapshot dir>/provenance.json`. The check is inactive while the pin is unchanged, so legacy
 * baselines need no backfill. It never fetches, evaluates or executes anything named in a record; it
 * only compares recorded strings and hashes with the tracked bytes and with Git history. Because it is
 * offline by design it cannot prove a run id exists or that the digests came from that run; it proves the
 * record is complete, self-consistent, tied to a source commit carrying the new pin, and matches the bytes.
 *
 * Statuses: `inactive` (pin unchanged), `pass`, `fail`, `unverified` (the comparison could not be made;
 * never certified), `skipped` (not a push event). Only `inactive`, `pass` and `skipped` exit 0.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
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

const PIN_PATTERN = /^export const CHROME_FOR_TESTING_VERSION = '(\d+\.\d+\.\d+\.\d+)';$/gm;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;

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

/**
 * Pure decision. Every host fact is an argument so tests can drive each shape.
 *
 * @param {object} facts
 * @param {boolean} facts.baseAvailable  The push base resolved to a commit.
 * @param {string|null} facts.basePin    Pin at the push base, or null when unreadable or ambiguous.
 * @param {string|null} facts.headPin    Pin at the tested commit.
 * @param {string} facts.headSha         The tested commit.
 * @param {unknown} facts.provenance     Parsed provenance.json, or undefined when the file is absent.
 * @param {(platform: string, name: string) => Uint8Array|null} facts.readBaseline  Tracked PNG bytes.
 * @param {(sha: string) => boolean|null} facts.isAncestor  Is `sha` an ancestor of the tested commit.
 * @param {(sha: string) => string|null} facts.pinAt  Pin at an arbitrary commit.
 * @param {(sha: string) => string[]|null} facts.changedPathsSince  Paths changed from `sha` to the tested commit.
 */
export function evaluateExportBaselineProvenance(facts) {
  const { baseAvailable, basePin, headPin, headSha, provenance, readBaseline, isAncestor, pinAt, changedPathsSince } =
    facts;
  if (!baseAvailable) {
    return {
      status: 'unverified',
      problems: [
        'the push base is unavailable or not an ancestor of the tested commit, so the pin comparison could not be made',
      ],
    };
  }
  if (basePin === null || headPin === null) {
    return {
      status: 'unverified',
      problems: [
        `the Chrome for Testing pin in ${PIN_FILE} is missing or ambiguous at the ${basePin === null ? 'base' : 'tested commit'}`,
      ],
    };
  }
  if (basePin === headPin) return { status: 'inactive', problems: [] };

  const problems = [];
  const bump = `${basePin} -> ${headPin}`;
  if (provenance === undefined) {
    return { status: 'fail', problems: [`the pin changed (${bump}) but ${PROVENANCE_PATH} is missing`] };
  }
  if (!isPlainObject(provenance)) {
    return {
      status: 'fail',
      problems: [`${PROVENANCE_PATH} is not a JSON object (missing, truncated or the wrong type)`],
    };
  }
  if (provenance.schema !== 1) problems.push(`provenance schema must be 1, found ${JSON.stringify(provenance.schema)}`);
  if (provenance.oldPin !== basePin) {
    problems.push(`provenance oldPin ${JSON.stringify(provenance.oldPin)} is not the base pin ${basePin}`);
  }
  if (provenance.newPin !== headPin) {
    problems.push(`provenance newPin ${JSON.stringify(provenance.newPin)} is not the tested pin ${headPin}`);
  }
  const captures = isPlainObject(provenance.captures) ? provenance.captures : null;
  if (!captures) {
    problems.push('provenance has no captures object');
  } else if (!sameSet(Object.keys(captures), PLATFORMS)) {
    problems.push(
      `captures must be exactly ${PLATFORMS.join(', ')}; found ${Object.keys(captures).join(', ') || 'none'}`
    );
  }

  let unverified = false;
  for (const platform of PLATFORMS) {
    const capture = captures?.[platform];
    if (!isPlainObject(capture)) {
      problems.push(`${platform}: capture record is missing`);
      continue;
    }
    if (capture.browserVersion !== headPin) {
      problems.push(`${platform}: browserVersion ${JSON.stringify(capture.browserVersion)} is not the pin ${headPin}`);
    }
    for (const field of ['sourceSha', 'workflowSha']) {
      if (typeof capture[field] !== 'string' || !GIT_OBJECT_ID.test(capture[field])) {
        problems.push(`${platform}: ${field} must be a full lowercase Git object ID`);
      }
    }
    for (const field of ['runId', 'runAttempt']) {
      if (!isPositiveInteger(capture[field])) problems.push(`${platform}: ${field} must be a positive integer`);
    }
    if (typeof capture.sourceSha === 'string' && GIT_OBJECT_ID.test(capture.sourceSha)) {
      const ancestor = isAncestor(capture.sourceSha);
      if (ancestor === null) {
        unverified = true;
        problems.push(`${platform}: could not verify that sourceSha is an ancestor of ${headSha}`);
      } else if (ancestor === false) {
        problems.push(`${platform}: sourceSha is not an ancestor of the tested commit`);
      } else {
        const sourcePin = pinAt(capture.sourceSha);
        if (sourcePin !== headPin) {
          problems.push(`${platform}: the captured source carries pin ${JSON.stringify(sourcePin)}, not ${headPin}`);
        }
        const changed = changedPathsSince(capture.sourceSha);
        if (changed === null) {
          unverified = true;
          problems.push(`${platform}: could not list changes since sourceSha`);
        } else {
          const stray = changed.filter((path) => !path.startsWith(`${SNAPSHOT_DIR}/`));
          if (stray.length > 0) {
            problems.push(
              `${platform}: files other than baselines and provenance changed after the captured source: ${stray.slice(0, 5).join(', ')}`
            );
          }
        }
      }
    }
    const files = isPlainObject(capture.files) ? capture.files : null;
    if (!files || !sameSet(Object.keys(files), BASELINE_FILES)) {
      problems.push(`${platform}: files must be exactly the ${BASELINE_FILES.length} export formats`);
      continue;
    }
    for (const name of BASELINE_FILES) {
      const recorded = files[name];
      if (typeof recorded !== 'string' || !SHA256.test(recorded)) {
        problems.push(`${platform}/${name}: digest must be lowercase SHA-256 hex`);
        continue;
      }
      const bytes = readBaseline(platform, name);
      if (bytes === null) {
        problems.push(`${platform}/${name}: tracked PNG is missing`);
      } else if (createHash('sha256').update(bytes).digest('hex') !== recorded) {
        problems.push(`${platform}/${name}: tracked PNG does not match the recorded digest`);
      }
    }
  }
  if (problems.length === 0) return { status: 'pass', problems: [] };
  return { status: unverified && problems.every((p) => p.includes('could not')) ? 'unverified' : 'fail', problems };
}

/** Git control variables a hook or caller may export; they would redirect every call below. */
const GIT_CONTROL_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
];

function cleanGitEnv() {
  const env = { ...process.env };
  for (const name of GIT_CONTROL_VARIABLES) delete env[name];
  return env;
}

function tryGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd,
      env: cleanGitEnv(),
    });
  } catch {
    return null;
  }
}

/** Tracked bytes only if the path is a regular file; a symlink or anything else is treated as missing. */
function readRegularFile(path) {
  try {
    return lstatSync(path).isFile() ? readFileSync(path) : null;
  } catch {
    return null;
  }
}

/** Collect host facts from Git and the working tree for a push of `headSha` over `base`. */
export function collectFacts({ base, headSha, root = '.' }) {
  const baseAvailable =
    typeof base === 'string' &&
    GIT_OBJECT_ID.test(base) &&
    !/^0+$/.test(base) &&
    tryGit(['cat-file', '-e', `${base}^{commit}`], root) !== null &&
    // A force push or rebase can leave a base that is not in the tested history; comparing pins across
    // unrelated commits certifies nothing.
    tryGit(['merge-base', '--is-ancestor', base, headSha], root) !== null;
  const pinAtRev = (rev) => parsePin(tryGit(['show', `${rev}:${PIN_FILE}`], root));
  let provenance;
  const provenanceBytes = readRegularFile(`${root}/${PROVENANCE_PATH}`);
  if (provenanceBytes === null) {
    provenance = undefined;
  } else {
    try {
      provenance = JSON.parse(provenanceBytes.toString('utf8'));
    } catch {
      provenance = null;
    }
  }
  return {
    baseAvailable,
    basePin: baseAvailable ? pinAtRev(base) : null,
    headPin: pinAtRev(headSha),
    headSha,
    provenance,
    readBaseline: (platform, name) => readRegularFile(`${root}/${SNAPSHOT_DIR}/${platform}/${name}`),
    isAncestor: (sha) => {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', sha, headSha], {
          stdio: 'ignore',
          cwd: root,
          env: cleanGitEnv(),
        });
        return true;
      } catch (error) {
        return error?.status === 1 ? false : null;
      }
    },
    pinAt: pinAtRev,
    changedPathsSince: (sha) => {
      const out = tryGit(['diff', '--name-only', '-z', sha, headSha, '--'], root);
      return out === null ? null : out.split('\0').filter(Boolean);
    },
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
    return { status: 'unverified', problems: [`could not resolve the tested commit ${head}`] };
  }
  return evaluateExportBaselineProvenance(collectFacts({ base: flag('--base'), headSha, root }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = run(process.argv.slice(2));
  const ok = result.status === 'inactive' || result.status === 'pass' || result.status === 'skipped';
  console.log(`export baseline provenance: ${result.status}${result.message ? ` (${result.message})` : ''}`);
  for (const problem of result.problems) console.error(`::error::${problem}`);
  process.exit(ok ? 0 : 1);
}
