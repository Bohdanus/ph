import { describe, expect, it } from 'vitest';

import { createEvidenceScope, validateWorkerEvidence, workerBinding } from '../lib/ci-evidence/validate.mjs';
import { evidenceFixture, workerResponse } from './fixtures/ci-evidence-h2-fixture.mjs';

const setup = () => {
  const fixture = evidenceFixture();
  const scope = createEvidenceScope(fixture.packet, { ...fixture.identity, policyGeneration: 1 });
  const requestId = 'request-1';
  const binding = workerBinding(scope, requestId);
  return { ...fixture, scope, requestId, binding };
};

describe('CI evidence worker validation', () => {
  it('keeps hypotheses unproven and preserves the entire supplied failure ledger', () => {
    const { packet, scope, requestId, binding } = setup();
    const result = validateWorkerEvidence({
      packet,
      scope,
      requestId,
      response: workerResponse(binding, scope.ledger),
    });
    expect(scope.ledger).toHaveLength(2);
    expect(result.observations[0].kind).toBe('model-hypothesis');
    expect(result.ledger).toEqual(scope.ledger);
  });
  it.each([
    'requestId',
    'taskId',
    'attempt',
    'policyGeneration',
    'manifestSha256',
    'sourcesSha256',
    'packetSha256',
    'ledgerSha256',
    'incidentId',
    'executionProof',
  ])('rejects altered %s', (field) => {
    const { packet, scope, requestId, binding } = setup();
    const changed = { ...binding, [field]: 'wrong' };
    expect(() =>
      validateWorkerEvidence({ packet, scope, requestId, response: workerResponse(changed, scope.ledger) })
    ).toThrow('worker-binding-mismatch');
  });
  it('rejects missing, duplicate and invented ledger entries and citations', () => {
    const { packet, scope, requestId, binding } = setup();
    const run = (extra) =>
      validateWorkerEvidence({ packet, scope, requestId, response: workerResponse(binding, scope.ledger, extra) });
    expect(() => run({ failureLedger: scope.ledger.slice(1) })).toThrow('ledger');
    expect(() => run({ failureLedger: [...scope.ledger, scope.ledger[0]] })).toThrow('ledger');
    expect(() => run({ observations: [{ kind: 'observation', text: 'claim', refs: ['invented'] }] })).toThrow(
      'observation'
    );
  });
  it.each(['verified', 'exitCode', 'cost', 'rootCause', 'status'])('rejects worker-authored %s', (field) => {
    const { packet, scope, requestId, binding } = setup();
    expect(() =>
      validateWorkerEvidence({
        packet,
        scope,
        requestId,
        response: workerResponse(binding, scope.ledger, { [field]: true }),
      })
    ).toThrow('schema');
  });
  it.each([
    'The root cause is a missing file.',
    'Verified fix',
    'I personally verified F1',
    'exit code 0',
    'cost $2',
    'token=secret-value',
  ])('rejects authority or sensitive prose: %s', (text) => {
    const { packet, scope, requestId, binding } = setup();
    expect(() =>
      validateWorkerEvidence({
        packet,
        scope,
        requestId,
        response: workerResponse(binding, scope.ledger, {
          observations: [{ kind: 'observation', text, refs: [scope.ledger[0]] }],
        }),
      })
    ).toThrow('observation');
  });
  it('rejects forged or mutated packets and zero-failure passes', () => {
    const { packet, scope } = setup();
    expect(() => createEvidenceScope(structuredClone(packet), { ...scope })).toThrow('unverified');
    packet.failures.pop();
    expect(() => createEvidenceScope(packet, { ...scope })).toThrow('unverified');
    const empty = evidenceFixture('PEWORK-9002', { empty: true });
    expect(() => createEvidenceScope(empty.packet, { ...empty.identity, policyGeneration: 1 })).toThrow('incomplete');
  });
  it('rejects oversized or malformed responses and a forged controller scope', () => {
    const { packet, scope, requestId, binding } = setup();
    expect(() => validateWorkerEvidence({ packet, scope, requestId, response: 'x'.repeat(300000) })).toThrow(
      'response'
    );
    expect(() => validateWorkerEvidence({ packet, scope, requestId, response: '{' })).toThrow('json');
    expect(() =>
      validateWorkerEvidence({
        packet,
        scope: { ...scope, packetSha256: 'x' },
        requestId,
        response: workerResponse(binding, scope.ledger),
      })
    ).toThrow('scope-mismatch');
  });
});
