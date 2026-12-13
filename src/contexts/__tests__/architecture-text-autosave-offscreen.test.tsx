import { act, cleanup, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { textLayerEditTarget } from '../text-layer-edit.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { clearTextRasterCache, renderText, text as textCreator, type TextToolArgs } from '../../tools/text.ts';

// PEWORK-327 (CI-TEXT-FALLBACK1). Hosted CI logged "Unable to render a replacement layer source: OffscreenCanvas is not
// a constructor" on the first attempt of the e2e case "a Free Transform-rotated Type layer can re-enter Small Caps
// editing with OffscreenCanvas unavailable during preview". That case hides `window.OffscreenCanvas` for the whole span
// of its style toggle, text replacement, caret hiding and screenshot, while the Type editor is open.
//
// The log is not from the preview. The preview already has an HTML canvas fallback (tests 1-2 below). It comes from
// AUTOSAVE: every draft change re-arms a 1 s debounce, and when it fires with a live Type draft,
// `getLayersForAutosave` re-renders the replacement text source, which constructs `new OffscreenCanvas` (the committed
// text raster has no HTML canvas fallback by design: it is the pixels that are exported). The hidden window therefore
// has to stay shorter than the debounce, or autosave must not be due, or the test must see the error. Which of those
// happened on the first attempt is a matter of how slow that attempt was, which is why the retry passed.
//
// Real StoreProvider, UnsavedChangesProvider, AutoSaveProvider, useLayers and the real text raster; only the IndexedDB
// slot and the PSD encoder are replaced.

const slot = vi.hoisted(() => ({ writes: [] as LayersRecord[] }));

vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: vi.fn(async () => null),
  saveAutosave: vi.fn(async () => undefined),
  clearAutosave: vi.fn(async () => undefined),
}));

vi.mock('../psd-utils.ts', () => ({
  loadPsd: vi.fn(),
  savePsd: vi.fn(async (layers: LayersRecord) => {
    slot.writes.push(layers);
    return new ArrayBuffer(8);
  }),
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 200, height: 120 };
const RealOffscreenCanvas = globalThis.OffscreenCanvas;

function setOffscreenAvailable(available: boolean) {
  Object.defineProperty(globalThis, 'OffscreenCanvas', {
    configurable: true,
    writable: true,
    value: available ? RealOffscreenCanvas : undefined,
  });
}

function textArgs(text: string, overrides: Partial<TextToolArgs> = {}): ToolArgs {
  return {
    toolName: 'text',
    text,
    angle: 0,
    fontSize: 32,
    lineHeight: 1.1,
    rect: { x1: 10, y1: 10, x2: 150, y2: 60 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#ff0000',
    align: 'left',
    ...overrides,
  } as ToolArgs;
}

interface Harness {
  store: StoreData;
  layers: ReturnType<typeof useLayers>;
  tool: ReturnType<typeof useCurrentTool>;
  dispatch: ReturnType<typeof useStore>[1];
  auto: ReturnType<typeof useAutoSave>;
}

function mount(): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    const [store, dispatch] = useStore();
    harness.store = store;
    harness.dispatch = dispatch;
    harness.layers = useLayers();
    harness.tool = useCurrentTool();
    harness.auto = useAutoSave();
    return null;
  };
  render(
    createElement(
      StoreProvider,
      null,
      createElement(
        UnsavedChangesProvider,
        null,
        createElement(CurrentToolProvider, null, createElement(AutoSaveProvider, null, createElement(Probe)))
      )
    )
  );
  return harness;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

/** A committed Type layer with its editor re-opened and one pending edit, as in the e2e case after re-entry. */
async function openEditedTypeLayer(): Promise<{ harness: Harness; layer: Layer; edit: (text: string) => void }> {
  const harness = mount();
  await settle();
  act(() => {
    harness.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        totalSize: SIZE,
        documentFrame: documentFrameFromSize(SIZE),
        hasImage: true,
      },
    });
  });
  act(() => harness.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  act(() => harness.tool.setToolArgs(textArgs('MMMM')));
  act(() => {
    harness.layers.commitDirtyTool();
  });
  const layer = Object.values(harness.store.layers).find((l) => l.source?.kind === 'tool');
  if (!layer) throw new Error('the Type layer was not committed');
  act(() => harness.layers.beginTextLayerEdit(layer.id));
  const target = textLayerEditTarget(layer, documentFrameFromSize(SIZE));
  if (!target) throw new Error('the committed layer could not be re-entered as text');
  // Let the autosave the commit armed run, then outwait the 10 s minimum interval between saves: the next draft change
  // is then due exactly one 1 s debounce later, which is the schedule the e2e case meets when its last save is old.
  await advance(12_000);
  slot.writes.length = 0;
  const edit = (text: string) =>
    act(() => harness.tool.setToolArgs({ ...target.args, text, smallCaps: true } as ToolArgs));
  return { harness, layer, edit };
}

const editedText = (layers: LayersRecord | undefined) => {
  const source = Object.values(layers ?? {}).find((l) => l.source?.kind === 'tool')?.source;
  return source?.kind === 'tool' ? (source.args as { text?: string; smallCaps?: boolean }) : null;
};

describe('the Small Caps preview with OffscreenCanvas unavailable (tools layer)', () => {
  afterEach(() => setOffscreenAvailable(true));

  const smallCapsArgs = {
    ...(textArgs('Wave', { smallCaps: true }) as unknown as TextToolArgs),
  };

  it('CONTROL: draws on an HTML canvas context without touching OffscreenCanvas', () => {
    setOffscreenAvailable(false);
    expect(typeof OffscreenCanvas).toBe('undefined');
    const canvas = document.createElement('canvas');
    canvas.width = SIZE.width;
    canvas.height = SIZE.height;
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    expect(() => renderText(ctx, smallCapsArgs)).not.toThrow();
    expect(ctx.fillText).toHaveBeenCalled();
  });

  it('CONTROL: draws the same on an OffscreenCanvas context when the capability exists', () => {
    const canvas = new OffscreenCanvas(SIZE.width, SIZE.height);
    const ctx = canvas.getContext('2d') as unknown as CanvasRenderingContext2D;
    expect(() => renderText(ctx, smallCapsArgs)).not.toThrow();
    expect(ctx.fillText).toHaveBeenCalled();
  });
});

describe('the committed Type raster with OffscreenCanvas unavailable', () => {
  beforeEach(() => clearTextRasterCache());
  afterEach(() => {
    setOffscreenAvailable(true);
    clearTextRasterCache();
  });

  const args = textArgs('MMMMi', { smallCaps: true }) as unknown as TextToolArgs;

  it('has no HTML canvas fallback by design: an uncached raster needs the constructor and says so', () => {
    setOffscreenAvailable(false);
    expect(() => textCreator({ size: SIZE })(args)).toThrow(/OffscreenCanvas/);
  });

  it('serves a cached raster without the constructor, so the same arguments hide the failure from a later attempt', () => {
    const first = textCreator({ size: SIZE })(args)[0];
    setOffscreenAvailable(false);
    expect(textCreator({ size: SIZE })(args)[0]).toBe(first);
    expect(() => textCreator({ size: SIZE })({ ...args, text: 'MMMMii' })).toThrow(/OffscreenCanvas/);
  });
});

describe('autosave of a live Type draft while OffscreenCanvas is unavailable', () => {
  let errors: MockInstance<typeof console.error>;

  beforeEach(() => {
    // The text raster is cached by its arguments: a hit never constructs a canvas, so a stale entry from an earlier case
    // would hide the very failure these cases are about.
    clearTextRasterCache();
    vi.useFakeTimers();
    slot.writes.length = 0;
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    setOffscreenAvailable(true);
    vi.useRealTimers();
    errors.mockRestore();
  });

  const replacementErrors = () =>
    errors.mock.calls.filter((call) => String(call[0]).includes('Unable to render a replacement layer source'));

  it('CONTROL: with the capability present, the debounce fires once and the edited text reaches the autosave', async () => {
    const { edit } = await openEditedTypeLayer();
    edit('MMMMi');
    await advance(1000);
    expect(slot.writes).toHaveLength(1);
    expect(editedText(slot.writes[0])).toMatchObject({ text: 'MMMMi', smallCaps: true });
    expect(replacementErrors()).toHaveLength(0);
  });

  it('THE CI SCHEDULE: hidden for longer than the debounce, the autosave logs the replacement-source error and writes nothing', async () => {
    const { harness, layer, edit } = await openEditedTypeLayer();
    const liveLayer = harness.store.layers[layer.id];
    const historyBefore = harness.store.history;
    setOffscreenAvailable(false);
    edit('MMMMi');
    await advance(1000);
    expect(replacementErrors()).toHaveLength(1);
    expect(String(replacementErrors()[0]![1])).toMatch(/OffscreenCanvas/);
    expect(slot.writes).toHaveLength(0);
    // Nothing the user has is dropped: the live layer, its draft and the history are untouched.
    expect(harness.store.layers[layer.id]).toBe(liveLayer);
    expect(harness.store.history).toBe(historyBefore);
    expect((harness.tool.getToolArgs('text') as { text?: string }).text).toBe('MMMMi');
  });

  it('FIXTURE RULE: restoring the capability before the debounce fires leaves the autosave clean', async () => {
    const { edit } = await openEditedTypeLayer();
    setOffscreenAvailable(false);
    edit('MMMMi');
    await advance(900);
    setOffscreenAvailable(true);
    await advance(200);
    expect(replacementErrors()).toHaveLength(0);
    expect(slot.writes).toHaveLength(1);
    expect(editedText(slot.writes[0])).toMatchObject({ text: 'MMMMi' });
  });

  it('a failed autosave does not brick the next one: after the capability returns, the next change is written', async () => {
    const { edit } = await openEditedTypeLayer();
    setOffscreenAvailable(false);
    edit('MMMMi');
    await advance(1000);
    expect(slot.writes).toHaveLength(0);
    setOffscreenAvailable(true);
    edit('MMMMii');
    await advance(11_000);
    expect(slot.writes.length).toBeGreaterThanOrEqual(1);
    expect(editedText(slot.writes.at(-1))).toMatchObject({ text: 'MMMMii' });
  });
});
