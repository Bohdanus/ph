import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import {
  UnsavedChangesProvider,
  useUnsavedChanges,
  type UnsavedChangesWorkspaceSource,
} from '../UnsavedChangesContext.tsx';
import type { ToolArgs } from '../tool-types.ts';

// PEWORK-1650: the question about discarding work is answered from the store's current state, not from the render a callback
// was handed out at. `render` is what a component that has not committed the latest edit still holds; `live` is what the
// store's synchronous reader returns. The split is a controlled schedule: the real store writes its current state before the
// consumer re-renders, and a menu handler that awaited a dialog is exactly a callback from an earlier render.

const render_ = vi.hoisted(() => ({ hasImage: true, hasUnsavedChanges: false, documentId: 'render-document' }));
const live = vi.hoisted(() => ({ hasImage: true, hasUnsavedChanges: false, documentId: 'render-document' }));
const refs = vi.hoisted(() => ({
  /** One array, as the store's current state keeps one until the timeline changes. */
  history: [] as unknown[],
  currentArgs: { current: { toolName: 'draw' } as ToolArgs },
  previewLayers: { current: {} as Record<string, unknown> },
}));

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...render_,
      ...refs,
      isWorkspaceShell: () => false,
      getCurrentState: () => ({ ...live, history: refs.history, historyIndex: 0 }),
    },
    vi.fn(),
  ],
}));

type Api = ReturnType<typeof useUnsavedChanges>;

const Probe = ({ onReady }: { onReady: (api: Api) => void }) => {
  onReady(useUnsavedChanges());
  return null;
};

function mount(workspace?: UnsavedChangesWorkspaceSource): () => Api {
  let api!: Api;
  render(
    createElement(
      UnsavedChangesProvider,
      { workspace },
      createElement(Probe, { onReady: (value: Api) => (api = value) }) as ReactNode
    )
  );
  return () => api;
}

beforeEach(() => {
  Object.assign(render_, { hasImage: true, hasUnsavedChanges: false, documentId: 'render-document' });
  Object.assign(live, { hasImage: true, hasUnsavedChanges: false, documentId: 'render-document' });
  refs.currentArgs.current = { toolName: 'draw' } as ToolArgs;
  refs.previewLayers.current = {};
});

afterEach(() => {
  vi.restoreAllMocks();
});

const unload = () => {
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

describe('the discard question is judged by the live document', () => {
  it('asks to replace a document that became dirty after the render the callback came from', async () => {
    const api = mount();
    live.hasUnsavedChanges = true;

    let outcome: Awaited<ReturnType<Api['requestReplacement']>> | undefined;
    const asked = api()
      .requestReplacement('new-document')
      .then((value) => (outcome = value));
    expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
    expect(outcome).toBeUndefined();
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await act(async () => {
      await asked;
    });

    expect(outcome).toBeNull();
  });

  it('asks the same of confirmDiscard', async () => {
    const api = mount();
    live.hasUnsavedChanges = true;

    const asked = api().confirmDiscard('open-document');
    expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await expect(asked).resolves.toBe(false);
  });

  it('control: a document that is clean now is not asked about, however the render saw it', async () => {
    // The render the callback came from still says dirty: it is set BEFORE the provider mounts, so it is what the render holds.
    Object.assign(render_, { hasUnsavedChanges: true });
    const api = mount();

    await expect(api().confirmDiscard('new-document')).resolves.toBe(true);
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('applies the approval when the user agrees about the document as it is now', async () => {
    const api = mount();
    live.hasUnsavedChanges = true;

    const asked = api().requestReplacement('new-document');
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
    const approval = await asked;

    expect(approval).not.toBeNull();
    expect(approval?.isCurrent()).toBe(true);
  });
});

// PEWORK-1642 (PEMSG-7141): a yes to discarding a document is about THAT document. The mock gives the live state one history array, one
// cursor and no revision change, so the id is the only thing that tells photo A from photo B here, as it is for two dirty photos opened
// at the same revision with the same timeline object.
describe('an approval to replace is about the document it was given for', () => {
  async function approveDirty(api: () => Api) {
    live.hasUnsavedChanges = true;
    const asked = api().requestReplacement('new-document');
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
    const approval = await asked;
    expect(approval).not.toBeNull();
    return approval!;
  }

  it('control: stays current while the same document is live', async () => {
    const api = mount();
    const approval = await approveDirty(api);

    expect(approval.isCurrent()).toBe(true);
  });

  it('is not current once a different dirty document, at the same revision, history and cursor, is live', async () => {
    const api = mount();
    const approval = await approveDirty(api);

    live.documentId = 'another-photo';

    expect(live.hasUnsavedChanges).toBe(true);
    expect(approval.isCurrent()).toBe(false);
  });

  it('asks again about the other document, keeps nothing when that is declined, and is current for it only once it is agreed', async () => {
    const api = mount();
    const approval = await approveDirty(api);
    live.documentId = 'another-photo';

    let declined: boolean | undefined;
    const renewing = approval.renew().then((value) => (declined = value));
    expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
    expect(declined).toBeUndefined();
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await act(async () => {
      await renewing;
    });
    expect(declined).toBe(false);
    expect(approval.isCurrent()).toBe(false);

    let agreed: boolean | undefined;
    const again = approval.renew().then((value) => (agreed = value));
    fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
    await act(async () => {
      await again;
    });
    expect(agreed).toBe(true);
    expect(approval.isCurrent()).toBe(true);

    // The agreement is now about the other document: the first one is not current under it.
    live.documentId = 'render-document';
    expect(approval.isCurrent()).toBe(false);
  });
});

describe('the unload guard reads one live snapshot', () => {
  it('prevents unload for a document that became dirty after the render, in the same document', () => {
    mount();
    live.hasUnsavedChanges = true;

    expect(unload()).toBe(true);
  });

  it('does not prevent unload for a document that is clean now', () => {
    // The render still says dirty (set before the provider mounts); the live store says clean.
    Object.assign(render_, { hasUnsavedChanges: true });
    mount();

    expect(unload()).toBe(false);
  });

  const twoPhotos = (activeDocumentId: string): UnsavedChangesWorkspaceSource => ({
    getSnapshot: () => ({
      activeId: 'session-b',
      sessions: [
        { id: 'session-a', data: { documentId: 'a', hasImage: true, hasUnsavedChanges: false } },
        // The active slice lags the live store: it can still say dirty after the live flags read clean.
        { id: 'session-b', data: { documentId: activeDocumentId, hasImage: true, hasUnsavedChanges: true } },
      ],
    }),
  });

  it('judges a switch in flight by the live id: the live photo is not the active session, so the active slice counts', () => {
    // The render names photo B, the active session, so a reader that took its id from the render sees no switch; the live
    // store already shows A.
    Object.assign(render_, { documentId: 'b' });
    Object.assign(live, { documentId: 'a' });
    mount(twoPhotos('b'));

    expect(unload()).toBe(true);
  });

  it('does not take the render for the live id: the live photo is the active session, whatever the render names', () => {
    // The render still names photo A; the store has already made B live, and B is the active session, clean as the live
    // flags read. The lagging dirty slice is the live photo's own and is not judged.
    Object.assign(render_, { documentId: 'a' });
    Object.assign(live, { documentId: 'b' });
    mount(twoPhotos('b'));

    expect(unload()).toBe(false);
  });
});

describe('one question at a time', () => {
  it('refuses a second command while the first one is being asked, even when the document reads clean', async () => {
    const api = mount();
    live.hasUnsavedChanges = true;
    const first = api().confirmDiscard('open-document');
    expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();

    // The document reads clean to the second caller, as it can through a stale render.
    live.hasUnsavedChanges = false;
    await expect(api().confirmDiscard('new-document')).resolves.toBe(false);
    await expect(api().requestReplacement('new-document')).resolves.toBeNull();
    expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await expect(first).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).toBeNull());
    // The first settled exactly once; a fresh command then goes ahead.
    await expect(api().confirmDiscard('new-document')).resolves.toBe(true);
  });
});
