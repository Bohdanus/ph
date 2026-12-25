import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, StrictMode, type ReactNode } from 'react';
import { UnsavedChangesProvider, useUnsavedChanges } from '../UnsavedChangesContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import type { TextToolArgs } from '../../tools/text.ts';

const storeState = vi.hoisted(() => ({
  hasImage: true,
  hasUnsavedChanges: false,
  currentArgs: { current: { toolName: 'draw' } as ToolArgs },
  previewLayers: { current: {} as Record<string, unknown> },
  isWorkspaceShell: () => false,
}));

vi.mock('../StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));

type Api = ReturnType<typeof useUnsavedChanges>;

const PENDING_TEXT = {
  toolName: 'text',
  text: 'typed',
  rect: { x: 0, y: 0, width: 10, height: 10 },
} as unknown as TextToolArgs;

/**
 * The provider renders its dialog as a sibling of `children`, so the consumer is rendered
 * as its own child and every assertion below is about what the app would see.
 */
const Probe = ({ onReady }: { onReady: (api: Api) => void }) => {
  onReady(useUnsavedChanges());
  return null;
};

/**
 * Dirtiness is configured BEFORE the mount, and that ordering is the contract rather than
 * an accident of the harness. `hasImage` and `hasUnsavedChanges` reach the predicate as
 * ordinary render values, because the store cannot change without re-rendering its own
 * consumer — so writing them after `render()` would be writing to a mock the provider has
 * already stopped reading, and the test would silently exercise the clean branch. The two
 * refs, `currentArgs` and `previewLayers`, are the opposite: they are read at call time and
 * stay live for the provider's lifetime, which is what lets the in-flight-preview cases
 * below mutate them after the mount on purpose.
 */
const tree = (onReady: (api: Api) => void) =>
  createElement(UnsavedChangesProvider, null, createElement(Probe, { onReady }) as ReactNode);

const mount = (setup?: () => void): Api => {
  reset(setup);
  let api!: Api;
  render(tree((value) => (api = value)));
  return api;
};

const reset = (setup?: () => void) => {
  storeState.hasImage = true;
  storeState.hasUnsavedChanges = false;
  storeState.currentArgs.current = { toolName: 'draw' } as ToolArgs;
  storeState.previewLayers.current = {};
  setup?.();
};

const dirty = () => {
  storeState.hasUnsavedChanges = true;
};

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * jsdom has no navigation, so `beforeunload` is dispatched by hand and what the handler
 * did is read off the event — which is the whole contract: the browser decides what to
 * show, and the only thing this app controls is whether it asked.
 */
const fireBeforeUnload = () => {
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(event);
  return event;
};

describe('UnsavedChangesProvider: confirmDiscard', () => {
  it('resolves true without rendering anything when there is nothing to discard', async () => {
    const api = mount();
    await expect(api.confirmDiscard('new-document')).resolves.toBe(true);
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['new-document', 'Discard unsaved changes and start a new image?'],
    ['open-document', 'Discard unsaved changes and open another file?'],
  ] as const)('asks %s with the copy the old native prompt used', async (reason, message) => {
    const api = mount(dirty);
    const pending = api.confirmDiscard(reason);

    const dialog = await screen.findByTestId('confirm-dialog');
    expect(dialog).toHaveAccessibleDescription(message);
    expect(screen.getByTestId('confirm-dialog-message')).toHaveTextContent(message);

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await expect(pending).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  });

  it.each([
    ['the cancel button', 'confirm-dialog-cancel-button'],
    ['the close button', 'confirm-dialog-close-button'],
  ] as const)('resolves false when the user answers through %s', async (_name, testid) => {
    const api = mount(dirty);
    const pending = api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');

    fireEvent.click(screen.getByTestId(testid));
    await expect(pending).resolves.toBe(false);
  });

  it('resolves false when the user clicks the backdrop', async () => {
    const api = mount(dirty);
    const pending = api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');

    // The backdrop is the sibling that fills the viewport, so it is clicked by its own
    // backdrop — the `role="dialog"` wrapper's first child.
    fireEvent.click(screen.getByTestId('confirm-dialog').firstElementChild as Element);
    await expect(pending).resolves.toBe(false);
  });

  it('resolves false on Escape', async () => {
    const api = mount(dirty);
    const pending = api.confirmDiscard('open-document');
    const dialog = await screen.findByTestId('confirm-dialog');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await expect(pending).resolves.toBe(false);
  });

  it('answers exactly once, however many times the dialog is dismissed', async () => {
    const api = mount(dirty);
    let answers = 0;
    void api.confirmDiscard('new-document').then(() => {
      answers += 1;
    });
    const dialog = await screen.findByTestId('confirm-dialog');
    // Captured before the first dismissal, because the point is that clicking a control
    // the dialog no longer owns changes nothing.
    const cancel = screen.getByTestId('confirm-dialog-cancel-button');
    const close = screen.getByTestId('confirm-dialog-close-button');

    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
    fireEvent.click(cancel);
    fireEvent.click(close);
    fireEvent.click(dialog);

    await act(async () => {});
    expect(answers).toBe(1);
  });

  it('declines a second request while the prompt is up, and still answers the first', async () => {
    // The hang this pins: two callers, one prompt. Without the guard, the second
    // `setPrompt` overwrites the resolver and the FIRST promise never settles, so the
    // handler awaiting it waits forever on a dialog the user has already answered.
    const api = mount(dirty);
    const first = api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');

    const second = api.confirmDiscard('open-document');
    await expect(second).resolves.toBe(false);
    // One dialog, and the first question is still the one on screen: the second caller's
    // reason never overwrites the prompt the user is reading.
    expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1);
    expect(screen.getByTestId('confirm-dialog-message')).toHaveTextContent('start a new image');

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await expect(first).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  });

  it('prompts for a live tool preview, which stores no state to re-render on', async () => {
    // The term a captured-at-render predicate cannot see: `previewLayers` is a ref, and a
    // tool mid-drag writes it without dispatching anything at all.
    const api = mount();
    storeState.previewLayers.current = { 'layer-1': { layer: {} } };
    expect(api.isDocumentDirty()).toBe(true);

    const pending = api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await expect(pending).resolves.toBe(true);
  });

  it('prompts for a typed but unplaced text box, which has not been committed', async () => {
    const api = mount(() => {
      storeState.currentArgs.current = PENDING_TEXT as unknown as ToolArgs;
    });
    const pending = api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await expect(pending).resolves.toBe(false);
  });

  it('reports the same verdict through isDocumentDirty that it acts on', async () => {
    expect(mount().isDocumentDirty()).toBe(false);
    expect(mount(dirty).isDocumentDirty()).toBe(true);
    expect(
      mount(() => {
        storeState.currentArgs.current = PENDING_TEXT as unknown as ToolArgs;
      }).isDocumentDirty()
    ).toBe(true);
  });
});

describe('UnsavedChangesProvider: unload guard', () => {
  it('asks the browser to prompt when the document has unsaved changes', () => {
    mount(dirty);
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
  });

  it('stays silent when the document has nothing to lose', () => {
    mount();
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('stays silent when there is no document at all', () => {
    mount(() => {
      storeState.hasImage = false;
      storeState.hasUnsavedChanges = true;
    });
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('prompts for a live tool preview even though nothing re-rendered', () => {
    const api = mount();
    storeState.previewLayers.current = { 'layer-1': { layer: {} } };
    expect(api.isDocumentDirty()).toBe(true);
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
  });

  it('stops prompting once the document is exported clean', () => {
    reset(dirty);
    const { rerender } = render(tree(() => {}));
    expect(fireBeforeUnload().defaultPrevented).toBe(true);

    // The export's `BATCH_UPDATES` re-renders every store consumer, and that re-render is
    // what carries the clean document into the predicate — so the test drives one rather
    // than writing the mock behind the provider's back.
    storeState.hasUnsavedChanges = false;
    rerender(tree(() => {}));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('detaches on unmount, so a torn-down provider cannot hold a prompt open', () => {
    const { unmount } = render(tree(() => {}));
    unmount();
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });
});

describe('UnsavedChangesProvider: teardown with a prompt pending (PEWORK-616)', () => {
  const mountDirty = () => {
    reset(dirty);
    let api!: Api;
    const view = render(tree((value) => (api = value)));
    return { api, ...view };
  };

  it('settles a pending confirmDiscard with false exactly once when the provider unmounts', async () => {
    const { api, unmount } = mountDirty();
    const settled: boolean[] = [];
    const pending = api.confirmDiscard('new-document').then((answer) => settled.push(answer));
    await screen.findByTestId('confirm-dialog');

    unmount();
    await pending;

    expect(settled).toEqual([false]);
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
  });

  it('never lets the caller reach its positive continuation after teardown', async () => {
    const { api, unmount } = mountDirty();
    const proceeded = vi.fn();
    const pending = api.confirmDiscard('open-document').then((ok) => {
      if (ok) proceeded();
    });
    await screen.findByTestId('confirm-dialog');

    unmount();
    await pending;

    expect(proceeded).not.toHaveBeenCalled();
  });

  /** Lets `.then` continuations of a promise the teardown settled run, without waiting for a timeout. */
  const flush = () => act(async () => {});

  it('settles the pending request during teardown without a React error', async () => {
    const { api, unmount } = mountDirty();
    const settled: boolean[] = [];
    act(() => {
      void api.confirmDiscard('new-document').then((answer) => settled.push(answer));
    });
    await screen.findByTestId('confirm-dialog');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    unmount();
    await flush();

    expect(settled).toEqual([false]);
    expect(errors).not.toHaveBeenCalled();
  });

  // A non-regression guard rather than a pin of the teardown effect: explicit answers null the
  // resolver themselves, so the effect has nothing left to settle when the provider later unmounts.
  it('keeps explicit approve and cancel results, each delivered once, across a later unmount', async () => {
    const { api, unmount } = mountDirty();
    const settled: boolean[] = [];
    const first = api.confirmDiscard('new-document').then((answer) => settled.push(answer));
    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await first;

    const second = api.confirmDiscard('new-document').then((answer) => settled.push(answer));
    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await second;

    unmount();
    await flush();
    expect(settled).toEqual([true, false]);
  });

  it('declines the request of an unmounted provider and handles a fresh one on its replacement', async () => {
    const first = mountDirty();
    const settled: boolean[] = [];
    void first.api.confirmDiscard('new-document').then((answer) => settled.push(answer));
    await screen.findByTestId('confirm-dialog');
    first.unmount();
    await flush();
    expect(settled).toEqual([false]);

    const second = mountDirty();
    const answer = second.api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await expect(answer).resolves.toBe(true);
    expect(settled).toEqual([false]);
  });

  it('under StrictMode, the dev remount leaves ordinary prompts working and a real unmount still declines', async () => {
    reset(dirty);
    let api!: Api;
    const { unmount } = render(
      createElement(
        StrictMode,
        null,
        tree((value) => (api = value))
      )
    );

    // The dev-only effect remount ran the cleanup with no question open: nothing was refused.
    const answer = api.confirmDiscard('new-document');
    await screen.findByTestId('confirm-dialog');
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await expect(answer).resolves.toBe(true);

    const settled: boolean[] = [];
    void api.confirmDiscard('open-document').then((value) => settled.push(value));
    await screen.findByTestId('confirm-dialog');
    unmount();
    await flush();
    expect(settled).toEqual([false]);
  });
});
