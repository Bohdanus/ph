import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useApp } from '../../hooks/useApp.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import * as renderer from '../layer-renderer.ts';
import type { BlankLayerSource, ImageLayerSource, Layer } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import {
  takeOutgoingPhotoCensus,
  type CensusRefusalReason,
  type PhotoCensusSources,
} from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

/**
 * PEWORK-577 slice 1: what the census says about the sessions people have. The store, `useLayers`, `useHistory` and the
 * asset registry are the real ones, and so is the durable compositor behind undo and redo. Faked: canvases and bitmaps (byte
 * arrays standing in for the platform's, which the census admits by class), the drawing of the layers, and the tools'
 * pixel processors, which return a canvas of the right size.
 *
 * Each row is one session: what it did, and what a census taken straight afterwards, with the Move tool selected as a
 * caller about to ask would have it, gives. The rows that refuse are the refusals people will meet, and the table is the
 * measure of how often: a row that starts to give another answer is a change in who is refused.
 */
const size = { width: 6, height: 4 };
const frame = documentFrameFromSize(size);

class SoftCanvas {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      clearRect: () => {
        this.data.fill(0);
      },
      fillRect: () => {
        this.data.fill(255);
      },
      drawImage() {},
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        width,
        height,
        data: this.data.slice(0, width * height * 4),
      }),
      putImageData() {},
      filter: 'none',
    };
  }
}

class SoftBitmap {
  closes = 0;
  readonly width: number;
  readonly height: number;
  constructor(source: { width: number; height: number }) {
    this.width = source.width;
    this.height = source.height;
  }
  close() {
    this.closes += 1;
  }
}

let drawAccepted = true;
const opened: string[] = [];
let counter = 0;

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('ImageBitmap', SoftBitmap);
  vi.stubGlobal('createImageBitmap', (source: { width: number; height: number }) =>
    Promise.resolve(new SoftBitmap(source))
  );
  overrideCanvasFilterSupport(true);
  drawAccepted = true;
  vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => drawAccepted);
  const raster = () => () => [new SoftCanvas(size.width, size.height) as unknown as OffscreenCanvas] as never;
  for (const name of ['brush', 'draw', 'shape', 'text'] as const) {
    vi.spyOn(toolProcessors[name], 'imageProcessor').mockImplementation(raster as never);
  }
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  overrideCanvasFilterSupport(null);
  for (const id of opened.splice(0)) getAssetRegistry().disposeDocument(id);
});

const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

function mount() {
  const hook = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), history: useHistory(), app: useApp() };
    },
    { wrapper: StoreProvider }
  );
  const api = () => hook.result.current;
  const state = () => api().store.getCurrentState();
  return { api, state, unmount: hook.unmount };
}

type Photo = ReturnType<typeof mount>;

/** A document with one bedrock layer: a file made with File > New (`blank`), or a photograph that was opened (`image`). */
async function open(kind: 'blank' | 'image'): Promise<Photo & { documentId: string }> {
  const photo = mount();
  const documentId = `sessions-${kind}-${++counter}`;
  opened.push(documentId);
  const source =
    kind === 'blank'
      ? ({ kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true } as BlankLayerSource)
      : ({
          kind: 'image',
          bitmap: new SoftBitmap(size) as unknown as ImageBitmap,
          size,
          isBedrock: true,
        } as ImageLayerSource);
  const layers: Record<string, Layer> = { L: createLayerSource({ layerId: 'L', layers: {}, source }) };
  act(() => {
    photo.api().store.canvasRef.current = document.createElement('canvas');
    photo.api().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'L', documentSource: { layers, size, frame } },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'L', hasImage: true },
      },
    });
  });
  await settle();
  return Object.assign(photo, { documentId });
}

const sourcesOf = (photo: Photo & { documentId: string }): PhotoCensusSources => ({
  get store() {
    return photo.api().store;
  },
  registry: getAssetRegistry(),
  openDocumentIds: () => [photo.documentId],
});

const stroke = async (photo: Photo, value: number) => {
  await act(async () => {
    const toolArgs = {
      toolName: 'brush',
      size: value,
      points: Array.from({ length: 30 }, (_, index) => ({ x: index % 6, y: index % 4 })),
    } as unknown as ToolArgs;
    expect(await photo.api().layers.updateLayerByTool({ id: photo.state().activeLayerId!, toolArgs })).toBe(true);
  });
  await settle();
};

const edit = async (photo: Photo, toolArgs: ToolArgs, id = 'L') => {
  let accepted = false;
  await act(async () => {
    accepted = await photo.api().layers.updateLayerByTool({ id, toolArgs });
  });
  await settle();
  return accepted;
};

const newLayer = async (photo: Photo) => {
  act(() => {
    photo.api().layers.createBlankLayer({ color: '#00ff00', opacity: 1, isBedrock: false, pos: { ...frame } } as never);
  });
  await settle();
};

const toolLayer = async (photo: Photo, args: object) => {
  act(() => {
    photo.api().layers.createLayerFromTool({ args: args as never, pos: { x: 0, y: 0, width: 4, height: 2 } });
  });
  await settle();
};

const undo = async (photo: Photo) => {
  await act(async () => {
    await photo.api().history.undo();
  });
  await settle();
};
const redo = async (photo: Photo) => {
  await act(async () => {
    await photo.api().history.redo();
  });
  await settle();
};

const textArgs = {
  toolName: 'text',
  align: 'left',
  bold: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 12,
  italic: false,
  lineHeight: 1.2,
  text: 'Hello',
  rect: { x1: 0, y1: 0, x2: 4, y2: 2 },
};
const shapeArgs = {
  ...defaultSettings.shape,
  toolName: 'shape',
  figure: 'rectangle',
  alpha: 1,
  color: '#000000',
  backgroundColor: null,
  lineWidth: 2,
  rect: { x1: 0, y1: 0, x2: 4, y2: 2 },
};

type Session = {
  name: string;
  kind: 'blank' | 'image';
  steps: (photo: Photo) => Promise<void>;
  /** The refusal after the steps, with Move selected; `ok` for an accepted photo. */
  expected: CensusRefusalReason | 'ok';
  /** What the refusal says it found. */
  detail?: string;
};

const sessions: Session[] = [
  { name: 'open a photograph and nothing else', kind: 'image', steps: async () => undefined, expected: 'ok' },
  { name: 'File > New and nothing else', kind: 'blank', steps: async () => undefined, expected: 'ok' },
  {
    name: 'open, three brush strokes',
    kind: 'image',
    steps: async (photo) => {
      for (const value of [10, 20, 30]) await stroke(photo, value);
    },
    expected: 'ok',
  },
  {
    name: 'File > New, three brush strokes',
    kind: 'blank',
    steps: async (photo) => {
      for (const value of [10, 20, 30]) await stroke(photo, value);
    },
    expected: 'ok',
  },
  {
    name: 'open, two strokes, undo',
    kind: 'image',
    steps: async (photo) => {
      await stroke(photo, 10);
      await stroke(photo, 20);
      await undo(photo);
    },
    expected: 'ok',
  },
  {
    name: 'open, two strokes, undo, redo',
    kind: 'image',
    steps: async (photo) => {
      await stroke(photo, 10);
      await stroke(photo, 20);
      await undo(photo);
      await redo(photo);
    },
    expected: 'ok',
  },
  {
    // A File > New document is composed from its blank source on navigation, which leaves a durable projection selected.
    name: 'File > New, stroke, undo all the way back',
    kind: 'blank',
    steps: async (photo) => {
      await stroke(photo, 10);
      await undo(photo);
    },
    expected: 'durable-projection',
  },
  {
    name: 'File > New, stroke, undo, then a stroke again',
    kind: 'blank',
    steps: async (photo) => {
      await stroke(photo, 10);
      await undo(photo);
      await stroke(photo, 20);
    },
    expected: 'ok',
  },
  {
    name: 'open, add a blank layer',
    kind: 'image',
    steps: async (photo) => newLayer(photo),
    expected: 'ok',
  },
  {
    name: 'File > New, add a blank layer',
    kind: 'blank',
    steps: async (photo) => newLayer(photo),
    expected: 'durable-projection',
  },
  {
    name: 'File > New, add a blank layer, then a stroke',
    kind: 'blank',
    steps: async (photo) => {
      await newLayer(photo);
      await stroke(photo, 10);
    },
    expected: 'ok',
  },
  {
    name: 'open, add a blank layer, stroke on it',
    kind: 'image',
    steps: async (photo) => {
      await newLayer(photo);
      await stroke(photo, 10);
    },
    expected: 'ok',
  },
  {
    name: 'open, add a text layer',
    kind: 'image',
    steps: async (photo) => toolLayer(photo, textArgs),
    expected: 'unsupported-layer',
    detail: 'tool source',
  },
  {
    name: 'open, add a shape layer',
    kind: 'image',
    steps: async (photo) => toolLayer(photo, shapeArgs),
    expected: 'unsupported-layer',
    detail: 'tool source',
  },
  {
    // The text layer's creating entry stays in history as the redo tail, and it is walked.
    name: 'open, add a text layer, then undo it',
    kind: 'image',
    steps: async (photo) => {
      await toolLayer(photo, textArgs);
      await undo(photo);
    },
    expected: 'unsupported-layer',
    detail: 'history tool source',
  },
  {
    name: 'open, add a text layer, undo it, then a stroke that drops the redo tail',
    kind: 'image',
    steps: async (photo) => {
      await toolLayer(photo, textArgs);
      await undo(photo);
      await stroke(photo, 10);
    },
    expected: 'ok',
  },
  {
    name: 'open, Blur',
    kind: 'image',
    steps: async (photo) => {
      expect(await edit(photo, { toolName: 'blur', radius: 4 } as ToolArgs)).toBe(true);
    },
    expected: 'unsupported-layer',
    detail: 'operations',
  },
  {
    name: 'open, Levels',
    kind: 'image',
    steps: async (photo) => {
      expect(
        await edit(photo, { ...defaultSettings.levels, toolName: 'levels', brightness: 120 } as unknown as ToolArgs)
      ).toBe(true);
    },
    expected: 'unsupported-layer',
    detail: 'operations',
  },
  {
    name: 'open, Colors',
    kind: 'image',
    steps: async (photo) => {
      expect(await edit(photo, { ...defaultSettings.color, toolName: 'color', hue: 20 } as unknown as ToolArgs)).toBe(
        true
      );
    },
    expected: 'unsupported-layer',
    detail: 'operations',
  },
  {
    name: 'open, Transform (flip)',
    kind: 'image',
    steps: async (photo) => {
      const flip = {
        toolName: 'transform',
        rotate: 0,
        mirrorH: true,
        mirrorV: false,
        skewX: 0,
        skewY: 0,
        trapezoid: 0,
        resizeX: 100,
        resizeY: 100,
      };
      expect(await edit(photo, flip as unknown as ToolArgs)).toBe(true);
    },
    expected: 'unsupported-layer',
    detail: 'operations',
  },
  {
    name: 'open, Blur, then undo it',
    kind: 'image',
    steps: async (photo) => {
      await edit(photo, { toolName: 'blur', radius: 4 } as ToolArgs);
      await undo(photo);
    },
    expected: 'ok',
  },
];

describe('ordinary sessions, through the real store', () => {
  it.each(sessions)('$name', async ({ kind, steps, expected, detail }) => {
    const photo = await open(kind);
    await steps(photo);
    act(() => photo.api().dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' }));
    // The durable projection of a File > New document is selected a few turns after the edit, so wait them out: a census
    // taken at once can name a state that is gone a turn later.
    for (let turn = 0; turn < 3; turn += 1) await settle();
    const result = takeOutgoingPhotoCensus(sourcesOf(photo));
    expect(result.ok ? 'ok' : `${result.reason}: ${result.detail}`).toMatch(
      new RegExp(`^${expected}${detail ? `: .*${detail}` : ''}`)
    );
    // Asking changes nothing: a second census names the same.
    const again = takeOutgoingPhotoCensus(sourcesOf(photo));
    expect(again.ok).toBe(result.ok);
    photo.unmount();
  });

  it('the tool that is selected: Move and Draw are admitted, every other tool is refused until the caller switches', async () => {
    const photo = await open('image');
    const tools = ['reposition', 'draw', 'brush', 'pencil', 'eraser', 'text', 'crop', 'blur', 'levels', 'hand', 'zoom'];
    const outcomes: Record<string, string> = {};
    for (const tool of tools) {
      act(() => photo.api().dispatch({ type: 'SET_TOOL_NAME', payload: tool as never }));
      const result = takeOutgoingPhotoCensus(sourcesOf(photo));
      outcomes[tool] = result.ok ? 'ok' : result.reason;
    }
    expect(outcomes).toEqual({
      reposition: 'ok',
      draw: 'ok',
      brush: 'unsupported-tool',
      pencil: 'unsupported-tool',
      eraser: 'unsupported-tool',
      text: 'unsupported-tool',
      crop: 'unsupported-tool',
      blur: 'unsupported-tool',
      levels: 'unsupported-tool',
      hand: 'unsupported-tool',
      zoom: 'unsupported-tool',
    });
    photo.unmount();
  });
});
