import { describe, expect, it } from 'vitest';

import { OUTCOME } from '../lib/publication-guard.mjs';

/**
 * PEWORK-2344 test-only adapter contract. This deterministic fixture models the boundary proposed for
 * publish-main and PEWORK-2222. It does not import a publisher hook, connect to King, or prove that production
 * publication currently writes or withdraws receipts.
 *
 * Publisher result fixtures use the current publish-main shape. Receipt rows and insert CAS fields match PEWORK-2222
 * PR #379: generated `id`, `replacesReceiptId`, required `recordedBy`, accepted scope id, paired main SHAs and manifest.
 * Read-only ancestry and endpoint tree observations are explicit fixture inputs because the current publisher result
 * does not include those git objects.
 */
const SHA = /^[0-9a-f]{40}$/;
const POLICY = 'paired-main/1';
const RECORDED_BY = '4100c13c-d0e6-42f0-82cd-4a06aa6122be';
const entry = (letter) => `100644 blob ${letter.repeat(40)}`;

function storedReceipt({ id, ticket, generation, attempt = 2, manifest, status = 'published', replacesReceiptId = 0 }) {
  return {
    id,
    ticket,
    attempt,
    status,
    policy: status === 'published' ? POLICY : null,
    acceptedScopeId: status === 'published' ? generation : null,
    replacesReceiptId,
    candidateSha: status === 'published' ? 'd'.repeat(40) : null,
    originMainSha: status === 'published' ? 'b'.repeat(40) : null,
    mirrorMainSha: status === 'published' ? 'a'.repeat(40) : null,
    manifest: status === 'published' ? manifest : null,
    recordedBy: RECORDED_BY,
    note: status === 'revoked' ? 'fixture withdrawal' : null,
  };
}

function initialState() {
  return {
    currentScope: {
      ticket: 'PEWORK-7',
      generation: 4,
      attempt: 2,
      candidateSha: 'a'.repeat(40),
      baseSha: 'f'.repeat(40),
      manifest: { 'src/feature.ts': entry('a') },
      latestReceiptId: 0,
      revoked: false,
    },
    receipts: [
      storedReceipt({ id: 101, ticket: 'PEWORK-1', generation: 9, manifest: { 'src/core.ts': entry('c') } }),
      storedReceipt({ id: 102, ticket: 'PEWORK-2', generation: 3, manifest: { 'src/feature.ts': entry('d') } }),
    ],
    nextReceiptId: 103,
    quarantinedTickets: [],
  };
}

const sameManifest = (left, right) => {
  const leftPaths = Object.keys(left ?? {}).sort();
  const rightPaths = Object.keys(right ?? {}).sort();
  return (
    leftPaths.length === rightPaths.length &&
    leftPaths.every((path, index) => path === rightPaths[index] && left[path] === right[path])
  );
};

const latestReceipt = (state, ticket) =>
  state.receipts.filter((row) => row.ticket === ticket).sort((a, b) => b.id - a.id)[0] ?? null;

const latestReceiptReadbacks = (state) =>
  Object.fromEntries(
    [...new Set(state.receipts.map((row) => row.ticket))].map((ticket) => [ticket, latestReceipt(state, ticket)])
  );

function exactReceiptReadback(observed, expected) {
  return (
    observed?.id === expected.id &&
    observed.ticket === expected.ticket &&
    observed.attempt === expected.attempt &&
    observed.status === expected.status &&
    observed.policy === expected.policy &&
    observed.acceptedScopeId === expected.acceptedScopeId &&
    observed.replacesReceiptId === expected.replacesReceiptId &&
    observed.candidateSha === expected.candidateSha &&
    observed.originMainSha === expected.originMainSha &&
    observed.mirrorMainSha === expected.mirrorMainSha &&
    observed.recordedBy === expected.recordedBy &&
    observed.note === expected.note &&
    sameManifest(observed.manifest, expected.manifest)
  );
}

function isRevocationOfReceipt(observed, expected) {
  return (
    Number.isSafeInteger(observed?.id) &&
    observed.id > expected.id &&
    observed.ticket === expected.ticket &&
    observed.attempt === expected.attempt &&
    observed.status === 'revoked' &&
    observed.policy == null &&
    observed.acceptedScopeId == null &&
    observed.replacesReceiptId === expected.id &&
    observed.candidateSha == null &&
    observed.originMainSha == null &&
    observed.mirrorMainSha == null &&
    observed.manifest == null &&
    observed.recordedBy === expected.recordedBy &&
    typeof observed.note === 'string' &&
    observed.note.length > 0
  );
}

const dependentMayStart = (state, ticket) => {
  const latest = latestReceipt(state, ticket);
  return latest?.status === 'published' && !state.quarantinedTickets.includes(ticket);
};

function appendRevocation(state, row, note) {
  return {
    ...row,
    id: state.nextReceiptId,
    status: 'revoked',
    policy: null,
    acceptedScopeId: null,
    candidateSha: null,
    originMainSha: null,
    mirrorMainSha: null,
    manifest: null,
    recordedBy: RECORDED_BY,
    replacesReceiptId: row.id,
    note,
  };
}

/**
 * A non-published result cannot create a receipt, but it can still invalidate an older one. Preserve an existing
 * receipt only when a fresh exact latest-receipt readback, both actual endpoint trees and ancestry sets were read,
 * every exact required object remains, and the receipt's candidate is still an ancestor of both endpoint tips.
 * Unknown receipt, tip, or ancestry proof quarantines the ticket; known object or ancestry changes append a revocation.
 */
function reconcileExistingReceipts(
  state,
  publisherResult,
  endpointTrees,
  endpointAncestors,
  latestReceipts,
  revocationAcks
) {
  const originTip = publisherResult?.origin;
  const mirrorTip = publisherResult?.mirror;
  const originTree = SHA.test(originTip ?? '') ? endpointTrees[originTip] : null;
  const mirrorTree = SHA.test(mirrorTip ?? '') ? endpointTrees[mirrorTip] : null;
  const receipts = [...state.receipts];
  const quarantinedTickets = new Set(state.quarantinedTickets);
  let nextReceiptId = state.nextReceiptId;
  const currentIds = new Set(
    [...new Set(state.receipts.map((row) => row.ticket))].map((ticket) => latestReceipt(state, ticket).id)
  );

  for (const row of state.receipts) {
    if (!currentIds.has(row.id) || row.status !== 'published') continue;
    const observedLatest = latestReceipts?.[row.ticket];
    if (!exactReceiptReadback(observedLatest, row)) {
      if (isRevocationOfReceipt(observedLatest, row)) {
        receipts.push(observedLatest);
        nextReceiptId = Math.max(nextReceiptId, observedLatest.id + 1);
        quarantinedTickets.delete(row.ticket);
        continue;
      }
      quarantinedTickets.add(row.ticket);
      continue;
    }
    if (!originTree || !mirrorTree) {
      quarantinedTickets.add(row.ticket);
      continue;
    }
    const originAncestors = endpointAncestors?.[originTip];
    const mirrorAncestors = endpointAncestors?.[mirrorTip];
    if (!(originAncestors instanceof Set) || !(mirrorAncestors instanceof Set)) {
      quarantinedTickets.add(row.ticket);
      continue;
    }
    const objectsUnchangedAtBoth = Object.entries(row.manifest).every(
      ([path, object]) => originTree[path] === object && mirrorTree[path] === object
    );
    const candidateIsAncestorAtBoth = originAncestors.has(row.candidateSha) && mirrorAncestors.has(row.candidateSha);
    if (objectsUnchangedAtBoth && candidateIsAncestorAtBoth) {
      quarantinedTickets.delete(row.ticket);
      continue;
    }
    if (revocationAcks[row.id] === 'unknown') {
      quarantinedTickets.add(row.ticket);
      continue;
    }
    const revoked = appendRevocation(
      { ...state, nextReceiptId },
      row,
      objectsUnchangedAtBoth
        ? `receipt candidate is not an ancestor of both observed endpoints after ${publisherResult?.sha ?? 'unknown candidate'}`
        : `required path object changed on observed endpoints after ${publisherResult?.sha ?? 'unknown candidate'}`
    );
    receipts.push(revoked);
    nextReceiptId++;
    quarantinedTickets.delete(row.ticket);
  }
  return { ...state, receipts, nextReceiptId, quarantinedTickets: [...quarantinedTickets] };
}

/**
 * Stage exact append-only revocations before any Git ref write. `tree` maps paths to the complete `ls-tree` entry,
 * not a path name, so a same-name replacement spends the old receipt. An unreadable object quarantines only its
 * affected ticket and prevents the push until the proof can be reconciled.
 */
function preparePublication(state, candidate) {
  const refuse = (reason, next = state, events = []) => ({ ok: false, reason, state: next, events });
  const scope = state.currentScope;
  if (
    !scope ||
    scope.revoked ||
    scope.generation !== candidate.generation ||
    scope.attempt !== candidate.attempt ||
    scope.ticket !== candidate.ticket ||
    scope.candidateSha !== candidate.sha ||
    scope.baseSha !== candidate.baseSha ||
    !sameManifest(scope.manifest, candidate.scopeManifest)
  ) {
    return refuse('accepted scope is missing, revoked, or changed');
  }
  if (
    candidate.repository !== 'Bohdanus/ph' ||
    candidate.canonicalRepository !== 'drguz69/lightshopy.com' ||
    !SHA.test(candidate.sha ?? '') ||
    !SHA.test(candidate.baseSha ?? '') ||
    !SHA.test(candidate.beforeRefs?.origin ?? '') ||
    !SHA.test(candidate.beforeRefs?.mirror ?? '')
  ) {
    return refuse('repository, base, candidate, or current refs are not pinned');
  }
  for (const [path, object] of Object.entries(scope.manifest)) {
    if (candidate.tree[path] !== object) return refuse(`candidate no longer matches accepted scope: ${path}`);
  }

  const events = ['proof:serialize'];
  const quarantinedTickets = new Set(state.quarantinedTickets);
  const currentIds = new Set(
    [...new Set(state.receipts.map((row) => row.ticket))].map((ticket) => latestReceipt(state, ticket).id)
  );
  const receipts = [...state.receipts];
  let nextReceiptId = state.nextReceiptId;
  let unknownProof = false;

  for (const row of state.receipts) {
    if (!currentIds.has(row.id) || row.status !== 'published') continue;
    let unreadablePath = null;
    let changed = false;
    for (const [path, object] of Object.entries(row.manifest)) {
      if (candidate.unreadablePaths?.includes(path)) {
        unreadablePath = path;
        break;
      }
      if (candidate.tree[path] !== object) changed = true;
    }
    if (unreadablePath) {
      quarantinedTickets.add(row.ticket);
      unknownProof = true;
      events.push(`quarantine:${row.id}`);
      continue;
    }
    if (!changed) continue;
    events.push(`withdraw:${row.id}`);
    if (candidate.revocationAcks?.[row.id] !== 'confirmed') {
      quarantinedTickets.add(row.ticket);
      unknownProof = true;
      events.push(`quarantine:${row.id}`);
      continue;
    }
    const revoked = appendRevocation(state, row, `required path object changed before publication ${candidate.sha}`);
    revoked.id = nextReceiptId++;
    receipts.push(revoked);
  }
  events.push('proof:release');
  const next = { ...state, receipts, nextReceiptId, quarantinedTickets: [...quarantinedTickets] };
  if (unknownProof) return refuse('an affected proof read or withdrawal acknowledgement is unknown', next, events);
  events.push('publisher:push');
  return { ok: true, state: next, events };
}

/**
 * Model the only path that can plan a fresh insert: actual PUBLISHED outcome, candidate/base/scope still current,
 * candidate ancestry at both actual push endpoint tips, and exact accepted objects at both trees. Existing latest
 * receipts are rechecked for exact objects and their own candidate ancestry at those actual endpoint tips.
 */
function finishPublication(
  prepared,
  candidate,
  publisherResult,
  liveScope,
  endpointTrees,
  endpointAncestors,
  latestReceipts = {},
  revocationAcks = {}
) {
  if (!prepared.ok) return { state: prepared.state, receipt: null, reason: prepared.reason };
  let state = reconcileExistingReceipts(
    prepared.state,
    publisherResult,
    endpointTrees,
    endpointAncestors,
    latestReceipts,
    revocationAcks
  );
  const unchanged =
    liveScope &&
    !liveScope.revoked &&
    liveScope.ticket === candidate.ticket &&
    liveScope.generation === candidate.generation &&
    liveScope.attempt === candidate.attempt &&
    liveScope.candidateSha === candidate.sha &&
    liveScope.baseSha === candidate.baseSha &&
    liveScope.latestReceiptId === candidate.latestReceiptId &&
    sameManifest(liveScope.manifest, candidate.scopeManifest);
  if (
    publisherResult?.outcome !== OUTCOME.PUBLISHED ||
    publisherResult.sha !== candidate.sha ||
    publisherResult.priorMirrorSha !== candidate.beforeRefs.mirror ||
    !SHA.test(publisherResult.origin ?? '') ||
    !SHA.test(publisherResult.mirror ?? '') ||
    !unchanged
  ) {
    return { state, receipt: null, reason: 'publication is not a verified paired result for the current scope' };
  }
  const originTree = endpointTrees[publisherResult.origin];
  const mirrorTree = endpointTrees[publisherResult.mirror];
  if (!originTree || !mirrorTree) return { state, receipt: null, reason: 'a push endpoint tree is unreadable' };
  if (
    endpointAncestors[publisherResult.origin]?.has(candidate.sha) !== true ||
    endpointAncestors[publisherResult.mirror]?.has(candidate.sha) !== true
  ) {
    return { state, receipt: null, reason: 'the candidate is not an ancestor of both actual push endpoints' };
  }
  for (const [path, object] of Object.entries(liveScope.manifest)) {
    if (originTree[path] !== object || mirrorTree[path] !== object) {
      return { state, receipt: null, reason: `a paired main does not contain the accepted object: ${path}` };
    }
  }

  const fresh = {
    ticket: candidate.ticket,
    attempt: candidate.attempt,
    status: 'published',
    policy: POLICY,
    acceptedScopeId: candidate.generation,
    replacesReceiptId: candidate.latestReceiptId,
    candidateSha: candidate.sha,
    originMainSha: publisherResult.origin,
    mirrorMainSha: publisherResult.mirror,
    manifest: { ...liveScope.manifest },
    recordedBy: candidate.recordedBy,
  };
  return { state, receipt: fresh, reason: null };
}

/** A publisher exception after a ref may have moved still gets one paired endpoint observation; Git is never retried. */
async function catchPublisherAndReconcile(state, publish, observeEndpoints, revocationAcks = {}) {
  try {
    await publish();
    return { state, receipt: null, error: null, reason: 'publisher did not throw' };
  } catch (error) {
    let observation = null;
    try {
      observation = await observeEndpoints();
    } catch {
      // Missing readback is represented as an unknown endpoint and quarantined below.
    }
    const publisherResult = observation
      ? { origin: observation.origin ?? null, mirror: observation.mirror ?? null }
      : null;
    const reconciled = reconcileExistingReceipts(
      state,
      publisherResult,
      observation?.trees ?? {},
      observation?.ancestors ?? {},
      observation?.latestReceipts ?? {},
      revocationAcks
    );
    return { state: reconciled, receipt: null, error, reason: 'publisher threw after endpoint state may have changed' };
  }
}

/** The current publisher's successful result: both push destinations were read back after both legs. */
const published = (sha, origin = sha, mirror = sha, priorMirrorSha = 'c'.repeat(40)) => ({
  outcome: OUTCOME.PUBLISHED,
  sha,
  origin,
  mirror,
  priorMirrorSha,
  delivery: null,
  pushes: { origin: 1, mirror: 1 },
});

const candidateFor = (state, overrides = {}) => ({
  repository: 'Bohdanus/ph',
  canonicalRepository: 'drguz69/lightshopy.com',
  ticket: state.currentScope.ticket,
  generation: state.currentScope.generation,
  attempt: state.currentScope.attempt,
  sha: state.currentScope.candidateSha,
  baseSha: state.currentScope.baseSha,
  latestReceiptId: state.currentScope.latestReceiptId,
  beforeRefs: { origin: 'b'.repeat(40), mirror: 'c'.repeat(40) },
  scopeManifest: { ...state.currentScope.manifest },
  tree: { ...state.currentScope.manifest, 'src/core.ts': entry('c') },
  unreadablePaths: [],
  revocationAcks: Object.fromEntries(
    state.receipts
      .filter((row) => row.status === 'published' && latestReceipt(state, row.ticket)?.id === row.id)
      .map((row) => [row.id, 'confirmed'])
  ),
  recordedBy: RECORDED_BY,
  ...overrides,
});

const endpointTrees = (sha, origin = sha, mirror = sha, core = entry('c')) => ({
  [origin]: { 'src/feature.ts': entry('a'), 'src/core.ts': core },
  [mirror]: { 'src/feature.ts': entry('a'), 'src/core.ts': core },
});

const endpointAncestors = (sha, origin = sha, mirror = sha, originContains = true, mirrorContains = true) => ({
  [origin]: new Set([...(originContains ? [sha] : []), 'd'.repeat(40)]),
  [mirror]: new Set([...(mirrorContains ? [sha] : []), 'd'.repeat(40)]),
});

function receiptInsertMatches(row, item) {
  return (
    Number.isSafeInteger(row?.id) &&
    row.id > item.replacesReceiptId &&
    row.ticket === item.ticket &&
    row.attempt === item.attempt &&
    row.status === 'published' &&
    row.policy === item.policy &&
    row.acceptedScopeId === item.acceptedScopeId &&
    row.replacesReceiptId === item.replacesReceiptId &&
    row.candidateSha === item.candidateSha &&
    row.originMainSha === item.originMainSha &&
    row.mirrorMainSha === item.mirrorMainSha &&
    row.recordedBy === item.recordedBy &&
    sameManifest(row.manifest, item.manifest)
  );
}

/** This database-only retry has no Git publisher argument and cannot replay either push. */
async function recordReceiptIdempotently(item, { readLatest, write, verifyCurrentScope, verifyPairedMain }) {
  const currentProof = async () => (await verifyCurrentScope(item)) && (await verifyPairedMain(item));
  const prior = await readLatest(item.ticket);
  if (receiptInsertMatches(prior, item)) {
    return (await currentProof())
      ? { ok: true, source: 'readback', receiptId: prior.id }
      : { ok: false, reason: 'scope or paired main changed after receipt write' };
  }
  if ((prior?.id ?? 0) !== item.replacesReceiptId) {
    return { ok: false, reason: 'latest receipt changed since the CAS id was read' };
  }
  if (!(await currentProof())) return { ok: false, reason: 'scope or paired main changed before receipt write' };

  const attempt = async () => {
    try {
      return await write(item);
    } catch {
      return 'response-lost';
    }
  };
  await attempt();
  const after = await readLatest(item.ticket);
  if (receiptInsertMatches(after, item)) {
    return (await currentProof())
      ? { ok: true, source: 'readback', receiptId: after.id }
      : { ok: false, reason: 'scope or paired main changed after receipt write' };
  }
  if ((after?.id ?? 0) !== item.replacesReceiptId) {
    return { ok: false, reason: 'latest receipt changed after an unknown write outcome' };
  }
  if (!(await currentProof())) return { ok: false, reason: 'scope or paired main changed before receipt retry' };
  await attempt();
  const final = await readLatest(item.ticket);
  return receiptInsertMatches(final, item) && (await currentProof())
    ? { ok: true, source: 'readback', receiptId: final.id }
    : { ok: false, reason: 'receipt outcome remains unknown or stale' };
}

describe('PEWORK-2344 isolated publisher / dependency receipt contract', () => {
  it('appends only exact object-changed revocations before allowing a protected push', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);

    expect(staged.ok).toBe(true);
    expect(staged.events).toEqual(['proof:serialize', 'withdraw:102', 'proof:release', 'publisher:push']);
    expect(latestReceipt(staged.state, 'PEWORK-1')?.status).toBe('published');
    expect(latestReceipt(staged.state, 'PEWORK-2')).toMatchObject({
      id: 103,
      status: 'revoked',
      replacesReceiptId: 102,
      recordedBy: RECORDED_BY,
      note: expect.stringContaining(candidate.sha),
    });
  });

  it('quarantines only the receipt with an unreadable required object', () => {
    const state = initialState();
    const staged = preparePublication(state, candidateFor(state, { unreadablePaths: ['src/core.ts'] }));

    expect(staged.ok).toBe(false);
    expect(staged.events).not.toContain('publisher:push');
    expect(staged.state.quarantinedTickets).toEqual(['PEWORK-1']);
    expect(latestReceipt(staged.state, 'PEWORK-1')?.status).toBe('published');
    expect(latestReceipt(staged.state, 'PEWORK-2')?.status).toBe('revoked');
    expect(dependentMayStart(staged.state, 'PEWORK-1')).toBe(false);
  });

  it('blocks the push and affected dependent when an exact revocation acknowledgement is unknown', () => {
    const state = initialState();
    const staged = preparePublication(state, candidateFor(state, { revocationAcks: { 102: 'unknown' } }));

    expect(staged.ok).toBe(false);
    expect(staged.events).not.toContain('publisher:push');
    expect(staged.state.quarantinedTickets).toEqual(['PEWORK-2']);
    expect(latestReceipt(staged.state, 'PEWORK-2')?.id).toBe(102);
    expect(dependentMayStart(staged.state, 'PEWORK-2')).toBe(false);
  });

  it('fails closed when the affected revocation acknowledgement is missing or not exact', () => {
    for (const revocationAcks of [{}, { 102: 'success' }, { 102: false }]) {
      const state = initialState();
      const candidate = candidateFor(state, { revocationAcks });
      const staged = preparePublication(state, candidate);

      expect(staged.ok).toBe(false);
      expect(staged.events).not.toContain('publisher:push');
      expect(staged.state.quarantinedTickets).toEqual(['PEWORK-2']);
      expect(latestReceipt(staged.state, 'PEWORK-2')?.id).toBe(102);
      expect(dependentMayStart(staged.state, 'PEWORK-2')).toBe(false);
    }
  });

  it('clears lost-revocation quarantine only when a fresh exact readback proves the old receipt remains latest', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const refused = preparePublication(state, candidateFor(state, { revocationAcks: { 102: 'unknown' } }));
    const originTip = candidate.sha;
    const mirrorTip = candidate.beforeRefs.mirror;
    const trees = {
      [originTip]: { 'src/core.ts': entry('c'), 'src/feature.ts': entry('d') },
      [mirrorTip]: { 'src/core.ts': entry('c'), 'src/feature.ts': entry('d') },
    };
    const ancestors = {
      [originTip]: new Set(['d'.repeat(40)]),
      [mirrorTip]: new Set(['d'.repeat(40)]),
    };
    const reconciled = reconcileExistingReceipts(
      refused.state,
      { origin: originTip, mirror: mirrorTip },
      trees,
      ancestors,
      latestReceiptReadbacks(refused.state),
      {}
    );

    expect(refused.ok).toBe(false);
    expect(reconciled.quarantinedTickets).not.toContain('PEWORK-2');
    expect(dependentMayStart(reconciled, 'PEWORK-2')).toBe(true);
  });

  it('keeps lost-revocation quarantine resolved only as a revoked receipt when exact readback shows the write committed', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const refused = preparePublication(state, candidateFor(state, { revocationAcks: { 102: 'unknown' } }));
    const committed = appendRevocation(
      refused.state,
      latestReceipt(refused.state, 'PEWORK-2'),
      `required path object changed before publication ${candidate.sha}`
    );
    const readbacks = latestReceiptReadbacks(refused.state);
    readbacks['PEWORK-2'] = committed;
    const originTip = candidate.sha;
    const mirrorTip = candidate.beforeRefs.mirror;
    const trees = {
      [originTip]: { 'src/core.ts': entry('c'), 'src/feature.ts': entry('d') },
      [mirrorTip]: { 'src/core.ts': entry('c'), 'src/feature.ts': entry('d') },
    };
    const ancestors = {
      [originTip]: new Set(['d'.repeat(40)]),
      [mirrorTip]: new Set(['d'.repeat(40)]),
    };
    const reconciled = reconcileExistingReceipts(
      refused.state,
      { origin: originTip, mirror: mirrorTip },
      trees,
      ancestors,
      readbacks,
      {}
    );

    expect(latestReceipt(reconciled, 'PEWORK-2')).toMatchObject({
      id: committed.id,
      status: 'revoked',
      replacesReceiptId: 102,
    });
    expect(dependentMayStart(reconciled, 'PEWORK-2')).toBe(false);
  });

  it('does not reissue affected proof after partial, unknown, deferred, or moved-ref publisher results', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const results = [
      {
        outcome: OUTCOME.MIRROR_PENDING,
        sha: candidate.sha,
        reason: 'mirror push failed after origin publication',
        origin: candidate.sha,
        mirror: candidate.beforeRefs.mirror,
        disposition: 'UNKNOWN',
        pushes: { origin: 1, mirror: 1 },
      },
      {
        outcome: OUTCOME.MIRROR_PENDING,
        sha: candidate.sha,
        reason: 'final mirror endpoint readback unknown',
        disposition: 'UNKNOWN',
        phase: 'final-readback',
        pushes: { origin: 1, mirror: 1 },
      },
      {
        outcome: OUTCOME.DEFERRED,
        sha: candidate.sha,
        reason: 'origin push response and endpoint readback were lost',
        origin: candidate.beforeRefs.origin,
        mirror: candidate.beforeRefs.mirror,
        disposition: 'UNKNOWN',
        pushes: { origin: 1, mirror: 0 },
      },
      {
        outcome: OUTCOME.DEFERRED,
        sha: candidate.sha,
        reason: 'CI was not proven idle',
        origin: candidate.beforeRefs.origin,
        mirror: candidate.beforeRefs.mirror,
        pushes: { origin: 0, mirror: 0 },
      },
      {
        outcome: OUTCOME.RECONCILE,
        sha: candidate.sha,
        reason: 'origin and mirror moved',
        origin: 'b'.repeat(40),
        mirror: 'c'.repeat(40),
        pushes: { origin: 0, mirror: 0 },
      },
    ];
    for (const result of results) {
      const ended = finishPublication(
        staged,
        candidate,
        result,
        state.currentScope,
        {},
        {},
        latestReceiptReadbacks(staged.state)
      );
      expect(ended.receipt).toBeNull();
      expect(latestReceipt(ended.state, 'PEWORK-2')?.status).toBe('revoked');
    }
  });

  it.each([
    ['missing', {}],
    ['unknown', { 101: 'unknown' }],
    ['success-shaped', { 101: 'success' }],
    ['false-shaped', { 101: false }],
  ])('keeps the affected prior receipt unavailable for a %s post-publication revocation acknowledgement', (_label, revocationAcks) => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = candidate.sha;
    const mirrorTip = candidate.beforeRefs.mirror;
    const trees = endpointTrees(candidate.sha, originTip, mirrorTip);
    trees[originTip]['src/core.ts'] = entry('e');
    const partial = {
      outcome: OUTCOME.MIRROR_PENDING,
      sha: candidate.sha,
      reason: 'origin advanced; mirror push is unresolved',
      origin: originTip,
      mirror: mirrorTip,
      disposition: 'PARTIAL',
      pushes: { origin: 1, mirror: 1 },
    };
    const ended = finishPublication(
      staged,
      candidate,
      partial,
      state.currentScope,
      trees,
      endpointAncestors(candidate.sha, originTip, mirrorTip),
      latestReceiptReadbacks(staged.state),
      revocationAcks
    );

    expect(ended.receipt).toBeNull();
    expect(ended.state.quarantinedTickets).toContain('PEWORK-1');
    expect(latestReceipt(ended.state, 'PEWORK-1')).toMatchObject({ id: 101, status: 'published' });
    expect(ended.state.nextReceiptId).toBe(staged.state.nextReceiptId);
    expect(dependentMayStart(ended.state, 'PEWORK-1')).toBe(false);
  });

  it('clears partial-publication quarantine only after exact readback proves the revocation committed', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = candidate.sha;
    const mirrorTip = candidate.beforeRefs.mirror;
    const trees = endpointTrees(candidate.sha, originTip, mirrorTip);
    trees[originTip]['src/core.ts'] = entry('e');
    const partial = {
      outcome: OUTCOME.MIRROR_PENDING,
      sha: candidate.sha,
      reason: 'origin advanced; mirror push is unresolved',
      origin: originTip,
      mirror: mirrorTip,
      disposition: 'PARTIAL',
      pushes: { origin: 1, mirror: 1 },
    };
    const refused = finishPublication(
      staged,
      candidate,
      partial,
      state.currentScope,
      trees,
      endpointAncestors(candidate.sha, originTip, mirrorTip),
      latestReceiptReadbacks(staged.state),
      {}
    );
    const committed = appendRevocation(
      refused.state,
      latestReceipt(refused.state, 'PEWORK-1'),
      'confirmed from exact latest-receipt readback'
    );
    const readbacks = latestReceiptReadbacks(refused.state);
    readbacks['PEWORK-1'] = committed;
    const reconciled = reconcileExistingReceipts(
      refused.state,
      partial,
      trees,
      endpointAncestors(candidate.sha, originTip, mirrorTip),
      readbacks,
      {}
    );

    expect(refused.state.quarantinedTickets).toContain('PEWORK-1');
    expect(latestReceipt(reconciled, 'PEWORK-1')).toMatchObject({
      id: committed.id,
      status: 'revoked',
      replacesReceiptId: 101,
    });
    expect(reconciled.quarantinedTickets).not.toContain('PEWORK-1');
    expect(dependentMayStart(reconciled, 'PEWORK-1')).toBe(false);
  });

  it('withdraws an old receipt when a partial publication changed its object on one actual endpoint', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = candidate.sha;
    const mirrorTip = candidate.beforeRefs.mirror;
    const trees = endpointTrees(candidate.sha, originTip, mirrorTip);
    trees[originTip]['src/core.ts'] = entry('e');
    const partial = {
      outcome: OUTCOME.MIRROR_PENDING,
      sha: candidate.sha,
      reason: 'origin advanced; mirror push is unresolved',
      origin: originTip,
      mirror: mirrorTip,
      disposition: 'PARTIAL',
      pushes: { origin: 1, mirror: 1 },
    };
    const ended = finishPublication(
      staged,
      candidate,
      partial,
      state.currentScope,
      trees,
      endpointAncestors(candidate.sha, originTip, mirrorTip),
      latestReceiptReadbacks(staged.state),
      { 101: 'confirmed' }
    );

    expect(ended.receipt).toBeNull();
    expect(latestReceipt(ended.state, 'PEWORK-1')).toMatchObject({
      status: 'revoked',
      replacesReceiptId: 101,
      recordedBy: RECORDED_BY,
    });
    expect(dependentMayStart(ended.state, 'PEWORK-1')).toBe(false);
  });

  it('quarantines preserved receipts when a partial endpoint cannot be read back', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const partial = {
      outcome: OUTCOME.MIRROR_PENDING,
      sha: candidate.sha,
      reason: 'mirror final endpoint readback is unknown',
      disposition: 'UNKNOWN',
      phase: 'final-readback',
      pushes: { origin: 1, mirror: 1 },
    };
    const ended = finishPublication(
      staged,
      candidate,
      partial,
      state.currentScope,
      {},
      {},
      latestReceiptReadbacks(staged.state)
    );

    expect(ended.receipt).toBeNull();
    expect(latestReceipt(ended.state, 'PEWORK-1')?.status).toBe('published');
    expect(ended.state.quarantinedTickets).toContain('PEWORK-1');
    expect(dependentMayStart(ended.state, 'PEWORK-1')).toBe(false);
  });

  it('revokes an old receipt when both trees match but its candidate is not an ancestor of one observed endpoint', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = candidate.sha;
    const mirrorTip = candidate.beforeRefs.mirror;
    const ancestry = endpointAncestors(candidate.sha, originTip, mirrorTip);
    ancestry[originTip].delete('d'.repeat(40));
    const ended = finishPublication(
      staged,
      candidate,
      {
        outcome: OUTCOME.MIRROR_PENDING,
        sha: candidate.sha,
        reason: 'origin advanced; mirror push is unresolved',
        origin: originTip,
        mirror: mirrorTip,
        disposition: 'PARTIAL',
        pushes: { origin: 1, mirror: 1 },
      },
      state.currentScope,
      endpointTrees(candidate.sha, originTip, mirrorTip),
      ancestry,
      latestReceiptReadbacks(staged.state)
    );

    expect(ended.receipt).toBeNull();
    expect(latestReceipt(ended.state, 'PEWORK-1')).toMatchObject({
      status: 'revoked',
      replacesReceiptId: 101,
      note: expect.stringContaining('not an ancestor'),
    });
    expect(dependentMayStart(ended.state, 'PEWORK-1')).toBe(false);
  });

  it('reobserves endpoints after a publisher throw, quarantining unknown old proof without retrying Git', async () => {
    const state = initialState();
    let publisherCalls = 0;
    let observationCalls = 0;
    let originTip = 'b'.repeat(40);
    const result = await catchPublisherAndReconcile(
      state,
      async () => {
        publisherCalls++;
        originTip = state.currentScope.candidateSha;
        throw new Error('publisher threw after origin moved');
      },
      async () => {
        observationCalls++;
        return {
          origin: originTip,
          mirror: null,
          trees: { [originTip]: { 'src/core.ts': entry('c') } },
          ancestors: { [originTip]: new Set([state.currentScope.candidateSha, 'd'.repeat(40)]) },
        };
      }
    );

    expect(publisherCalls).toBe(1);
    expect(observationCalls).toBe(1);
    expect(result.receipt).toBeNull();
    expect(result.error).toEqual(new Error('publisher threw after origin moved'));
    expect(latestReceipt(result.state, 'PEWORK-1')?.status).toBe('published');
    expect(result.state.quarantinedTickets).toContain('PEWORK-1');
    expect(dependentMayStart(result.state, 'PEWORK-1')).toBe(false);
  });

  it('keeps a quarantined receipt blocked when endpoint proofs are present but the latest receipt readback is omitted', () => {
    const state = initialState();
    state.quarantinedTickets = ['PEWORK-1'];
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const ended = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha)
    );

    expect(ended.receipt).not.toBeNull();
    expect(latestReceipt(ended.state, 'PEWORK-1')?.status).toBe('published');
    expect(ended.state.quarantinedTickets).toContain('PEWORK-1');
    expect(dependentMayStart(ended.state, 'PEWORK-1')).toBe(false);
  });

  it('plans a fresh receipt only for the same scope generation, exact current objects, and paired ancestor tips', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const result = published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror);
    const ended = finishPublication(
      staged,
      candidate,
      result,
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    );

    expect(ended.receipt).toEqual({
      ticket: 'PEWORK-7',
      attempt: 2,
      status: 'published',
      policy: POLICY,
      acceptedScopeId: 4,
      replacesReceiptId: 0,
      candidateSha: candidate.sha,
      originMainSha: originTip,
      mirrorMainSha: candidate.sha,
      manifest: { 'src/feature.ts': entry('a') },
      recordedBy: RECORDED_BY,
    });
    expect(latestReceipt(ended.state, 'PEWORK-1')?.status).toBe('published');
    expect(latestReceipt(ended.state, 'PEWORK-2')?.status).toBe('revoked');
  });

  it('revokes an apparently unaffected old receipt if either actual endpoint changed its required object', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const trees = endpointTrees(candidate.sha, originTip, candidate.sha);
    trees[originTip]['src/core.ts'] = entry('e');
    const ended = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      trees,
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    );

    expect(ended.receipt).not.toBeNull();
    expect(latestReceipt(ended.state, 'PEWORK-1')).toMatchObject({
      status: 'revoked',
      replacesReceiptId: 101,
      recordedBy: RECORDED_BY,
    });
    expect(dependentMayStart(ended.state, 'PEWORK-1')).toBe(false);
  });

  it('refuses identical blobs at unrelated tips when candidate ancestry is absent', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const ended = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha, false, true),
      latestReceiptReadbacks(staged.state)
    );
    expect(ended.receipt).toBeNull();
    expect(ended.reason).toContain('ancestor of both');
  });

  it('refuses a stale or revoked scope, moved receipt cursor, changed main object, and old publisher snapshot', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const result = published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror);
    const trees = endpointTrees(candidate.sha, originTip, candidate.sha);
    const ancestors = endpointAncestors(candidate.sha, originTip, candidate.sha);

    expect(
      finishPublication(
        staged,
        candidate,
        result,
        { ...state.currentScope, generation: 5 },
        trees,
        ancestors,
        latestReceiptReadbacks(staged.state)
      ).receipt
    ).toBeNull();
    expect(
      finishPublication(
        staged,
        candidate,
        result,
        { ...state.currentScope, latestReceiptId: 9 },
        trees,
        ancestors,
        latestReceiptReadbacks(staged.state)
      ).receipt
    ).toBeNull();
    expect(
      finishPublication(
        staged,
        candidate,
        result,
        { ...state.currentScope, revoked: true },
        trees,
        ancestors,
        latestReceiptReadbacks(staged.state)
      ).receipt
    ).toBeNull();
    trees[originTip]['src/feature.ts'] = entry('f');
    expect(
      finishPublication(
        staged,
        candidate,
        result,
        state.currentScope,
        trees,
        ancestors,
        latestReceiptReadbacks(staged.state)
      ).receipt
    ).toBeNull();
    expect(
      finishPublication(
        staged,
        candidate,
        { ...result, priorMirrorSha: 'd'.repeat(40) },
        state.currentScope,
        endpointTrees(candidate.sha, originTip, candidate.sha),
        ancestors,
        latestReceiptReadbacks(staged.state)
      ).receipt
    ).toBeNull();
  });

  it('refuses to create a receipt when no paired publisher result exists', () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    expect(
      finishPublication(staged, candidate, null, state.currentScope, {}, {}, latestReceiptReadbacks(staged.state))
        .receipt
    ).toBeNull();
  });

  it('resolves a lost King acknowledgement by exact append-only row readback without replaying Git', async () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    let publisherCalls = 0;
    publisherCalls++;
    const originTip = 'b'.repeat(40);
    const item = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    ).receipt;
    expect(item).not.toBeNull();

    let latest = null;
    let writeCount = 0;
    const result = await recordReceiptIdempotently(item, {
      readLatest: async () => latest,
      write: async (value) => {
        writeCount++;
        latest = { ...value, id: 1 };
        throw new Error('King committed the receipt but the response was lost');
      },
      verifyCurrentScope: async () => true,
      verifyPairedMain: async () => true,
    });

    expect(result).toEqual({ ok: true, source: 'readback', receiptId: 1 });
    expect(latest).toMatchObject({
      id: 1,
      replacesReceiptId: 0,
      acceptedScopeId: 4,
      policy: POLICY,
      recordedBy: RECORDED_BY,
    });
    expect(writeCount).toBe(1);
    expect(publisherCalls).toBe(1);
  });

  it('retries only the receipt insert after proving the latest CAS id and current scope remain unchanged', async () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const item = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    ).receipt;
    let latest = null;
    let writeCount = 0;
    let publisherCalls = 1;
    const result = await recordReceiptIdempotently(item, {
      readLatest: async () => latest,
      write: async (value) => {
        writeCount++;
        if (writeCount === 2) latest = { ...value, id: 1 };
        return 'response-lost';
      },
      verifyCurrentScope: async () => true,
      verifyPairedMain: async () => true,
    });

    expect(result).toEqual({ ok: true, source: 'readback', receiptId: 1 });
    expect(writeCount).toBe(2);
    expect(publisherCalls).toBe(1);
  });

  it('stops after a lost acknowledgement if the accepted scope changed before retry', async () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const item = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    ).receipt;
    let writeCount = 0;
    let scopeChecks = 0;
    const result = await recordReceiptIdempotently(item, {
      readLatest: async () => null,
      write: async () => {
        writeCount++;
        return 'response-lost';
      },
      verifyCurrentScope: async () => ++scopeChecks === 1,
      verifyPairedMain: async () => true,
    });

    expect(result).toMatchObject({ ok: false, reason: 'scope or paired main changed before receipt retry' });
    expect(writeCount).toBe(1);
  });

  it('does not retry after another receipt advances the exact append-only CAS cursor', async () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const item = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    ).receipt;
    let writeCount = 0;
    const competing = { ...item, id: 8, candidateSha: 'e'.repeat(40) };
    const result = await recordReceiptIdempotently(item, {
      readLatest: async () => (writeCount === 0 ? null : competing),
      write: async () => {
        writeCount++;
        return 'response-lost';
      },
      verifyCurrentScope: async () => true,
      verifyPairedMain: async () => true,
    });

    expect(result).toMatchObject({ ok: false, reason: 'latest receipt changed after an unknown write outcome' });
    expect(writeCount).toBe(1);
  });

  it('does not retry a receipt insert after the paired main proof changes', async () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const item = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    ).receipt;
    let writeCount = 0;
    let pairedMainChecks = 0;
    const result = await recordReceiptIdempotently(item, {
      readLatest: async () => null,
      write: async () => {
        writeCount++;
        return 'response-lost';
      },
      verifyCurrentScope: async () => true,
      verifyPairedMain: async () => ++pairedMainChecks === 1,
    });

    expect(result).toMatchObject({ ok: false, reason: 'scope or paired main changed before receipt retry' });
    expect(writeCount).toBe(1);
    expect(pairedMainChecks).toBe(2);
  });

  it('does not accept an acknowledgement if a later revocation became the current receipt row', async () => {
    const state = initialState();
    const candidate = candidateFor(state);
    const staged = preparePublication(state, candidate);
    const originTip = 'b'.repeat(40);
    const item = finishPublication(
      staged,
      candidate,
      published(candidate.sha, originTip, candidate.sha, candidate.beforeRefs.mirror),
      state.currentScope,
      endpointTrees(candidate.sha, originTip, candidate.sha),
      endpointAncestors(candidate.sha, originTip, candidate.sha),
      latestReceiptReadbacks(staged.state)
    ).receipt;
    let writeCount = 0;
    const result = await recordReceiptIdempotently(item, {
      readLatest: async () =>
        writeCount === 0
          ? null
          : storedReceipt({
              id: 1,
              ticket: item.ticket,
              generation: item.acceptedScopeId,
              attempt: item.attempt,
              status: 'revoked',
              replacesReceiptId: item.replacesReceiptId,
            }),
      write: async () => {
        writeCount++;
        throw new Error('write response lost after a later revocation');
      },
      verifyCurrentScope: async () => true,
      verifyPairedMain: async () => true,
    });

    expect(result).toMatchObject({ ok: false, reason: 'latest receipt changed after an unknown write outcome' });
    expect(writeCount).toBe(1);
  });
});
