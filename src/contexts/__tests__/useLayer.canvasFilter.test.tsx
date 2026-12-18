import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { ToolArgs } from '../tool-types.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { TOOL_ACTION } from '../../util/constants.ts';

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

const BEDROCK_LAYER = {
  id: 'layer-1',
  name: 'Layer 1',
  isBedrock: true,
  tmpCanvas: null,
  bitmap: { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over' as GlobalCompositeOperation,
  order: 0,
  pos: { x: 0, y: 0, width: 800, height: 600 },
  presentationBounds: null,
  operations: [],
  source: undefined,
} as const;

function setupToolWithLayer(toolName: ToolArgs['toolName']) {
  const { result } = renderHook(useLayerHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
        layers: { 'layer-1': { ...BEDROCK_LAYER, operations: [...BEDROCK_LAYER.operations] } },
        activeLayerId: 'layer-1',
      },
    });
  });
  act(() => {
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: toolName });
  });
  return result;
}

const FILTER_TOOL_ARGS = {
  blur: { toolName: 'blur', radius: 4 },
  color: { toolName: 'color', grayscale: 50, sepia: 0, saturation: 0 },
  levels: { toolName: 'levels', brightness: 10, contrast: 0 },
} as const satisfies Record<string, ToolArgs>;

const FILTER_TOOL_NAMES = ['blur', 'color', 'levels'] as const;

const toolHistoryCount = (store: { history: readonly unknown[] }, toolName: string): number =>
  store.history.filter((item) => (item as { args?: { toolName?: string } }).args?.toolName === toolName).length;

afterEach(() => {
  overrideCanvasFilterSupport(null);
});

describe('a refused ctx.filter tool leaves no history state and no operation', () => {
  it.each(FILTER_TOOL_NAMES)('%s records no history entry and appends no operation', (toolName) => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer(toolName);
    const historyBefore = result.current.store.history.length;

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS[toolName] });
      result.current.layers.commitDirtyTool();
    });

    expect(result.current.store.history).toHaveLength(historyBefore);
    expect(result.current.store.layers['layer-1'].operations).toHaveLength(0);
    expect(toolHistoryCount(result.current.store, toolName)).toBe(0);
    errorSpy.mockRestore();
  });

  it.each(FILTER_TOOL_NAMES)('%s reports the refusal through console.error', (toolName) => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer(toolName);

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS[toolName] });
    });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/CanvasRenderingContext2D\.filter/) })
    );
    errorSpy.mockRestore();
  });

  it.each(FILTER_TOOL_NAMES)('%s records exactly one history entry when support is present', (toolName) => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer(toolName);
    const historyBefore = result.current.store.history.length;

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS[toolName] });
      result.current.layers.commitDirtyTool();
    });

    expect(result.current.store.history.length).toBe(historyBefore + 1);
    expect(toolHistoryCount(result.current.store, toolName)).toBe(1);
    expect(result.current.store.layers['layer-1'].operations).toHaveLength(1);
    expect(result.current.store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION });
    errorSpy.mockRestore();
  });

  it('a preview that no longer renders still blocks the history entry', () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('blur');
    const historyBefore = result.current.store.history.length;

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS.blur });
    });

    overrideCanvasFilterSupport(false);
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    expect(result.current.store.history).toHaveLength(historyBefore);
    expect(toolHistoryCount(result.current.store, 'blur')).toBe(0);
    errorSpy.mockRestore();
  });

  it('updateLayerByTool records nothing for a refused tool', async () => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('blur');
    const historyBefore = result.current.store.history.length;

    await act(async () => {
      await result.current.layers.updateLayerByTool({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS.blur });
    });

    expect(result.current.store.history).toHaveLength(historyBefore);
    expect(result.current.store.layers['layer-1'].operations).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it('updateLayerByTool records exactly one entry for a permitted tool', async () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('levels');
    const historyBefore = result.current.store.history.length;

    await act(async () => {
      await result.current.layers.updateLayerByTool({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS.levels });
    });

    expect(toolHistoryCount(result.current.store, 'levels')).toBe(1);
    expect(result.current.store.history.length).toBe(historyBefore + 1);
    errorSpy.mockRestore();
  });

  it('normalizes non-finite Levels args in a live preview before committing the operation', () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('levels');
    let previewed = false;

    act(() => {
      previewed = result.current.layers.tempUpdateLayer({
        id: 'layer-1',
        toolArgs: { toolName: 'levels', brightness: Number.NaN, contrast: 40 },
      });
      result.current.layers.commitDirtyTool();
    });

    const layer = result.current.store.layers['layer-1'];
    const operation = layer.operations[0];
    expect(previewed).toBe(true);
    if (!operation || operation.kind === 'affine-transform') throw new Error('expected a Levels filter operation');
    expect(operation.args).toEqual({ toolName: 'levels', brightness: 0, contrast: 40 });
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'levels', brightness: 0, contrast: 40 },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('normalizes non-finite Levels args before retaining the layer operation and history item', async () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('levels');

    await act(async () => {
      await result.current.layers.updateLayerByTool({
        id: 'layer-1',
        toolArgs: { toolName: 'levels', brightness: Number.NaN, contrast: 40 },
      });
    });

    const layer = result.current.store.layers['layer-1'];
    const operation = layer.operations[0];
    if (!operation || operation.kind === 'affine-transform') throw new Error('expected a Levels filter operation');
    expect(operation.args).toEqual({ toolName: 'levels', brightness: 0, contrast: 40 });
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'levels', brightness: 0, contrast: 40 },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('clamps out-of-range Levels args before retaining the operation and history item', async () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('levels');

    await act(async () => {
      await result.current.layers.updateLayerByTool({
        id: 'layer-1',
        toolArgs: { toolName: 'levels', brightness: -200, contrast: 200 },
      });
    });

    const operation = result.current.store.layers['layer-1'].operations[0];
    if (!operation || operation.kind === 'affine-transform') throw new Error('expected a Levels filter operation');
    expect(operation.args).toEqual({ toolName: 'levels', brightness: -150, contrast: 100 });
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'levels', brightness: -150, contrast: 100 },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('clamps all Colors controls before committing the operation', () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('color');
    let previewed = false;

    act(() => {
      previewed = result.current.layers.tempUpdateLayer({
        id: 'layer-1',
        toolArgs: { toolName: 'color', grayscale: -30, sepia: 400, saturation: 200 },
      });
      result.current.layers.commitDirtyTool();
    });

    const layer = result.current.store.layers['layer-1'];
    const operation = layer.operations[0];
    expect(previewed).toBe(true);
    if (!operation || operation.kind === 'affine-transform') throw new Error('expected a Colors filter operation');
    expect(operation.args).toEqual({ toolName: 'color', grayscale: 0, sepia: 100, saturation: 100 });
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'color', grayscale: 0, sepia: 100, saturation: 100 },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('clamps blur radius before retaining the operation and history item', async () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('blur');

    await act(async () => {
      await result.current.layers.updateLayerByTool({
        id: 'layer-1',
        toolArgs: { toolName: 'blur', radius: 200 },
      });
    });

    const layer = result.current.store.layers['layer-1'];
    const operation = layer.operations[0];
    if (!operation || operation.kind === 'affine-transform') throw new Error('expected a Blur filter operation');
    expect(operation.args).toEqual({ toolName: 'blur', radius: 100 });
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'blur', radius: 100 },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('normalizes invalid Colors args before updateLayerByTool history', async () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('color');

    await act(async () => {
      await result.current.layers.updateLayerByTool({
        id: 'layer-1',
        toolArgs: {
          toolName: 'color',
          grayscale: -30,
          sepia: Number.POSITIVE_INFINITY,
          saturation: Number.NaN,
        },
      });
    });

    const layer = result.current.store.layers['layer-1'];
    const operation = layer.operations[0];
    if (!operation || operation.kind === 'affine-transform') throw new Error('expected a Colors filter operation');
    expect(operation.args).toEqual({ toolName: 'color', grayscale: 0, sepia: 0, saturation: 0 });
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'color', grayscale: 0, sepia: 0, saturation: 0 },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('a non-filter tool is unaffected by an absent filter support', async () => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('reposition');

    act(() => {
      result.current.layers.tempUpdateLayer({
        id: 'layer-1',
        toolArgs: { toolName: 'reposition', move: { x: 12, y: 34 } } as unknown as ToolArgs,
      });
      result.current.layers.commitDirtyTool();
    });

    expect(result.current.store.layers['layer-1'].pos).toEqual({ x: 12, y: 34, width: 800, height: 600 });
    errorSpy.mockRestore();
  });
});

describe('a Blur brush stroke does not need ctx.filter, a whole-layer Blur does', () => {
  // The stroke runs the deterministic kernel and never assigns `ctx.filter`, so an engine without
  // it still previews, commits and replays the stroke. The refusal is judged on the args of THIS
  // edit, not on the tool name, at every site that reads it.
  const STROKE = {
    toolName: 'blur',
    radius: 4,
    points: [{ x: 100, y: 100 }],
    size: 20,
    hardness: 50,
    strength: 60,
  } as unknown as ToolArgs;

  it('tempUpdateLayer previews a stroke without ctx.filter and still refuses the plain radius form', () => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('blur');
    let strokePreviewed = false;
    let plainPreviewed = true;

    act(() => {
      strokePreviewed = result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: STROKE });
    });
    expect(strokePreviewed).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(result.current.store.layers['layer-1'].operations).toHaveLength(0);

    act(() => {
      plainPreviewed = result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS.blur });
    });
    expect(plainPreviewed).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/CanvasRenderingContext2D\.filter/) })
    );
    errorSpy.mockRestore();
  });

  it('updateLayerByTool records a stroke without ctx.filter and still records nothing for the plain form', async () => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('blur');
    const historyBefore = result.current.store.history.length;

    await act(async () => {
      await result.current.layers.updateLayerByTool({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS.blur });
    });
    expect(result.current.store.history).toHaveLength(historyBefore);

    await act(async () => {
      await result.current.layers.updateLayerByTool({ id: 'layer-1', toolArgs: STROKE });
    });

    expect(result.current.store.history).toHaveLength(historyBefore + 1);
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: TOOL_ACTION,
      args: { toolName: 'blur', points: [{ x: 100, y: 100 }], strength: 60 },
    });
    expect(result.current.store.layers['layer-1'].operations).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it('commitDirtyTool publishes a staged stroke after ctx.filter disappears, and still drops a staged plain blur', () => {
    overrideCanvasFilterSupport(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stroked = setupToolWithLayer('blur');
    const historyBefore = stroked.current.store.history.length;

    act(() => {
      stroked.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: STROKE });
    });
    overrideCanvasFilterSupport(false);
    act(() => {
      stroked.current.layers.commitDirtyTool();
    });
    expect(stroked.current.store.history).toHaveLength(historyBefore + 1);
    expect(stroked.current.store.layers['layer-1'].operations).toHaveLength(0);

    overrideCanvasFilterSupport(true);
    const plain = setupToolWithLayer('blur');
    act(() => {
      plain.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: FILTER_TOOL_ARGS.blur });
    });
    overrideCanvasFilterSupport(false);
    act(() => {
      plain.current.layers.commitDirtyTool();
    });
    expect(plain.current.store.history).toHaveLength(historyBefore);
    errorSpy.mockRestore();
  });

  it.each([
    ['points without a strength', { toolName: 'blur', radius: 4, points: [{ x: 5, y: 5 }] }],
    ['a null strength (what JSON makes of NaN)', { ...(STROKE as object), strength: null }],
    ['a NaN strength', { ...(STROKE as object), strength: Number.NaN }],
    ['an infinite strength', { ...(STROKE as object), strength: Number.POSITIVE_INFINITY }],
    ['no points', { ...(STROKE as object), points: [] }],
  ])('still refuses %s without ctx.filter', (_label, args) => {
    overrideCanvasFilterSupport(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setupToolWithLayer('blur');
    let previewed = true;

    act(() => {
      previewed = result.current.layers.tempUpdateLayer({ id: 'layer-1', toolArgs: args as unknown as ToolArgs });
    });

    expect(previewed).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
