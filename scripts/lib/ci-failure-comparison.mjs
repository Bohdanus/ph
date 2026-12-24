/**
 * Whether two CI runs fail for the same reason, not only in the same test (PEWORK-1218).
 *
 * A pure comparison of `extractFailureEvidence` records. The same signature on both sides is the only
 * thing called `common`. Evidence that is missing, truncated, redacted, unlocated or unowned is
 * `unknown`: it never matches, not even against an identical gap on the other side.
 */

/** Raise when the signature's fields or normalization change; signatures of two versions never match. */
export const SIGNATURE_VERSION = 1;

/**
 * `environment` is the job identity that must agree before two failures can be compared: the job
 * name without its shard, which carries the platform. The browser is the project in `testKey`.
 * @typedef {Pick<import('./ci-failure-evidence.mjs').FailureRecord,
 *   'testKey' | 'errorClass' | 'message' | 'frame' | 'attribution' | 'truncated'> & { environment: string }} Mechanism
 * @typedef {'common' | 'changed' | 'new' | 'unknown' | 'incomparable'} MechanismStatus
 * @typedef {{ status: MechanismStatus; environment: string; testKey: string | null; head: Mechanism[];
 *   base: Mechanism[] }} MechanismGroup
 */

/**
 * Removes only what differs between two runs of the same failure: checkout roots, source positions,
 * random temporary-directory suffixes, UUIDs with the process id before them, and Playwright's poll
 * counts. Every other number stays, because a status code or a size can be the whole difference.
 * @param {string} message
 */
export function normalizeMessage(message) {
  return message
    .replace(/(?:file:\/\/)?(?:\/[\w.-]+)*\/work\/([\w.-]+)\/\1\//g, '')
    .replace(/(?:file:\/\/\/?)?\b[A-Za-z]:[\\/]+a[\\/]+([\w.-]+)[\\/]+\1[\\/]+/g, '')
    .replace(/(\.[cm]?[jt]sx?):\d+(?::\d+)?/g, '$1')
    .replace(/([\\/](?:Temp|tmp|T)[\\/]+[\w.-]*-)[A-Za-z0-9]{6}\b/g, '$1<random>')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/-\d+-<uuid>/g, '-<pid>-<uuid>')
    .replace(/^(\s*- *)\d+ × /gm, '$1<count> × ')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/**
 * The identity of one failure mechanism, or null when the evidence is not enough to have one.
 * A test's error needs the source line it came from: two assertions in one test can print the same text.
 * @param {Mechanism} record
 */
export function mechanismSignature({ attribution, errorClass, message, frame, truncated }) {
  if (attribution === 'unknown' || truncated || !errorClass || !message) return null;
  const evidence = [message, frame?.file, frame?.fn, frame?.source].join('\n');
  if (evidence.includes('[REDACTED')) return null;
  if (['test', 'suite', 'unhandled'].includes(attribution) && !(frame?.file && frame.source)) return null;
  return JSON.stringify([
    SIGNATURE_VERSION,
    attribution,
    errorClass,
    normalizeMessage(message),
    frame ? [frame.file, frame.fn, frame.source] : null,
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
