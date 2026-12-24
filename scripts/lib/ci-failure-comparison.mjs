/**
 * Whether two CI runs fail for the same reason, not only in the same test (PEWORK-1218).
 *
 * A pure comparison of `extractFailureEvidence` records. The same signature on both sides is the only
 * thing called `common`. Evidence that is missing, truncated, redacted, unlocated or unowned is
 * `unknown`: it never matches, not even against an identical gap on the other side.
 */

/** Raise when the signature's fields or normalization change; signatures of two versions never match. */
export const SIGNATURE_VERSION = 2;

/**
 * `environment` is the job identity that must agree before two failures can be compared: the job
 * name without its shard, which carries the platform. The browser is the project in `testKey`.
 * @typedef {Pick<import('./ci-failure-evidence.mjs').FailureRecord,
 *   'testKey' | 'errorClass' | 'message' | 'frame' | 'attribution' | 'truncated'> &
 *   { exitCode?: number | null } & { environment: string }} Mechanism
 * @typedef {'common' | 'changed' | 'new' | 'unknown' | 'incomparable'} MechanismStatus
 * @typedef {{ status: MechanismStatus; environment: string; testKey: string | null; head: Mechanism[];
 *   base: Mechanism[] }} MechanismGroup
 */

const ROOT = String.raw`(?:(?:file:\/\/)?(?:\/[\w.-]+)*\/work\/([\w.-]+)\/\1\/|(?:file:\/\/\/?)?\b[A-Za-z]:[\\/]+a[\\/]+([\w.-]+)[\\/]+\2[\\/]+)`;
const SOURCE_POSITION = new RegExp(String.raw`${ROOT}([\w.@\\/-]+\.[cm]?[jt]sx?):\d+:\d+`, 'g');
const CHECKOUT_ROOT = new RegExp(ROOT, 'g');
const POLL_COUNT =
  /^(\s*- *)?\d+ × (?=(?:locator resolved|waiting|retrying|unexpected value|element|attempting|scrolling)\b)/;

/** Six characters that change kind (upper, lower, digit) three times are random; `import` or `Test12` is a name. */
const isRandomSuffix = (text) => {
  const kinds = [...text].map((character) => (/\d/.test(character) ? 0 : /[a-z]/.test(character) ? 1 : 2));
  return kinds.filter((kind, index) => index > 0 && kind !== kinds[index - 1]).length >= 3;
};

/**
 * Removes only what differs between two runs of the same failure: checkout roots, line and column of
 * a file under one, random temporary-directory suffixes, the process id and UUID of a lock owner, and
 * the poll counts in Playwright's call log. Every other number stays, because a status code or a size
 * can be the whole difference; a rule that is not sure leaves the text, which at worst reads `changed`.
 * @param {string} message
 */
export function normalizeMessage(message) {
  let inCallLog = false;
  return message
    .replace(SOURCE_POSITION, '$3')
    .replace(CHECKOUT_ROOT, '')
    .replace(/([\\/](?:Temp|tmp|T)[\\/]+[\w.-]*-)([A-Za-z0-9]{6})\b/g, (match, prefix, suffix) =>
      isRandomSuffix(suffix) ? `${prefix}<random>` : match
    )
    .replace(/\bowner-\d+-(?=[0-9a-f]{8}-)/g, 'owner-<pid>-')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '<uuid>')
    .split('\n')
    .map((line) => {
      if (/^\s*Call log:\s*$/.test(line)) inCallLog = true;
      return (inCallLog ? line.replace(POLL_COUNT, '$1<count> × ') : line).trimEnd();
    })
    .join('\n')
    .trim();
}

/**
 * The identity of one failure mechanism, or null when the evidence is not enough to have one.
 * A test's error needs the source line it came from: two assertions in one test can print the same text.
 * @param {Mechanism} record
 */
export function mechanismSignature({ attribution, errorClass, message, frame, exitCode, truncated }) {
  if (attribution === 'unknown' || truncated || !errorClass || !message) return null;
  const evidence = JSON.stringify([message, frame]);
  if (evidence.includes('[REDACTED')) return null;
  if (['test', 'suite', 'unhandled'].includes(attribution) && !(frame?.file && frame.source)) return null;
  return JSON.stringify([
    SIGNATURE_VERSION,
    attribution,
    errorClass,
    normalizeMessage(message),
    frame ? [frame.file, frame.fn, frame.source, frame.context, frame.position, frame.callers] : null,
    exitCode ?? null,
  ]);
}

const withoutProject = (testKey) => testKey.replace(/^\[[^\]]+\] /, '');

/** Every signature in `head` is matched by its own occurrence in `base`. */
function isCovered(head, base) {
  const left = [...base];
  return head.every((signature) => {
    const at = left.indexOf(signature);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

/**
 * One result per failing test (or per job, for errors that no test owns) and environment of the head.
 * Fewer occurrences than the base is still `common`; one occurrence more, or one that differs, is
 * `changed`. What only the base has is not listed: absent from the head is not proof of a fix.
 * @param {Mechanism[]} head @param {Mechanism[]} base
 * @returns {MechanismGroup[]}
 */
export function compareMechanisms(head, base) {
  /** @type {Map<string, MechanismGroup>} */
  const groups = new Map();
  for (const record of head) {
    const id = JSON.stringify([record.environment, record.testKey]);
    let group = groups.get(id);
    if (!group) {
      const { environment, testKey } = record;
      group = { status: 'unknown', environment, testKey, head: [], base: [] };
      group.base = base.filter((other) => other.environment === environment && other.testKey === testKey);
      groups.set(id, group);
    }
    group.head.push(record);
  }
  for (const group of groups.values()) {
    const headSignatures = group.head.map(mechanismSignature);
    const baseSignatures = group.base.map(mechanismSignature);
    const { testKey } = group;
    if (!group.base.length) {
      const elsewhere =
        testKey !== null &&
        base.some((other) => other.testKey !== null && withoutProject(other.testKey) === withoutProject(testKey));
      group.status = headSignatures.includes(null) ? 'unknown' : elsewhere ? 'incomparable' : 'new';
    } else if (headSignatures.includes(null) || baseSignatures.includes(null)) group.status = 'unknown';
    else group.status = isCovered(headSignatures, baseSignatures) ? 'common' : 'changed';
  }
  return [...groups.values()].sort(
    (a, b) => (a.testKey ?? '').localeCompare(b.testKey ?? '') || a.environment.localeCompare(b.environment)
  );
}
