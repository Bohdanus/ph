import { describe, expect, it } from 'vitest';
import { checkDataToken, checkPresentationToken } from '../session-identity.ts';
import {
  captureStoreDataToken,
  captureStorePresentationToken,
  observeStoreSession,
  SINGLE_SESSION_ACTIVATION_EPOCH,
  UNINITIALIZED_DOCUMENT_ID,
} from '../store-session.ts';

const doc = (documentId: string, documentRevision = 1, branchRevision = 0) => ({
  documentId,
  documentRevision,
  branchRevision,
});

describe('store session view', () => {
  it.each([UNINITIALIZED_DOCUMENT_ID, '', undefined as unknown as string])(
    'treats %s as no session at all',
    (documentId) => {
      const state = doc(documentId);
      expect(observeStoreSession(state)).toBeNull();
      expect(captureStoreDataToken(state)).toBeNull();
      expect(captureStorePresentationToken(state)).toBeNull();
    }
  );

  it('round trips a data and a presentation token for an unchanged document', () => {
    const state = doc('doc-a', 3, 2);
    const observation = observeStoreSession(state);

    expect(checkDataToken(captureStoreDataToken(state)!, observation)).toEqual({ ok: true });
    expect(checkPresentationToken(captureStorePresentationToken(state)!, observation)).toEqual({ ok: true });
    expect(observation?.activationEpoch).toBe(SINGLE_SESSION_ACTIVATION_EPOCH);
  });

  it.each([
    ['revision', doc('doc-a', 4, 2), 'revision-changed'],
    ['branch', doc('doc-a', 3, 3), 'branch-changed'],
    ['document', doc('doc-b', 3, 2), 'other-session'],
  ])('refuses a token after the %s moved', (_name, later, reason) => {
    const token = captureStoreDataToken(doc('doc-a', 3, 2))!;

    expect(checkDataToken(token, observeStoreSession(later))).toEqual({ ok: false, reason });
  });

  it('a token captured with no document is null, never a token for the placeholder', () => {
    expect(captureStoreDataToken(doc(UNINITIALIZED_DOCUMENT_ID))).toBeNull();
  });
});
