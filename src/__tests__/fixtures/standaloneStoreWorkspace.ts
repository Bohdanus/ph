/** Test-only construction of an isolated binding over a real StoreProvider.
 * These older fault/model fixtures intentionally omit the mounted WorkspaceProvider
 * but must still use that Store's real exact-action authority. No production accessor
 * exposes the scope; this module observes construction and lifetime with Vitest.
 */
import type { EditorAuthority } from '../../contexts/editor-authority.ts';
import { createStoreWorkspace as createBinding, type StoreWorkspaceHost } from '../../contexts/store-workspace.ts';
import { scopes } from './storeAuthorityProbe.ts';

const claimedScopes = new WeakSet<EditorAuthority>();
export type { StoreWorkspaceHost };
export function createStoreWorkspace(host: StoreWorkspaceHost): ReturnType<typeof createBinding> {
  if (host.authority) return createBinding(host);
  let attached: EditorAuthority | undefined;
  function scope(): EditorAuthority {
    if (!attached) {
      // Some fixtures construct the binding before rendering their StoreProvider.
      const unclaimed = [...scopes].filter((candidate) => !claimedScopes.has(candidate));
      if (unclaimed.length !== 1)
        throw new Error('standalone workspace fixture requires exactly one unclaimed mounted Store authority');
      attached = unclaimed[0]!;
      claimedScopes.add(attached);
    }
    return attached;
  }
  const authority: EditorAuthority = {
    acquire: (intent) => scope().acquire(intent),
    idle: () => scope().idle(),
    bindWorkspace: () => scope().bindWorkspace(),
    admit: (action, state, ownerWrite) => scope().admit(action, state, ownerWrite),
    acceptParkedRelease: (action) => scope().acceptParkedRelease(action),
    mount: () => scope().mount(),
    unmount: () => scope().unmount(),
  };
  return createBinding({ ...host, authority });
}
