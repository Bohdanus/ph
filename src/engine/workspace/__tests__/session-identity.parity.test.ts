import { describe, expect, it } from 'vitest';

import { sameIdentity, type MessageIdentity } from '../../contracts/worker-protocol.ts';
import { sameEditIdentity, type EditIdentity } from '../../history/edit-admission.ts';
import {
  captureDataToken,
  checkDataToken,
  capturePresentationToken,
  checkPresentationToken,
  type SessionObservation,
} from '../session-identity.ts';

/**
 * PEWORK-291: CALL-SITE INVENTORY of hand-written identity comparisons against the session-identity tokens
 * (PEWORK-283), at origin/main ab19c4fa5. The verdict, for the sites LISTED BELOW, is "documented, no adoption of
 * the tokens": no listed site is equivalent to a token, and replacing any of them would drop checks. One site is a
 * plain duplicate of another and was folded into it (render-client now calls sameIdentity).
 *
 * SCOPE OF THE INVENTORY. It covers the places under src/engine where a worker message or an edit is matched to the
 * identity it was issued under: the worker protocol, the render worker and client, and edit admission. It is NOT an
 * inventory of the repository, and the verdict says nothing about what it did not examine: hand-written document,
 * revision and branch comparisons also exist outside src/engine (a result refused against the current state of its
 * document in useFilterDialog, useHistory, useFile, the paste path of AppKeyboardShortcuts, useSelectionClipboard,
 * the colour-replacement, patch and quick-selection tool areas, StoreContext, AutoSaveContext and history-append),
 * and engine counters that are not session identity (the per-operation generation check in render-client
 * receive(), the entry generations of the raster work scheduler, residency). Whether tokens fit any of those is
 * open. The list is a hand-kept snapshot: no test enumerates the sites, so it goes stale without a failure.
 *
 *   site                                       compares                                  on mismatch          token?
 *   worker-protocol.ts sameIdentity            sessionId, documentId, generation (===)   returns false        no
 *   render-worker-core.ts (the initialize      (uses sameIdentity)                       error reply          no
 *   branch and the check before the switch)                                              wrong-identity
 *   render-client.ts receive()                 the same triple (was inline, now uses     drops the message,   no
 *                                              sameIdentity)                             counts staleIdentity
 *   history/edit-admission.ts sameEditIdentity documentId, documentRevision,             operation is stale   partial
 *                                              branchRevision, historyIndex, layerId,    (abort or not
 *                                              layerRevision, selectionRevision,         current)
 *                                              algorithmVersion, sourceRevision (Object.is)
 *   history/edit-admission.ts Operation.sessionId  a label stamped on each operation     never compared       n/a
 *
 * WHY NO LISTED SITE MAPS. `generation` is the worker RESTART counter (a reply from an older worker is stale), not a
 * content revision; the tokens have no generation and no documentId. The edit identity's first three fields
 * (documentId, documentRevision, branchRevision) are what a data token covers, but it checks six more (history
 * cursor, layer, layer and selection revisions, algorithm, source), compares opaque values with Object.is, and
 * so ACCEPTS a value a token refuses as malformed. The tokens carry an activation epoch that none of these
 * sites has. Replacing any comparison with a token would loosen it; composing the token with the extra checks
 * would only wrap the existing comparison.
 *
 * This file pins that difference with named witnesses and an exhaustive check over a small domain, so a later
 * "just use the token" change fails here instead of silently loosening the worker protocol.
 */

type Tuple = {
  sessionId: string;
  documentId: string;
  generation: number;
  revision: number;
  branchRevision: number;
  activationEpoch: number;
};

const base: Tuple = {
  sessionId: 's1',
  documentId: 'd1',
  generation: 1,
  revision: 1,
  branchRevision: 0,
  activationEpoch: 0,
};

const asMessageIdentity = (t: Tuple): MessageIdentity => ({
  sessionId: t.sessionId,
  documentId: t.documentId,
  generation: t.generation,
});

/** The observation a provider would report for `t` as the session's current state. */
const observe = (t: Tuple, extra: Partial<SessionObservation> = {}): SessionObservation => ({
  sessionId: t.sessionId,
  revision: t.revision,
  branchRevision: t.branchRevision,
  closed: false,
  active: true,
  activationEpoch: t.activationEpoch,
  ...extra,
});

const workerAccepts = (captured: Tuple, current: Tuple): boolean =>
  sameIdentity(asMessageIdentity(captured), asMessageIdentity(current));
const dataTokenAccepts = (captured: Tuple, current: Tuple): boolean =>
  checkDataToken(captureDataToken(captured), observe(current)).ok;
const presentationTokenAccepts = (captured: Tuple, current: Tuple): boolean =>
  checkPresentationToken(capturePresentationToken(captured), observe(current)).ok;

describe('worker identity versus session tokens (PEWORK-291): witnesses', () => {
  it('a change of documentId is refused by the worker comparison and invisible to both tokens', () => {
    const current = { ...base, documentId: 'd2' };
    expect(workerAccepts(base, current)).toBe(false);
    expect(dataTokenAccepts(base, current)).toBe(true);
    expect(presentationTokenAccepts(base, current)).toBe(true);
  });

  it('a change of worker generation is refused by the worker comparison and invisible to both tokens', () => {
    const current = { ...base, generation: 2 };
    expect(workerAccepts(base, current)).toBe(false);
    expect(dataTokenAccepts(base, current)).toBe(true);
    expect(presentationTokenAccepts(base, current)).toBe(true);
  });

  it('a change of revision or branch is refused by the tokens and invisible to the worker comparison', () => {
    for (const current of [
      { ...base, revision: 2 },
      { ...base, branchRevision: 1 },
    ]) {
      expect(workerAccepts(base, current)).toBe(true);
      expect(dataTokenAccepts(base, current)).toBe(false);
      expect(presentationTokenAccepts(base, current)).toBe(false);
    }
  });

  it('an activation round trip stales a presentation token only; the worker comparison and a data token both accept', () => {
    const current = { ...base, activationEpoch: 1 };
    expect(workerAccepts(base, current)).toBe(true);
    expect(dataTokenAccepts(base, current)).toBe(true);
    expect(presentationTokenAccepts(base, current)).toBe(false);
  });

  it('a different session is refused by all three, and a closed session only by the tokens', () => {
    const other = { ...base, sessionId: 's2' };
    expect(workerAccepts(base, other)).toBe(false);
    expect(dataTokenAccepts(base, other)).toBe(false);
    expect(presentationTokenAccepts(base, other)).toBe(false);
    expect(workerAccepts(base, base)).toBe(true);
    expect(checkDataToken(captureDataToken(base), observe(base, { closed: true })).ok).toBe(false);
  });
});

describe('edit identity versus the data token (PEWORK-291): witnesses', () => {
  const edit: EditIdentity = {
    documentId: 's1',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 4,
    layerId: 'L1',
    layerRevision: 'r7',
    selectionRevision: 3,
    algorithmVersion: 2,
  };
  /** What a data token would see of an edit identity: the three fields it can express. */
  const tokenSees = (captured: EditIdentity, current: EditIdentity): boolean =>
    checkDataToken(
      captureDataToken({
        sessionId: captured.documentId,
        revision: captured.documentRevision,
        branchRevision: captured.branchRevision,
      }),
      {
        sessionId: current.documentId,
        revision: current.documentRevision,
        branchRevision: current.branchRevision,
        closed: false,
        active: true,
        activationEpoch: 0,
      }
    ).ok;

  it('agrees when the document, its revision or its branch moves', () => {
    for (const change of [{ documentId: 's2' }, { documentRevision: 2 }, { branchRevision: 1 }]) {
      const current = { ...edit, ...change };
      expect(sameEditIdentity(edit, current), JSON.stringify(change)).toBe(false);
      expect(tokenSees(edit, current), JSON.stringify(change)).toBe(false);
    }
  });

  it('a token would accept every change the other six fields detect, so replacing the comparison would loosen it', () => {
    const changes: Partial<EditIdentity>[] = [
      { historyIndex: 5 },
      { layerId: 'L2' },
      { layerRevision: 'r8' },
      { selectionRevision: 4 },
      { algorithmVersion: 3 },
      { sourceRevision: 'frozen-1' },
    ];
    for (const change of changes) {
      const current = { ...edit, ...change };
      expect(sameEditIdentity(edit, current), JSON.stringify(change)).toBe(false);
      expect(tokenSees(edit, current), JSON.stringify(change)).toBe(true);
    }
  });

  it('a revision that is not a safe integer: Object.is accepts an identical NaN, the token refuses to even be captured', () => {
    const odd = { ...edit, documentRevision: Number.NaN };
    expect(sameEditIdentity(odd, { ...odd })).toBe(true);
    expect(() => captureDataToken({ sessionId: 's1', revision: Number.NaN, branchRevision: 0 })).toThrow(RangeError);
  });
});

describe('worker identity versus session tokens (PEWORK-291): exhaustive small domain', () => {
  const domain: Tuple[] = [];
  for (const sessionId of ['s1', 's2'])
    for (const documentId of ['d1', 'd2'])
      for (const generation of [0, 1, 2])
        for (const revision of [0, 1, 2])
          for (const branchRevision of [0, 1])
            for (const activationEpoch of [0, 1])
              domain.push({ sessionId, documentId, generation, revision, branchRevision, activationEpoch });

  it('over every pair, each comparator accepts exactly the pairs its own fields say, and they disagree in the pairs the witnesses name', () => {
    expect(domain).toHaveLength(2 * 2 * 3 * 3 * 2 * 2);
    let workerOnly = 0;
    let tokenOnly = 0;
    let both = 0;
    for (const a of domain) {
      for (const b of domain) {
        const sameSession = a.sessionId === b.sessionId;
        const worker = workerAccepts(a, b);
        const data = dataTokenAccepts(a, b);
        const presentation = presentationTokenAccepts(a, b);
        // Independent oracles, written from the field lists rather than from the code under test.
        expect(worker).toBe(sameSession && a.documentId === b.documentId && a.generation === b.generation);
        expect(data).toBe(sameSession && a.revision === b.revision && a.branchRevision === b.branchRevision);
        expect(presentation).toBe(data && a.activationEpoch === b.activationEpoch);
        if (worker && !data) workerOnly++;
        else if (!worker && data) tokenOnly++;
        else if (worker && data) both++;
      }
    }
    // Both kinds of disagreement exist in volume (so the comparators are not interchangeable), and they agree in many pairs.
    expect(workerOnly).toBeGreaterThan(0);
    expect(tokenOnly).toBeGreaterThan(0);
    expect(both).toBeGreaterThan(0);
    // Derived by hand, not read off a run: per session there are 72 tuples; the worker comparison accepts 6 (document,
    // generation) classes x 12 x 12 = 864 pairs, the data token 6 (revision, branch) classes x 12 x 12 = 864, and
    // both accept 6 x 6 classes x 2 x 2 activation epochs = 144. So 720 worker-only + 720 token-only + 144 both per
    // session, times two sessions. A change to the domain or an oracle shows up here.
    expect({ workerOnly, tokenOnly, both }).toEqual({ workerOnly: 1440, tokenOnly: 1440, both: 288 });
  });
});
