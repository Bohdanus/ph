import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useStore } from './StoreContext.tsx';
import { createStoreWorkspace } from './store-workspace.ts';

export type EditorWorkspace = ReturnType<typeof createStoreWorkspace>;
const WorkspaceContext = createContext<EditorWorkspace | null>(null);

type StoreHost = { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };
function makeOwner(initial: StoreHost) {
  let current = initial;
  return {
    update(next: StoreHost) {
      current = next;
    },
    workspace: createStoreWorkspace({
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
  useEffect(() => () => workspace.cancelPendingOperations(), [workspace]);
  return <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>;
}

export function useEditorWorkspace(): EditorWorkspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('useEditorWorkspace must be used within WorkspaceProvider');
  return workspace;
}
