import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useStore } from './StoreContext.tsx';
import { createStoreWorkspace } from './store-workspace.ts';
import { isDocumentGestureOpen } from '../hooks/document-gesture.ts';
import { hasFilterGalleryDraftOwners } from '../hooks/filter-gallery-draft.ts';
import { hasPendingText } from '../util/typeGuards.ts';

export type EditorWorkspace = ReturnType<typeof createStoreWorkspace>;
const WorkspaceContext = createContext<EditorWorkspace | null>(null);

type StoreHost = { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };
function makeOwner(initial: StoreHost) {
  let current = initial;
  let composing = false;
  return {
    setComposing(value: boolean) {
      composing = value;
    },
    update(next: StoreHost) {
      current = next;
    },
    workspace: createStoreWorkspace({
      canTransition: () => {
        const live = current.store.getCurrentState();
        return (
          !composing &&
          !isDocumentGestureOpen() &&
          !hasFilterGalleryDraftOwners() &&
          !hasPendingText(live.currentArgs.current) &&
          Object.keys(live.previewLayers.current).length === 0 &&
          live.selectionDraft.status === 'idle'
        );
      },
      getCurrentState: () => current.store.getCurrentState(),
      dispatch: (action) => current.dispatch(action),
    }),
  };
}

/** A single workspace binding for the lifetime of the enclosing StoreProvider. */
export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [store, dispatch] = useStore();
  const [owner] = useState(() => makeOwner({ store, dispatch }));
  useLayoutEffect(() => {
    owner.update({ store, dispatch });
  }, [owner, store, dispatch]);
  const { workspace } = owner;
  useEffect(() => {
    const start = () => owner.setComposing(true);
    const end = () => owner.setComposing(false);
    document.addEventListener('compositionstart', start, true);
    document.addEventListener('compositionend', end, true);
    return () => {
      document.removeEventListener('compositionstart', start, true);
      document.removeEventListener('compositionend', end, true);
      owner.setComposing(false);
      workspace.cancelPendingOperations();
    };
  }, [owner, workspace]);
  return <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>;
}

export function useEditorWorkspace(): EditorWorkspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('useEditorWorkspace must be used within WorkspaceProvider');
  return workspace;
}
