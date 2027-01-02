/**
 * PEWORK-1672 (P6.5 S4b, dormant): the exact intent of one History command, sealed at the event and resolved against the accepted
 * state later.
 *
 * A click, a shortcut or a menu item means ONE row of ONE photo: the row it was made on, in the lifetime it was made in. The command
 * that answers it may wait for an earlier holder and flush a Text draft first, and both move the accepted state (a flush at a
 * non-tip cursor prunes the redo suffix). So the intent is taken in the tick of the event, as a frozen record of primitives (no row,
 * no ref, no closure that a later render or a later click could change), and it is resolved again, by the row's stable id, against
 * the accepted state the command then reads:
 *
 *  - the SAME lifetime (document id, document revision, and the registry's activation epoch, the photo still the active one) or it is
 *    `stale`: a reused row id of another photo, another activation of the same photo (A to B to A), or a replaced document never
 *    moves anything. The accepted content (cursor, branch) is NOT compared: a Text flush legitimately moves both;
 *  - the ORIGINAL row id in the accepted timeline now, or it is `missing` (pruned by the flush): never the old position, the nearest
 *    row, or the opposite action;
 *  - a request that cannot hold is refused here, before anything touches the Text draft: a toggle or a jump the timeline protects
 *    (`protected`: the opening row cannot be switched off, and a switched-off opening row has no state to show), a timeline with a
 *    row that is not one (`malformed`: a hole, a row without an id), a row id that is two rows (`ambiguous`), and two that are
 *    stricter than the Store and the legacy navigation, which act on them: a jump to the row that is already the cursor
 *    (`unchanged`, a no-op that must not commit a Text draft) and a toggle whose row is no longer as the user saw it (`stale`);
 *  - a toggle is a flip, so it pins what the user saw: the row's switched-off state at the event. A row that changed since (another
 *    writer, a flush) is refused, never flipped the other way.
 *
 * Pure: no store, no React, no write. The caller passes the accepted state it read once and the observation of the live session at
 * the registry's activation epoch (`workspace.observeLive()`), and gets a plan for `publishHistoryPlan` back. It does not replace the
 * Store's own judgement (which derives the timeline from the accepted rows); it only keeps the command from starting on an intent
 * that cannot hold.
 */
import type { SessionObservation } from '../engine/workspace/session-identity.ts';
import { OPEN_DOCUMENT_ACTION } from '../util/constants.ts';
import type { HistoryPlan, HistoryRequest } from './StoreContext.tsx';

/** What the event handler knows: the kind of command and the row it means. Anything else it holds is not the intent. */
export type HistoryAsk = Readonly<{
  kind: 'jump' | 'toggle';
  historyId: string;
  /**
   * The photo the row was picked on, when it was picked on a rendered panel: the rendered document, its revision and the activation
   * it was rendered in. An event closure of another photo, of another revision, or of an earlier activation of the same ids (A to B
   * to A) is `stale`, refused before anything is touched and never read as a command for the photo that is live now. A keyboard or
   * menu event is read fresh from the live photo and passes none.
   */
  seenDocumentId?: string;
  seenDocumentRevision?: number;
  seenActivationEpoch?: number;
  /** The branch of the timeline the row was picked on, when it was picked on a rendered one (the panel): another branch now is `stale`. */
  seenBranchRevision?: number;
  /** For a toggle picked on a rendered row: whether the row was switched off on what the user saw. Another state now is `stale`. */
  seenDisabled?: boolean;
}>;

/** The intent, as sealed: primitives only, frozen, and the lifetime it was made in. */
export type HistoryIntent = Readonly<{
  kind: 'jump' | 'toggle';
  /** The original row, by its stable id. */
  historyId: string;
  documentId: string;
  documentRevision: number;
  /** The registry's activation epoch of the photo when the event happened. */
  activationEpoch: number;
  /** For a toggle: whether the row was switched off at the event, which is what the toggle is a flip of. Null for a jump. */
  expectDisabled: boolean | null;
}>;

/** The accepted state an intent is sealed or resolved against: read once by the caller, from `getCurrentState()`. */
export type HistoryIntentView = HistoryPlan['base'];

/** Why an intent does not stand: the first thing that is wrong, in this order (the row checks run in the order listed). */
export type HistoryIntentRefusal =
  'malformed' | 'no-document' | 'stale' | 'ambiguous' | 'missing' | 'protected' | 'unchanged';

const refuse = (reason: HistoryIntentRefusal) => ({ ok: false, reason }) as const;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** The fields of a live session that this module judges by: read once, so that what was validated is what is used. */
type LiveSession = Readonly<{ sessionId: string; revision: number; branchRevision: number; activationEpoch: number }>;

/**
 * The live session of the observation, when it is a well-formed one this module may act on (anything else is no session): what the
 * wiring's stamp of a presentation judges by as well, so that there is one definition of "live".
 */
export function liveSession(observation: SessionObservation | null | undefined): LiveSession | null {
  if (observation === null || observation === undefined) return null;
  let sessionId: unknown;
  let revision: unknown;
  let branchRevision: unknown;
  let activationEpoch: unknown;
  let active: unknown;
  let closed: unknown;
  try {
    ({ sessionId, revision, branchRevision, activationEpoch, active, closed } = observation);
  } catch {
    return null;
  }
  if (!isId(sessionId) || !isCount(revision) || !isCount(branchRevision) || !isCount(activationEpoch)) return null;
  return active === true && closed === false ? { sessionId, revision, branchRevision, activationEpoch } : null;
}

/** Whether the row is one the request may act on in the timeline now; the row itself, or the refusal. */
function judgeRow(
  kind: HistoryAsk['kind'],
  historyId: string,
  view: HistoryIntentView
): Readonly<{ row: HistoryIntentView['history'][number] }> | Readonly<{ refusal: HistoryIntentRefusal }> {
  let index = -1;
  // Every row is looked at: a hole or a row without an id makes the whole timeline one the Store would throw on after the flush.
  for (let at = 0; at < view.history.length; at++) {
    const candidate: unknown = view.history[at];
    if (typeof candidate !== 'object' || candidate === null || !isId((candidate as { id?: unknown }).id))
      return { refusal: 'malformed' };
    if ((candidate as { id: string }).id !== historyId) continue;
    if (index !== -1) return { refusal: 'ambiguous' };
    index = at;
  }
  if (index === -1) return { refusal: 'missing' };
  const row = view.history[index]!;
  // The opening row is the photo itself: it cannot be switched off, and a jump to it once it is switched off has nothing to show.
  const opening = index === 0 && row.actionName === OPEN_DOCUMENT_ACTION;
  if (kind === 'toggle') return opening && !row.disabled ? { refusal: 'protected' } : { row };
  if (opening && row.disabled) return { refusal: 'protected' };
  return index === view.historyIndex ? { refusal: 'unchanged' } : { row };
}

/**
 * Seals what the event asked for, in the tick of the event, against the state and the live session it sees: a frozen record of
 * primitives, or the refusal that keeps the command from starting. The ask is read once; nothing of it is kept.
 */
export function sealHistoryIntent(
  ask: HistoryAsk,
  view: HistoryIntentView,
  observation: SessionObservation | null
): Readonly<{ ok: true; intent: HistoryIntent }> | Readonly<{ ok: false; reason: HistoryIntentRefusal }> {
  let kind: unknown;
  let historyId: unknown;
  let seenBranchRevision: unknown;
  let seenDisabled: unknown;
  let seenDocumentId: unknown;
  let seenDocumentRevision: unknown;
  let seenActivationEpoch: unknown;
  try {
    ({ kind, historyId, seenBranchRevision, seenDisabled, seenDocumentId, seenDocumentRevision, seenActivationEpoch } =
      ask);
  } catch {
    return refuse('malformed');
  }
  if ((kind !== 'jump' && kind !== 'toggle') || !isId(historyId)) return refuse('malformed');
  if (seenBranchRevision !== undefined && !isCount(seenBranchRevision)) return refuse('malformed');
  if (seenDisabled !== undefined && typeof seenDisabled !== 'boolean') return refuse('malformed');
  if (seenDocumentId !== undefined && !isId(seenDocumentId)) return refuse('malformed');
  if (seenDocumentRevision !== undefined && !isCount(seenDocumentRevision)) return refuse('malformed');
  if (seenActivationEpoch !== undefined && !isCount(seenActivationEpoch)) return refuse('malformed');
  const session = liveSession(observation);
  if (!session) return refuse('no-document');
  // The photo, revision and activation the panel was rendered in are the ones that are live now, or the event is another photo's.
  if (
    (seenDocumentId !== undefined && seenDocumentId !== session.sessionId) ||
    (seenDocumentRevision !== undefined && seenDocumentRevision !== session.revision) ||
    (seenActivationEpoch !== undefined && seenActivationEpoch !== session.activationEpoch)
  )
    return refuse('stale');
  if (
    view.documentId !== session.sessionId ||
    view.documentRevision !== session.revision ||
    view.branchRevision !== session.branchRevision
  )
    return refuse('stale');
  // The timeline the user picked the row on is not the one that is there now: the row may be another row, or gone.
  if (seenBranchRevision !== undefined && seenBranchRevision !== view.branchRevision) return refuse('stale');
  const judged = judgeRow(kind, historyId, view);
  if ('refusal' in judged) return refuse(judged.refusal);
  const disabledNow = judged.row.disabled === true;
  if (kind === 'toggle' && seenDisabled !== undefined && seenDisabled !== disabledNow) return refuse('stale');
  return {
    ok: true,
    intent: Object.freeze({
      kind,
      historyId,
      documentId: session.sessionId,
      documentRevision: session.revision,
      activationEpoch: session.activationEpoch,
      expectDisabled: kind === 'toggle' ? disabledNow : null,
    }),
  };
}

/**
 * The request the sealed intent means in the accepted state now, or the refusal. The lifetime is compared (never the cursor or the
 * branch: a Text flush moves both), then the original row by its id in the timeline as it is now.
 */
export function resolveHistoryIntent(
  intent: HistoryIntent,
  view: HistoryIntentView,
  observation: SessionObservation | null
): Readonly<{ ok: true; request: HistoryRequest }> | Readonly<{ ok: false; reason: HistoryIntentRefusal }> {
  // Each field is read once: what is validated is what is judged and what the request is made of.
  let kind: unknown;
  let historyId: unknown;
  let documentId: unknown;
  let documentRevision: unknown;
  let activationEpoch: unknown;
  let expectDisabled: unknown;
  try {
    ({ kind, historyId, documentId, documentRevision, activationEpoch, expectDisabled } = intent);
  } catch {
    return refuse('malformed');
  }
  // A record that is not what `sealHistoryIntent` makes is no intent (it is never read as a jump by default).
  if (
    (kind !== 'jump' && kind !== 'toggle') ||
    !isId(historyId) ||
    !isId(documentId) ||
    !isCount(documentRevision) ||
    !isCount(activationEpoch) ||
    (kind === 'toggle' ? typeof expectDisabled !== 'boolean' : expectDisabled !== null)
  )
    return refuse('malformed');
  const session = liveSession(observation);
  if (!session) return refuse('no-document');
  if (
    session.sessionId !== documentId ||
    session.revision !== documentRevision ||
    session.activationEpoch !== activationEpoch ||
    view.documentId !== documentId ||
    view.documentRevision !== documentRevision ||
    view.branchRevision !== session.branchRevision
  )
    return refuse('stale');
  const judged = judgeRow(kind, historyId, view);
  if ('refusal' in judged) return refuse(judged.refusal);
  // The row survived, but not as the user saw it: a toggle would flip it the other way.
  if (kind === 'toggle' && (judged.row.disabled === true) !== expectDisabled) return refuse('stale');
  return { ok: true, request: Object.freeze({ kind, historyId }) };
}

/**
 * The plan for `publishHistoryPlan`: the request the intent means, against the five things of the accepted state the caller read
 * (the rows themselves, by reference, which is what the Store's judge compares), or null when the intent does not stand. The plan
 * holds those five and nothing else of what the caller read, and neither it nor its base can be changed afterwards.
 */
export function planHistoryIntent(
  intent: HistoryIntent,
  view: HistoryIntentView,
  observation: SessionObservation | null
): HistoryPlan | null {
  const resolved = resolveHistoryIntent(intent, view, observation);
  if (!resolved.ok) return null;
  const { documentId, documentRevision, branchRevision, historyIndex, history } = view;
  return Object.freeze({
    base: Object.freeze({ documentId, documentRevision, branchRevision, historyIndex, history }),
    request: resolved.request,
  });
}
