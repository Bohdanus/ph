// Uses the same real StoreProvider / useLayers harness as
// useLayer.preview-ownership.store.test.tsx and covers what that file leaves open: the other three
// places a preview is staged (geometry, retained layer operation, affine transform), a preview record
// that never went through the hook, two hooks of one render, the document / revision guards of a
// refusal, and the exact-once clear.
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});
// A retained layer operation (Blur, Colors, Levels) is previewed only where the canvas has `ctx.filter`.
vi.mock('../../util/canvas-filter.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/canvas-filter.ts')>();
  return { ...actual, requireCanvasFilter: vi.fn() };
});

const size = { width: 40, height: 30 };
const frame = documentFrameFromSize(size);
const makeLayer = (id: string, order: number, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { ...size } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

type Store = ReturnType<typeof useStore>;
type Writer = ReturnType<typeof useLayers>;
type Probe = { store: Store[0]; dispatch: Store[1]; layers: Writer };
const probe: { current: Probe | null } = { current: null };
const sibling: { current: Writer | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, layers };
  });
  return null;
};
/** A second component of the same provider that also calls useLayers (the app has many). */
const SiblingHost = () => {
  const layers = useLayers();
  useLayoutEffect(() => {
    sibling.current = layers;
  });
  return null;
};

const live = () => probe.current!;
const staged = (id = 'target') => live().store.previewLayers.current[id];
const writer = () => live().layers;

const smudge = { toolName: 'smudge', algorithm: 2, size: 5, hardness: 50, strength: 60, points: [{ x: 1, y: 1 }] };
const toolArgsOf = {
  smudge: smudge as unknown as ToolArgs,
  reposition: { toolName: 'reposition', move: { x: 3, y: 4 } } as unknown as ToolArgs,
  transform: {
    toolName: 'transform',
    rotate: 15,
    mirrorH: false,
    mirrorV: false,
    skewX: 0,
    skewY: 0,
    trapezoid: 0,
    resizeX: 1,
    resizeY: 1,
  } as unknown as ToolArgs,
  levels: {
    toolName: 'levels',
    channel: 'rgb',
    inputBlack: 10,
    inputWhite: 240,
    gamma: 1,
    outputBlack: 0,
    outputWhite: 255,
  } as unknown as ToolArgs,
};
type Kind = keyof typeof toolArgsOf;
const stage = (by: Writer, kind: Kind = 'smudge', id = 'target') =>
  act(() => {
    expect(by.tempUpdateLayer({ id, toolArgs: toolArgsOf[kind] })).toBe(true);
  });
const commit = async (by: Writer, id = 'target') => {
  let accepted: boolean | undefined;
  await act(async () => {
    accepted = await by.updateLayerByTool({ id, toolArgs: toolArgsOf.smudge });
  });
  return accepted;
};
const update = (payload: Record<string, unknown>) =>
  act(() => live().dispatch({ type: 'BATCH_UPDATES', payload } as Parameters<Probe['dispatch']>[0]));

const openDocument = (documentId: string) =>
  act(() => {
    const layers: LayersRecord = {
      base: makeLayer('base', 0, { isBedrock: true }),
      target: makeLayer('target', 1),
      other: makeLayer('other', 2),
    };
    live().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'target',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'target',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          toolName: 'smudge',
        },
      },
    });
  });

const originals = { smudge: toolProcessors.smudge.imageProcessor, sharpen: toolProcessors.sharpen.imageProcessor };
let view: ReturnType<typeof render>;

beforeEach(() => {
  const output = () => () => [{ ...size } as unknown as OffscreenCanvas] as [OffscreenCanvas];
  toolProcessors.smudge.imageProcessor = output;
  toolProcessors.sharpen.imageProcessor = output;
  sibling.current = null;
  view = render(
    <StoreProvider>
      <ProbeHost />
      <SiblingHost />
    </StoreProvider>
  );
  openDocument('D1');
});
afterEach(() => {
  view.unmount();
  toolProcessors.smudge.imageProcessor = originals.smudge;
  toolProcessors.sharpen.imageProcessor = originals.sharpen;
});

describe('useLayers: preview ownership, the staging sites and the refusal guards', () => {
  // Every place that stages a preview must number it, or a stale writer would treat it as leftover.
  it.each<[string, Kind]>([
    ['a geometry (Reposition) preview', 'reposition'],
    ['an affine Transform preview', 'transform'],
    ['a retained layer-operation (Levels) preview', 'levels'],
  ])('leaves %s that a newer writer staged in place', async (_name, kind) => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    stage(writer(), kind);
    const newer = staged();
    expect(newer).toBeDefined();

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(newer);
  });

  it.each<[string, Kind]>([
    ['a geometry (Reposition) preview', 'reposition'],
    ['an affine Transform preview', 'transform'],
    ['a retained layer-operation (Levels) preview', 'levels'],
  ])('still clears %s that the refused writer staged itself', async (_name, kind) => {
    const stale = writer();
    stage(stale, kind);
    update({ toolName: 'sharpen' });

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('treats a record that never went through the hook as leftover and clears it', async () => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    live().store.previewLayers.current.target = {
      layer: { ...live().store.layers.target! },
      toolArgs: undefined,
    } as never;

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('does not call a preview staged by a sibling hook of the same render newer', async () => {
    const first = writer();
    const second = sibling.current!;
    expect(second).not.toBe(first);
    stage(second);
    update({ toolName: 'sharpen' });

    // Same store snapshot, so neither staged later than the other: the refused writer clears it.
    expect(await commit(first)).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('does not clear anything for a writer that belongs to another document', async () => {
    const stale = writer();
    openDocument('D2');
    const foreign = { layer: { ...live().store.layers.target! }, toolArgs: undefined } as never;
    live().store.previewLayers.current.target = foreign;

    expect(await commit(stale)).toBe(false);
    expect(live().store.documentId).toBe('D2');
    expect(staged()).toBe(foreign);
  });

  it('does not clear anything once the document revision moved on', async () => {
    const stale = writer();
    const revision = live().store.documentRevision;
    openDocument('D1'); // the same id again: the revision, not the id, tells the two apart
    expect(live().store.documentRevision).toBe(revision + 1);
    const foreign = { layer: { ...live().store.layers.target! }, toolArgs: undefined } as never;
    live().store.previewLayers.current.target = foreign;

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(foreign);
  });

  it('does nothing when the refused layer has no preview', async () => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    expect(staged()).toBeUndefined();

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('clears the preview of a current writer that is refused, exactly once', async () => {
    stage(writer());
    expect(staged()).toBeDefined();
    const before = live().store.history;
    update({ layers: { ...live().store.layers, target: { ...live().store.layers.target!, locked: true } } });
    const clears: string[] = [];
    live().store.previewLayers.current = new Proxy(live().store.previewLayers.current, {
      deleteProperty(target, key) {
        clears.push(String(key));
        return Reflect.deleteProperty(target, key);
      },
    });

    expect(await commit(writer())).toBe(false);
    expect(staged()).toBeUndefined();
    expect(clears).toEqual(['target']);
    // A second refusal finds nothing of its own to clear, and the history never moved.
    expect(await commit(writer())).toBe(false);
    expect(clears).toEqual(['target']);
    expect(live().store.history).toBe(before);
  });
});
