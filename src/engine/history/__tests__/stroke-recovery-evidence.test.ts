import { describe, expect, it } from 'vitest';

import {
  ActiveStrokeJournal,
  FROZEN_INPUTS,
  JournalError,
  decideRecovery,
  decodeJournal,
  type DecodedJournal,
  type FrozenInputs,
  type StrokeSample,
  type ToolClass,
} from '../active-stroke-journal.ts';
import {
  decideRecoveryWithEvidence,
  type InconclusiveReason,
  type RecoveryEvidence,
} from '../stroke-recovery-evidence.ts';

/**
 * PEWORK-359: what a journal recovery may conclude from a document revision that moved. `decideRecovery` answers
 * "already committed" for any advance past the base; the helper under test asks for evidence that the advance is
 * THIS stroke's own edit, and otherwise refuses to restore or replay over what is now in the document.
 */

const BASE = 7;
const DOC = 'doc-A';
const STROKE = 'stroke-1';

const frozenFor = (tool: ToolClass): FrozenInputs =>
  Object.fromEntries(FROZEN_INPUTS[tool].map((key) => [key, key === 'rngSeed' ? 1234 : `${key}#1`]));

const sample = (i: number): StrokeSample => ({
  x: 4 + i * 0.5,
  y: 6 + i * 0.25,
  pressure: 0.5,
  azimuth: 0.1,
  altitude: 0.9,
  dt: 1 / 240,
});

type State = 'recording' | 'commit-started' | 'committed';
const journalAt = (state: State, checkpoint = false): DecodedJournal => {
  const journal = new ActiveStrokeJournal({ tool: 'smudge', baseRevision: BASE, frozen: frozenFor('smudge') });
  for (let i = 0; i < 10; i++) journal.append(sample(i));
  if (checkpoint) journal.takeCheckpoint(5);
  if (state !== 'recording') journal.beginCommit();
  if (state === 'committed') journal.markCommitted();
  return decodeJournal(journal.encode());
};

const identity = { journal: { documentId: DOC, strokeId: STROKE }, documentId: DOC } as const;
const withEdit = (revision: number, over: Record<string, unknown> = {}): RecoveryEvidence => ({
  ...identity,
  strokeEdit: { documentId: DOC, strokeId: STROKE, revision, ...over },
});
const STATES: readonly State[] = ['recording', 'commit-started', 'committed'];
const UNCOMMITTED: readonly State[] = ['recording', 'commit-started'];

const expectInconclusive = (result: ReturnType<typeof decideRecoveryWithEvidence>, reason: InconclusiveReason) => {
  expect(result).toEqual({ verdict: 'inconclusive', reason, restore: false, replay: false });
};

describe('the case on the card: base 7, commit started, revision 8', () => {
  it('decideRecovery says already committed whoever made edit 8 (the gap)', () => {
    expect(decideRecovery(journalAt('commit-started'), 8)).toEqual({
      action: 'discard-journal',
      reason: 'already-committed',
    });
  });

  it('an unrelated edit 8 is inconclusive, and the journal is neither discarded as committed nor restored or replayed', () => {
    const unrelated = withEdit(8, { strokeId: 'stroke-2' });
    expectInconclusive(decideRecoveryWithEvidence(journalAt('commit-started'), 8, unrelated), 'unrelated-newer-edit');
  });

  it("this stroke's own edit 8 suppresses the replay", () => {
    expect(decideRecoveryWithEvidence(journalAt('commit-started'), 8, withEdit(8))).toEqual({
      verdict: 'decided',
      basis: 'same-stroke-edit',
      action: { action: 'discard-journal', reason: 'already-committed' },
    });
  });
});

describe('an exact same-stroke match', () => {
  it('suppresses replay for a recording and for a commit-started journal alike', () => {
    for (const state of UNCOMMITTED) {
      expect(decideRecoveryWithEvidence(journalAt(state), 8, withEdit(8))).toMatchObject({
        verdict: 'decided',
        basis: 'same-stroke-edit',
        action: { action: 'discard-journal' },
      });
    }
  });

  it('later unrelated edits do not undo the proof: the stroke edit at 8 still proves it at current 12', () => {
    expect(decideRecoveryWithEvidence(journalAt('commit-started'), 12, withEdit(8))).toMatchObject({
      verdict: 'decided',
      basis: 'same-stroke-edit',
    });
    expect(decideRecoveryWithEvidence(journalAt('commit-started'), 12, withEdit(12))).toMatchObject({
      basis: 'same-stroke-edit',
    });
  });

  it('is exact: a stroke id differing by case, a space or one character is another stroke', () => {
    for (const other of ['Stroke-1', 'stroke-1 ', ' stroke-1', 'stroke-10', 'stroke-', 'stroke_1']) {
      expectInconclusive(
        decideRecoveryWithEvidence(journalAt('commit-started'), 8, withEdit(8, { strokeId: other })),
        'unrelated-newer-edit'
      );
    }
  });

  it('the same stroke id on another document proves nothing about this one', () => {
    expectInconclusive(
      decideRecoveryWithEvidence(journalAt('commit-started'), 8, withEdit(8, { documentId: 'doc-B' })),
      'inconsistent-edit-evidence'
    );
  });

  it('the edit must lie after the base and no later than the current revision', () => {
    const j = journalAt('commit-started');
    for (const [current, revision] of [
      [8, BASE],
      [8, BASE - 1],
      [8, 9],
      [12, 13],
      [12, 0],
    ] as const) {
      expectInconclusive(decideRecoveryWithEvidence(j, current, withEdit(revision)), 'inconsistent-edit-evidence');
    }
    for (const [current, revision] of [
      [8, 8],
      [12, 8],
      [12, 12],
      [12, 11],
    ] as const) {
      expect(decideRecoveryWithEvidence(j, current, withEdit(revision)), `${revision} of ${current}`).toMatchObject({
        basis: 'same-stroke-edit',
      });
    }
  });
});

describe('an unchanged, proven base uses the existing recovery', () => {
  it('half-written commit at the unchanged base: restore the pre-stroke tiles and replay once', () => {
    const j = journalAt('commit-started');
    const result = decideRecoveryWithEvidence(j, BASE, identity);
    expect(result).toEqual({ verdict: 'decided', basis: 'unchanged-base', action: decideRecovery(j, BASE) });
    expect(result).toMatchObject({
      action: {
        action: 'restore-then-replay',
        restore: 'pre-stroke-snapshot',
        replayFrom: 'pre-stroke-snapshot',
        samples: 10,
      },
    });
  });

  it('a recording at its base, and one with a checkpoint (replaying from it), keep the existing answer exactly', () => {
    for (const checkpoint of [false, true]) {
      const j = journalAt('recording', checkpoint);
      expect(decideRecoveryWithEvidence(j, BASE, identity)).toEqual({
        verdict: 'decided',
        basis: 'unchanged-base',
        action: decideRecovery(j, BASE),
      });
    }
    expect(decideRecoveryWithEvidence(journalAt('recording', true), BASE, identity)).toMatchObject({
      action: { replayFrom: 'checkpoint', samples: 0 },
    });
  });

  it('edit evidence is irrelevant at the base: even an edit of another stroke does not change it', () => {
    const j = journalAt('commit-started');
    expect(
      decideRecoveryWithEvidence(j, BASE, { ...identity, strokeEdit: { documentId: DOC, strokeId: 'x', revision: 3 } })
    ).toMatchObject({
      basis: 'unchanged-base',
    });
    expect(decideRecoveryWithEvidence(j, BASE, { ...identity, strokeEdit: null })).toMatchObject({
      basis: 'unchanged-base',
    });
  });
});

describe('a journal that says it is committed', () => {
  it('keeps the existing answer (nothing to replay) at any revision, once the document is the same', () => {
    for (const revision of [0, BASE - 1, BASE, BASE + 1, 100]) {
      expect(decideRecoveryWithEvidence(journalAt('committed'), revision, identity)).toEqual({
        verdict: 'decided',
        basis: 'journal-committed',
        action: { action: 'discard-journal', reason: 'already-committed' },
      });
    }
  });
});

describe('inconclusive answers say not to restore and not to replay', () => {
  it('a revision behind the base is inconclusive for every uncommitted state, where decideRecovery would abort and restore', () => {
    for (const state of UNCOMMITTED) {
      expect(decideRecovery(journalAt(state), BASE - 1)).toEqual({ action: 'abort-and-restore', reason: 'base-moved' });
      expectInconclusive(decideRecoveryWithEvidence(journalAt(state), BASE - 1, identity), 'revision-behind-base');
    }
  });

  it('a recording on a moved base is inconclusive, where decideRecovery would abort and restore over the newer pixels', () => {
    expect(decideRecovery(journalAt('recording'), 9)).toEqual({ action: 'abort-and-restore', reason: 'base-moved' });
    expectInconclusive(decideRecoveryWithEvidence(journalAt('recording'), 9, identity), 'edit-provenance-missing');
    expectInconclusive(
      decideRecoveryWithEvidence(journalAt('recording'), 9, { ...identity, strokeEdit: null }),
      'unrelated-newer-edit'
    );
  });

  it('advanced, with no edit evidence at all: the caller did not look, which is not the same as nothing found', () => {
    expectInconclusive(decideRecoveryWithEvidence(journalAt('commit-started'), 8, identity), 'edit-provenance-missing');
    expectInconclusive(
      decideRecoveryWithEvidence(journalAt('commit-started'), 8, { ...identity, strokeEdit: undefined }),
      'edit-provenance-missing'
    );
  });

  it('advanced, and the caller looked and found no edit of this stroke: an unrelated newer edit', () => {
    expectInconclusive(
      decideRecoveryWithEvidence(journalAt('commit-started'), 8, { ...identity, strokeEdit: null }),
      'unrelated-newer-edit'
    );
  });

  it('malformed edit evidence is inconclusive, never a match', () => {
    const j = journalAt('commit-started');
    const bad: unknown[] = [
      5,
      'edit',
      true,
      [],
      {},
      { documentId: DOC, strokeId: STROKE },
      { documentId: DOC, strokeId: STROKE, revision: '8' },
      { documentId: DOC, strokeId: STROKE, revision: 8.5 },
      { documentId: DOC, strokeId: STROKE, revision: -1 },
      { documentId: DOC, strokeId: STROKE, revision: Number.NaN },
      { documentId: DOC, strokeId: STROKE, revision: 2 ** 32 },
      { documentId: '', strokeId: STROKE, revision: 8 },
      { documentId: DOC, strokeId: '', revision: 8 },
      { documentId: DOC, strokeId: 5, revision: 8 },
      { documentId: ['d'], strokeId: STROKE, revision: 8 },
      { documentId: DOC, strokeId: { length: 3 }, revision: 8 },
      { documentId: undefined, strokeId: STROKE, revision: 8 },
    ];
    for (const edit of bad) {
      expectInconclusive(
        decideRecoveryWithEvidence(j, 8, { ...identity, strokeEdit: edit as never }),
        'malformed-edit-evidence'
      );
    }
  });
});

describe('identity', () => {
  const j = journalAt('commit-started');

  it('missing identity is inconclusive in every state and at every revision', () => {
    const missing: (RecoveryEvidence | null | undefined)[] = [
      undefined,
      null,
      {},
      { documentId: DOC },
      { journal: { documentId: DOC, strokeId: STROKE } },
      { journal: null, documentId: DOC },
      { journal: { documentId: DOC }, documentId: DOC },
      { journal: { strokeId: STROKE }, documentId: DOC },
      { journal: { documentId: DOC, strokeId: STROKE }, documentId: null },
      { journal: { documentId: null as never, strokeId: STROKE }, documentId: DOC },
    ];
    for (const state of STATES) {
      for (const revision of [BASE - 1, BASE, BASE + 1, 50]) {
        for (const evidence of missing) {
          expectInconclusive(decideRecoveryWithEvidence(journalAt(state), revision, evidence), 'missing-identity');
        }
      }
    }
  });

  it('a stroke id is required even where only the document id would be consulted (the card: missing positive identity)', () => {
    expectInconclusive(
      decideRecoveryWithEvidence(j, BASE, { journal: { documentId: DOC }, documentId: DOC }),
      'missing-identity'
    );
  });

  it('malformed identity (empty, not a string) is inconclusive and is not mistaken for missing', () => {
    for (const bad of ['', 5, 0, true, {}, [], ['x'], { length: 3 }, Number.NaN, Symbol('s')]) {
      for (const evidence of [
        { journal: { documentId: bad, strokeId: STROKE }, documentId: DOC },
        { journal: { documentId: DOC, strokeId: bad }, documentId: DOC },
        { journal: { documentId: DOC, strokeId: STROKE }, documentId: bad },
      ]) {
        expectInconclusive(decideRecoveryWithEvidence(j, BASE, evidence as never), 'malformed-identity');
      }
    }
  });

  it('a journal from another document is inconclusive even at the unchanged base, where decideRecovery would replay', () => {
    expect(decideRecovery(j, BASE)).toMatchObject({ action: 'restore-then-replay' });
    for (const state of STATES) {
      for (const documentId of ['doc-B', 'Doc-A', 'doc-A ', 'doc-a']) {
        expectInconclusive(
          decideRecoveryWithEvidence(journalAt(state), BASE, { ...identity, documentId }),
          'other-document'
        );
        expectInconclusive(
          decideRecoveryWithEvidence(journalAt(state), 8, { ...withEdit(8), documentId }),
          'other-document'
        );
      }
    }
  });
});

describe('what the helper leaves alone', () => {
  it('refuses a current revision that is not a u32 exactly as decideRecovery does', () => {
    for (const bad of [-1, 1.5, Number.NaN, Infinity, 2 ** 32, '8']) {
      let thrown: unknown;
      try {
        decideRecoveryWithEvidence(journalAt('recording'), bad as never, identity);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, String(bad)).toBeInstanceOf(JournalError);
      expect((thrown as JournalError).code).toBe('invalid-journal');
    }
  });

  it('does not touch the journal: the bytes decode to the same journal before and after', () => {
    const journal = new ActiveStrokeJournal({ tool: 'smudge', baseRevision: BASE, frozen: frozenFor('smudge') });
    for (let i = 0; i < 5; i++) journal.append(sample(i));
    journal.beginCommit();
    const bytes = journal.encode();
    const before = Array.from(bytes);
    const decoded = decodeJournal(bytes);
    decideRecoveryWithEvidence(decoded, 8, withEdit(8));
    decideRecoveryWithEvidence(decoded, 8, identity);
    expect(Array.from(bytes)).toEqual(before);
    expect(Array.from(journal.encode())).toEqual(before);
  });

  it('returns a result of its own: changing it does not change the journal or later answers', () => {
    const j = journalAt('commit-started');
    const first = decideRecoveryWithEvidence(j, BASE, identity) as { action: { samples: number } };
    first.action.samples = 999;
    expect(decideRecoveryWithEvidence(j, BASE, identity)).toMatchObject({ action: { samples: 10 } });
  });
});

describe('invariants over every state, revision and evidence shape', () => {
  const evidences = (revision: number): [string, RecoveryEvidence | undefined][] => [
    ['none', undefined],
    ['identity only', identity],
    ['no edit found', { ...identity, strokeEdit: null }],
    ['own edit at 8', withEdit(8)],
    ['own edit at current', withEdit(revision)],
    ['own edit at base', withEdit(BASE)],
    ['other stroke at current', withEdit(revision, { strokeId: 'other' })],
    ['own edit, other document', withEdit(revision, { documentId: 'doc-B' })],
    ['other document', { ...identity, documentId: 'doc-B' }],
    ['own edit beyond current', withEdit(revision + 1)],
  ];

  it('never recommends restore or replay over a moved document, and never discards without proof of the stroke', () => {
    let checked = 0;
    for (const state of STATES) {
      const journal = journalAt(state, state === 'recording');
      for (let revision = 0; revision <= 14; revision++) {
        for (const [label, evidence] of evidences(revision)) {
          const result = decideRecoveryWithEvidence(journal, revision, evidence);
          const where = `${state} @${revision} with ${label}`;
          if (result.verdict === 'inconclusive') {
            expect(result.restore, where).toBe(false);
            expect(result.replay, where).toBe(false);
            expect(result, where).not.toHaveProperty('action');
          } else {
            // Abort-and-restore is never recommended: it restores the pre-stroke tiles over a moved document.
            expect(result.action.action, where).not.toBe('abort-and-restore');
            if (result.action.action === 'restore-then-replay') {
              // Only on the proven, unchanged base of a journal that is not committed.
              expect(result.basis, where).toBe('unchanged-base');
              expect(revision, where).toBe(BASE);
              expect(state, where).not.toBe('committed');
            } else if (state !== 'committed') {
              // A discard of an uncommitted journal needs this stroke's own edit in (base, current].
              expect(result.basis, where).toBe('same-stroke-edit');
              expect(evidence?.strokeEdit?.strokeId, where).toBe(STROKE);
              expect(evidence?.strokeEdit?.documentId, where).toBe(DOC);
              expect(evidence?.strokeEdit?.revision, where).toBeGreaterThan(BASE);
              expect(evidence?.strokeEdit?.revision, where).toBeLessThanOrEqual(revision);
            }
          }
          checked++;
        }
      }
    }
    expect(checked).toBe(3 * 15 * 10);
  });

  it('whenever it decides on a basis other than the stroke edit, it returns exactly the existing decision', () => {
    for (const state of STATES) {
      const journal = journalAt(state);
      for (let revision = 0; revision <= 14; revision++) {
        for (const [, evidence] of evidences(revision)) {
          const result = decideRecoveryWithEvidence(journal, revision, evidence);
          if (result.verdict === 'decided' && result.basis !== 'same-stroke-edit') {
            expect(result.action).toEqual(decideRecovery(journal, revision));
          }
        }
      }
    }
  });
});

describe('evidence checks keep their documented order and boundaries (review of PEWORK-359)', () => {
  it('reports an edit that names another document AND another stroke as inconsistent evidence, the document check first', () => {
    expectInconclusive(
      decideRecoveryWithEvidence(
        journalAt('commit-started'),
        8,
        withEdit(8, { documentId: 'doc-B', strokeId: 'stroke-2' })
      ),
      'inconsistent-edit-evidence'
    );
  });

  it('accepts the largest u32 revision as this stroke’s own edit when it equals the current revision', () => {
    const result = decideRecoveryWithEvidence(journalAt('commit-started'), 0xffffffff, withEdit(0xffffffff));
    expect(result).toEqual({
      verdict: 'decided',
      basis: 'same-stroke-edit',
      action: { action: 'discard-journal', reason: 'already-committed' },
    });
  });

  it.each([-1, 1.5, Number.NaN, 0x1_0000_0000])(
    'throws invalid-journal for the revision %s before looking at any evidence, even when there is none',
    (revision) => {
      for (const evidence of [undefined, null, identity, withEdit(8)]) {
        let thrown: unknown;
        try {
          decideRecoveryWithEvidence(journalAt('recording'), revision, evidence);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(JournalError);
        expect((thrown as JournalError).code).toBe('invalid-journal');
      }
    }
  );
});
