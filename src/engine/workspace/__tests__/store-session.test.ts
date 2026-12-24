import { describe, expect, it } from 'vitest';
import { checkPresentationToken, type PresentationToken } from '../session-identity.ts';
import {
  captureStoreDataToken,
  captureStorePresentationToken,
  checkStoreDataToken,
  checkStorePresentationToken,
  observeStoreSession,
  SINGLE_SESSION_ACTIVATION_EPOCH,
  UNINITIALIZED_DOCUMENT_ID,
  type StoreDataToken,
  type StorePresentationToken,
} from '../store-session.ts';

const doc = (documentId: string, documentRevision = 1, branchRevision = 0, historyIndex = 0) => ({
  documentId,
  documentRevision,
  branchRevision,
  historyIndex,
});

describe('store session view', () => {
  it.each([UNINITIALIZED_DOCUMENT_ID, '', undefined as unknown as string])(
    'treats %s as no session at all',
    (documentId) => {
      const state = doc(documentId);
      expect(observeStoreSession(state, SINGLE_SESSION_ACTIVATION_EPOCH)).toBeNull();
      expect(captureStoreDataToken(state)).toBeNull();
      expect(captureStorePresentationToken(state, SINGLE_SESSION_ACTIVATION_EPOCH)).toBeNull();
    }
  );

  it('round trips a data and a presentation token for an unchanged document', () => {
    const state = doc('doc-a', 3, 2, 4);
    const observation = observeStoreSession(state, 7);

    expect(checkStoreDataToken(captureStoreDataToken(state), state)).toEqual({ ok: true });
    expect(checkStorePresentationToken(captureStorePresentationToken(state, 7), state, observation)).toEqual({
      ok: true,
    });
    expect(observation?.activationEpoch).toBe(7);
  });

  it.each([
    ['revision', doc('doc-a', 4, 2, 4), 'revision-changed'],
    ['branch', doc('doc-a', 3, 3, 4), 'branch-changed'],
    ['document', doc('doc-b', 3, 2, 4), 'other-session'],
    // Undo and redo move only the cursor: the content changed, so the token is refused.
    ['history cursor (undo)', doc('doc-a', 3, 2, 3), 'revision-changed'],
    ['history cursor (redo)', doc('doc-a', 3, 2, 5), 'revision-changed'],
  ])('refuses a data token after the %s moved', (_name, later, reason) => {
    const token = captureStoreDataToken(doc('doc-a', 3, 2, 4));

    expect(checkStoreDataToken(token, later)).toEqual({ ok: false, reason });
  });

  it('refuses a presentation token taken at another activation epoch, though every store field is the same (A to B to A)', () => {
    const state = doc('doc-a', 3, 2, 4);
    const token = captureStorePresentationToken(state, 1)!;

    expect(checkStorePresentationToken(token, state, observeStoreSession(state, 3))).toEqual({
      ok: false,
      reason: 'activation-changed',
    });
  });

  it.each([
    ['null', null],
    ['a plain data token', { kind: 'data', sessionId: 'doc-a', revision: 3, branchRevision: 2 }],
    [
      'a missing cursor',
      { kind: 'store-data', data: { kind: 'data', sessionId: 'doc-a', revision: 3, branchRevision: 2 } },
    ],
    [
      'a throwing getter',
      Object.defineProperty({ kind: 'store-data' }, 'data', {
        get() {
          throw new Error('boom');
        },
      }),
    ],
  ])('fails closed on %s', (_name, token) => {
    expect(checkStoreDataToken(token as unknown as StoreDataToken, doc('doc-a', 3, 2, 4))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it.each([
    ['cursor back (undo)', doc('doc-a', 4, 2, 2), 'revision-changed'],
    ['cursor forward', doc('doc-a', 4, 2, 4), 'revision-changed'],
    ['timeline (append)', doc('doc-a', 4, 3, 4), 'branch-changed'],
    ['document revision', doc('doc-a', 5, 2, 3), 'revision-changed'],
    ['document lifetime', doc('doc-b', 4, 2, 3), 'other-session'],
  ])('refuses a presentation token after the %s moved in the same activation', (_name, later, reason) => {
    const token = captureStorePresentationToken(doc('doc-a', 4, 2, 3), 7);

    expect(checkStorePresentationToken(token, later, observeStoreSession(later, 7))).toEqual({ ok: false, reason });
    const fresh = captureStorePresentationToken(later, 7);
    expect(checkStorePresentationToken(fresh, later, observeStoreSession(later, 7))).toEqual({ ok: true });
  });

  it('a store presentation token cannot be judged by the generic check, which knows no cursor', () => {
    const state = doc('doc-a', 4, 2, 3);
    const token = captureStorePresentationToken(state, 7) as unknown as PresentationToken;

    expect(checkPresentationToken(token, observeStoreSession(state, 7))).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each([
    ['null', null],
    ['a generic presentation token', captureStorePresentationToken(doc('doc-a'), 1)!.presentation],
    ['a missing content half', { ...captureStorePresentationToken(doc('doc-a'), 1)!, content: undefined }],
    ['a missing presentation half', { ...captureStorePresentationToken(doc('doc-a'), 1)!, presentation: undefined }],
  ])('refuses %s as a store presentation token', (_name, token) => {
    const state = doc('doc-a');
    expect(
      checkStorePresentationToken(token as unknown as StorePresentationToken, state, observeStoreSession(state, 1))
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a token captured with no document is null, never a token for the placeholder', () => {
    expect(captureStoreDataToken(doc(UNINITIALIZED_DOCUMENT_ID))).toBeNull();
  });
});
