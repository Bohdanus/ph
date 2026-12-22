import { createHash } from 'node:crypto';
import { createElement, useLayoutEffect, type ReactNode } from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useHistory } from '../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { CurrentToolProvider, useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { HealingBrushToolArea } from '../../components/Main/HealingBrushToolArea.tsx';
import { SpotHealingToolArea } from '../../components/Main/SpotHealingToolArea.tsx';
import { replayHistory, type HistoryReplayDependencies } from '../../contexts/history-replay.ts';
import type { HistoryItem } from '../../contexts/history-types.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { healingBrush, HEALING_BRUSH_SPACING_PERCENT, type HealingBrushToolArgs } from '../healingBrush.ts';
import { spotHealing, SPOT_HEALING_SPACING_PERCENT, type SpotHealingToolArgs } from '../spotHealing.ts';
import { referenceHeal } from './heal-oracle.ts';
import { referenceSpot } from './spot-heal-oracle.ts';

const size = { width: 15, height: 11 };
const points = [
  { x: 5, y: 5 },
  { x: 10, y: 5 },
];
const opacities = [0, 0.3, 0.6, 1];
type Stroke = HealingBrushToolArgs | SpotHealingToolArgs;

// A textured image with varying straight alpha exercises both color and coverage.
function fixture(translucent: boolean): Uint8ClampedArray {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const i = (y * size.width + x) * 4;
      data.set(
        [
          (31 * x + 17 * y + 7 * x * y) % 256,
          (13 * x + 37 * y + 3 * x * y) % 256,
          (47 * x + 11 * y + 5 * x * y) % 256,
          translucent ? 64 + ((19 * x + 23 * y) % 192) : 255,
        ],
        i
      );
    }
  }
  return data;
}

// Real pixel copies on read and write, like a canvas; never alias the input bitmap.
class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    return {
      drawImage: (source: { pixels: Uint8ClampedArray }) => this.pixels.set(source.pixels),
      getImageData: () => ({ data: new Uint8ClampedArray(this.pixels), width: this.width, height: this.height }),
      putImageData: (image: { data: Uint8ClampedArray }) => this.pixels.set(image.data),
    };
  }
}

const bitmap = (pixels: Uint8ClampedArray) => ({ ...size, pixels, close: () => {} }) as unknown as ImageBitmap;
const healing = (opacity: number): HealingBrushToolArgs => ({
  toolName: 'healing-brush',
  size: 5,
  hardness: 100,
  opacity,
  source: { x: 2, y: 3 },
  aligned: true,
  points,
});
const spot = (opacity: number): SpotHealingToolArgs => ({
  toolName: 'spot-healing',
  size: 5,
  hardness: 100,
  opacity,
  points,
});
function run(input: Uint8ClampedArray, args: Stroke): Uint8ClampedArray {
  const params = { size, bitmap: bitmap(input) };
  const [canvas] = args.toolName === 'healing-brush' ? healingBrush(params)(args) : spotHealing(params)(args);
  return (canvas as unknown as PixelCanvas).pixels;
}
function digest(pixels: Uint8ClampedArray): string {
  return createHash('sha256').update(pixels).digest('hex');
}
// An explicit alternative: render the full stroke, then interpolate once in straight
// RGBA for opaque inputs only. This is a comparison, not a proposed alpha compositor.
function onceOpaque(original: Uint8ClampedArray, full: Uint8ClampedArray, opacity: number) {
  return original.map((v, i) => Math.round(v + (full[i] - v) * opacity));
}

beforeEach(() => vi.stubGlobal('OffscreenCanvas', PixelCanvas));
afterEach(() => vi.unstubAllGlobals());

describe('legacy Healing opacity compatibility', () => {
  it.each([
    ['healing-brush', healing, { x: 2, y: 3 }],
    ['spot-healing', spot, { x: 5, y: 2 }],
  ] as const)('%s composites source alpha over the destination at a single dab center', (_name, makeArgs, sample) => {
    const input = fixture(true);
    const center = { x: 5, y: 5 };
    const alphaAt = ({ x, y }: { x: number; y: number }) => input[(y * size.width + x) * 4 + 3];
    for (const opacity of opacities) {
      const actual = run(input, { ...makeArgs(opacity), points: [center] });
      const sourceAlpha = (alphaAt(sample) / 255) * opacity;
      const destinationAlpha = alphaAt(center) / 255;
      const expected = new Uint8ClampedArray([(sourceAlpha + destinationAlpha * (1 - sourceAlpha)) * 255])[0];
      expect(actual[(center.y * size.width + center.x) * 4 + 3]).toBe(expected);
    }
  });

  it.each([false, true])('matches the independent spot solve at each opacity (translucent=%s)', (translucent) => {
    const input = fixture(translucent);
    for (const opacity of opacities) {
      expect(run(input, spot(opacity)), `opacity ${opacity}`).toEqual(
        referenceSpot({
          ...size,
          pixels: input,
          points,
          size: 5,
          hardness: 100,
          opacity,
          spacing: SPOT_HEALING_SPACING_PERCENT,
        })
      );
    }
  });

  it.each([false, true])('matches the independent dense solve for overlapping dabs (translucent=%s)', (translucent) => {
    const input = fixture(translucent);
    const original = new Uint8ClampedArray(input);
    for (const opacity of opacities) {
      const args = healing(opacity);
      const expected = referenceHeal({
        ...size,
        pixels: input,
        points,
        size: args.size,
        hardness: args.hardness,
        opacity,
        spacing: HEALING_BRUSH_SPACING_PERCENT,
        offset: { x: -3, y: -2 },
      });
      expect(run(input, args), `opacity ${opacity}`).toEqual(expected);
    }
    expect(input).toEqual(original);
  });

  it.each([
    ['healing-brush', healing],
    ['spot-healing', spot],
  ] as const)('%s has a distinct overlapping result from applying opacity once', (_name, makeArgs) => {
    const input = fixture(false);
    const full = run(input, makeArgs(1));
    expect(run(input, makeArgs(0))).toEqual(input);
    expect(full).not.toEqual(input);
    for (const opacity of [0.3, 0.6]) {
      const actual = run(input, makeArgs(opacity));
      expect(actual).not.toEqual(input);
      expect(actual).not.toEqual(full);
      expect(actual).not.toEqual(onceOpaque(input, full, opacity));
    }
  });

  it('keeps the legacy aligned, unaligned and explicit sampling offsets distinct', () => {
    const input = fixture(true);
    const base = healing(0.6);
    for (const [args, offset] of [
      [base, { x: -3, y: -2 }],
      [
        { ...base, aligned: false },
        { x: -8, y: -2 },
      ],
      [
        { ...base, aligned: false, samplingOffset: { x: 1, y: -3 } },
        { x: 1, y: -3 },
      ],
    ] as const) {
      expect(run(input, args)).toEqual(
        referenceHeal({
          ...size,
          pixels: input,
          points,
          size: args.size,
          hardness: args.hardness,
          opacity: args.opacity,
          spacing: HEALING_BRUSH_SPACING_PERCENT,
          offset,
        })
      );
    }
  });

  it('pins the legacy spot results including alpha at every opacity', () => {
    // Recorded from the unmodified spot processor at 791dfd083bd4e8d650ca439c517c58f508f8a11a.
    // These are SHA-256 digests of the complete RGBA output for fixture(true), in opacity order.
    const input = fixture(true);
    expect(opacities.map((opacity) => digest(run(input, spot(opacity))))).toEqual([
      '566c995cb13b281d92a182a8b96ffbb636593c69eb00d68082c192b1b2b0436a',
      '8595f95a1bf9113feab6d0972b13a3dd89b2de406d449ef38774d7708e118300',
      '116134a568d97b0b84db0dfbb631b11ddb7bc4213e5374344c90cc6e069a2244',
      'eca8949aca923183e4b4e42061c2884291cd986532e32570f8c320cca4991eef',
    ]);
  });

  it.each([
    ['healing-brush', healing],
    ['spot-healing', spot],
  ] as const)('replays versionless %s through undo and redo with the same pixels', (_name, makeArgs) => {
    const input = fixture(true);
    const args = makeArgs(0.6);
    const expected = run(input, args);
    const layer: Layer = {
      id: 'layer',
      name: 'layer',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: bitmap(input),
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, ...size },
      presentationBounds: null,
      operations: [],
      source: { kind: 'image', bitmap: bitmap(input), isBedrock: false, pos: { x: 0, y: 0, ...size } },
    };
    const history: HistoryItem[] = [
      { id: 'base', actionName: OPEN_DOCUMENT_ACTION, layerId: 'layer', documentSource: { layers: { layer }, size } },
      { id: 'stroke', actionName: TOOL_ACTION, layerId: 'layer', args },
    ];
    const dependencies: HistoryReplayDependencies = {
      createLayer: () => {
        throw new Error('Unexpected layer creation');
      },
      applyRasterTool: (current, recorded, context) => {
        expect(context.processor).toBeDefined();
        const stroke = recorded as Stroke;
        const params = { size, bitmap: current.bitmap! };
        const [canvas] =
          stroke.toolName === 'healing-brush'
            ? context.processor!.imageProcessor(params)(stroke)
            : context.processor!.imageProcessor(params)(stroke);
        return { ...current, bitmap: bitmap((canvas as unknown as PixelCanvas).pixels) };
      },
    };
    const pixelsAt = (cursor: number) => {
      const result = replayHistory(history, cursor, size, dependencies);
      expect(result.diagnostics).toEqual([]);
      return (result.layers.layer.bitmap as unknown as { pixels: Uint8ClampedArray }).pixels;
    };
    expect(pixelsAt(1)).toEqual(expected);
    expect(pixelsAt(0)).toEqual(input);
    expect(pixelsAt(1)).toEqual(expected);
  });
});

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, history: useHistory(), tool: useCurrentTool() };
}

const providers = ({ children }: { children: ReactNode }) =>
  createElement(StoreProvider, null, createElement(CurrentToolProvider, null, children));

describe('Healing stroke editor boundaries', () => {
  it.each([
    ['healing-brush', healing],
    ['spot-healing', spot],
  ] as const)('%s previews, commits, undoes and redoes the same legacy pixels', async (_name, makeArgs) => {
    // Preserve the pixel backing when the editor promotes its canvas to a bitmap.
    vi.stubGlobal('createImageBitmap', async (canvas: PixelCanvas) => ({
      ...size,
      pixels: new Uint8ClampedArray(canvas.pixels),
      close: () => {},
    }));
    const input = fixture(true);
    const sourceBitmap = bitmap(input);
    const pos = { x: 0, y: 0, ...size };
    const layer: Layer = {
      id: 'layer',
      name: 'layer',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: sourceBitmap,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos,
      presentationBounds: null,
      operations: [],
      source: { kind: 'image', bitmap: sourceBitmap, isBedrock: false, pos },
    };
    let editor!: ReturnType<typeof useEditor>;
    function Area() {
      const current = useEditor();
      useLayoutEffect(() => {
        editor = current;
      });
      return createElement(_name === 'healing-brush' ? HealingBrushToolArea : SpotHealingToolArea, {
        overlayCtxRef: { current: null },
      });
    }
    const view = render(createElement(Area), { wrapper: providers });
    const viewport = document.createElement('div');
    Object.defineProperties(viewport, {
      clientWidth: { value: size.width },
      clientHeight: { value: size.height },
    });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: size.width,
      bottom: size.height,
      ...size,
      toJSON: () => ({}),
    });
    const area = view.getByTestId(_name === 'healing-brush' ? 'healing-brush-tool-area' : 'spot-healing-tool-area');
    area.setPointerCapture = vi.fn();
    area.releasePointerCapture = vi.fn();
    act(() => {
      editor.store.containerRef.current = viewport;
      editor.dispatch({ type: 'SET_TOOL_NAME', payload: _name });
      editor.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'heal-proof',
          history: [
            {
              id: 'base',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'layer',
              documentSource: { layers: { layer }, size, frame: documentFrameFromSize(size) },
            },
          ],
          historyIndex: 0,
          updates: {
            layers: { layer },
            activeLayerId: 'layer',
            totalSize: size,
            documentFrame: documentFrameFromSize(size),
            hasImage: true,
          },
        },
      });
    });
    const args = makeArgs(0.6);
    act(() => {
      editor.tool.setToolArgs(args);
    });
    const expected = run(input, args);
    const pixels = (surface: unknown) => (surface as { pixels: Uint8ClampedArray }).pixels;
    const pointer = (type: string, point: { x: number; y: number }) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: point.x, clientY: point.y });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: 'mouse' } });
      fireEvent(area, event);
    };
    pointer('pointerdown', points[0]);
    pointer('pointermove', points[1]);
    expect(pixels(editor.store.previewLayers.current.layer.layer.tmpCanvas)).toEqual(expected);
    await act(async () => {
      pointer('pointerup', points[1]);
    });
    const layerPixels = () => {
      const current = editor.store.layers.layer;
      return pixels(current.tmpCanvas ?? current.bitmap);
    };
    expect(editor.store.history).toHaveLength(2);
    expect(layerPixels()).toEqual(expected);
    await act(async () => {
      await editor.history.undo();
    });
    expect(layerPixels()).toEqual(input);
    await act(async () => {
      await editor.history.redo();
    });
    expect(layerPixels()).toEqual(expected);
  });
});
