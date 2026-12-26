import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AppKeyboardShortcuts } from '../AppKeyboardShortcuts.tsx';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import type { ToolArgs } from '../../../contexts/tool-types.ts';

/**
 * Meta/Ctrl+C and Meta/Ctrl+V when a clipboard command fails. The keyboard provider and the shortcuts are
 * real; the three clipboard commands and the store read are supplied here as plain functions. They are not
 * mocks on purpose: a mock wraps a returned promise with a handler of its own to record how it settled, which
 * would hide a leaked rejection from the process-level event this file reads.
 *
 * Each `it.fails` states the wanted behaviour of a defect that exists on this source: a copy that throws
 * escapes the keydown listener, and a paste that throws or rejects (in the app clipboard, in the system
 * clipboard fallback, or in the store read around them) is never reported and leaks as an unhandled
 * rejection or an escaped error. When the containment change lands these start to pass, vitest reports
 * that, and each becomes an ordinary `it` (or the file is deleted: the patch-dependent sweep beside it states
 * the same contract over sequences). Every tripwire has ordinary controls in the last block, so none of them
 * can fail because the harness is broken, and the controls are the behaviour the change must not move.
 */

const COPY_MESSAGE = 'Failed to copy selection';
const PASTE_MESSAGE = 'Failed to paste clipboard';

const harness = vi.hoisted(() => ({
  copy: (): unknown => true,
  internal: (): unknown => Promise.resolve(true),
  system: (): unknown => Promise.resolve(false),
  state: null as null | (() => void),
  calls: { copy: 0, internal: 0, system: [] as unknown[] },
}));
const store = vi.hoisted(() => ({
  fileName: 'untitled.png',
  documentId: 'document-1',
  documentRevision: 0,
  selectionClipboard: null as unknown,
  totalSize: { width: 800, height: 600 },
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  hasImage: true,
  toolName: 'brush' as string,
  activeLayerId: 'layer-1' as string | null,
  viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0, fitToScreen: true },
  setViewState: () => undefined,
  layers: { 'layer-1': { id: 'layer-1', pos: { x: 20, y: 30 }, isBedrock: false, locked: false } },
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...store,
      getCurrentState: () => {
        harness.state?.();
        return store;
      },
    },
    () => undefined,
  ],
}));
vi.mock('../../../contexts/useHistory.ts', () => ({
  useHistory: () => ({ canUndo: () => false, undo: () => undefined, canRedo: () => false, redo: () => undefined }),
}));
vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ goToTool: () => undefined, handleImageSave: () => undefined }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({ openSaveImageDialog: () => Promise.resolve(null) }),
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    arrangeLayer: () => undefined,
    commitDirtyTool: () => ({ committed: 'layer' }),
    nudgeLayerByKeyboard: () => true,
  }),
}));
vi.mock('../../../hooks/useMoveSelectionGesture.ts', () => ({ useMoveSelectionNudge: () => () => undefined }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'brush' } as ToolArgs, patchToolArgs: () => undefined }),
}));
vi.mock('../../../contexts/useSelectionClipboard.ts', () => ({
  useSelectionClipboard: () => ({
    copyActiveSelection: () => {
      harness.calls.copy += 1;
      return harness.copy();
    },
    hasActiveSelection: true,
    pasteSelectionClipboard: () => {
      harness.calls.internal += 1;
      return harness.internal();
    },
    pasteSystemClipboardImage: (scope?: unknown) => {
      harness.calls.system.push(scope);
      return harness.system();
    },
    layerViaCopy: () => Promise.resolve(true),
  }),
}));
vi.mock('../../../contexts/PanelLayout.tsx', () => ({
  usePanelLayout: () => ({ layersVisible: true, toggleLayersVisibility: () => undefined }),
}));

type Probe = { escaped: unknown[]; reports: unknown[][]; unhandled: unknown[] };

/**
 * Runs `act`, then lets the process report anything it leaked. jsdom never dispatches `unhandledrejection`
 * on the window, so the process-level event is the one that sees a leaked rejection; an error that escapes
 * a keydown listener arrives as an `error` event on the window. Holding a listener for both also keeps the
 * test runner from counting a leak as a run-level error.
 */
async function observe(act: () => Promise<void> | void): Promise<Probe> {
  const probe: Probe = { escaped: [], reports: [], unhandled: [] };
  const onError = (event: ErrorEvent) => {
    probe.escaped.push(event.error);
    event.preventDefault();
  };
  const onUnhandled = (reason: unknown) => {
    probe.unhandled.push(reason);
  };
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    probe.reports.push(args);
  });
  window.addEventListener('error', onError);
  process.on('unhandledRejection', onUnhandled);
  try {
    await act();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  } finally {
    process.off('unhandledRejection', onUnhandled);
    window.removeEventListener('error', onError);
    spy.mockRestore();
  }
  return probe;
}

function reset() {
  harness.copy = () => true;
  harness.internal = () => Promise.resolve(true);
  harness.system = () => Promise.resolve(false);
  harness.state = null;
  harness.calls.copy = 0;
  harness.calls.internal = 0;
  harness.calls.system = [];
  store.documentId = 'document-1';
  store.documentRevision = 0;
  store.selectionClipboard = null;
  store.hasImage = true;
}

function pressKey(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  return !fireEvent(document, event);
}

async function turn(count = 4) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function mount() {
  reset();
  return render(
    <KeyboardEventsProvider>
      <AppKeyboardShortcuts />
    </KeyboardEventsProvider>
  );
}

const REASONS: readonly (readonly [string, unknown])[] = [
  ['an Error', new Error('clipboard failed')],
  ['undefined', undefined],
  ['null', null],
  ['zero', 0],
  ['a string', 'plain text reason'],
  ['an object', { code: 7 }],
  ['a thenable object', { then: () => undefined }],
];
const MODIFIERS: readonly (readonly [string, KeyboardEventInit])[] = [
  ['Meta', { metaKey: true }],
  ['Ctrl', { ctrlKey: true }],
];

/** Exactly one report, carrying the very value that failed, and nothing escaped or leaked. */
function expectContained(probe: Probe, message: string, reason: unknown) {
  expect(probe.escaped).toEqual([]);
  expect(probe.unhandled).toEqual([]);
  expect(probe.reports).toHaveLength(1);
  const [report] = probe.reports as [unknown[]];
  expect(report).toHaveLength(2);
  expect(report[0]).toBe(message);
  expect(report[1]).toBe(reason);
}

describe('open defects: a failing Copy or Paste shortcut escapes or leaks', () => {
  for (const [modifierName, modifier] of MODIFIERS) {
    for (const [reasonName, reason] of REASONS) {
      it.fails(
        `${modifierName}+C that throws ${reasonName} is reported once and does not escape the listener`,
        async () => {
          mount();
          harness.copy = () => {
            throw reason;
          };
          const probe = await observe(() => {
            pressKey('c', modifier);
          });
          expectContained(probe, COPY_MESSAGE, reason);
        }
      );
    }
  }

  for (const [reasonName, reason] of REASONS) {
    it.fails(`Meta+V whose app paste throws ${reasonName} is reported once and does not escape`, async () => {
      mount();
      harness.internal = () => {
        throw reason;
      };
      const probe = await observe(async () => {
        pressKey('v', { metaKey: true });
        await turn();
      });
      expectContained(probe, PASTE_MESSAGE, reason);
      expect(harness.calls.system).toEqual([]);
    });

    it.fails(`Ctrl+V whose app paste rejects with ${reasonName} is reported once and never leaks`, async () => {
      mount();
      harness.internal = () => Promise.reject(reason);
      const probe = await observe(async () => {
        pressKey('v', { ctrlKey: true });
        await turn();
      });
      expectContained(probe, PASTE_MESSAGE, reason);
      expect(harness.calls.system).toEqual([]);
    });

    it.fails(`Meta+V whose system fallback throws ${reasonName} is reported once and does not escape`, async () => {
      mount();
      harness.internal = () => Promise.resolve(false);
      harness.system = () => {
        throw reason;
      };
      const probe = await observe(async () => {
        pressKey('v', { metaKey: true });
        await turn();
      });
      expectContained(probe, PASTE_MESSAGE, reason);
      expect(harness.calls.system).toHaveLength(1);
    });

    it.fails(`Ctrl+V whose system fallback rejects with ${reasonName} is reported once and never leaks`, async () => {
      mount();
      harness.internal = () => Promise.resolve(false);
      harness.system = () => Promise.reject(reason);
      const probe = await observe(async () => {
        pressKey('v', { ctrlKey: true });
        await turn();
      });
      expectContained(probe, PASTE_MESSAGE, reason);
      expect(harness.calls.system).toHaveLength(1);
    });
  }

  it.fails('Meta+V whose store read at key down throws is reported once and calls no command', async () => {
    mount();
    const failure = new Error('store read failed');
    harness.state = () => {
      throw failure;
    };
    const probe = await observe(async () => {
      pressKey('v', { metaKey: true });
      await turn();
    });
    expectContained(probe, PASTE_MESSAGE, failure);
    expect(harness.calls.internal).toBe(0);
    expect(harness.calls.system).toEqual([]);
  });

  it.fails(
    'Meta+V whose store re-read before the system fallback throws is reported once and reads no image',
    async () => {
      mount();
      const failure = new Error('store re-read failed');
      let reads = 0;
      harness.state = () => {
        reads += 1;
        if (reads === 2) throw failure;
      };
      harness.internal = () => Promise.resolve(false);
      const probe = await observe(async () => {
        pressKey('v', { metaKey: true });
        await turn();
      });
      expectContained(probe, PASTE_MESSAGE, failure);
      expect(harness.calls.system).toEqual([]);
    }
  );
});

describe('controls: the harness sees a failure, and the behaviour a containment change must not move', () => {
  it('sees an error that escapes a keydown listener, a leaked rejection and a console report', async () => {
    mount();
    const failure = new Error('listener failed');
    const listener = () => {
      throw failure;
    };
    const probe = await observe(() => {
      document.addEventListener('keydown', listener);
      try {
        pressKey('x');
      } finally {
        document.removeEventListener('keydown', listener);
      }
      void Promise.reject(failure);
      console.error('report', failure);
    });
    expect(probe.escaped).toEqual([failure]);
    expect(probe.unhandled).toEqual([failure]);
    expect(probe.reports).toEqual([['report', failure]]);
  });

  it('claims both keys with either modifier, calls each command once, and ignores a held key', async () => {
    mount();
    const probe = await observe(async () => {
      for (const [, modifier] of MODIFIERS) {
        expect(pressKey('c', modifier)).toBe(true);
        expect(pressKey('c', { ...modifier, repeat: true })).toBe(true);
        expect(pressKey('v', modifier)).toBe(true);
        expect(pressKey('v', { ...modifier, repeat: true })).toBe(true);
      }
      await turn();
    });
    expect(harness.calls.copy).toBe(2);
    expect(harness.calls.internal).toBe(2);
    expect(harness.calls.system).toEqual([]);
    expect(probe.reports).toEqual([]);
  });

  it('never reads the system clipboard after an app paste that failed, and a later press still works', async () => {
    mount();
    harness.internal = () => Promise.reject(new Error('first press'));
    await observe(async () => {
      pressKey('v', { metaKey: true });
      await turn();
    });
    harness.internal = () => {
      throw new Error('second press');
    };
    await observe(async () => {
      pressKey('v', { ctrlKey: true });
      await turn();
    });
    expect(harness.calls.internal).toBe(2);
    expect(harness.calls.system).toEqual([]);
    harness.internal = () => Promise.resolve(false);
    await observe(async () => {
      pressKey('v', { metaKey: true });
      await turn();
    });
    expect(harness.calls.internal).toBe(3);
    expect(harness.calls.system).toEqual([{ documentId: 'document-1', documentRevision: 0 }]);
  });

  it.each([
    ['only the revision', { documentRevision: 1 }],
    ['only the document', { documentId: 'document-2' }],
    ['the document and the revision', { documentId: 'document-2', documentRevision: 1 }],
  ] as const)('starts no system fallback when %s changed while the app paste was pending', async (_name, change) => {
    mount();
    let answer!: (pasted: boolean) => void;
    harness.internal = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    const probe = await observe(async () => {
      pressKey('v', { metaKey: true });
      Object.assign(store, change);
      answer(false);
      await turn();
    });
    expect(harness.calls.system).toEqual([]);
    expect(probe.reports).toEqual([]);
  });

  it('starts the system fallback with the scope the key went down with when nothing changed', async () => {
    mount();
    store.documentId = 'document-9';
    store.documentRevision = 4;
    harness.internal = () => Promise.resolve(false);
    await observe(async () => {
      pressKey('v', { metaKey: true });
      await turn();
    });
    expect(harness.calls.system).toEqual([{ documentId: 'document-9', documentRevision: 4 }]);
  });

  it('decides the fallback from the local clipboard at key down: removed while waiting still blocks it, added later does not', async () => {
    mount();
    let answer!: (pasted: boolean) => void;
    harness.internal = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    store.selectionClipboard = { bitmap: {} };
    await observe(async () => {
      pressKey('v', { metaKey: true });
      store.selectionClipboard = null;
      answer(false);
      await turn();
    });
    expect(harness.calls.system).toEqual([]);

    await observe(async () => {
      pressKey('v', { metaKey: true });
      store.selectionClipboard = { bitmap: {} };
      answer(false);
      await turn();
    });
    expect(harness.calls.system).toEqual([{ documentId: 'document-1', documentRevision: 0 }]);
  });

  it('starts the system fallback one microtask turn after the app paste answers false', async () => {
    mount();
    let answer!: (pasted: boolean) => void;
    harness.internal = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    await observe(async () => {
      pressKey('v', { metaKey: true });
      expect(harness.calls.system).toEqual([]);
      answer(false);
      await Promise.resolve();
      expect(harness.calls.system).toHaveLength(1);
    });
  });

  it('reports a copy that answered false once, without a second argument, and nothing for true', async () => {
    mount();
    harness.copy = () => false;
    const failed = await observe(() => {
      pressKey('c', { metaKey: true });
    });
    expect(failed.reports).toEqual([[COPY_MESSAGE]]);
    harness.copy = () => true;
    const copied = await observe(() => {
      pressKey('c', { ctrlKey: true });
    });
    expect(copied.reports).toEqual([]);
  });
});
