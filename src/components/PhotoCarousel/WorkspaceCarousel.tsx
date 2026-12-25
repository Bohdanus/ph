import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useEditorWorkspace } from '../../contexts/WorkspaceContext.tsx';
import { useStore } from '../../contexts/StoreContext.tsx';
import PhotoCarousel from './PhotoCarousel.tsx';

export default function WorkspaceCarousel() {
  const owner = useEditorWorkspace();
  const [store] = useStore();
  const snapshot = useSyncExternalStore(
    owner.workspace.subscribe,
    owner.workspace.getSnapshot,
    owner.workspace.getSnapshot
  );
  const [error, setError] = useState('');
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
    },
    []
  );
  // With nothing active the carousel is the only way back to a parked photo, so one is enough (PEWORK-1421).
  if (snapshot.sessions.length < (snapshot.activeId === null ? 1 : 2)) return null;
  const live = store.getCurrentState();
  const photos = snapshot.sessions.map((session) => ({
    id: session.id,
    label: session.label,
    dirty:
      session.id === snapshot.activeId && session.data.documentId === live.documentId
        ? live.hasUnsavedChanges
        : session.data.hasUnsavedChanges,
  }));
  return (
    <>
      <PhotoCarousel
        photos={photos}
        activeId={snapshot.activeId}
        onActivate={(id) => {
          const sequence = ++request.current;
          setError('');
          const fail = () => {
            if (request.current === sequence)
              setError('Could not switch photos. Finish the current edit and try again.');
          };
          void owner.workspace
            .switchTo(id)
            .then((outcome) => {
              if (outcome.ok || outcome.reason === 'already-active' || outcome.reason === 'superseded') return;
              if (outcome.reason !== 'no-active-session') fail();
              else if (request.current === sequence)
                setError('Could not open this photo. It is still open and unchanged.');
            })
            .catch(fail);
        }}
        onRequestClose={(id) => {
          const sequence = ++request.current;
          setError('');
          const fail = () => {
            if (request.current === sequence) setError('Could not close photo. Finish the current edit and try again.');
          };
          void owner
            .closePhoto(id, async () => 'discard')
            .then((outcome) => {
              if (!outcome.ok && outcome.reason !== 'cancelled' && outcome.reason !== 'superseded') fail();
            })
            .catch(fail);
        }}
      />
      {error && (
        <div
          role="alert"
          className="border-t border-red-300 bg-red-50 px-3 py-1 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          {error}
        </div>
      )}
    </>
  );
}
