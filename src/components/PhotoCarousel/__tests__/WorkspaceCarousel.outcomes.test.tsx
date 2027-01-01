// Reviewer proposal for PEWORK-628 (commit 6b9798da2). Goes at src/components/PhotoCarousel/__tests__/WorkspaceCarousel.outcomes.test.tsx.
// Passes at HEAD. Kills mutants M59 (activating the photo that is already active shows an error alert) and M60 (a close request
// that the owner cancelled shows an error alert).
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { cancelPrivateWorkspaceOperations } from '../../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../../../contexts/store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = {
    base: createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
  };
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}

const handle: { owner: EditorWorkspace | null } = { owner: null };
function Harness() {
  const [, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useEffect(() => {
    handle.owner = owner;
  }, [owner]);
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') })}>Open A</button>
      <button onClick={() => owner.addPhoto({ label: 'b', payload: payload('b') })}>Open B</button>
      <WorkspaceCarousel />
    </>
  );
}

async function openTwo() {
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open A' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open B' }));
  await waitFor(() => expect(screen.getByRole('tab', { name: 'b' })).toBeInTheDocument());
}

describe('workspace carousel: outcomes that are not errors', () => {
  it('activating the photo that is already active is silent', async () => {
    await openTwo();
    fireEvent.click(screen.getByRole('tab', { name: 'b' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'b' })).toHaveAttribute('aria-selected', 'true'));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a close request cancelled by owner cleanup before it settled is silent and closes nothing', async () => {
    await openTwo();
    fireEvent.click(screen.getByRole('button', { name: 'Close a' }));
    cancelPrivateWorkspaceOperations(handle.owner!);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('tab', { name: 'a' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'b' })).toBeInTheDocument();
  });
});
