import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFaultCanvas } from '../../__tests__/fixtures/canvasFaults.ts';
import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { zeroings, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { dodge, tonalAmount, type DodgeBurnToolArgs } from '../../tools/dodgeBurn.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { focusStrokeCoverage } from '../../util/focus-stroke.ts';
import { computeLuma } from '../../util/magneticLasso.ts';
import { createSelectionAlphaMask, type SelectionProcessorSnapshot } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { BitmapSource } from '../general-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const size = { width: 40, height: 28 };
const frame = documentFrameFromSize(size);
const area = size.width * size.height;
const dab = { x: 10, y: 10 };
const brush = { size: 8, hardness: 100 };
const points = [
  [
    { x: 10, y: 4 },
    { x: 20, y: 4 },
    { x: 20, y: 20 },
    { x: 10, y: 20 },
  ],
];
const hard = { points, featherRadius: 0, antiAlias: false };
const feathered = { points, featherRadius: 3, antiAlias: true };
const packed = encodeRasterSelectionMask(new Uint8Array(64).fill(1), 8, 8, { x: 0, y: 0, width: 8, height: 8 })!;
const positioned = { points: [], rasterMask: { ...packed, x: 10.5, y: 7.5 }, featherRadius: 0, antiAlias: true };

const args = (selection?: SelectionProcessorSnapshot): DodgeBurnToolArgs => ({
  toolName: 'dodge',
  points: [dab],
  ...brush,
  exposure: 80,
  range: 'midtones',
  selection,
});

function sourceBytes() {
  const pixels = new Uint8ClampedArray(area * 4);
  for (let index = 0; index < area; index++) {
    pixels.set([40 + (index % 53), 115, 150 - (index % 37), 65 + (index % 191)], index * 4);
  }
  return pixels;
}

function bitmap(pixels: Uint8ClampedArray, extent = size) {
  return ownedBitmapFrom({ ...extent, data: new Uint8ClampedArray(pixels), colorSpace: 'srgb' });
}

let made: readonly TrackedCanvas[];

beforeEach(() => {
  made = installFaultCanvas({ cpuSelectionMask: true });
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const raster = readPixelSource(source);
      if (!raster) throw new Error('Cannot capture a source without pixels');
      return bitmap(raster.data, { width: raster.width, height: raster.height });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function measureArrays(floatBudget = Number.POSITIVE_INFINITY) {
  const FloatPlane = globalThis.Float32Array;
  const BytePlane = globalThis.Uint8Array;
  const floats: number[] = [];
  const bytes: number[] = [];
  const refused: number[] = [];
  const budgetFailure = new RangeError('Fixture coverage allocation ceiling');
  let floatBytes = 0;

  vi.stubGlobal(
    'Float32Array',
    new Proxy(FloatPlane, {
      construct(target, parameters, newTarget) {
        const elements = parameters[0];
        if (typeof elements === 'number') {
          const requested = elements * target.BYTES_PER_ELEMENT;
          if (floatBytes + requested > floatBudget) {
            refused.push(requested);
            throw budgetFailure;
          }
          floatBytes += requested;
          floats.push(requested);
        }
        return Reflect.construct(target, parameters, newTarget);
      },
    })
  );
  vi.stubGlobal(
    'Uint8Array',
    new Proxy(BytePlane, {
      construct(target, parameters, newTarget) {
        if (typeof parameters[0] === 'number') bytes.push(parameters[0] * target.BYTES_PER_ELEMENT);
        return Reflect.construct(target, parameters, newTarget);
      },
    })
  );

  return {
    floats,
    bytes,
    refused,
    budgetFailure,
    restore() {
      vi.stubGlobal('Float32Array', FloatPlane);
      vi.stubGlobal('Uint8Array', BytePlane);
    },
  };
}

function coverageReference(selection: SelectionProcessorSnapshot | undefined): Float32Array {
  const mask = selection ? createSelectionAlphaMask(selection, size, selection) : undefined;
  const expected = new Float32Array(area);
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      if ((x - dab.x) ** 2 + (y - dab.y) ** 2 >= (brush.size / 2) ** 2) continue;
      const index = y * size.width + x;
      expected[index] = (mask?.[index] ?? 255) / 255;
    }
  }
  return expected;
}

function dodgeReference(pixels: Uint8ClampedArray, coverage: Float32Array) {
  const expected = pixels.slice();
  for (let index = 0; index < coverage.length; index++) {
    const weight = coverage[index]!;
    if (weight <= 0) continue;
    const base = index * 4;
    const amount = tonalAmount(
      computeLuma(pixels[base]!, pixels[base + 1]!, pixels[base + 2]!, pixels[base + 3]!),
      'midtones',
      80,
      weight
    );
    for (let channel = base; channel < base + 3; channel++) {
      const color = pixels[channel]!;
      expected[channel] = color + (255 - color) * amount;
    }
  }
  return expected;
}

const selectionCases = [
  { label: 'unselected', selection: undefined, floatPlanes: 1, bytePlanes: 0 },
  { label: 'hard selection', selection: hard, floatPlanes: 1, bytePlanes: 2 },
  { label: 'feathered selection', selection: feathered, floatPlanes: 3, bytePlanes: 4 },
  { label: 'fractionally positioned raster selection', selection: positioned, floatPlanes: 1, bytePlanes: 2 },
];

describe('one-dab coverage scratch and readback', () => {
  it.each(selectionCases)(
    'measures the current footprint and preserves reference bytes for $label',
    ({ selection, floatPlanes, bytePlanes }) => {
      const pixels = sourceBytes();
      const source = bitmap(pixels);
      const expectedCoverage = coverageReference(selection);
      const expectedDodge = dodgeReference(pixels, expectedCoverage);
      const unaffected = expectedCoverage.filter((weight) => weight === 0);
      expect(unaffected.length).toBeGreaterThan(area - brush.size ** 2);
      expect(unaffected.length).toBeLessThan(area);
      expect(expectedDodge).not.toEqual(pixels);
      if (selection === positioned) expect(expectedCoverage.some((weight) => weight > 0 && weight < 1)).toBe(true);

      const focus = measureArrays();
      try {
        expect(focusStrokeCoverage(size, [dab], brush, selection)).toEqual(expectedCoverage);
      } finally {
        focus.restore();
      }

      const readback = vi.spyOn(PixelContext.prototype, 'getImageData');
      const tonal = measureArrays();
      let result: BitmapSource;
      try {
        [result] = dodge({ bitmap: source, size })(args(selection));
      } finally {
        tonal.restore();
      }
      // Model today's full-frame allocation as a ceiling. A later bounded implementation may use less.
      for (const meter of [focus, tonal]) {
        expect(meter.floats.reduce((total, request) => total + request, 0)).toBeLessThanOrEqual(
          floatPlanes * area * Float32Array.BYTES_PER_ELEMENT
        );
        expect(meter.bytes.reduce((total, request) => total + request, 0)).toBeLessThanOrEqual(bytePlanes * area);
      }
      const tonalRead = readback.mock.calls.at(-1);
      expect(tonalRead).toBeDefined();
      const [, , readWidth, readHeight] = tonalRead!;
      expect(readWidth * readHeight).toBeLessThanOrEqual(area);
      expect(readPixelSource(result)?.data).toEqual(expectedDodge);
      expect(readPixelSource(source)?.data).toEqual(pixels);
    }
  );

  it('does not allocate coverage or read pixels back for an empty stroke', () => {
    const pixels = sourceBytes();
    const source = bitmap(pixels);
    const readback = vi.spyOn(PixelContext.prototype, 'getImageData');
    const meter = measureArrays(0);
    try {
      expect(focusStrokeCoverage(size, [], brush, feathered)).toBeNull();
      const [result] = dodge({ bitmap: source, size })({ ...args(feathered), points: [] });
      expect(readPixelSource(result)?.data).toEqual(pixels);
    } finally {
      meter.restore();
    }
    expect(meter.floats).toEqual([]);
    expect(meter.bytes).toEqual([]);
    expect(meter.refused).toEqual([]);
    expect(readback).not.toHaveBeenCalled();
  });

  it('keeps accepted pixels and History when a private coverage allocation is refused', async () => {
    const pixels = sourceBytes();
    const source = bitmap(pixels);
    const accepted = createLayerSource({
      layerId: 'subject',
      layers: {},
      source: { kind: 'image', pos: frame, name: 'Subject', isBedrock: false, bitmap: source },
    });
    const layers = { [accepted.id]: accepted };
    const { result } = renderHook(
      () => {
        const [store, dispatch] = useStore();
        return { store, dispatch, layers: useLayers() };
      },
      { wrapper: StoreProvider }
    );
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'stroke-budget-fixture',
          historyIndex: 0,
          history: [
            {
              id: 'open',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: accepted.id,
              documentSource: { layers, size, frame },
            },
          ],
          updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: accepted.id, hasImage: true },
        },
      });
    });

    const before = result.current.store.getCurrentState();
    const first = made.length;
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const readback = vi.spyOn(PixelContext.prototype, 'getImageData');
    // Less than the coverage of the dab's own square, which is all the tool allocates (PEWORK-2102).
    const meter = measureArrays(brush.size ** 2 * Float32Array.BYTES_PER_ELEMENT);
    try {
      await act(async () => {
        expect(await result.current.layers.updateLayerByTool({ id: accepted.id, toolArgs: args(feathered) })).toBe(
          false
        );
      });
    } finally {
      meter.restore();
    }

    expect(report).toHaveBeenCalledWith(meter.budgetFailure);
    // The pixels from `dab - size / 2` to `dab + size / 2`, both ends included.
    expect(meter.refused).toEqual([(brush.size + 1) ** 2 * Float32Array.BYTES_PER_ELEMENT]);
    expect(meter.floats).toEqual([]);
    expect(meter.bytes).toEqual([]);
    expect(readback).not.toHaveBeenCalled();
    const workingSurfaces = made.slice(first);
    expect(workingSurfaces.length).toBeGreaterThan(0);
    expect(workingSurfaces.every((canvas) => zeroings(canvas) === '1w/1h')).toBe(true);
    const refused = result.current.store.getCurrentState();
    expect(refused.layers).toBe(before.layers);
    expect(refused.history).toBe(before.history);
    expect(refused.historyIndex).toBe(before.historyIndex);
    expect(refused.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(readPixelSource(source)?.data).toEqual(pixels);

    await act(async () => {
      expect(await result.current.layers.updateLayerByTool({ id: accepted.id, toolArgs: args(feathered) })).toBe(true);
    });
    const committed = result.current.store.getCurrentState();
    expect(committed.history).toHaveLength(before.history.length + 1);
    expect(committed.historyIndex).toBe(before.historyIndex + 1);
    expect(committed.hasUnsavedChanges).toBe(true);
    const layer = committed.layers[accepted.id]!;
    expect(readPixelSource(layer.tmpCanvas ?? layer.bitmap)?.data).toEqual(
      dodgeReference(pixels, coverageReference(feathered))
    );
  });
});
