/**
 * Evidence-based stroke recovery decision (PEWORK-359, a slice under PEWORK-254): a pure, OPT-IN companion to
 * `decideRecovery` in `active-stroke-journal.ts`. Nothing imports it; it is not wired to the live writer, the device
 * loss state machine or edit admission, and it changes no journal byte.
 *
 * THE GAP. `decideRecovery` reads a journal whose commit began (`commit-started`) and a current revision above the
 * journal's base revision, and answers `discard-journal / already-committed`. A revision that advanced only proves
 * that SOME edit was accepted after the stroke began. If it was an unrelated edit (another tool, another window, an
 * undo and redo elsewhere), the stroke is not in the document, and discarding the journal silently loses it; and the
 * opposite mistake, restoring the pre-stroke tiles or replaying onto a document that has moved on, would overwrite
 * the newer pixels. This helper decides from explicit evidence instead of from the revision alone.
 *
 * WHAT IT DECIDES (a `verdict` of `decided` carries an unchanged `RecoveryAction`; `inconclusive` carries none):
 *  - same document and the journal is `committed`: the existing answer (discard). `basis: 'journal-committed'`.
 *  - same document, current revision == the journal's base revision: the base is proven unchanged, so the existing
 *    answer applies (restore the pre-stroke tiles, then replay; a half-written commit at the base is this case).
 *    `basis: 'unchanged-base'`.
 *  - same document, the revision advanced, and the caller found THIS stroke's accepted edit at a revision after the
 *    base and no later than the current one: the stroke is in the document, replay is suppressed (discard).
 *    `basis: 'same-stroke-edit'`. This holds whatever the journal's marker says and whatever happened after.
 *  - anything else is `inconclusive`, with a reason, and the result states `restore: false, replay: false`: the
 *    caller must neither restore nor replay over what is there, because that would overwrite newer pixels. Reasons:
 *    the identity is missing or malformed, the journal belongs to another document, the revision is behind the base,
 *    the revision advanced and the caller supplied no edit evidence, said it found no edit of this stroke, or the
 *    edit evidence is malformed, belongs to another document, or lies outside (base, current].
 *    Note the difference from `decideRecovery`, which answers `abort-and-restore` for a moved base: restoring the
 *    pre-stroke tiles onto a document that has moved on is exactly what this helper refuses to recommend.
 *
 * EVIDENCE THE REPOSITORY DOES NOT YET SUPPLY, and a future integration must (so this stays unwired for now):
 *  - The journal bytes carry the base revision, a digest of the frozen inputs and an RNG seed, but NO document or
 *    stroke identity, and the byte layout must not change. The writer therefore has to record
 *    `{ documentId, strokeId }` beside the journal (a sidecar or the history record it already writes), with a
 *    `strokeId` that is unique per stroke and stable across a device loss. The seed and the digest are not
 *    identities: two strokes can share them.
 *  - The document's history must be searchable by that `strokeId`, returning the accepted edit's `documentId` and the
 *    revision it produced, or "none". `undefined` (not asked) and `null` (asked, none found) are different evidence.
 *  - The assumption made about revisions: within one `documentId`, a revision number names one document state and
 *    only increases as edits are accepted.
 */
import { decideRecovery, type DecodedJournal, type RecoveryAction } from './active-stroke-journal.ts';

/** Which document and stroke a journal belongs to. Not stored in the journal bytes: the caller supplies it. */
export type StrokeIdentity = Readonly<{ documentId: string; strokeId: string }>;

/** The document's accepted edit attributed to a stroke, as the caller found it. */
export type AcceptedStrokeEdit = Readonly<{ documentId: string; strokeId: string; revision: number }>;

export type RecoveryEvidence = Readonly<{
  /** The identity of the journal being recovered. Both parts are required. */
  journal?: Partial<StrokeIdentity> | null;
  /** The document being recovered into. */
  documentId?: string | null;
  /**
   * The accepted edit of the journal's stroke: an object when the caller found one, `null` when it looked and found
   * none, `undefined` when it did not look. Only consulted when the revision has advanced past the base.
   */
  strokeEdit?: Partial<AcceptedStrokeEdit> | null;
}>;

export type InconclusiveReason =
  | 'missing-identity'
  | 'malformed-identity'
  | 'other-document'
  | 'revision-behind-base'
  | 'edit-provenance-missing'
  | 'unrelated-newer-edit'
  | 'malformed-edit-evidence'
  | 'inconsistent-edit-evidence';

export type EvidencedRecovery =
  | Readonly<{
      verdict: 'decided';
      basis: 'journal-committed' | 'unchanged-base' | 'same-stroke-edit';
      action: RecoveryAction;
    }>
  | Readonly<{
      verdict: 'inconclusive';
      reason: InconclusiveReason;
      /** Never restore the pre-stroke tiles: that would overwrite whatever is there now. */
      restore: false;
      /** Never replay the journal onto the current document. */
      replay: false;
    }>;

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isRevision = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff;
const inconclusive = (reason: InconclusiveReason): EvidencedRecovery => ({
  verdict: 'inconclusive',
  reason,
  restore: false,
  replay: false,
});

/**
 * What to do with `journal` after a loss, given `currentRevision` and the caller's evidence. Throws the same
 * `JournalError('invalid-journal')` as `decideRecovery` for a revision that is not a u32; evidence that is wrong in
 * any other way is an `inconclusive` answer, not an exception.
 */
export function decideRecoveryWithEvidence(
  journal: DecodedJournal,
  currentRevision: number,
  evidence?: RecoveryEvidence | null
): EvidencedRecovery {
  // The existing decision, and the check that the revision is a u32.
  const legacy = decideRecovery(journal, currentRevision);

  const journalDocumentId = evidence?.journal?.documentId;
  const journalStrokeId = evidence?.journal?.strokeId;
  const documentId = evidence?.documentId;
  const supplied = [journalDocumentId, journalStrokeId, documentId];
  if (supplied.some((id) => id === undefined || id === null)) return inconclusive('missing-identity');
  if (!supplied.every(isId)) return inconclusive('malformed-identity');
  if (journalDocumentId !== documentId) return inconclusive('other-document');

  if (journal.state === 'committed') return { verdict: 'decided', basis: 'journal-committed', action: legacy };
  if (currentRevision === journal.baseRevision) return { verdict: 'decided', basis: 'unchanged-base', action: legacy };
  if (currentRevision < journal.baseRevision) return inconclusive('revision-behind-base');

  // The revision advanced past the base: only this stroke's own accepted edit proves it is in the document.
  const edit = evidence?.strokeEdit;
  if (edit === undefined) return inconclusive('edit-provenance-missing');
  if (edit === null) return inconclusive('unrelated-newer-edit');
  // A primitive has no such properties, so it fails these checks too: no separate type test is needed.
  if (!isId(edit.documentId) || !isId(edit.strokeId) || !isRevision(edit.revision)) {
    return inconclusive('malformed-edit-evidence');
  }
  if (edit.documentId !== documentId) return inconclusive('inconsistent-edit-evidence');
  if (edit.strokeId !== journalStrokeId) return inconclusive('unrelated-newer-edit');
  if (edit.revision <= journal.baseRevision || edit.revision > currentRevision) {
    return inconclusive('inconsistent-edit-evidence');
  }
  return {
    verdict: 'decided',
    basis: 'same-stroke-edit',
    action: { action: 'discard-journal', reason: 'already-committed' },
  };
}
