import { focusWorkspace } from '../../hooks/keyboard-ownership.ts';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useEditorWorkspace } from '../../contexts/WorkspaceContext.tsx';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { getWorkspaceLedger } from '../../contexts/open-admission-gate.ts';
import PhotoCarousel from './PhotoCarousel.tsx';
import { displayLabels } from './photoLabels.ts';
import { usePressGuard } from './pressGuard.ts';
import { thumbnailKey, useWorkspaceThumbnails } from './useWorkspaceThumbnails.ts';
import { hasPendingCrop } from '../../util/typeGuards.ts';

const SWITCH_BUSY = 'Could not switch photos. Finish the current edit and try again.';
const OPEN_BUSY = 'Could not open this photo. Finish the current edit and try again.';
const OPEN_UNCHANGED = 'Could not open this photo. It is still open and unchanged.';
const CLOSE_BUSY = 'Could not close photo. Finish the current edit and try again.';

const NOTICE =
  'border-t border-red-300 bg-red-50 py-1 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200';
// The docked panel reaches down over this row and can be widened across it (PEWORK-1421). While a notice marked
// `data-photo-notice` is up, `App.tsx` ends a full-height dock above the row, so neither covers the other. A dock that
// shares its side with the tools rail keeps its place, so the text and its control are still drawn above the panel, on
// their own background. The level stays under the header menus.
const NOTICE_TEXT = 'relative z-[6] w-fit max-w-md break-words bg-red-50 px-3 dark:bg-red-950';
const NOTICE_COLUMN = `${NOTICE_TEXT} flex flex-col items-start gap-1`;
const NOTICE_BUTTON =
  'min-h-11 rounded border border-current px-3 py-1 text-left text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500';

/** The offer made when the active photo's neighbour was refused: close that photo, and only that one, alone. */
type Offer = Readonly<{ sessionId: string; documentId: string; neighbor: string }>;

/** Mounted only with the offer, so the carousel follows the tool only while an offer is open. */
function WithPendingCrop({ children }: { children: (losesCrop: boolean) => ReactNode }) {
  const { toolArgs } = useCurrentTool();
  return children(hasPendingCrop(toolArgs));
}

export default function WorkspaceCarousel() {
  const owner = useEditorWorkspace();
  const [store] = useStore();
  const snapshot = useSyncExternalStore(
    owner.workspace.subscribe,
    owner.workspace.getSnapshot,
    owner.workspace.getSnapshot
  );
  // Read on every render: a failed release changes no snapshot. Without a ledger nothing is marked.
  const readUnfinished = () =>
    getWorkspaceLedger()
      ? owner.workspace
          .getSnapshot()
          .sessions.filter((session) => owner.releaseFailed(session.id))
          .map((session) => session.id)
          .join(' ')
      : '';
  const unfinished = useSyncExternalStore(owner.workspace.subscribe, readUnfinished, readUnfinished).split(' ');
  const [error, setError] = useState('');
  const [offer, setOffer] = useState<Offer | null>(null);
  const [retried, setRetried] = useState(0);
  const request = useRef(0);
  const opening = useRef(false);
  const pressing = usePressGuard();
  // Nothing new while memory is short: after a refused close, and in the shell that closing without a neighbour leaves.
  const thumbnails = useWorkspaceThumbnails(snapshot.sessions, offer !== null || snapshot.activeId === null);
  useEffect(
    () => () => {
      request.current++;
    },
    []
  );
  // The button that closed an unfinished photo leaves with it: keep the keyboard among the photos, or, when the row
  // left too, give it to the canvas area.
  useEffect(() => {
    if (retried === 0 || document.activeElement !== document.body) return;
    const tab = document.querySelector<HTMLElement>('[data-testid="photo-carousel"] [role="tab"][tabindex="0"]');
    if (tab) return tab.focus();
    const area = document.querySelector<HTMLElement>('[data-testid="workspace-container"]');
    if (!area) return;
    area.tabIndex = -1;
    area.focus();
  }, [retried]);

  const live = store.getCurrentState();
  // An offer is about one document while it is the active one; once that is over it does not come back.
  if (
    offer &&
    (snapshot.sessions.length < 2 || snapshot.activeId !== offer.sessionId || live.documentId !== offer.documentId)
  )
    setOffer(null);
  // With nothing active the carousel is the only way back to a parked photo, so one is enough (PEWORK-1421).
  if (snapshot.sessions.length < (snapshot.activeId === null ? 1 : 2)) return null;
  /** The active photo's own state is the live one; a parked photo's is what it was parked with. */
  const unsavedIn = (
    session: (typeof snapshot.sessions)[number],
    activeId: typeof snapshot.activeId,
    current: typeof live
  ) =>
    session.id === activeId && session.data.documentId === current.documentId
      ? current.hasUnsavedChanges
      : session.data.hasUnsavedChanges;
  const photos = snapshot.sessions.map((session) => ({
    id: session.id,
    label: session.label,
    dirty: unsavedIn(session, snapshot.activeId, live),
    unfinished: unfinished.includes(session.id),
    thumbnailUrl: thumbnails.get(thumbnailKey(session)),
  }));
  const names = displayLabels(photos);
  const nameAt = (id: string) => names[photos.findIndex((photo) => photo.id === id)]?.text ?? '';
  /** The same names, read when a request is made or settles. */
  const nameNow = (id: string) => {
    const { sessions } = owner.workspace.getSnapshot();
    return displayLabels(sessions)[sessions.findIndex((session) => session.id === id)]?.text ?? '';
  };

  /** Whether the photo has unsaved changes at this moment, by the rule the list was drawn by. */
  const unsavedNow = (id: string) => {
    const { sessions, activeId } = owner.workspace.getSnapshot();
    const session = sessions.find((one) => one.id === id);
    return session !== undefined && unsavedIn(session, activeId, store.getCurrentState());
  };

  /** Every request drops what the one before it said or offered. */
  const begin = () => {
    setError('');
    setOffer(null);
    const sequence = ++request.current;
    return {
      current: () => request.current === sequence,
      say: (message: string) => {
        if (request.current === sequence) setError(message);
      },
    };
  };

  const noMemory = (name: string, alone: boolean) =>
    `Not enough memory to open "${name}". ` +
    (alone ? 'Wait for an export to finish, then try again.' : 'Close another photo or wait for an export to finish.');

  const activate = (id: string) => {
    if (opening.current) return;
    const name = nameNow(id);
    const { current, say } = begin();
    const cannotOpen = `"${name}" could not finish closing, so it cannot be opened. Try closing it again.`;
    if (getWorkspaceLedger() && owner.releaseFailed(id)) return say(cannotOpen);

    if (owner.workspace.getSnapshot().activeId !== null) {
      void owner.workspace
        .switchTo(id)
        .then((outcome) => {
          if (outcome.ok || outcome.reason === 'already-active' || outcome.reason === 'superseded') return;
          if (outcome.reason === 'memory-denied') return say(noMemory(name, false));
          say(outcome.reason === 'no-active-session' ? OPEN_UNCHANGED : SWITCH_BUSY);
          // Let the user finish the draft which refused this switch. A
          // later request or a focus move has already chosen another owner.
          const active = store.getCurrentState();
          if (
            current() &&
            active.documentId === live.documentId &&
            active.selectionDraft.status === 'draft' &&
            document.activeElement?.getAttribute('data-photo-id') === id
          )
            focusWorkspace();
        })
        .catch(() => say(SWITCH_BUSY));
      return;
    }

    // Nothing is active: the photo's memory has to be granted first. A refusal is left for the user to act on.
    opening.current = true;
    void owner
      .activateFromShell(id)
      .then((outcome) => {
        if (outcome.ok || !current()) return;
        const { reason } = outcome;
        if (reason === 'superseded' || reason === 'closed' || reason === 'missing-target') return;
        const alone = owner.workspace.getSnapshot().sessions.length === 1;
        if (reason === 'memory-denied') say(noMemory(name, alone));
        else if (reason === 'release-failed') say(cannotOpen);
        else say(reason === 'busy' ? OPEN_BUSY : OPEN_UNCHANGED);
      })
      .catch(() => say(OPEN_UNCHANGED))
      .finally(() => {
        opening.current = false;
      });
  };

  const close = (id: string) => {
    const name = nameNow(id);
    // The press agreed to what the button said when it was drawn. A photo that has gained unsaved changes since is not
    // what a plain Close agreed to lose: it is told so, and the button that names the discard is the next press.
    const rendered = photos.find((photo) => photo.id === id);
    const unsavedNotice = `"${name}" has unsaved changes. Press Discard to close it without saving.`;
    if (unsavedNow(id) && rendered?.dirty === false) {
      const { say } = begin();
      return say(unsavedNotice);
    }
    const wasActive = owner.workspace.getSnapshot().activeId === id;
    const wasUnfinished = getWorkspaceLedger() !== null && owner.releaseFailed(id);
    const documentId = store.getCurrentState().documentId;
    const { current, say } = begin();
    let changed = false;
    void owner
      .closePhoto(id, async (record) => {
        // Asked about the photo as the owner has it at this moment, which can be later than the check above: a photo
        // that gained unsaved changes under a plain Close is not discarded, and one that was never drawn is only closed
        // when it is the unfinished one being retried.
        if (record.data.hasUnsavedChanges && rendered?.dirty !== true && !wasUnfinished) {
          changed = true;
          return 'cancel';
        }
        return rendered || wasUnfinished ? 'discard' : 'cancel';
      })
      .then((outcome) => {
        if (outcome.ok) {
          if (wasUnfinished) setRetried((count) => count + 1);
          return;
        }
        if (changed) return say(unsavedNotice);
        const { reason } = outcome;
        if (!current() || reason === 'cancelled' || reason === 'superseded') return;
        const { activeId, sessions } = owner.workspace.getSnapshot();
        const refused = reason === 'neighbor-denied' || reason === 'neighbor-failed';
        if (!refused || !wasActive || activeId !== id || sessions.length < 2 || !getWorkspaceLedger())
          return say(CLOSE_BUSY);
        // With every other photo unfinished there is nothing to go back to, so nothing is offered.
        const neighbor = owner.closeNeighbor(id);
        if (neighbor) setOffer({ sessionId: id, documentId, neighbor: nameNow(neighbor.id) });
        else say(`No other photo can be opened, so "${name}" is still open. Finish closing the others first.`);
      })
      .catch(() => {
        if (!getWorkspaceLedger() || !owner.releaseFailed(id)) return say(CLOSE_BUSY);
        // The list says it could not finish; only a failed second attempt needs saying again.
        setRetried((count) => count + 1);
        if (wasUnfinished) say(`Still could not finish closing "${name}".`);
      });
  };

  /** `named` and `namedCrop` are what the button the user pressed said would be lost. */
  const closeAlone = (made: Offer, named: boolean, namedCrop: boolean) => {
    const now = store.getCurrentState();
    if (now.documentId !== made.documentId) return setOffer(null);
    // A loss the button did not name yet: let it name it, and discard only on the next press.
    if ((now.hasUnsavedChanges && !named) || (hasPendingCrop(store.currentArgs.current) && !namedCrop))
      return setOffer({ ...made });
    const name = nameNow(made.sessionId);
    request.current++;
    setError('');
    const outcome = owner.closeActiveWithoutNeighbor(made.sessionId);
    if (!outcome.ok && (outcome.reason === 'busy' || outcome.reason === 'history-pending')) return setError(CLOSE_BUSY);
    setOffer(null);
    if (!outcome.ok && outcome.reason !== 'release-failed') setError(`Could not close "${name}". It is still open.`);
  };

  const discards = live.hasUnsavedChanges;
  const offerWording =
    offer &&
    (discards
      ? `Discard changes to "${nameAt(offer.sessionId)}" and close without opening another photo`
      : `Close "${nameAt(offer.sessionId)}" without opening another photo`);
  const stuck = photos.filter((photo) => photo.unfinished);

  // Notices come first: the row below is what the pointer rests on, so it must not move when one appears or leaves.
  return (
    <>
      {stuck.map((photo) => (
        <div key={photo.id} role="status" className={NOTICE} data-testid="unfinished-close" data-photo-notice>
          <div className={NOTICE_COLUMN}>
            <span id={`unfinished-close-${photo.id}`}>{`"${nameAt(photo.id)}": Could not finish closing`}</span>
            <button
              type="button"
              className={NOTICE_BUTTON}
              aria-describedby={`unfinished-close-${photo.id}`}
              onClick={() => close(photo.id)}
            >
              Try closing again
            </button>
          </div>
        </div>
      ))}
      {offer && offerWording && (
        <div role="alert" className={NOTICE} data-photo-notice>
          <div className={NOTICE_COLUMN}>
            <span>{`Not enough memory to open "${offer.neighbor}". "${nameAt(offer.sessionId)}" is still open.`}</span>
            <WithPendingCrop>
              {(losesCrop) => {
                const wording = offerWording + (losesCrop ? ' (the unfinished crop will be lost)' : '');
                return (
                  <button
                    type="button"
                    className={NOTICE_BUTTON}
                    {...pressing.begins(offer.sessionId, wording)}
                    onClick={(event) => {
                      if (pressing.counts(event, offer.sessionId, wording)) closeAlone(offer, discards, losesCrop);
                    }}
                  >
                    {wording}
                  </button>
                );
              }}
            </WithPendingCrop>
          </div>
        </div>
      )}
      {error && (
        <div role="alert" className={NOTICE} data-photo-notice>
          <div className={NOTICE_TEXT}>{error}</div>
        </div>
      )}
      <PhotoCarousel
        photos={photos}
        activeId={snapshot.activeId}
        onActivate={activate}
        onRequestClose={close}
        // A magnified cell rises over the row above, where its Discard must not lie over a notice's button.
        magnify={!offer && stuck.length === 0}
      />
    </>
  );
}
