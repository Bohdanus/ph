/**
 * PEWORK-2052: the Magnetic Lasso's first click is admitted before it reads a pixel, and what its draft keeps stays
 * charged until the draft is over.
 *
 * The Store, History, the page scope, the workspace ledger, the pointer hook and the tool are real; the document canvas is
 * a double that hands back a 4 x 3 picture and counts every read. Keyboard shortcuts are captured so a test can press them.
 */
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toolArgs = vi.hoisted(() => ({
  current: {
    antiAlias: true,
    edgeContrast: 10,
    featherRadius: 0,
    frequency: 0,
    magneticWidth: 1,
    previewFeather: false,
    smoothing: 0,
    snapStrength: 1,
    toolName: 'feather-magnetic-lasso' as const,
  },
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolArgs.current }),
}));
const shortcuts = vi.hoisted(() => new Map<string, () => void>());
vi.mock('../../../hooks/useKeyboardEvents.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks/useKeyboardEvents.tsx')>()),
  useKeyDownShortcut: ({ key, onKeyDown }: { key: string; onKeyDown: () => void }) => {
    shortcuts.set(key, onKeyDown);
  },
}));
/** Every action a component sends, by type, so that a refused click can be seen to send none. */
const dispatched = vi.hoisted((): string[] => []);
/** An action type the Store's dispatch throws on, while one is named. */
const failing = vi.hoisted(() => ({ type: '' }));
vi.mock('../../../contexts/StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/StoreContext.tsx')>();
  type Dispatch = ReturnType<typeof actual.useStore>[1];
  const recording = new WeakMap<Dispatch, Dispatch>();
  return {
    ...actual,
    useStore: (): ReturnType<typeof actual.useStore> => {
      const [state, dispatch] = actual.useStore();
      let recorded = recording.get(dispatch);
      if (!recorded) {
        recorded = (action) => {
          if (action.type === failing.type) throw new Error('the Store refused to take it');
          dispatched.push(action.type);
          dispatch(action);
        };
        recording.set(dispatch, recorded);
      }
      return [state, recorded];
    },
  };
});

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { useHistory } from '../../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { magneticLassoBytes } from '../../../contexts/magnetic-lasso-admission.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { MAX_READBACK_CHUNK_PIXELS } from '../../../util/canvas-image-data.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import * as magneticLassoUtil from '../../../util/magneticLasso.ts';
import { FeatherMagneticLassoToolArea } from '../FeatherMagneticLassoToolArea.tsx';

const SIZE = { width: 4, height: 3 };

function payload(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = documentFrameFromSize(SIZE);
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: { ...SIZE, close: vi.fn() } as unknown as ImageBitmap,
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId: 'lasso',
    history: [
      {
        id: 'open-lasso',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: frame,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  };
}

/**
 * Blue, with red at (0,0), (1,0) and, not touching them, (3,2):
 *   R R B B
 *   B B B B
 *   B B B R
 */
function picture(): ImageData {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  const red = new Set(['0,0', '1,0', '3,2']);
  for (let y = 0; y < SIZE.height; y += 1) {
    for (let x = 0; x < SIZE.width; x += 1) {
      data.set(red.has(`${x},${y}`) ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * SIZE.width + x) * 4);
    }
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as ImageData;
}

const getImageData = vi.fn(() => picture());
const createImageData = vi.fn((width: number, height: number) => ({
  data: new Uint8ClampedArray(width * height * 4),
  width,
  height,
  colorSpace: 'srgb' as const,
}));
/** Reads are counted; every other call, which only a replay makes, is accepted and ignored. */
const getTransform = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
const context = new Proxy({ getImageData, createImageData, getTransform } as unknown as Record<string, unknown>, {
  get: (target, key: string) => (target[key] ??= vi.fn()),
});
const getContext = vi.fn(() => context);
/** Each anchor on the overlay is one arc. */
const arc = vi.fn();
const overlay = new Proxy({ arc, canvas: { width: 4, height: 3 } } as unknown as Record<string, unknown>, {
  get: (target, key: string) => (target[key] ??= vi.fn()),
}) as unknown as CanvasRenderingContext2D;
const overlayRef = { current: overlay };

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, history: useHistory(), status: useCommandStatus() };
}
const probe: { current: ReturnType<typeof useEditor> | null } = { current: null };
const editor = () => probe.current!;
const live = () => editor().store.getCurrentState();

function Harness() {
  const value = useEditor();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return <FeatherMagneticLassoToolArea className="area" overlayCtxRef={overlayRef} />;
}

let toolArea: HTMLElement;

function mount(backing: Readonly<{ width: number; height: number }> = SIZE) {
  const view = render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  act(() => {
    editor().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload() });
  });
  const canvas = document.createElement('canvas');
  canvas.width = backing.width;
  canvas.height = backing.height;
  Object.assign(canvas, { getContext });
  const container = document.createElement('div');
  container.getBoundingClientRect = () => ({ left: 0, top: 0, x: 0, y: 0, ...SIZE }) as DOMRect;
  Object.defineProperties(container, {
    clientWidth: { value: SIZE.width },
    clientHeight: { value: SIZE.height },
    offsetWidth: { value: SIZE.width },
    offsetHeight: { value: SIZE.height },
  });
  editor().store.canvasRef.current = canvas;
  (editor().store.containerRef as { current: HTMLDivElement | null }).current = container;
  toolArea = view.container.querySelector('.area')!;
  return view;
}

/** A press, with the Alt key held so that no anchor snaps away from where it was put. */
const click = (x = 0.5, y = 0.5) => {
  dispatched.length = 0;
  act(() => {
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: x, clientY: y, altKey: true });
  });
};
const press = (key: string) => act(() => shortcuts.get(key)!());
/** Three anchors, then a press on the first one, which closes the path. */
const drawTriangle = () => {
  click(0.5, 0.5);
  click(3, 0.5);
  click(3, 2.5);
  click(0.5, 0.5);
};

const documentState = () => ({
  history: live().history.map((entry) => entry.id),
  historyIndex: live().historyIndex,
  selections: live().selections,
  draft: live().selectionDraft,
  dirty: live().hasUnsavedChanges,
});

const drains: (() => void)[] = [];
function installLedger(capacity: number) {
  const ledger = new WorkspaceMemoryLedger(capacity);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const charged = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return unmaterializedBytes + headroomBytes;
};

const bytes = (hiDpi = false) => magneticLassoBytes(SIZE, hiDpi);
const whole = () => bytes().reading + bytes().retained;

/** Each makes something else hold the page, and says how it lets go. */
const holders: Readonly<Record<string, () => () => void>> = {
  'a file that is reserved': () => {
    const token = Symbol();
    expect(openPhysicalScope().hold(token)).toBe(true);
    return () => openPhysicalScope().release(token);
  },
  'a file that is decoding': () => {
    const token = Symbol();
    expect(openPhysicalScope().hold(token)).toBe(true);
    expect(openPhysicalScope().startDecoding(token, 'b.png')).toBe(true);
    return () => openPhysicalScope().release(token);
  },
  'other heavy work': () => {
    const release = openPhysicalScope().holdHeavy('Save/export')!;
    expect(release).not.toBeNull();
    return release;
  },
  'memory that is not confirmed freed': () => {
    let freed = false;
    openPhysicalScope().retire({}, () => freed);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    return () => {
      freed = true;
    };
  },
  'a photo switch': () => {
    const owner = {};
    expect(openPhysicalScope().beginTopology(owner)).toBe(true);
    return () => openPhysicalScope().endTopology(owner);
  },
  'a release that is running': () => openPhysicalScope().beginRelease(),
};

const spyOnEdgeMap = () => vi.spyOn(magneticLassoUtil, 'createEdgeMapFromCanvas');
let edgeMap: ReturnType<typeof spyOnEdgeMap>;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  clearCommandStatus();
  shortcuts.clear();
  dispatched.length = 0;
  failing.type = '';
  getImageData.mockClear();
  createImageData.mockClear();
  getContext.mockClear();
  arc.mockClear();
  edgeMap = spyOnEdgeMap();
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

/** A press that was turned away: nothing read or kept, no draft anywhere, the document as it was, and a reason on screen. */
function expectRefused(before: ReturnType<typeof documentState>, code: string) {
  expect(getContext).not.toHaveBeenCalled();
  expect(getImageData).not.toHaveBeenCalled();
  expect(edgeMap).not.toHaveBeenCalled();
  expect(dispatched).toEqual([]);
  expect(arc).not.toHaveBeenCalled();
  expect(documentState()).toEqual(before);
  expect(editor().status?.refusal.code).toBe(code);
  expect(editor().status?.refusal.message).toContain('Magnetic Lasso did not start');
}

describe.each([
  ['with no memory ledger', null],
  ['under a ledger with room for exactly one draft', 'exact'],
] as const)('a first press while something else holds the page, %s', (_name, policy) => {
  it.each(Object.keys(holders))('reads nothing and drafts nothing during %s, and works after it', (name) => {
    mount();
    const ledger = policy ? installLedger(whole()) : null;
    const before = documentState();
    const release = holders[name]!();
    // A failing case must not leave the page held for the next one.
    drains.push(release);

    click();

    const stuck = name === 'memory that is not confirmed freed';
    expectRefused(before, stuck ? 'over-memory-budget' : 'commit-refused');
    expect(editor().status?.refusal.message).toContain(
      stuck
        ? 'reload the page'
        : name === 'a release that is running'
          ? 'still finishing'
          : 'Try again once it has finished'
    );
    if (ledger) expect(charged(ledger)).toBe(0);

    act(() => release());
    click();

    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(edgeMap).toHaveBeenCalledTimes(1);
    expect(live().selectionDraft.status).toBe('draft');
    expect(arc).toHaveBeenCalled();
    expect(editor().status).toBeNull();
    if (ledger) expect(charged(ledger)).toBe(bytes().retained);
  });
});

describe('the memory a draft is charged', () => {
  it('counts the picture and the ring for the read, the gradient and one path search afterwards', () => {
    expect(bytes()).toEqual({ reading: 48 + 48, retained: 48 + 32_000 * 64 });
    expect(bytes(true).reading).toBe(48 + 48 + MAX_READBACK_CHUNK_PIXELS * 4);
    expect(bytes(true).retained).toBe(bytes().retained);
  });

  it('refuses a press one byte short, before anything is read, and holds nothing', () => {
    mount();
    const ledger = installLedger(whole() - 1);
    const before = documentState();

    click();

    expectRefused(before, 'over-memory-budget');
    expect(editor().status?.refusal.message).toContain('not enough memory');
    expect(charged(ledger)).toBe(0);
    expect(openPhysicalScope().holdHeavy('other work')).not.toBeNull();
  });

  it.each([
    ['Escape', () => press('Escape')],
    ['Backspace on the only anchor', () => press('Backspace')],
  ])('keeps the draft’s share between presses, leaves the page free, and gives it back on %s', (_name, end) => {
    mount();
    const ledger = installLedger(whole());

    click();

    expect(charged(ledger)).toBe(bytes().retained);
    const other = openPhysicalScope().holdHeavy('other work');
    expect(other, 'a draft between presses holds no page').not.toBeNull();
    other!();

    end();

    expect(charged(ledger)).toBe(0);
    expect(live().selectionDraft.status).toBe('idle');
    // Nothing is left over to stop the next draft.
    click();
    expect(charged(ledger)).toBe(bytes().retained);
  });

  it('is given back when the finished path is committed, which is one history entry', () => {
    mount();
    const ledger = installLedger(whole());

    drawTriangle();

    expect(live().selections).toHaveLength(1);
    expect(live().history).toHaveLength(2);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(charged(ledger)).toBe(0);
  });

  it('is given back when the tool is taken down with a draft open', () => {
    const view = mount();
    const ledger = installLedger(whole());
    click();
    expect(charged(ledger)).toBe(bytes().retained);

    view.unmount();

    expect(charged(ledger)).toBe(0);
  });

  it('is not kept for a picture that could not be read, and the path is drawn without edges as before', () => {
    mount();
    const ledger = installLedger(whole());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    getImageData.mockImplementationOnce(() => {
      throw new Error('read failed');
    });

    click();

    expect(live().selectionDraft.status).toBe('draft');
    expect(charged(ledger)).toBe(0);
  });

  it('is given back, with the page, when building the edge map throws', () => {
    mount();
    const ledger = installLedger(whole());
    const reported: unknown[] = [];
    const listener = (event: ErrorEvent) => {
      reported.push(event.error);
      event.preventDefault();
    };
    window.addEventListener('error', listener);
    edgeMap.mockImplementationOnce(() => {
      throw new RangeError('Array buffer allocation failed');
    });

    click();
    window.removeEventListener('error', listener);

    expect(reported).toHaveLength(1);
    expect(live().selectionDraft.status).toBe('idle');
    expect(charged(ledger)).toBe(0);
    expect(openPhysicalScope().holdHeavy('other work')).not.toBeNull();
  });

  it('is given back when the draft is cancelled the moment the page is let go', () => {
    mount();
    const ledger = installLedger(whole());
    let told = 0;
    drains.push(
      openPhysicalScope().watchIdle({}, () => {
        if (told++ === 0) shortcuts.get('Escape')!();
      })
    );

    click();

    expect(told).toBeGreaterThan(0);
    expect(live().selectionDraft.status).toBe('idle');
    expect(charged(ledger)).toBe(0);
  });

  it('leaves no half-made path behind when the Store throws on the first press', () => {
    mount();
    const ledger = installLedger(whole());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const listener = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener('error', listener);
    failing.type = 'START_SELECTION_DRAFT';

    click();
    failing.type = '';
    window.removeEventListener('error', listener);
    expect(charged(ledger)).toBe(0);
    click();

    expect(getImageData).toHaveBeenCalledTimes(2);
    expect(live().selectionDraft.status).toBe('draft');
  });
});
