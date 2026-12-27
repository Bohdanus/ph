/**
 * PEWORK-1477: seeded sequences of display ratio changes, memory changes and retry triggers, judged by a model written from
 * the stated behaviour.
 *
 * The real Main, store, workspace, tool areas and memory ledger run over tiny photos. The model: a ratio that makes an overlay
 * backing (tool, rectangle, marching ants) larger asks the ledger first, for the new backing, the intermediate one the width
 * is written through, and the old backing unless it is charged already. Granted, every grown overlay is charged its new bytes
 * and carries the new scale; refused, nothing is written at all and the old backing and scale stay. A refused growth is asked
 * again when the window is resized or a document gesture closes, never because memory merely drained, and never while a
 * gesture is open. A shrink gives the charge back down to the backing that is left.
 *
 * After every operation the three overlay backings (width, height, ratio attribute), the ledger, the writes made to the
 * backings (none on a refusal, and no intermediate backing larger than what was asked for) and every draw a tool area made
 * (never into a backing that is not the final one) are compared with the model. With no workspace memory policy a ratio
 * change resizes without asking, as before.
 *
 * DPR_MODEL_SEEDS (default 24) sets how many seeded sequences run, DPR_MODEL_SEED_BASE (default 1) the first seed and
 * DPR_MODEL_LENGTH (default 14) the operations in each. A failing sequence is shrunk and printed with its seed.
 */
import { StrictMode, useLayoutEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Main from '../Main.tsx';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import {
  MAX_LEDGER_METADATA_UNITS,
  WorkspaceMemoryLedger,
  type HolderCapability,
} from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}));
vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ patchToolArgs: vi.fn(), toolArgs: { toolName: 'draw' } }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
vi.mock('../DrawToolArea.tsx', () => ({ DrawToolArea: () => null }));

const SEEDS = Number(process.env.DPR_MODEL_SEEDS ?? 24);
const SEED_BASE = Number(process.env.DPR_MODEL_SEED_BASE ?? 1);
const LENGTH = Number(process.env.DPR_MODEL_LENGTH ?? 14);
const BUDGET = 1_000_000;
const RATIOS = [1, 1.25, 1.5, 2, 2.625, 3] as const;
const PHOTOS = [
  { width: 3, height: 3 },
  { width: 3, height: 5 },
  { width: 5, height: 3 },
  { width: 4, height: 4 },
  { width: 2, height: 6 },
] as const;
const TOOLS = ['draw', 'color-sampler', 'ruler', 'crop'] as const;
const OVERLAYS = ['tool-overlay-canvas', 'rect-overlay-canvas', 'selection-ants-canvas'] as const;

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op =
  | { k: 'ratio'; ratio: number }
  | { k: 'resize' }
  | { k: 'free'; ratio: number; delta: -1 | 0 | 1 }
  | { k: 'drain' }
  | { k: 'gesture-open' }
  | { k: 'gesture-close' };

function generate(seed: number, length: number): Op[] {
  const next = rng(seed);
  const ops: Op[] = [];
  for (let index = 0; index < length; index += 1) {
    const roll = next();
    const ratio = RATIOS[Math.floor(next() * RATIOS.length)]!;
    if (roll < 0.3) ops.push({ k: 'ratio', ratio });
    else if (roll < 0.45) ops.push({ k: 'resize' });
    else if (roll < 0.7) ops.push({ k: 'free', ratio, delta: ([-1, 0, 1] as const)[Math.floor(next() * 3)]! });
    else if (roll < 0.8) ops.push({ k: 'drain' });
    else if (roll < 0.9) ops.push({ k: 'gesture-open' });
    else ops.push({ k: 'gesture-close' });
  }
  return ops;
}

type Size = { width: number; height: number };
const backing = (photo: Size, scale: number): Size => ({
  width: Math.round(photo.width * scale),
  height: Math.round(photo.height * scale),
});
const bytes = ({ width, height }: Size) => width * height * 4;
/** The largest backing a resize passes through: the width is written before the height. */
const peak = (from: Size, to: Size) =>
  Math.max(bytes(to), from.width === to.width ? 0 : bytes({ width: to.width, height: from.height }));

function raster(id: string, size: Size): Layer {
  const pos = { x: 0, y: 0, ...size };
  const pixels = new Uint8ClampedArray(size.width * size.height * 4).fill(255);
  const bitmap = { ...size, pixels, close: vi.fn() } as unknown as ImageBitmap;
  return {
    id,
    name: id,
    order: 0,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: 'photo.png', isBedrock: false, pos },
  };
}

function payload(documentId: string, size: Size): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = documentFrameFromSize(size);
  const layers = { base: raster('base', size) };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'base',
      fileName: 'photo.png',
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

type Handle = {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
};
const handle = {} as Handle;
function Probe() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return null;
}

const setRatio = (ratio: number) =>
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: ratio });
const nativeWidth = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
const nativeHeight = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;

function watchBackingWrites(canvas: HTMLCanvasElement, record: (axis: 'width' | 'height') => void) {
  for (const axis of ['width', 'height'] as const) {
    const descriptor = axis === 'width' ? nativeWidth : nativeHeight;
    Object.defineProperty(canvas, axis, {
      configurable: true,
      get: () => descriptor.get!.call(canvas) as number,
      set: (value: number) => {
        descriptor.set!.call(canvas, value);
        record(axis);
      },
    });
  }
}

const coverage: Record<string, number> = {};
const hit = (name: string) => {
  coverage[name] = (coverage[name] ?? 0) + 1;
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const image = readPixelSource(source)!;
      return { width: image.width, height: image.height, pixels: image.data, close: vi.fn() };
    })
  );
  setRatio(1);
});

afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
  setRatio(1);
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const registry = getAssetRegistry();
  for (const id of ['dpr-model-a', 'dpr-model-b']) registry.disposeDocument(id);
});

type Config = { photo: Size; two: boolean; tool: (typeof TOOLS)[number]; policy: boolean };

function configFor(seed: number): Config {
  const next = rng(seed ^ 0x51ed270b);
  return {
    photo: PHOTOS[Math.floor(next() * PHOTOS.length)]!,
    two: next() < 0.6,
    tool: TOOLS[Math.floor(next() * TOOLS.length)]!,
    policy: next() < 0.9,
  };
}

function renderEditor() {
  return render(
    <StrictMode>
      <FileProvider>
        <StoreProvider>
          <WorkspaceProvider>
            <UnsavedChangesProvider>
              <Probe />
              <Main />
            </UnsavedChangesProvider>
          </WorkspaceProvider>
        </StoreProvider>
      </FileProvider>
    </StrictMode>
  );
}

// PEWORK-1674. One reservation takes three metadata units. After it is returned,
// three new identities with one holder each need six. At the intermediate limits
// the ledger is internally consistent but misses real backings. Replace the partial
// outcomes with all-or-none admission when retained ownership is transferred safely.
describe('mounted Main at the overlay metadata limit', () => {
  it.each([
    { units: 2, grown: false, charged: 0 },
    { units: 3, grown: true, charged: 1 },
    { units: 5, grown: true, charged: 2 },
    { units: 6, grown: true, charged: 3 },
    { units: 9, grown: true, charged: 3 },
  ])('with $units units left, grows=$grown and tracks $charged overlays', ({ units, grown, charged }) => {
    const ledger = new WorkspaceMemoryLedger(BUDGET);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    const view = renderEditor();
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('dpr-model-a', { width: 3, height: 3 }) }));
    const before = handle.store.getCurrentState();
    // The main display canvas changes resolution. Compare the accepted document raster in logical pixels.
    const pixels = () => readPixelSource(handle.store.getCurrentState().layers.base!.bitmap!)!.data;
    const original = pixels().slice();
    expect(original).toHaveLength(36);
    const canvases = OVERLAYS.map((id) => screen.getByTestId(id) as HTMLCanvasElement);
    const dimensions = () => canvases.map(({ width, height }) => [width, height]);
    expect(dimensions()).toEqual(canvases.map(() => [3, 3]));
    expect(ledger.snapshot()).toMatchObject({ liveAllocations: 0, openReservations: 0 });
    const writes = canvases.map((canvas) => {
      const trace: string[] = [];
      watchBackingWrites(canvas, (axis) => trace.push(`${axis}:${canvas.width}x${canvas.height}`));
      return trace;
    });
    const growth = canvases.map(() => ['width:6x3', 'height:6x6']);
    const identity = {};
    const filler: HolderCapability[] = [];
    const reserve = vi.spyOn(ledger, 'tryReserve');
    const resize = () =>
      act(() => {
        setRatio(2);
        window.dispatchEvent(new Event('resize'));
      });
    try {
      // One shared identity and N separate tokens consume 1 + N units without consuming bytes.
      for (let i = 0; i < MAX_LEDGER_METADATA_UNITS - units - 1; i++) filler.push(ledger.adopt(identity, 0));
      expect(ledger.snapshot().availableBytes).toBe(BUDGET);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        resize();
        expect(error.mock.calls).toEqual(
          Array.from({ length: grown ? 3 - charged : 0 }, () => [
            'An overlay backing could not be charged',
            expect.stringContaining('ledger metadata limit'),
          ])
        );
      } finally {
        error.mockRestore();
      }
      expect(reserve.mock.calls).toEqual([[0, 3 * (36 + 144)]]);
      expect(writes).toEqual(grown ? growth : [[], [], []]);
      expect(dimensions()).toEqual(canvases.map(() => (grown ? [6, 6] : [3, 3])));
      expect(canvases.map((c) => c.getAttribute('data-hidpi-ratio'))).toEqual(canvases.map(() => (grown ? '2' : null)));
      expect(ledger.snapshot()).toMatchObject({
        liveBytes: charged * 144,
        liveAllocations: 1 + charged,
        openReservations: 0,
      });
      ledger.assertConsistent();
    } finally {
      for (const token of filler) token.release();
    }

    // Only the pre-write refusal retries. A partial registration looks successful to Main.
    resize();
    const retained = grown ? charged : 3;
    expect(reserve).toHaveBeenCalledTimes(grown ? 1 : 2);
    expect(writes).toEqual(growth);
    expect(dimensions()).toEqual(canvases.map(() => [6, 6]));
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: retained * 144,
      liveAllocations: retained,
      openReservations: 0,
    });
    const after = handle.store.getCurrentState();
    expect(after.documentId).toBe(before.documentId);
    expect(after.layers).toBe(before.layers);
    expect(after.history).toBe(before.history);
    expect(after.historyIndex).toBe(before.historyIndex);
    expect(after.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(pixels()).toEqual(original);

    view.unmount();
    expect(dimensions()).toEqual(canvases.map((_, i) => (i < retained ? [0, 0] : [6, 6])));
    expect(ledger.snapshot()).toMatchObject({ availableBytes: BUDGET, liveAllocations: 0, openReservations: 0 });
    ledger.assertConsistent();
  });
});

/** One sequence against the real code. Returns the first disagreement, or null. */
async function run(ops: readonly Op[], config: Config): Promise<string | null> {
  const { photo, two, tool, policy } = config;
  const ledger = new WorkspaceMemoryLedger(BUDGET);
  const reservations: { fail: () => void }[] = [];
  if (policy) {
    const tryReserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...request) => {
      const outcome = tryReserve(...request);
      if (outcome.ok) reservations.push(outcome.reservation);
      return outcome;
    });
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  } else setExportMemoryPolicy(null);
  setRatio(1);

  const view = renderEditor();
  let failure: string | null = null;
  try {
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('dpr-model-a', photo) }));
    if (two) {
      act(() => {
        expect(handle.owner.addPhoto({ label: 'b.png', payload: payload('dpr-model-b', photo) }).ok).toBe(true);
      });
    }
    if (tool !== 'draw') act(() => handle.dispatch({ type: 'SET_TOOL_NAME', payload: tool }));

    const canvases = () => OVERLAYS.map((id) => screen.getByTestId(id) as HTMLCanvasElement);
    // Every write to a backing, and every draw, with the size of the backing at that moment.
    type Event = { what: string; canvas: number; width: number; height: number };
    let events: Event[] = [];
    const frames = vi.spyOn(window, 'requestAnimationFrame');
    const watched = new Set<HTMLCanvasElement>();
    const watch = () => {
      canvases().forEach((canvas, index) => {
        if (watched.has(canvas)) return;
        watched.add(canvas);
        watchBackingWrites(canvas, (what) => {
          events.push({ what, canvas: index, width: canvas.width, height: canvas.height });
        });
        const context = canvas.getContext('2d');
        if (!context) return;
        for (const method of ['clearRect', 'fillRect', 'strokeRect', 'stroke', 'fill', 'drawImage'] as const) {
          const original = context[method] as (...args: unknown[]) => unknown;
          if (typeof original !== 'function') continue;
          (context as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
            events.push({ what: `draw:${method}`, canvas: index, width: canvas.width, height: canvas.height });
            return original.apply(context, args);
          };
        }
      });
    };
    watch();

    // The model's state.
    let ratio = 1;
    let scale = 1;
    /** What each overlay is charged. The three are always alike here. */
    let charge = 0;
    let kept = false;
    let gesture = false;
    let filler: { fail: () => void; state: string } | null = null;
    const apply = () => {
      const from = backing(photo, scale);
      const to = backing(photo, ratio);
      const growing = policy && ratio > scale && peak(from, to) > bytes(from);
      if (!growing) {
        scale = ratio;
        if (charge > 0) charge = Math.min(charge, bytes(backing(photo, scale)));
        kept = false;
        return { wrote: from.width !== to.width || from.height !== to.height, peak: Math.max(bytes(from), bytes(to)) };
      }
      const needed = 3 * (peak(from, to) + Math.max(0, bytes(from) - charge));
      const available = BUDGET - freeze() - 3 * charge;
      if (available < needed) {
        kept = true;
        hit('refused growth');
        return { wrote: false, peak: bytes(from) };
      }
      scale = ratio;
      charge = bytes(to);
      kept = false;
      hit('granted growth');
      return { wrote: true, peak: peak(from, to) };
    };
    let fillerBytes = 0;
    const freeze = () => fillerBytes;
    const setFiller = (target: number) => {
      // `target` is the room to leave: the ledger holds the charges and whatever else is reserved here.
      filler?.fail();
      filler = null;
      fillerBytes = 0;
      const room = BUDGET - 3 * charge;
      const take = Math.max(0, room - target);
      if (take > 0) {
        const granted = ledger.tryReserve(0, take);
        if (granted.ok) {
          filler = granted.reservation;
          fillerBytes = take;
        }
      }
    };

    const resizeEvent = () => {
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
    };
    const setWindowRatio = (value: number) => {
      act(() => {
        setRatio(value);
        window.dispatchEvent(new Event('resize'));
      });
    };

    for (let index = 0; index < ops.length && !failure; index += 1) {
      const op = ops[index]!;
      events = [];
      frames.mockClear();
      let expectWrites: { wrote: boolean; peak: number } | null = null;
      switch (op.k) {
        case 'ratio': {
          // A new ratio always asks again; the same one only does so as a retry, which a gesture holds back.
          const changed = op.ratio !== ratio;
          ratio = op.ratio;
          if (changed || (kept && !gesture)) expectWrites = apply();
          setWindowRatio(op.ratio);
          break;
        }
        case 'resize': {
          // The same ratio: only a pending retry makes anything of it.
          if (kept && !gesture) expectWrites = apply();
          resizeEvent();
          if (expectWrites) hit('retry on a window resize');
          break;
        }
        case 'free': {
          if (!policy) break;
          const from = backing(photo, scale);
          const to = backing(photo, op.ratio);
          const needed =
            op.ratio > scale && peak(from, to) > bytes(from)
              ? 3 * (peak(from, to) + Math.max(0, bytes(from) - charge))
              : 0;
          setFiller(Math.max(0, needed + op.delta));
          break;
        }
        case 'drain': {
          // Memory comes back and nothing tells the overlays: they stay as they are until something asks again.
          setFiller(BUDGET);
          if (kept) hit('memory drained with a refusal pending');
          break;
        }
        case 'gesture-open': {
          if (gesture) break;
          act(() => {
            expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
          });
          gesture = true;
          break;
        }
        case 'gesture-close': {
          if (!gesture) break;
          if (kept) expectWrites = apply();
          // The listeners hear of the release in a microtask.
          await act(async () => {
            resetDocumentGestures();
            await Promise.resolve();
          });
          gesture = false;
          if (expectWrites) hit('retry when a gesture closed');
          break;
        }
      }
      watch();

      // The backings and the ledger.
      const expected = backing(photo, scale);
      const attr = scale === 1 ? null : String(scale);
      for (const [i, canvas] of canvases().entries()) {
        if (canvas.width !== expected.width || canvas.height !== expected.height) {
          failure = `overlay ${i} is ${canvas.width}x${canvas.height}, the model says ${expected.width}x${expected.height} at scale ${scale}`;
        } else if (canvas.getAttribute('data-hidpi-ratio') !== attr) {
          failure = `overlay ${i} carries scale ${canvas.getAttribute('data-hidpi-ratio')}, the model says ${attr}`;
        }
      }
      if (!failure && policy) {
        const snap = ledger.snapshot();
        const held = BUDGET - snap.availableBytes;
        if (held !== fillerBytes + 3 * charge) {
          failure = `the ledger holds ${held} bytes, the model expects ${3 * charge} charged plus ${fillerBytes} reserved by the test`;
        }
      }
      // Writes: none when nothing changes, and never a backing larger than the admitted peak.
      if (!failure && expectWrites) {
        const writes = events.filter((e) => e.what === 'width' || e.what === 'height');
        if (!expectWrites.wrote && writes.length) failure = `a refused growth wrote ${JSON.stringify(writes)}`;
        const largest = Math.max(0, ...writes.map((e) => e.width * e.height * 4));
        if (!failure && largest > expectWrites.peak) {
          failure = `a backing of ${largest} bytes was written, more than the ${expectWrites.peak} that was admitted`;
        }
      }
      // The tool areas that draw on the overlay paint it again after a growth wiped it.
      if (!failure && expectWrites?.wrote && events.some((e) => e.what === 'width' || e.what === 'height')) {
        const lastWrite = events.map((e) => e.what === 'width' || e.what === 'height').lastIndexOf(true);
        if (tool === 'ruler' || tool === 'color-sampler') {
          const lastClear = events.map((e) => e.what === 'draw:clearRect' && e.canvas === 0).lastIndexOf(true);
          if (lastClear < lastWrite) failure = `the ${tool} area did not paint the overlay again after it was resized`;
          else hit('a tool area painted after a growth');
        }
        if (tool === 'crop') {
          if (frames.mock.calls.length === 0)
            failure = 'the crop area did not ask for a frame to redraw its chrome after the overlay was resized';
          else hit('crop redrew after a growth');
        }
      }
      // Draws: always into the final backing, never a half-grown one.
      if (!failure) {
        const drawn = events.filter((e) => e.what.startsWith('draw:'));
        const bad = drawn.find((e) => e.width !== expected.width || e.height !== expected.height);
        if (bad)
          failure = `a draw (${bad.what}) went into an overlay of ${bad.width}x${bad.height}, final is ${expected.width}x${expected.height}`;
        if (drawn.length) hit('a tool area drew');
      }
      if (failure) failure = `step ${index} ${JSON.stringify(op)}: ${failure}`;
    }
    if (!failure) {
      // Back at the plain ratio with room: the ledger returns to nothing and the unmount gives every charge back.
      act(() => resetDocumentGestures());
      setFiller(BUDGET);
      view.unmount();
      if (policy && ledger.snapshot().availableBytes !== BUDGET - fillerBytes) {
        failure = `after unmount the ledger holds ${BUDGET - ledger.snapshot().availableBytes} bytes`;
      }
    }
  } finally {
    cleanup();
    for (const reservation of reservations.splice(0)) {
      try {
        reservation.fail();
      } catch {
        /* already returned */
      }
    }
    setExportMemoryPolicy(null);
    resetDocumentGestures();
    for (const id of ['dpr-model-a', 'dpr-model-b']) getAssetRegistry().disposeDocument(id);
  }
  return failure;
}

async function shrink(ops: readonly Op[], config: Config): Promise<Op[]> {
  let current = [...ops];
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const candidate = current.filter((_, i) => i !== index);
      if (await run(candidate, config)) {
        current = candidate;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return current;
}

describe('overlay growth on a display ratio change against a model', () => {
  it('agrees with the model on seeded sequences', async () => {
    const failures: string[] = [];
    for (let seed = SEED_BASE; seed < SEED_BASE + SEEDS; seed += 1) {
      const ops = generate(seed, LENGTH);
      const config = configFor(seed);
      const failure = await run(ops, config);
      if (failure) {
        const minimal = await shrink(ops, config);
        failures.push(
          `seed ${seed} ${JSON.stringify(config)}: ${(await run(minimal, config)) ?? failure}\n  ${JSON.stringify(minimal)}`
        );
        if (failures.length >= 3) break;
      }
    }
    expect(failures).toEqual([]);
    for (const name of [
      'refused growth',
      'granted growth',
      'retry on a window resize',
      'retry when a gesture closed',
      'memory drained with a refusal pending',
      'a tool area drew',
      'a tool area painted after a growth',
      'crop redrew after a growth',
    ]) {
      expect(coverage[name] ?? 0, `the sequences never reached: ${name}`).toBeGreaterThan(0);
    }
  }, 600_000);
});

describe('a refused growth that a later trigger grants, with each tool that draws on the overlay', () => {
  const photo = { width: 3, height: 3 };
  const refusedThenDrained: Op[] = [{ k: 'free', ratio: 1.5, delta: -1 }, { k: 'ratio', ratio: 1.5 }, { k: 'drain' }];
  const triggers: Record<string, Op[]> = {
    'a window resize': [...refusedThenDrained, { k: 'resize' }],
    'a gesture closing': [
      { k: 'free', ratio: 1.5, delta: -1 },
      { k: 'ratio', ratio: 1.5 },
      { k: 'gesture-open' },
      { k: 'drain' },
      { k: 'resize' },
      { k: 'gesture-close' },
    ],
  };
  const cases = (['ruler', 'color-sampler', 'crop'] as const).flatMap((tool) =>
    Object.keys(triggers).map((trigger) => [tool, trigger] as const)
  );

  it.each(cases)(
    'with the %s tool, after %s the overlay is written once and the tool paints it again',
    async (tool, trigger) => {
      const key = tool === 'crop' ? 'crop redrew after a growth' : 'a tool area painted after a growth';
      const before = coverage[key] ?? 0;
      expect(await run(triggers[trigger]!, { photo, two: true, tool, policy: true })).toBeNull();
      expect(coverage[key] ?? 0, 'the growth was never granted by the trigger').toBeGreaterThan(before);
    }
  );
});
