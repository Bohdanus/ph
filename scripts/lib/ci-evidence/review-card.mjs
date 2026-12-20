import { createHash } from 'node:crypto';

import { isValidatedWorkerEvidence } from './validate.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fields = ['failure', 'reproduction', 'difference', 'uncertainty', 'decision'];
const bounded = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

// Only the trusted controller can request a consequential choice. Worker observations never create cards themselves.
export function makeDecisionCard(validated, choice) {
  if (!isValidatedWorkerEvidence(validated)) throw new Error('validated-evidence-required');
  if (choice === null || choice === undefined) return null;
  if (
    choice.needsChoice !== true ||
    !fields.every((field) => bounded(choice[field], 1200)) ||
    !Array.isArray(choice.refs) ||
    !choice.refs.length ||
    choice.refs.length > 64 ||
    new Set(choice.refs).size !== choice.refs.length ||
    choice.refs.some((ref) => !validated.ledger.includes(ref))
  )
    throw new Error('invalid-trusted-decision');
  const narrative = fields.map((field) => choice[field].trim()).join(' ');
  if (narrative.split(/\s+/).length > 250) throw new Error('decision-card-too-long');
  if (
    choice.setupKey !== undefined &&
    (!bounded(choice.setupKey, 128) ||
      typeof choice.setupRef !== 'string' ||
      !choice.setupRef.startsWith('global-error:') ||
      !validated.ledger.includes(choice.setupRef) ||
      !validated.setupReferences[choice.setupRef] ||
      !choice.refs.includes(choice.setupRef))
  )
    throw new Error('invalid-setup-key');
  const group = choice.setupKey
    ? ['setup', choice.setupKey, validated.setupReferences[choice.setupRef]]
    : ['incident', validated.binding.incidentId];
  return Object.freeze({
    id: hash(group),
    group,
    incidentId: validated.binding.incidentId,
    packetSha256: validated.binding.packetSha256,
    evidenceScope: validated.evidenceScope,
    executionProof: validated.executionProof,
    ...Object.fromEntries(fields.map((field) => [field, choice[field].trim()])),
    refs: Object.freeze([...choice.refs]),
  });
}
