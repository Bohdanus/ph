import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createEvidenceAdmission,
  createKiloEvidenceInvoker,
  describeExecutionRequest,
  runCiEvidenceBatch,
} from '../lib/ci-evidence/admission.mjs';
import { validateWorkerEvidence, workerBinding } from '../lib/ci-evidence/validate.mjs';
import { runController } from '../lib/review-controller.mjs';
import { buildPacket } from '../lib/review-packet.mjs';
import { ReviewJournal } from '../lib/review-journal.mjs';
import { evidenceFixture, workerResponse } from './fixtures/ci-evidence-h2-fixture.mjs';

const opened = [];
const dirs = [];
const checks = (scope) => ({
  owned: true,
  relevant: true,
  recipeEligible: true,
  providerAvailable: true,
  capacityAvailable: true,
  adapterBounded: true,
  binding: {
    controller: 'test-agent',
    taskId: scope.taskId,
    attempt: scope.attempt,
    incidentId: scope.incidentId,
    packetSha256: scope.packetSha256,
    checkedAtMs: Date.now(),
    validUntilMs: Date.now() + 30000,
  },
});
const questionFor = (fixture) => ({
  id: 'q',
  text: 'What remains unknown?',
  public: true,
  sanitized: true,
  failureIds: [fixture.packet.failures[0].id],
});
const receipt = 'b'.repeat(64);
const reserve = (admission, item, question, checks, options = {}) =>
  admission.reserve(item, question, checks, { questionSha256: receipt, ...options });
function open(dir, clock = Date.now) {
  const journal = new ReviewJournal({ dir, host: 'test-host', agent: 'test-agent' }).open();
  opened.push(journal);
  const authority = { exclusive: true, dir, host: 'test-host', agent: 'test-agent' };
  return { journal, authority, admission: createEvidenceAdmission(journal, { authority, clock }) };
}
function setup(overrides = {}, clock = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-evidence-admission-'));
  dirs.push(dir);
  const context = open(dir, clock);
  context.admission.setPolicy({
    generation: 1,
    enabled: true,
    deadlineMs: Date.now() + 60000,
    maxCalls: 2,
    maxRepairs: 1,
    maxCallMs: 30000,
    ...overrides,
  });
  return { ...context, dir };
}
function accepted(admission, taskId, choice = null, setupMessage) {
  const fixture = evidenceFixture(taskId, { setupError: Boolean(choice?.setupKey), setupMessage });
  const item = admission.intake(fixture.packet, fixture.identity);
  const reservation = reserve(admission, item, 'question', checks(item.scope));
  expect(reservation.status).toBe('reserved');
  const binding = workerBinding(item.scope, reservation.requestId);
  const validated = validateWorkerEvidence({
    packet: fixture.packet,
    scope: item.scope,
    requestId: reservation.requestId,
    response: workerResponse(binding, item.scope.ledger),
  });
  admission.launch(reservation.requestId, receipt);
  expect(admission.accept(reservation.requestId, validated, checks(item.scope)).status).toBe('accepted');
  const result = choice
    ? admission.card(
        reservation.requestId,
        validated,
        {
          needsChoice: true,
          failure: 'Failure',
          reproduction: 'Run existing case',
          difference: 'Changed behavior',
          uncertainty: 'Cause unknown',
          decision: 'Choose a fix',
          refs: choice.setupKey
            ? [item.scope.ledger.find((id) => id.startsWith('global-error:'))]
            : [item.scope.ledger[0]],
          ...(choice.setupKey ? { setupRef: item.scope.ledger.find((id) => id.startsWith('global-error:')) } : {}),
          ...choice,
        },
        checks(item.scope)
      )
    : null;
  return { ...fixture, item, reservation, validated, result };
}
function enablePilot(admission) {
  const audit = accepted(admission, 'PEWORK-9409');
  admission.reviewAudit(
    audit.reservation.requestId,
    { reviewer: 'independent-reviewer', receiptSha256: receipt },
    checks(audit.item.scope)
  );
  admission.setPolicy({
    generation: 2,
    enabled: true,
    phase: 'pilot',
    reviewReceiptSha256: receipt,
    deadlineMs: Date.now() + 60000,
    maxCalls: 2,
    maxRepairs: 1,
    maxCallMs: 30000,
  });
}
afterEach(() => {
  for (const journal of opened.splice(0)) journal.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('single-controller CI evidence admission', () => {
  it('requires the pinned controller authority and an open journal', () => {
    const { journal, authority, admission } = setup();
    expect(() => createEvidenceAdmission(journal, { authority: { ...authority, host: 'other' } })).toThrow('authority');
    journal.close();
    expect(() =>
      admission.setPolicy({
        generation: 2,
        enabled: false,
        deadlineMs: Date.now() + 1000,
        maxCalls: 1,
        maxRepairs: 0,
        maxCallMs: 100,
      })
    ).toThrow('open controller');
  });
  it('collects and attaches deterministic observations with inference disabled', async () => {
    const { admission } = setup({ enabled: false });
    const fixture = evidenceFixture();
    const invoke = vi.fn();
    const check = vi.fn(checks);
    const results = await runCiEvidenceBatch({
      admission,
      items: [{ ...fixture, question: questionFor(fixture), checks: check }],
      invoke,
    });
    expect(results[0]).toMatchObject({ status: 'deferred', reason: 'inference-disabled' });
    expect(invoke).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect(admission.status().observations.size).toBe(1);
    expect(admission.intake(fixture.packet, fixture.identity).duplicate).toBe(true);
    admission.observe(admission.intake(fixture.packet, fixture.identity));
    expect(admission.status().observations.size).toBe(1);
  });
  it.each(['owned', 'relevant', 'recipeEligible', 'providerAvailable', 'capacityAvailable', 'adapterBounded'])(
    'defers when %s is unconfirmed',
    (field) => {
      const { admission } = setup();
      const f = evidenceFixture();
      const item = admission.intake(f.packet, f.identity);
      expect(reserve(admission, item, 'q', { ...checks(item.scope), [field]: false })).toMatchObject({
        status: 'deferred',
        reason: 'check-failed:' + field,
      });
      expect(admission.status().requests.size).toBe(0);
    }
  );
  it('reserves before invocation and validates the real controller handoff', async () => {
    const { admission, journal } = setup();
    const f = evidenceFixture();
    const invoke = vi.fn(async ({ binding, failureLedger, requestId }) => {
      expect(admission.status().requests.get(requestId).status).toBe('reserved');
      return { outcome: 'completed', response: workerResponse(binding, failureLedger) };
    });
    const summary = await runController({
      journal,
      dir: journal.dir,
      routes: [{ name: 'fake' }],
      reviewChunk: async () => {
        throw new Error('no review work');
      },
      ciEvidence: { admission, items: [{ ...f, question: questionFor(f), checks }], invoke },
    });
    expect(summary.ciEvidence[0].status).toBe('accepted');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(admission.status().cards.size).toBe(0);
  });
  it('retains unknown reservations and budget across restart', async () => {
    // Keep the reservation clock stable while the real timeout fires under CI load.
    const now = Date.now() + 1000;
    const { admission, journal, dir } = setup({ maxCallMs: 5 }, () => now);
    const f = evidenceFixture();
    const [result] = await runCiEvidenceBatch({
      admission,
      items: [{ ...f, question: questionFor(f), checks }],
      invoke: () => new Promise(() => {}),
    });
    expect(result.status).toBe('unknown');
    journal.close();
    const resumed = open(dir).admission;
    const item = resumed.intake(f.packet, f.identity);
    expect(reserve(resumed, item, 'q', checks(item.scope)).reason).toBe('controller-capacity-held');
    const prior = resumed.status().requests.get(result.requestId);
    expect(() => resumed.terminal(result.requestId, 'cancelled-confirmed', receipt)).toThrow('terminal');
    expect(() =>
      resumed.reconcileUnknown(result.requestId, {
        requestId: result.requestId,
        generation: 99,
        promptSha256: prior.promptSha256,
        confirmed: true,
        source: 'adapter-terminal-receipt',
        receiptSha256: receipt,
      })
    ).toThrow('authoritative');
    resumed.reconcileUnknown(result.requestId, {
      requestId: result.requestId,
      generation: prior.generation,
      promptSha256: prior.promptSha256,
      confirmed: true,
      source: 'adapter-terminal-receipt',
      receiptSha256: receipt,
    });
    expect(reserve(resumed, item, 'q', checks(item.scope)).reason).toBe('question-identity-conflict');
    const questionSha256 = resumed.status().requests.get(result.requestId).questionSha256;
    expect(reserve(resumed, item, 'q', checks(item.scope), { questionSha256 }).reason).toBe('duplicate-request');
    expect(resumed.status().requests.size).toBe(1);
  });
  it('rejects late policy generations and never promotes their results', async () => {
    const { admission } = setup();
    const f = evidenceFixture();
    const [result] = await runCiEvidenceBatch({
      admission,
      items: [{ ...f, question: questionFor(f), checks }],
      invoke: async ({ binding, failureLedger }) => {
        admission.setPolicy({
          generation: 2,
          enabled: false,
          deadlineMs: Date.now() + 60000,
          maxCalls: 2,
          maxRepairs: 1,
          maxCallMs: 30000,
        });
        return { outcome: 'completed', response: workerResponse(binding, failureLedger) };
      },
    });
    expect(result.status).toBe('stale');
    expect(admission.status().cards.size).toBe(0);
  });
  it('allows only one explicit repair and never resets task budget on policy change', () => {
    const { admission } = setup();
    const f = evidenceFixture();
    const item = admission.intake(f.packet, f.identity);
    const first = reserve(admission, item, 'q', checks(item.scope));
    admission.terminal(first.requestId, 'unusable', receipt);
    expect(reserve(admission, item, 'q', checks(item.scope)).reason).toBe('duplicate-request');
    const repair = reserve(admission, item, 'q', checks(item.scope), { repairOf: first.requestId });
    expect(repair.status).toBe('reserved');
    admission.terminal(repair.requestId, 'unusable', receipt);
    admission.setPolicy({
      generation: 2,
      enabled: true,
      deadlineMs: Date.now() + 60000,
      maxCalls: 2,
      maxRepairs: 1,
      maxCallMs: 30000,
    });
    expect(reserve(admission, admission.intake(f.packet, f.identity), 'q', checks(item.scope)).reason).toBe(
      'budget-exhausted'
    );
  });
  it('keeps invalid completed output auditable and permits only bounded repair', async () => {
    const { admission } = setup();
    const f = evidenceFixture();
    const [result] = await runCiEvidenceBatch({
      admission,
      items: [{ ...f, question: questionFor(f), checks }],
      invoke: async () => ({ outcome: 'completed', response: '{"verified":true}' }),
    });
    expect(result.status).toBe('unusable');
    expect(admission.status().requests.get(result.requestId).status).toBe('unusable');
    expect(admission.status().observations.size).toBe(1);
  });
  it('coalesces setup blockers, limits pending cards and pulls at most three', () => {
    const { admission } = setup();
    enablePilot(admission);
    const first = accepted(admission, 'PEWORK-9100', { setupKey: 'missing-browser' });
    const duplicate = accepted(admission, 'PEWORK-9101', { setupKey: 'missing-browser' });
    expect(duplicate.result).toMatchObject({ status: 'coalesced', id: first.result.id });
    for (let i = 2; i < 6; i++) accepted(admission, 'PEWORK-910' + i, {});
    expect(admission.status().cards.size).toBe(5);
    const f = evidenceFixture('PEWORK-9199');
    const item = admission.intake(f.packet, f.identity);
    expect(reserve(admission, item, 'q', checks(item.scope)).reason).toBe('review-queue-full');
    expect(admission.pull(3)).toHaveLength(3);
    expect(admission.pull(3)).toHaveLength(0);
    expect(() => admission.pull(4)).toThrow('limit');
    admission.close(first.result.id, 'obsolete');
    expect(admission.pull(3)).toHaveLength(1);
    expect(reserve(admission, item, 'q', checks(item.scope)).status).toBe('reserved');
  });
  it('does not coalesce different setup diagnostics under the same label', () => {
    const { admission } = setup();
    enablePilot(admission);
    const first = accepted(admission, 'PEWORK-9300', { setupKey: 'browser' }, 'browser missing');
    const second = accepted(admission, 'PEWORK-9301', { setupKey: 'browser' }, 'network unavailable');
    expect(second.result.id).not.toBe(first.result.id);
    expect(admission.status().cards.size).toBe(2);
  });
  it('never promotes model text to a decision or accepts changed evidence for a card', () => {
    const { admission } = setup();
    enablePilot(admission);
    const x = accepted(admission, 'PEWORK-9200');
    expect(admission.card(x.reservation.requestId, x.validated, null, checks(x.item.scope)).status).toBe('routine');
    expect(() =>
      admission.card(
        x.reservation.requestId,
        x.validated,
        {
          needsChoice: true,
          failure: 'a',
          reproduction: 'b',
          difference: 'c',
          uncertainty: 'd',
          decision: 'e',
          refs: ['fabricated'],
        },
        checks(x.item.scope)
      )
    ).toThrow('decision');
    expect(admission.status().cards.size).toBe(0);
    expect(describeExecutionRequest(x.item.scope, { recipeId: 'r', testId: 't' }).enabled).toBe(false);
  });
  it('honors absolute deadlines and rejects mismatched controller journals', async () => {
    const { admission, journal } = setup({ deadlineMs: Date.now() - 1 });
    const f = evidenceFixture();
    const item = admission.intake(f.packet, f.identity);
    expect(reserve(admission, item, 'q', checks(item.scope)).reason).toBe('deadline-exhausted');
    const other = setup();
    const result = await runController({
      journal,
      dir: journal.dir,
      routes: [{ name: 'fake' }],
      reviewChunk: async () => {},
      ciEvidence: { admission: other.admission, items: [] },
    });
    expect(result.ciEvidence).toEqual([{ status: 'unavailable' }]);
  });
  it('requires an independently reviewed audit before enabling pilot assist', () => {
    const { admission } = setup();
    const policy = {
      generation: 2,
      enabled: true,
      phase: 'pilot',
      deadlineMs: Date.now() + 60000,
      maxCalls: 2,
      maxRepairs: 1,
      maxCallMs: 30000,
      reviewReceiptSha256: receipt,
    };
    expect(() => admission.setPolicy(policy)).toThrow('policy');
    const x = accepted(admission, 'PEWORK-9400');
    expect(() =>
      admission.card(
        x.reservation.requestId,
        x.validated,
        {
          needsChoice: true,
          failure: 'a',
          reproduction: 'b',
          difference: 'c',
          uncertainty: 'd',
          decision: 'e',
          refs: [x.item.scope.ledger[0]],
        },
        checks(x.item.scope)
      )
    ).toThrow('pilot-policy');
    expect(() =>
      admission.reviewAudit(
        x.reservation.requestId,
        { reviewer: 'test-agent', receiptSha256: receipt },
        checks(x.item.scope)
      )
    ).toThrow('audit');
    admission.reviewAudit(
      x.reservation.requestId,
      { reviewer: 'independent-reviewer', receiptSha256: receipt },
      checks(x.item.scope)
    );
    admission.setPolicy(policy);
    expect(admission.status().policy.phase).toBe('pilot');
  });
  it('persists cooldowns across restarts without suppressing observations', () => {
    const { admission, journal, dir } = setup();
    const f = evidenceFixture();
    const item = admission.intake(f.packet, f.identity);
    const until = Date.now() + 60000;
    admission.defer('provider-cooldown', item.key, until);
    journal.close();
    const resumed = open(dir).admission;
    const again = resumed.intake(f.packet, f.identity);
    resumed.observe(again);
    expect(reserve(resumed, again, 'q', checks(again.scope))).toMatchObject({
      status: 'deferred',
      reason: 'cooldown-active',
      nextEligibleAt: until,
    });
    expect(resumed.status().requests.size).toBe(0);
    expect(resumed.status().observations.size).toBe(1);
  });
  it('requires fresh ownership for a decision card', () => {
    const { admission } = setup();
    enablePilot(admission);
    const x = accepted(admission, 'PEWORK-9201');
    expect(() =>
      admission.card(x.reservation.requestId, x.validated, null, { ...checks(x.item.scope), owned: false })
    ).toThrow('accepted-request-required');
  });
  it('rejects unexpected provider accounting and disables inference', async () => {
    const { admission } = setup();
    const f = evidenceFixture();
    const [result] = await runCiEvidenceBatch({
      admission,
      items: [{ ...f, question: questionFor(f), checks }],
      invoke: async ({ binding, failureLedger }) => ({
        outcome: 'completed',
        response: workerResponse(binding, failureLedger),
        telemetry: { provider: 'other', model: 'other', reportedCost: 1, secret: 'must-not-persist' },
      }),
    });
    expect(result.status).toBe('unusable');
    expect(admission.status().policy.enabled).toBe(false);
    expect(JSON.stringify(admission.status().requests.get(result.requestId))).not.toContain('must-not-persist');
  });
  it('never invokes the provider without an exact live route receipt', async () => {
    const adapter = vi.fn();
    const invoke = createKiloEvidenceInvoker({
      validateRoute: async () => ({ validated: true, provider: 'other' }),
      adapter,
    });
    expect((await invoke({ prompt: 'synthetic', deadlineMs: Date.now() + 1000 })).outcome).toBe('not-started');
    expect(adapter).not.toHaveBeenCalled();
  });
  it('bounds hung ownership checks before and after invocation', async () => {
    const { admission } = setup({ maxCallMs: 200 });
    const f = evidenceFixture();
    const invoke = vi.fn(async ({ binding, failureLedger }) => ({
      outcome: 'completed',
      response: workerResponse(binding, failureLedger),
    }));
    const hung = () => new Promise(() => {});
    const [before] = await runCiEvidenceBatch({
      admission,
      items: [{ ...f, question: questionFor(f), checks: hung }],
      invoke,
    });
    expect(before.status).toBe('deferred');
    expect(invoke).not.toHaveBeenCalled();
    const [after] = await runCiEvidenceBatch({
      admission,
      items: [
        { ...f, question: questionFor(f), checks: (scope, phase) => (phase === 'accept' ? hung() : checks(scope)) },
      ],
      invoke,
    });
    expect(after.status).toBe('stale');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('records invalid intake and continues to later valid evidence', async () => {
    const { admission } = setup();
    const f = evidenceFixture();
    const results = await runCiEvidenceBatch({
      admission,
      items: [{ packet: structuredClone(f.packet), identity: f.identity }, { ...f }],
    });
    expect(results.map((result) => result.status)).toEqual(['rejected', 'observed']);
    expect(admission.status().rejectedIntakes.size).toBe(1);
    expect(admission.status().observations.size).toBe(1);
  });
  it('drains existing review work before optional evidence inference', async () => {
    const { admission, journal } = setup();
    const packet = buildPacket({
      code: 'PEWORK-9500',
      attempt: 1,
      candidate: 'a'.repeat(40),
      material: 'diff --git a/a b/a\n+synthetic',
      authors: ['human:synthetic'],
    });
    journal.enqueue(packet);
    const f = evidenceFixture();
    const invoke = async ({ binding, failureLedger }) => {
      expect(journal.packet(packet.id).status).toBe('PARKED');
      return { outcome: 'completed', response: workerResponse(binding, failureLedger) };
    };
    const result = await runController({
      journal,
      dir: journal.dir,
      routes: [{ name: 'fake' }],
      reviewChunk: async () => {
        throw new Error('missing packet must be parked');
      },
      ciEvidence: { admission, items: [{ ...f, question: questionFor(f), checks }], invoke },
    });
    expect(result.ciEvidence[0].status).toBe('accepted');
  });
  it('keeps the existing controller running when optional evidence fails', async () => {
    const { admission, journal } = setup();
    const result = await runController({
      journal,
      dir: journal.dir,
      routes: [{ name: 'fake' }],
      reviewChunk: async () => {
        throw new Error('no review work');
      },
      ciEvidence: { admission, items: null },
    });
    expect(result.ciEvidence).toEqual([{ status: 'unavailable' }]);
  });
  it('fails closed on a malformed persisted terminal receipt', () => {
    const { admission, journal } = setup();
    const f = evidenceFixture();
    const item = admission.intake(f.packet, f.identity);
    const reserved = reserve(admission, item, 'q', checks(item.scope));
    admission.unknown(reserved.requestId, 'interrupted');
    journal.appendEvidenceControl({
      kind: 'terminal',
      requestId: reserved.requestId,
      outcome: 'cancelled-confirmed',
      receiptSha256: receipt,
    });
    expect(() => admission.status()).toThrow('invalid-evidence-terminal-history');
  });
  it('records measured effort with an explicit category', () => {
    const { admission } = setup();
    admission.effort('review', 123, 'review-1');
    expect(admission.status().efforts[0]).toMatchObject({ category: 'review', elapsedMs: 123 });
    expect(() => admission.effort('invented', 1, 'x')).toThrow('effort');
  });
});
