import { createHash } from 'node:crypto';

import { isVerifiedEvidencePacket } from './collector.mjs';
import { redactEvidence } from '../evidence-redaction.mjs';

const verified = new WeakSet();
const scopes = new WeakSet();
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const exactKeys = (value, keys) =>
  record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
// Reject explicit authority and accounting assertions even when hidden in prose.
// This is a conservative filter. Accepted prose remains model-reported or hypothetical.
const authorityClaim =
  /\b(?:verified|proven|proved|confirmed|validated)\b|\b(?:root\s+cause|cause)\s+(?:is|was|has been)\b|\bexit[ -]?code\s*[:=]?\s*-?\d+|\b(?:cost|spent|billed)\s*[:=]?\s*\$?\d/i;

export function createEvidenceScope(packet, { incidentId, taskId, attempt, policyGeneration, manifestSha256 }) {
  if (
    !isVerifiedEvidencePacket(packet) ||
    !bounded(incidentId, 128) ||
    !bounded(taskId, 128) ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !Number.isSafeInteger(policyGeneration) ||
    policyGeneration < 1 ||
    packet.task.taskId !== taskId ||
    packet.task.attempt !== attempt ||
    packet.invocationManifest.sha256 !== manifestSha256
  )
    throw new Error('unverified-or-mismatched-evidence-scope');
  if (packet.state === 'incomplete' || packet.rejectedDeliveries.length || !packet.sources.length)
    throw new Error('incomplete-evidence-scope');
  const ledger = [
    ...packet.failures.map(({ id }) => 'failure:' + id),
    ...packet.expectedFailures.map(({ id }) => 'expected-failure:' + id),
    ...packet.globalErrors.map(({ id }) => 'global-error:' + id),
    ...packet.unclassifiedTests.map(({ id }) => 'unclassified:' + id),
  ].sort();
  if (!ledger.length || ledger.length > 4096 || new Set(ledger).size !== ledger.length)
    throw new Error('missing-or-oversized-failure-ledger');
  // A common setup label alone is insufficient for coalescing. Bind it to the
  // complete controller-collected diagnostic, excluding truncated excerpts.
  const setupReferences = Object.freeze(
    Object.fromEntries(
      packet.globalErrors
        .filter((error) => error.excerpt?.truncated === false && bounded(error.excerpt.text, 2048))
        .map((error) => [
          'global-error:' + error.id,
          hash([error.classification, error.name ?? '', error.excerpt.text]),
        ])
    )
  );
  const scope = Object.freeze({
    incidentId,
    taskId,
    attempt,
    policyGeneration,
    manifestSha256,
    packetSha256: hash(packet),
    sourcesSha256: hash(packet.sources),
    ledgerSha256: hash(ledger),
    evidenceScope: packet.state,
    executionProof: packet.executionProof === true,
    reported: Object.freeze({
      failures: packet.failures.length,
      expectedFailures: packet.expectedFailures.length,
      globalErrors: packet.globalErrors.length,
      skipped: packet.skipped.length,
      unclassified: packet.unclassifiedTests.length,
    }),
    ledger: Object.freeze(ledger),
    setupReferences,
  });
  scopes.add(scope);
  return scope;
}

export function workerBinding(scope, requestId) {
  if (!bounded(requestId, 128)) throw new Error('invalid-request-id');
  const {
    incidentId,
    taskId,
    attempt,
    policyGeneration,
    manifestSha256,
    packetSha256,
    sourcesSha256,
    ledgerSha256,
    evidenceScope,
    executionProof,
  } = scope;
  return {
    requestId,
    incidentId,
    taskId,
    attempt,
    policyGeneration,
    manifestSha256,
    packetSha256,
    sourcesSha256,
    ledgerSha256,
    evidenceScope,
    executionProof,
  };
}

// The caller supplies the trusted scope and the original verified packet. Worker text never becomes controller facts.
export function validateWorkerEvidence({ packet, scope, requestId, response }) {
  if (!record(scope) || typeof response !== 'string' || Buffer.byteLength(response) > 256 * 1024)
    throw new Error('invalid-worker-response');
  const fresh = createEvidenceScope(packet, scope);
  if (!same(fresh, scope)) throw new Error('controller-scope-mismatch');
  let value;
  try {
    value = JSON.parse(response);
  } catch {
    throw new Error('invalid-worker-json');
  }
  if (!exactKeys(value, ['schemaVersion', 'binding', 'failureLedger', 'observations']) || value.schemaVersion !== 1)
    throw new Error('invalid-worker-schema');
  const binding = workerBinding(fresh, requestId);
  if (
    !exactKeys(value.binding, Object.keys(binding)) ||
    Object.keys(binding).some((key) => value.binding[key] !== binding[key])
  )
    throw new Error('worker-binding-mismatch');
  if (
    !Array.isArray(value.failureLedger) ||
    value.failureLedger.some((id) => typeof id !== 'string') ||
    !same([...value.failureLedger].sort(), fresh.ledger)
  )
    throw new Error('worker-failure-ledger-mismatch');
  if (!Array.isArray(value.observations) || value.observations.length > 8)
    throw new Error('invalid-worker-observations');
  const allowed = new Set(fresh.ledger);
  const observations = value.observations.map((item) => {
    if (
      !exactKeys(item, ['kind', 'text', 'refs']) ||
      !['observation', 'hypothesis'].includes(item.kind) ||
      !bounded(item.text, 2048) ||
      authorityClaim.test(item.text) ||
      redactEvidence(item.text) !== item.text ||
      !Array.isArray(item.refs) ||
      !item.refs.length ||
      item.refs.length > 8 ||
      new Set(item.refs).size !== item.refs.length ||
      item.refs.some((ref) => !allowed.has(ref))
    )
      throw new Error('invalid-worker-observation');
    return Object.freeze({
      kind: item.kind === 'hypothesis' ? 'model-hypothesis' : 'model-reported',
      text: item.text,
      refs: Object.freeze([...item.refs]),
    });
  });
  const result = Object.freeze({
    binding: Object.freeze(binding),
    ledger: fresh.ledger,
    observations: Object.freeze(observations),
    evidenceScope: fresh.evidenceScope,
    executionProof: fresh.executionProof,
    setupReferences: fresh.setupReferences,
  });
  verified.add(result);
  return result;
}

export const isValidatedWorkerEvidence = (value) => verified.has(value);

export const isEvidenceScope = (value) => scopes.has(value);
