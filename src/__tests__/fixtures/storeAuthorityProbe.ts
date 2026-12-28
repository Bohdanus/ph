import type { EditorAuthority } from '../../contexts/editor-authority.ts';

export const scopes = new Set<EditorAuthority>();

export function observeStoreAuthorityFactory(actual: typeof import('../../contexts/editor-authority.ts')) {
  return {
    ...actual,
    createEditorAuthority() {
      const authority = actual.createEditorAuthority();
      const mount = authority.mount;
      const unmount = authority.unmount;
      authority.mount = () => {
        mount();
        scopes.add(authority);
      };
      authority.unmount = () => {
        scopes.delete(authority);
        unmount();
      };
      return authority;
    },
  };
}
