// Goes to: src/components/Main/__tests__/AlignedOffset.model.test.tsx
// Registration: none (src/ test, not scripts/__tests__).
//
// A seeded random event sequence is driven through the REAL Clone Stamp and Healing Brush tool areas
// (real store, real tool-args provider, real paint-stroke hook) and every stroke's sampling offset is
// compared with a pure model of the Aligned state machine. Only the layer writer and the pointer
// geometry are doubled: each write is a promise the test settles, in any order, with accepted or refused.
import { act, fireEvent, render } from '@testing-library/react';
import { cloneDeep } from 'lodash-es';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import type { Layer } from '../../../contexts/layer-types.ts';
import type { Point } from '../../../contexts/general-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { cloneStamp, type CloneStampToolArgs } from '../../../tools/cloneStamp.ts';
import { createPixelCanvasContext } from '../../../test/setup.ts';
import { CloneStampToolArea } from '../CloneStampToolArea.tsx';
import { HealingBrushToolArea } from '../HealingBrushToolArea.tsx';

type ToolKey = 'clone-stamp' | 'healing-brush';
type Write = {
  layerId: string;
  tool: ToolKey;
  samplingOffset: Point | undefined;
  source: Point | null | undefined;
  settle: (accepted: boolean) => void;
  settled: boolean;
};

const writes = vi.hoisted(() => ({ list: [] as unknown[], previews: [] as unknown[] }));
const layerApi = vi.hoisted(() => ({
  tempUpdateLayer: vi.fn(),
  updateLayerByTool: vi.fn(),
  cancelLayerPreview: vi.fn(),
  createLayerFromTool: vi.fn(),
}));
const pointerState = vi.hoisted(() => ({ activePointer: null as number | null, down: { current: false } }));

vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => layerApi }));
vi.mock('../../../util/tool-settings-storage.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../util/tool-settings-storage.ts')>();
  return {
    ...actual,
    hydrateToolSettingsFromStorage: vi.fn(),
    scheduleExplicitToolSettingsStorageWrite: vi.fn(),
    scheduleToolSettingsStorageWrite: vi.fn(),
  };
});
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== null) return false;
      pointerState.activePointer = event.pointerId;
      pointerState.down.current = true;
      return true;
    },
    isPointerMoveValid: () => pointerState.activePointer !== null,
    isPointerUpValid: (event: PointerEvent) => {
      if (pointerState.activePointer !== event.pointerId) return false;
      pointerState.activePointer = null;
      pointerState.down.current = false;
      return true;
    },
    releasePointer: () => {
      pointerState.activePointer = null;
      pointerState.down.current = false;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: pointerState.down,
  }),
}));

/**
 * The model: what the card says, kept apart from the hook's own bookkeeping.
 *
 * `forgetOnRefusal` mirrors one known deviation: when a write is refused, the offset a still pending
 * earlier write lent to later strokes is forgotten too (see the open-defect test next to this file).
 * With it off the model is the strict reading of the card: a stroke pressed while any write is pending
 * and not refused reads at that write's offset.
 */
class OffsetModel {
  aligned: boolean;
  source: Point | null = null;
  /** The offset the first accepted write after an Alt-click fixed. */
  fixed: Point | null = null;
  epoch = 0;
  pending: { id: number; offset: Point; epoch: number }[] = [];
  /** Only used when `forgetOnRefusal` is on: the last offset lent, until a refusal takes it back. */
  lent: Point | null = null;
  readonly forgetOnRefusal: boolean;

  constructor(aligned: boolean, forgetOnRefusal: boolean) {
    this.aligned = aligned;
    this.forgetOnRefusal = forgetOnRefusal;
  }

  altClick(point: Point) {
    this.source = point;
    this.fixed = null;
    this.lent = null;
    this.epoch++;
    this.pending = [];
  }

  /** A layer or document switch, a tool switch away: writes still pending lose the right to fix. */
  scopeChange() {
    this.epoch++;
    this.lent = this.fixed;
    this.pending = [];
  }

  /** What a stroke pressed at `start` reads at. */
  press(start: Point): Point {
    const own = { x: this.source!.x - start.x, y: this.source!.y - start.y };
    if (!this.aligned) return own;
    if (this.fixed) return this.fixed;
    if (this.forgetOnRefusal) return this.lent ?? own;
    // A write still pending lends its offset to a stroke pressed meanwhile.
    return this.pending.at(-1)?.offset ?? own;
  }

  release(id: number, offset: Point) {
    if (!this.aligned) return;
    this.pending.push({ id, offset, epoch: this.epoch });
    this.lent = offset;
  }

  settle(id: number, accepted: boolean) {
    const entry = this.pending.find((candidate) => candidate.id === id);
    this.pending = this.pending.filter((candidate) => candidate.id !== id);
    if (!entry || entry.epoch !== this.epoch) return;
    if (!accepted) {
      this.lent = this.fixed;
      return;
    }
    if (!this.fixed) {
      this.fixed = entry.offset;
      this.lent = entry.offset;
    }
  }
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const makeLayer = (id: string, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 400, height: 300 },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

const LAYER_SET = {
  a: makeLayer('a'),
  b: makeLayer('b', { locked: true }),
  // A layer that does not start at the document origin: its source and points are rebased, the offset is not.
  c: makeLayer('c', { pos: { x: 30, y: 20, width: 340, height: 260 } }),
  d: makeLayer('d', { isBedrock: true }),
};
const ENABLED = new Set(['a', 'c']);

type Handles = {
  dispatch: ReturnType<typeof useStore>[1];
  store: () => ReturnType<typeof useStore>[0];
  patch: ReturnType<typeof useCurrentTool>['patchToolArgs'];
};

function mount() {
  const handles = {} as Handles;
  const Probe = () => {
    const [store, dispatch] = useStore();
    const { patchToolArgs } = useCurrentTool();
    useEffect(() => {
      handles.dispatch = dispatch;
      handles.store = () => store;
      handles.patch = patchToolArgs;
    });
    return store.toolName === 'clone-stamp' ? (
      <CloneStampToolArea overlayCtxRef={{ current: null }} />
    ) : store.toolName === 'healing-brush' ? (
      <HealingBrushToolArea overlayCtxRef={{ current: null }} />
    ) : null;
  };
  const view = render(
    <StoreProvider>
      <CurrentToolProvider>
        <Probe />
      </CurrentToolProvider>
    </StoreProvider>
  );
  return { handles, view };
}

let documentCounter = 0;
const replaceDocument = (handles: Handles, activeLayerId: string) => {
  const baseline = {
    id: `baseline-${documentCounter}`,
    actionName: OPEN_DOCUMENT_ACTION,
    layerId: 'a',
    documentSource: {
      layers: LAYER_SET,
      size: { width: 400, height: 300 },
      frame: { x: 0, y: 0, width: 400, height: 300 },
    },
  };
  handles.dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId: `doc-${documentCounter++}`,
      history: [baseline],
      historyIndex: 0,
      updates: {
        layers: cloneDeep(LAYER_SET),
        activeLayerId,
        totalSize: { width: 400, height: 300 },
        documentFrame: { x: 0, y: 0, width: 400, height: 300 },
        hasImage: true,
      },
    },
  } as never);
};

const flush = () => act(async () => {});

type EventKind = 'alt' | 'stroke' | 'cancel' | 'layer' | 'doc' | 'toolAway' | 'align' | 'settle';

function runSequence(tool: ToolKey, seed: number, length: number, trace?: string[]) {
  const random = mulberry32(seed);
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T,>(items: readonly T[]): T => items[int(items.length)]!;
  const point = (): Point => ({ x: 10 + int(380), y: 10 + int(280) });
  const { handles, view } = mount();
  documentCounter = 0;
  pointerState.activePointer = null;
  resetDocumentGestures();
  writes.list = [];
  writes.previews = [];
  layerApi.tempUpdateLayer.mockImplementation(({ toolArgs }: { toolArgs: Record<string, unknown> }) => {
    writes.previews.push(toolArgs);
  });
  layerApi.updateLayerByTool.mockImplementation(
    ({ id, toolArgs }: { id: string; toolArgs: Record<string, unknown> }) => {
      // The interactive options state never reaches a committed action, so history and autosave cannot hold it.
      expect(Object.keys(toolArgs)).not.toContain('alignedOffset');
      expect(Object.keys(toolArgs)).not.toContain('alignedSource');
      return new Promise<boolean>((resolve) => {
        const write: Write = {
          layerId: id,
          tool,
          samplingOffset: toolArgs.samplingOffset as Point | undefined,
          source: toolArgs.source as Point | null | undefined,
          settled: false,
          settle: (accepted) => {
            write.settled = true;
            resolve(accepted);
          },
        };
        writes.list.push(write);
      });
    }
  );
  const initialAligned = (lastSavedSettings[tool] as { aligned: boolean }).aligned;
  const model = new OffsetModel(initialAligned, process.env.ALIGNED_MODEL !== 'strict');
  let pointerId = 1;
  let activeLayer = 'a';
  let away = false;
  const ids = new Map<Write, number>();
  let nextId = 1;
  const log = (line: string) => trace?.push(line);

  return (async () => {
    await act(async () => {
      replaceDocument(handles, 'a');
      handles.dispatch({ type: 'SET_TOOL_NAME', payload: tool });
    });
    await flush();
    const area = () => view.container.firstElementChild as HTMLElement;
    const comparisons: { event: string; expected: Point; actual: Point | undefined }[] = [];

    for (let step = 0; step < length; step++) {
      const pendingWrites = (writes.list as Write[]).filter((write) => !write.settled);
      const kind: EventKind = pick<EventKind>([
        'alt',
        'stroke',
        'stroke',
        'stroke',
        'stroke',
        'stroke',
        'cancel',
        'layer',
        'doc',
        'toolAway',
        'align',
        'settle',
        'settle',
        'settle',
      ]);
      if (kind === 'alt') {
        if (away) continue;
        const where = point();
        fireEvent.pointerDown(area(), {
          button: 0,
          pointerId: pointerId++,
          altKey: true,
          clientX: where.x,
          clientY: where.y,
        });
        model.altClick(where);
        log(`alt ${where.x},${where.y}`);
      } else if (kind === 'stroke' || kind === 'cancel') {
        if (away) continue;
        const start = point();
        const end = { x: start.x + int(40) - 20, y: start.y + int(40) - 20 };
        const id = pointerId++;
        const enabled = model.source !== null && ENABLED.has(activeLayer);
        const before = (writes.list as Write[]).length;
        fireEvent.pointerDown(area(), { button: 0, pointerId: id, clientX: start.x, clientY: start.y });
        const expected = enabled ? model.press(start) : null;
        fireEvent.pointerMove(area(), { button: 0, pointerId: id, clientX: end.x, clientY: end.y });
        if (enabled) {
          // The live preview of a stroke reads at the offset its commit will carry.
          const preview = writes.previews.at(-1) as { samplingOffset?: Point } | undefined;
          expect(preview?.samplingOffset).toEqual(expected);
        }
        if (kind === 'cancel') {
          fireEvent.pointerLeave(area(), { button: 0, pointerId: id });
          expect((writes.list as Write[]).length).toBe(before);
          log(`cancel ${start.x},${start.y}`);
          await flush();
        } else {
          fireEvent.pointerUp(area(), { button: 0, pointerId: id, clientX: end.x, clientY: end.y });
          const created = (writes.list as Write[]).slice(before);
          if (!enabled) {
            expect(created).toHaveLength(0);
            log(`stroke refused-at-surface ${start.x},${start.y}`);
          } else {
            expect(created).toHaveLength(1);
            const write = created[0]!;
            ids.set(write, nextId);
            comparisons.push({ event: `step ${step}`, expected: expected!, actual: write.samplingOffset });
            expect(write.samplingOffset).toEqual(expected);
            const origin = activeLayer === 'c' ? { x: 30, y: 20 } : { x: 0, y: 0 };
            expect(write.source).toEqual({ x: model.source!.x - origin.x, y: model.source!.y - origin.y });
            model.release(nextId, expected!);
            const mode = pick(['accept', 'refuse', 'defer', 'defer']);
            log(`stroke ${start.x},${start.y} offset=${expected!.x},${expected!.y} ${mode}`);
            nextId++;
            if (mode !== 'defer') {
              const accepted = mode === 'accept';
              await act(async () => write.settle(accepted));
              model.settle(ids.get(write)!, accepted);
            }
          }
          await flush();
        }
      } else if (kind === 'layer') {
        if (away) continue;
        const next = pick(['a', 'b', 'c', 'd']);
        await act(async () => {
          handles.dispatch({ type: 'SET_ACTIVE_LAYER', payload: next });
        });
        if (next !== activeLayer) model.scopeChange();
        activeLayer = next;
        log(`layer ${activeLayer}`);
      } else if (kind === 'doc') {
        if (away) continue;
        activeLayer = 'a';
        await act(async () => replaceDocument(handles, 'a'));
        model.scopeChange();
        log('doc');
      } else if (kind === 'toolAway') {
        if (!away) {
          await act(async () => handles.dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' }));
          away = true;
          model.scopeChange();
          log('tool away');
        } else {
          await act(async () => handles.dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
          away = false;
          model.scopeChange();
          log('tool back');
        }
      } else if (kind === 'align') {
        if (away) continue;
        const next = !model.aligned;
        await act(async () => handles.patch(tool, { aligned: next } as never));
        model.aligned = next;
        log(`aligned ${next}`);
      } else if (kind === 'settle') {
        if (pendingWrites.length === 0) continue;
        const write = pick(pendingWrites);
        const accepted = random() < 0.6;
        await act(async () => write.settle(accepted));
        model.settle(ids.get(write)!, accepted);
        log(`settle #${ids.get(write)} ${accepted}`);
      }
      await flush();
      const stored = (lastSavedSettings[tool] as { alignedOffset?: Point | null }).alignedOffset ?? null;
      expect(stored, `fixed offset after step ${step} (${kind})`).toEqual(model.fixed);
    }
    for (const write of (writes.list as Write[]).filter((candidate) => !candidate.settled)) {
      const accepted = random() < 0.5;
      await act(async () => write.settle(accepted));
      model.settle(ids.get(write)!, accepted);
      await flush();
    }
    const stored = (lastSavedSettings[tool] as { alignedOffset?: Point | null }).alignedOffset ?? null;
    expect(stored).toEqual(model.fixed);
    view.unmount();
    return comparisons.length;
  })();
}

const SEEDS = Array.from({ length: Number(process.env.ALIGNED_SEEDS ?? 40) }, (_, index) => index + 1);

describe.each(['clone-stamp', 'healing-brush'] as const)('Aligned offset model, %s', (tool) => {
  beforeEach(() => {
    (lastSavedSettings as Record<string, unknown>)[tool] = cloneDeep(defaultSettings[tool]);
    layerApi.tempUpdateLayer.mockReset();
    layerApi.cancelLayerPreview.mockReset();
  });
  afterEach(() => {
    resetDocumentGestures();
  });

  it.each(SEEDS)(
    'seed %i: every stroke reads at the offset the model gives, whatever the event order',
    async (seed) => {
      const trace: string[] = [];
      try {
        await runSequence(tool, seed, Number(process.env.ALIGNED_STEPS ?? 40), trace);
      } catch (error) {
        (error as Error).message += `\ntrace:\n${trace.join('\n')}`;
        throw error;
      }
    }
  );
});

/* ---------- the card's fixture, down to pixels, and the session-scope facts ---------- */

type PixelCtx = CanvasRenderingContext2D;
class PixelCanvas {
  width: number;
  height: number;
  readonly buffer: Uint8ClampedArray;
  readonly ctx: PixelCtx;
  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.buffer = new Uint8ClampedArray(this.width * this.height * 4);
    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((drawn: { pixels?: Uint8ClampedArray }) => {
      if (drawn?.pixels) this.buffer.set(drawn.pixels.subarray(0, this.buffer.length));
    }) as unknown as PixelCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation(
      () => ({ data: this.buffer.slice(), width: this.width, height: this.height, colorSpace: 'srgb' }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        this.buffer.set(image.data.subarray(from, from + image.width * 4), (y + row) * this.width * 4 + x * 4);
      }
    }) as unknown as PixelCtx['putImageData']);
    this.ctx = ctx;
  }
  getContext() {
    return this.ctx;
  }
}

const STRIPES = { width: 120, height: 20 };
/** One colour per column, none repeated, so the column a pixel was copied from can be read back. */
const stripedImage = () => {
  const data = new Uint8ClampedArray(STRIPES.width * STRIPES.height * 4);
  for (let y = 0; y < STRIPES.height; y++) {
    for (let x = 0; x < STRIPES.width; x++) {
      const i = (y * STRIPES.width + x) * 4;
      data[i] = 1 + x * 2;
      data[i + 1] = 255 - x;
      data[i + 2] = x;
      data[i + 3] = 255;
    }
  }
  return data;
};
const columnOf = (pixels: Uint8ClampedArray, x: number, y = 10) => {
  const i = (y * STRIPES.width + x) * 4;
  return pixels[i + 2]!;
};

/** What the processor writes for one committed Clone Stamp stroke, given the pixels before it. */
const applyCloneStroke = (before: Uint8ClampedArray, committed: CloneStampToolArgs) => {
  const bitmap = {
    width: STRIPES.width,
    height: STRIPES.height,
    pixels: before,
    close: vi.fn(),
  } as unknown as ImageBitmap;
  const [canvas] = cloneStamp({ size: STRIPES, bitmap })(committed);
  return (canvas as unknown as PixelCanvas).buffer;
};

describe('Aligned offset, the card fixture through the real tool area and the real processor', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
    (lastSavedSettings as Record<string, unknown>)['clone-stamp'] = cloneDeep(defaultSettings['clone-stamp']);
    pointerState.activePointer = null;
    resetDocumentGestures();
    writes.list = [];
    layerApi.updateLayerByTool.mockImplementation(({ toolArgs }: { toolArgs: Record<string, unknown> }) => {
      writes.list.push(toolArgs);
      return Promise.resolve(true);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const drag = async (area: HTMLElement, id: number, from: number, to: number) => {
    fireEvent.pointerDown(area, { button: 0, pointerId: id, clientX: from, clientY: 10 });
    fireEvent.pointerMove(area, { button: 0, pointerId: id, clientX: to, clientY: 10 });
    fireEvent.pointerUp(area, { button: 0, pointerId: id, clientX: to, clientY: 10 });
    await flush();
  };

  const scenario = async (aligned: boolean) => {
    (lastSavedSettings as Record<string, unknown>)['clone-stamp'] = {
      ...cloneDeep(defaultSettings['clone-stamp']),
      aligned,
      size: 3,
      hardness: 100,
      alpha: 1,
      flow: 100,
    };
    const { handles, view } = mount();
    await act(async () => {
      replaceDocument(handles, 'a');
      handles.dispatch({ type: 'SET_TOOL_NAME', payload: 'clone-stamp' });
    });
    await flush();
    const area = view.container.firstElementChild as HTMLElement;
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, altKey: true, clientX: 0, clientY: 10 });
    await flush();
    await drag(area, 2, 40, 50);
    await drag(area, 3, 70, 80);
    const [first, second] = writes.list as CloneStampToolArgs[];
    let pixels: Uint8ClampedArray = stripedImage();
    pixels = applyCloneStroke(pixels, first!);
    const afterFirst = pixels;
    pixels = applyCloneStroke(afterFirst, second!);
    view.unmount();
    return { first: first!, second: second!, afterFirst, afterSecond: pixels };
  };

  it('Aligned: the second stroke 70 to 80 reads at the offset the first one fixed, columns 30 to 40', async () => {
    const { first, second, afterFirst, afterSecond } = await scenario(true);
    expect(first.samplingOffset).toEqual({ x: -40, y: 0 });
    expect(second.samplingOffset).toEqual({ x: -40, y: 0 });
    // The first stroke, 40 to 50, copied columns 0 to 10.
    expect(columnOf(afterFirst, 45)).toBe(5);
    expect(columnOf(afterSecond, 45)).toBe(5);
    // The second, 70 to 80, copies 30 to 40: the advancing sample point read 10 to 20 here.
    expect(columnOf(afterSecond, 75)).toBe(35);
    expect(columnOf(afterSecond, 72)).toBe(32);
    expect(columnOf(afterSecond, 78)).toBe(38);
  });

  it('Aligned off: the second stroke starts over at the clicked source, columns 0 to 10', async () => {
    const { second, afterSecond } = await scenario(false);
    expect(second.samplingOffset).toEqual({ x: -70, y: 0 });
    expect(columnOf(afterSecond, 75)).toBe(5);
  });
});

describe.each(['clone-stamp', 'healing-brush'] as const)(
  'Aligned offset, a write pending across a change, %s',
  (tool) => {
    beforeEach(() => {
      (lastSavedSettings as Record<string, unknown>)[tool] = { ...cloneDeep(defaultSettings[tool]), aligned: true };
      pointerState.activePointer = null;
      resetDocumentGestures();
      writes.list = [];
      layerApi.tempUpdateLayer.mockReset();
      layerApi.updateLayerByTool.mockImplementation(() => {
        return new Promise<boolean>((resolve) => {
          writes.list.push({ settle: resolve });
        });
      });
    });

    it('keeps the defaults: Clone Stamp starts unaligned, Healing Brush aligned, neither with an offset', () => {
      expect(defaultSettings['clone-stamp']).toMatchObject({ aligned: false, alignedOffset: null });
      expect(defaultSettings['healing-brush']).toMatchObject({ aligned: true, alignedOffset: null });
    });

    it.each(['layer', 'document', 'tool', 'alt-click'] as const)(
      '%s: the write fixes no offset and publishes nothing',
      async (change) => {
        const { handles, view } = mount();
        await act(async () => {
          replaceDocument(handles, 'a');
          handles.dispatch({ type: 'SET_TOOL_NAME', payload: tool });
        });
        await flush();
        const area = () => view.container.firstElementChild as HTMLElement;
        fireEvent.pointerDown(area(), { button: 0, pointerId: 1, altKey: true, clientX: 100, clientY: 100 });
        await flush();
        fireEvent.pointerDown(area(), { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
        fireEvent.pointerUp(area(), { button: 0, pointerId: 2, clientX: 20, clientY: 20 });
        expect(writes.list).toHaveLength(1);
        const stored = () => lastSavedSettings[tool] as { alignedOffset?: Point | null; source: Point | null };
        expect(stored().alignedOffset ?? null).toBeNull();

        await act(async () => {
          if (change === 'layer') handles.dispatch({ type: 'SET_ACTIVE_LAYER', payload: 'c' });
          if (change === 'document') replaceDocument(handles, 'a');
          if (change === 'tool') handles.dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' });
        });
        if (change === 'alt-click') {
          fireEvent.pointerDown(area(), { button: 0, pointerId: 3, altKey: true, clientX: 50, clientY: 60 });
        }
        await flush();
        await act(async () => (writes.list[0] as { settle: (accepted: boolean) => void }).settle(true));
        await flush();

        expect(stored().alignedOffset ?? null).toBeNull();
        // A stale write must not bring back the source it was drawn from either.
        expect(stored().source).toEqual(change === 'alt-click' ? { x: 50, y: 60 } : { x: 100, y: 100 });
      }
    );
  }
);
