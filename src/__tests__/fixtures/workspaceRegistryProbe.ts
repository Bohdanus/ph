/**
 * White-box tests previously inspected the production Workspace context's parked slices. Observe the actual
 * binding constructed by the real provider instead, without putting a privileged inspection API in production
 * or altering any of its methods. The test owns the instrumentation and must not mutate returned slices.
 */
type WorkspaceModule = typeof import('../../contexts/store-workspace.ts');
type Binding = ReturnType<WorkspaceModule['createStoreWorkspace']>;
type Key = Binding['workspace']['subscribe'];
type Owner = Readonly<{ workspace: Readonly<{ subscribe: Key }> }>;

const bindings = new WeakMap<Key, Binding>();

export function observeWorkspaceFactory(actual: WorkspaceModule): WorkspaceModule {
  return {
    ...actual,
    createStoreWorkspace(host) {
      const binding = actual.createStoreWorkspace(host);
      bindings.set(binding.workspace.subscribe, binding);
      return binding;
    },
  };
}

function bindingOf(owner: Owner): Binding {
  const binding = bindings.get(owner.workspace.subscribe);
  if (!binding) throw new Error('test has no observed workspace binding');
  return binding;
}

export function inspectWorkspaceRegistry(owner: Owner) {
  return bindingOf(owner).workspace.getSnapshot();
}

/** Exercise the private compatibility presentation gate, never exposed by the mounted facade. */
export function testPrivatePresentation(
  owner: Owner,
  token: Parameters<Binding['publishLivePresentation']>[0],
  publish: () => void
) {
  return bindingOf(owner).publishLivePresentation(token, publish);
}

export function cancelPrivateWorkspaceOperations(owner: Owner): void {
  bindingOf(owner).cancelPendingOperations();
}
