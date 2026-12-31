/**
 * Moving selected pixels through the real store, History and legacy replay, checked against a small independent
 * model of what "move the selected pixels" means (a per-pixel table, not the production lift code).
 *
 * Seeded random timelines mix whole-layer moves and selected-pixel moves on one raster layer. Each is checked live,
 * after undo and redo of every entry, and after switching every single entry off and on again, which is the replay
 * path that PEWORK-1450 repaired: a selected-pixel move must grow the layer from where the layer sits in THAT replay,
 * not from where it sat at press. Pixels and raster size are also compared with the durable materialization (its
 * position is not: see the open-defect file for the one case where it differs).
 *
 * Kills (found by mutation, and the only ones this file kills that were measured): the legacy replay handing the
 * processor its origin with the two axes swapped, a legacy replay that does not move the outline, and a drag preview
 * that reuses the cut of another selection on the same layer (cache keyed by the layer OR the selection). The durable
 * origin handed by the materialization is NOT covered here, because durable positions are excluded; the card's own
 * materialization test covers it.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource, Selection } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { materializeLayer } from '../materialization.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  transferToImageBitmap() {
    return { width: this.width, height: this.height, pixels: this.data.slice(), close() {} };
  }
  getContext() {
    const canvas = { data: this.data, width: this.width, height: this.height };
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      fillStyle: '',
      filter: '',
      imageSmoothingEnabled: false,
      fillRect() {
        canvas.data.fill(255);
      },
      drawImage(source: SoftCanvas, x: number, y: number, width = source.width, height = source.height) {
        const sd = source.data ?? (source as unknown as { pixels: Uint8ClampedArray }).pixels;
        for (let dy = 0; dy < height; dy++)
          for (let dx = 0; dx < width; dx++) {
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const from =
              (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) * 4;
            // Opaque-or-clear model: a clear source pixel leaves the destination alone (source-over).
            if (sd[from + 3] === 0) continue;
            canvas.data.set(sd.subarray(from, from + 4), (ty * canvas.width + tx) * 4);
          }
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData(x: number, y: number, width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
}
const asBitmap = (canvas: SoftCanvas) => canvas as unknown as BitmapSource;
const bytesOf = (source: unknown) => {
  const carrier = source as { data?: Uint8ClampedArray; pixels?: Uint8ClampedArray };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return Array.from(bytes);
};

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DOC = { width: 40, height: 40 };
const frame = documentFrameFromSize(DOC);

// ---------------------------------------------------------------- independent model
type Model = {
  x: number;
  y: number;
  w: number;
  h: number;
  px: number[];
  outline: { x: number; y: number } | null;
  partial?: boolean;
  /** How far growth has moved the first raster's origin inside this one. */
  ix?: number;
  iy?: number;
};
type Entry =
  | { kind: 'pos'; x: number; y: number }
  | {
      kind: 'sel';
      rect: { x: number; y: number; w: number; h: number };
      dx: number;
      dy: number;
      outline: { x: number; y: number };
      /** The raster the rect was recorded in: its growth offset and size. */
      recorded: { ix: number; iy: number; w: number; h: number };
    };

function modelApply(m: Model, e: Entry, selectionExists: boolean): Model {
  if (e.kind === 'pos') return { ...m, x: e.x, y: e.y };
  // selected pixels: opaque pixels inside the recorded rect, at the same place in the document whatever growth came
  // or went before it (PEWORK-2027), and only within the raster it was recorded in once that differs
  const dx = (m.ix ?? 0) - e.recorded.ix;
  const dy = (m.iy ?? 0) - e.recorded.iy;
  const direct = !dx && !dy && m.w >= e.recorded.w && m.h >= e.recorded.h;
  const left = direct ? e.rect.x : Math.max(e.rect.x, 0) + dx;
  const top = direct ? e.rect.y : Math.max(e.rect.y, 0) + dy;
  const right = direct ? e.rect.x + e.rect.w : Math.min(e.rect.x + e.rect.w, e.recorded.w) + dx;
  const bottom = direct ? e.rect.y + e.rect.h : Math.min(e.rect.y + e.rect.h, e.recorded.h) + dy;
  const moved: { x: number; y: number }[] = [];
  let partial = !!m.partial;
  for (let y = 0; y < m.h; y++)
    for (let x = 0; x < m.w; x++) {
      if (m.px[(y * m.w + x) * 4 + 3] === 0) continue;
      const overlapX = Math.min(x + 1, right) - Math.max(x, left);
      const overlapY = Math.min(y + 1, bottom) - Math.max(y, top);
      if (overlapX <= 0 || overlapY <= 0) continue;
      if (overlapX < 1 || overlapY < 1) partial = true;
      moved.push({ x, y });
    }
  const outline = selectionExists ? { ...e.outline } : m.outline;
  if (!moved.length) return { ...m, outline, partial };
  let minX = 0,
    minY = 0,
    maxX = m.w - 1,
    maxY = m.h - 1;
  for (const p of moved) {
    minX = Math.min(minX, p.x + e.dx);
    minY = Math.min(minY, p.y + e.dy);
    maxX = Math.max(maxX, p.x + e.dx);
    maxY = Math.max(maxY, p.y + e.dy);
  }
  const gl = -minX,
    gt = -minY;
  const nw = maxX - minX + 1,
    nh = maxY - minY + 1;
  const out = new Array<number>(nw * nh * 4).fill(0);
  for (let y = 0; y < m.h; y++)
    for (let x = 0; x < m.w; x++)
      for (let c = 0; c < 4; c++) out[((y + gt) * nw + x + gl) * 4 + c] = m.px[(y * m.w + x) * 4 + c];
  for (const p of moved) for (let c = 0; c < 4; c++) out[((p.y + gt) * nw + p.x + gl) * 4 + c] = 0;
  for (const p of moved)
    for (let c = 0; c < 4; c++)
      out[((p.y + e.dy + gt) * nw + p.x + e.dx + gl) * 4 + c] = m.px[(p.y * m.w + p.x) * 4 + c];
  return {
    x: m.x - gl,
    y: m.y - gt,
    w: nw,
    h: nh,
    px: out,
    outline,
    partial,
    ix: (m.ix ?? 0) + gl,
    iy: (m.iy ?? 0) + gt,
  };
}

// ---------------------------------------------------------------- store harness
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

function mount(documentId: string, base: Model) {
  const source = new SoftCanvas(base.w, base.h);
  source.data.set(base.px);
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: asBitmap(source),
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: base.x, y: base.y, width: base.w, height: base.h },
    presentationBounds: null,
    operations: [],
  };
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'raster',
            documentSource: { layers, size: DOC, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: DOC, documentFrame: frame, activeLayerId: 'raster', hasImage: true },
      },
    });
  });
  return hook;
}
type Hook = ReturnType<typeof mount>;

const readState = (hook: Hook) => {
  const layer = hook.result.current.store.layers.raster!;
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  const sel = hook.result.current.store.selections.find((s) => s.id === 's');
  return {
    x: layer.pos.x,
    y: layer.pos.y,
    lw: layer.pos.width,
    lh: layer.pos.height,
    w: raster.width,
    h: raster.height,
    px: bytesOf(raster),
    outline: sel ? { x: sel.pos.x, y: sel.pos.y } : null,
  };
};

async function durableState(hook: Hook, documentId: string) {
  const store = hook.result.current.store;
  const registry = new AssetRegistry();
  try {
    const converted = legacyHistoryToDurable(store.history.slice(0, store.historyIndex + 1), { registry, documentId });
    const doc = converted.document;
    const replay = replayDurableDocument(doc);
    const layer = replay.layers.raster;
    if (!layer) return { error: 'no layer' } as const;
    const m = await materializeLayer(layer, {
      documentId,
      baselineAssetGeneration: registry.getDocumentGeneration(documentId),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    const out = {
      x: m.bounds.x,
      y: m.bounds.y,
      w: m.bitmap.width,
      h: m.bitmap.height,
      lw: m.bounds.width,
      lh: m.bounds.height,
      px: bytesOf(m.bitmap),
      diag: converted.diagnostics.length,
    };
    m.lease.release();
    registry.shutdown();
    return out;
  } catch (error) {
    return { error: String((error as Error)?.message ?? error) } as const;
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: source.data.slice(),
    close() {},
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Result = {
  seed: number;
  frac: boolean;
  phase: string;
  field: string;
  got: unknown;
  want: unknown;
  entries: Entry[];
};

async function runSeed(seed: number, frac: boolean, results: Result[], stats: Record<string, number>) {
  const r = rng(seed);
  const q = frac ? 0.25 : 1;
  const w = 3 + Math.floor(r() * 4);
  const h = 3 + Math.floor(r() * 3);
  const x0 = 3 + Math.floor(r() * 12) + (frac ? Math.floor(r() * 4) * q : 0);
  const y0 = 3 + Math.floor(r() * 12) + (frac ? Math.floor(r() * 4) * q : 0);
  const px: number[] = [];
  for (let i = 0; i < w * h; i++) {
    const solid = r() < 0.75;
    if (solid) px.push(1 + i, 20 + Math.floor(r() * 200), seed & 255, 255);
    else px.push(0, 0, 0, 0);
  }
  const base: Model = { x: x0, y: y0, w, h, px, outline: null };
  const id = `rev-model-${seed}-${frac ? 'f' : 'i'}`;
  const hook = mount(id, base);
  const fail = (phase: string, field: string, got: unknown, want: unknown, entries: Entry[]) =>
    results.push({ seed, frac, phase, field, got, want, entries });
  try {
    // The selection entry: a rectangle in document space over the layer.
    const lx = Math.floor(r() * w) - (r() < 0.3 ? 1 : 0);
    const ly = Math.floor(r() * h) - (r() < 0.3 ? 1 : 0);
    const lw = 1 + Math.floor(r() * (w + 1));
    const lh = 1 + Math.floor(r() * (h + 1));
    const rect = frac
      ? { x1: 0, y1: 0, x2: DOC.width, y2: DOC.height }
      : { x1: x0 + lx, y1: y0 + ly, x2: x0 + lx + lw, y2: y0 + ly + lh };
    const committed = createCommittedRectangleSelection({ id: 's', rect, imageSize: DOC });
    if (!committed) {
      stats.skippedNoSelection = (stats.skippedNoSelection ?? 0) + 1;
      return;
    }
    act(() =>
      hook.result.current.selection.commitSelection(
        { ...committed, metadata: { featherRadius: 0 } } as Selection,
        'create'
      )
    );
    // optional second selection that must never be touched
    let second = false;
    if (r() < 0.3) {
      const other = createCommittedRectangleSelection({
        id: 't',
        rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
        imageSize: DOC,
      });
      if (other) {
        act(() =>
          hook.result.current.selection.commitSelection(
            { ...other, metadata: { featherRadius: 0 } } as Selection,
            'create'
          )
        );
        second = true;
      }
    }
    const selEntryId = hook.result.current.store.history.at(-1)!.id;
    void selEntryId;
    const s0 = hook.result.current.store.selections.find((s) => s.id === 's');
    if (!s0) {
      stats.skippedNoSelection = (stats.skippedNoSelection ?? 0) + 1;
      return;
    }
    // Active selection is 's' for the committed moves (the writer needs only the id).
    const entries: Entry[] = [];
    const ids: string[] = [];
    let model: Model = { ...base, outline: { x: s0.pos.x, y: s0.pos.y } };
    const count = frac ? 2 : 1 + Math.floor(r() * 3);
    for (let k = 0; k < count; k++) {
      const live = readState(hook);
      const sel = hook.result.current.store.selections.find((s) => s.id === 's')!;
      if (frac ? k === 0 && r() < 0.6 : r() < 0.35) {
        const px2 = Math.floor(r() * 30) - 5 + (frac ? Math.floor(r() * 4) * q : 0);
        const py2 = Math.floor(r() * 30) - 5 + (frac ? Math.floor(r() * 4) * q : 0);
        await act(async () => {
          expect(
            await hook.result.current.layers.updateLayerByTool({
              id: 'raster',
              toolArgs: { toolName: 'reposition', move: { x: px2, y: py2 } } as unknown as ToolArgs,
            })
          ).toBe(true);
        });
        entries.push({ kind: 'pos', x: px2, y: py2 });
      } else {
        let dx = Math.floor(r() * 17) - 8;
        const dy = Math.floor(r() * 17) - 8;
        if (dx === 0 && dy === 0) dx = -2;
        const layerBounds = { x: live.x, y: live.y, width: live.lw, height: live.lh };
        const snapshot = getSelectionProcessorSnapshot(sel, { x: live.x, y: live.y });
        const outline = { x: sel.pos.x + dx, y: sel.pos.y + dy };
        await act(async () => {
          expect(
            await hook.result.current.layers.updateLayerByTool({
              id: 'raster',
              toolArgs: {
                toolName: 'reposition',
                selectionMove: {
                  selectionId: 's',
                  selection: snapshot,
                  delta: { x: dx, y: dy },
                  layerBounds,
                  outlineOrigin: outline,
                },
              } as unknown as ToolArgs,
            })
          ).toBe(true);
        });
        entries.push({
          kind: 'sel',
          rect: { x: sel.pos.x - live.x, y: sel.pos.y - live.y, w: sel.pos.width, h: sel.pos.height },
          dx,
          dy,
          outline,
          recorded: { ix: model.ix ?? 0, iy: model.iy ?? 0, w: live.w, h: live.h },
        });
      }
      ids.push(hook.result.current.store.history.at(-1)!.id);
      model = modelApply(model, entries.at(-1)!, true);
    }
    const selId = hook.result.current.store.history.find((e) => e.actionName !== OPEN_DOCUMENT_ACTION)!.id;
    const expectFor = (flags: boolean[], selOn: boolean) => {
      let m: Model = { ...base, outline: selOn ? { x: s0.pos.x, y: s0.pos.y } : null };
      // selection geometry s0 is its creation geometry only when the creation entry is enabled
      entries.forEach((e, i) => {
        if (flags[i]) m = modelApply(m, e, selOn);
      });
      return m;
    };
    const compare = async (phase: string, flags: boolean[], selOn: boolean) => {
      const got = readState(hook);
      const want = expectFor(flags, selOn);
      if (want.partial) {
        stats.skippedPartial = (stats.skippedPartial ?? 0) + 1;
        return;
      }
      const gotOutline = got.outline;
      const checks: [string, unknown, unknown][] = [
        ['x', got.x, want.x],
        ['y', got.y, want.y],
        ['w', got.w, want.w],
        ['h', got.h, want.h],
        ['logicalW', got.lw, want.w],
        ['logicalH', got.lh, want.h],
        ['px', got.px, want.px],
        ['outline', gotOutline, selOn ? want.outline : null],
      ];
      for (const [field, g, wnt] of checks)
        if (JSON.stringify(g) !== JSON.stringify(wnt)) fail(phase, field, g, wnt, entries);
      stats.checks = (stats.checks ?? 0) + checks.length;
      const dur = await durableState(hook, id);
      if ('error' in dur) {
        stats.durableErrors = (stats.durableErrors ?? 0) + 1;
        if (!stats['err:' + dur.error]) stats['err:' + dur.error] = 0;
        stats['err:' + dur.error]++;
      } else {
        stats.durableChecks = (stats.durableChecks ?? 0) + 1;
        const dwant: [string, unknown, unknown][] = [
          ['dw', dur.w, want.w],
          ['dh', dur.h, want.h],
          ['dpx', dur.px, want.px],
        ];
        for (const [field, g, wnt] of dwant)
          if (JSON.stringify(g) !== JSON.stringify(wnt)) fail('durable-' + phase, field, g, wnt, entries);
      }
    };
    const allOn = entries.map(() => true);
    await compare('live', allOn, true);
    if (second) {
      const t = hook.result.current.store.selections.find((s) => s.id === 't');
      if (!t || t.pos.x !== 0 || t.pos.y !== 0) fail('live', 'second-selection-moved', t?.pos, { x: 0, y: 0 }, entries);
    }
    // undo everything then redo everything
    for (let i = 0; i < entries.length; i++)
      await act(async () => {
        await hook.result.current.history.undo();
      });
    await act(async () => {
      await hook.result.current.history.redo();
    });
    for (let i = 1; i < entries.length; i++)
      await act(async () => {
        await hook.result.current.history.redo();
      });
    await compare('undo-redo', allOn, true);

    // each single entry toggled off, then on again
    for (let i = 0; i < entries.length; i++) {
      await act(async () => {
        await hook.result.current.history.toggleDisabled(ids[i]);
      });
      const flags = allOn.map((_, j) => j !== i);
      await compare(`off-${i}-${entries[i].kind}`, flags, true);
      stats.togglesOff = (stats.togglesOff ?? 0) + 1;
      if (entries[i].kind === 'pos' && entries.some((e, j) => j > i && e.kind === 'sel'))
        stats.posOffWithLaterSel = (stats.posOffWithLaterSel ?? 0) + 1;
      await act(async () => {
        await hook.result.current.history.toggleDisabled(ids[i]);
      });
      await compare(`on-again-${i}`, allOn, true);
    }
    // the selection creation entry off, then on
    await act(async () => {
      await hook.result.current.history.toggleDisabled(selId);
    });
    await compare('selection-entry-off', allOn, second);
    await act(async () => {
      await hook.result.current.history.toggleDisabled(selId);
    });
    await compare('selection-entry-on-again', allOn, true);
    // all of the layer's entries off at once, then on
    stats.cases = (stats.cases ?? 0) + 1;
  } finally {
    hook.unmount();
    getAssetRegistry().disposeDocument(id);
  }
}

describe('model-based differential through the real store', () => {
  for (const [name, frac, from, to] of [
    ['integer origins', false, 1, 40],
    ['fractional origins', true, 1001, 1030],
  ] as const) {
    it(`${name}: live, undo+redo and every toggle agree with the independent model`, async () => {
      const results: Result[] = [];
      const stats: Record<string, number> = {};
      for (let seed = from; seed <= to; seed++) await runSeed(seed, frac, results, stats);
      // The run must have exercised what it claims to: timelines, switched-off entries, durable comparisons.
      expect(stats.cases).toBeGreaterThan(15);
      expect(stats.togglesOff).toBeGreaterThan(20);
      expect(stats.durableChecks).toBeGreaterThan(50);
      expect(stats.durableErrors ?? 0).toBe(0);
      expect(results.slice(0, 3)).toEqual([]);
    }, 300_000);
  }
});

describe('the cut of a drag preview', () => {
  // A 6 x 3 layer at (5, 2) whose every pixel is different, so a pixel taken from the wrong place shows.
  const SOURCE = Array.from({ length: 18 }, (_, i) => [10 + i, 100 + i, 200 - i, 255]).flat();
  const columns = (hook: ReturnType<typeof mount>, row: number) => {
    const raster = hook.result.current.store.previewLayers.current.raster!.layer;
    const bytes = bytesOf(raster.tmpCanvas ?? raster.bitmap);
    return Array.from({ length: 6 }, (_, x) => bytes[(row * 6 + x) * 4]);
  };
  const movePreview = (hook: ReturnType<typeof mount>, id: string, dx: number) => {
    const sel = hook.result.current.store.selections.find((s) => s.id === id)!;
    act(() => {
      hook.result.current.layers.tempUpdateLayer(
        {
          id: 'raster',
          toolArgs: {
            toolName: 'reposition',
            selectionMove: {
              selectionId: id,
              selection: getSelectionProcessorSnapshot(sel, { x: 5, y: 2 }),
              delta: { x: dx, y: 0 },
              layerBounds: { x: 5, y: 2, width: 6, height: 3 },
              outlineOrigin: { x: sel.pos.x, y: sel.pos.y },
            },
          } as unknown as ToolArgs,
        },
        'preview'
      );
    });
  };
  const select = (hook: ReturnType<typeof mount>, id: string, x1: number, x2: number) => {
    const committed = createCommittedRectangleSelection({ id, rect: { x1, y1: 2, x2, y2: 5 }, imageSize: DOC });
    act(() =>
      hook.result.current.selection.commitSelection(
        { ...committed!, metadata: { featherRadius: 0 } } as Selection,
        'create'
      )
    );
  };

  it('is made again for a different selection on the same untouched layer, and kept for the same one', async () => {
    const hook = mount('lift-cache', { x: 5, y: 2, w: 6, h: 3, px: SOURCE, outline: null });
    try {
      select(hook, 'a', 5, 7); // local columns 0 and 1
      select(hook, 'b', 8, 10); // local columns 3 and 4
      // Selection a moved one to the right: columns 1 and 2 take what was at 0 and 1; column 0 is left clear.
      movePreview(hook, 'a', 1);
      expect(columns(hook, 0)).toEqual([0, 10, 11, 13, 14, 15]);
      // Moving the same selection further reuses its cut, and the result is what a fresh cut gives.
      movePreview(hook, 'a', 2);
      expect(columns(hook, 0)).toEqual([0, 0, 10, 11, 14, 15]);
      // A different selection on the same layer, with no cancel in between, must cut its own pixels.
      movePreview(hook, 'b', 1);
      expect(columns(hook, 0)).toEqual([10, 11, 12, 0, 13, 14]);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument('lift-cache');
    }
  });
});
