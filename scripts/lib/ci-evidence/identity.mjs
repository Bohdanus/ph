import { createHash } from 'node:crypto';

export const SOURCE_CHANNELS = Object.freeze(['origin', 'mirror']);
export const IDENTITY_FIELDS = Object.freeze([
  'taskId',
  'attempt',
  'repository',
  'workflow',
  'runId',
  'runAttempt',
  'job',
  'platform',
  'shard',
  'commitSha',
  'channel',
  'artifactId',
  'reportSha256',
  'reportBytes',
  'format',
  'artifactPath',
]);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const validString = (value) => typeof value === 'string' && value.trim().length > 0;
const verifiedManifests = new WeakMap();

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

/** Verify raw manifest bytes against a digest supplied by the trusted controller. */
export function verifyInvocationManifest(bytes, expectedSha256) {
  if (!(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array)) throw new TypeError('Manifest bytes are required');
  if (bytes.length > 1024 * 1024) throw new Error('Manifest exceeds the 1 MiB limit');
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    throw new Error('A controller-supplied manifest SHA-256 pin is required');
  }
  const digest = sha256(bytes);
  if (digest !== expectedSha256.toLowerCase()) throw new Error('Manifest SHA-256 does not match the controller pin');
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Manifest must be valid UTF-8 JSON');
  }
  if (!isRecord(manifest) || manifest.kind !== 'ci-invocation-manifest') {
    throw new Error('Manifest must use the ci-invocation-manifest format');
  }
  const token = Object.freeze({});
  verifiedManifests.set(token, Object.freeze({ sha256: digest, manifest: freezeDeep(manifest) }));
  return token;
}

export function getVerifiedInvocationManifest(value) {
  return verifiedManifests.get(value) ?? null;
}

/**
 * Check controller-resolved metadata against the trusted task manifest. A report's
 * embedded source fields are deliberately not accepted as authority.
 */
export function validateSourceIdentity(controllerSource, manifest) {
  if (!isRecord(controllerSource) || !isRecord(manifest))
    return { valid: false, reason: 'missing-controller-source-or-manifest' };
  let expected = manifest;
  if (Array.isArray(manifest.artifacts)) {
    const candidates = manifest.artifacts
      .filter(
        (artifact) =>
          isRecord(artifact) &&
          artifact.artifactId === controllerSource.artifactId &&
          artifact.reportSha256 === controllerSource.reportSha256 &&
          artifact.artifactPath === controllerSource.artifactPath
      )
      .map((artifact) => ({ ...manifest, ...artifact }));
    if (candidates.length === 0) return { valid: false, reason: 'artifact-not-in-trusted-manifest' };
    const exactMatches = candidates.filter((candidate) =>
      IDENTITY_FIELDS.every((field) => controllerSource[field] === candidate[field])
    );
    if (exactMatches.length > 1) return { valid: false, reason: 'ambiguous-artifact-identity' };
    if (exactMatches.length === 1) expected = exactMatches[0];
    else if (candidates.length === 1) expected = candidates[0];
    else return { valid: false, reason: 'ambiguous-artifact-identity' };
  }
  for (const field of IDENTITY_FIELDS) {
    if (controllerSource[field] !== expected[field])
      return { valid: false, reason: `identity-mismatch:${field}`, field };
  }
  if (!SOURCE_CHANNELS.includes(controllerSource.channel))
    return { valid: false, reason: 'invalid-source-channel', field: 'channel' };
  const requiredStrings = ['taskId', 'repository', 'workflow', 'runId', 'job', 'platform', 'shard', 'artifactId'];
  if (requiredStrings.some((field) => !validString(controllerSource[field]))) {
    return { valid: false, reason: 'incomplete-controller-identity' };
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(controllerSource.commitSha ?? '')) {
    return { valid: false, reason: 'invalid-commit-sha', field: 'commitSha' };
  }
  if (!Number.isSafeInteger(controllerSource.attempt) || controllerSource.attempt < 1)
    return { valid: false, reason: 'invalid-task-attempt', field: 'attempt' };
  if (!Number.isSafeInteger(controllerSource.runAttempt) || controllerSource.runAttempt < 1)
    return { valid: false, reason: 'invalid-run-attempt', field: 'runAttempt' };
  if (!Number.isSafeInteger(controllerSource.reportBytes) || controllerSource.reportBytes < 0)
    return { valid: false, reason: 'invalid-report-byte-count', field: 'reportBytes' };
  if (!/^[a-f0-9]{64}$/i.test(controllerSource.reportSha256 ?? ''))
    return { valid: false, reason: 'invalid-report-sha256', field: 'reportSha256' };
  if (!['json', 'text'].includes(controllerSource.format))
    return { valid: false, reason: 'unsupported-report-format', field: 'format' };
  const identityLimits = {
    taskId: 128,
    repository: 256,
    workflow: 1024,
    runId: 128,
    job: 256,
    platform: 64,
    shard: 64,
    artifactId: 256,
  };
  for (const [field, maxLength] of Object.entries(identityLimits)) {
    if (controllerSource[field].length > maxLength)
      return { valid: false, reason: `identity-field-exceeds-limit:${field}`, field };
  }
  if (
    controllerSource.artifactPath !== undefined &&
    (typeof controllerSource.artifactPath !== 'string' || controllerSource.artifactPath.length > 1024)
  ) {
    return { valid: false, reason: 'identity-field-exceeds-limit:artifactPath', field: 'artifactPath' };
  }
  const identityDigest = sha256(JSON.stringify(IDENTITY_FIELDS.map((field) => controllerSource[field])));
  return {
    valid: true,
    identityDigest,
    authority: controllerSource.channel === 'origin' ? 'canonical-origin' : 'secondary-mirror',
  };
}

export function exactFailureIdentity({ specId = '', projectId = '', file = '', titlePath = [], projectName = '' }) {
  const value = { specId, projectId, file, titlePath, projectName };
  return { value, key: sha256(JSON.stringify(value)) };
}

export function jsonPointer(parent, key) {
  return `${parent}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}
