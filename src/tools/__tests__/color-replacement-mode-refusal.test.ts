import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  fieldOf,
  stubPixelOffscreenCanvas,
  type PixelCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  applyColorReplacementPlan,
  createColorReplacementPlan,
  COLOR_REPLACEMENT_MODES,
  validateColorReplacementArgs,
  type ColorReplacementToolArgs,
} from '../colorReplacement.ts';
import { defaultSettings } from '../settings.ts';
import { findToolProcessor } from '../toolProcessors.ts';
import { legacyHistoryToDurable } from '../../contexts/history-adapter.ts';
import { replayDurableDocument } from '../../contexts/durable-replay.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Triple = [number, number, number];

const PIXEL: Triple = [150, 120, 100];

/** The four ids are lowercase, so 'color' and 'hue' are NOT junk; their other spellings are. */
const JUNK: ReadonlyArray<unknown> = [
  null,
  '',
  'Color',
  'Color ',
  ' color',
  'COLOR',
  'Hue',
  'HUE',
  'Luminosity',
  'normal',
  'Normal',
  'multiply',
  0,
  1,
  true,
  false,
  {},
  [],
  ['hue'],
  '__proto__',
  'constructor',
  'toString',
  'hasOwnProperty',
  'valueOf',
  'color\n',
  'color\u0000',
];

const recordOf = (mode: unknown, overrides: Partial<ColorReplacementToolArgs> = {}): ColorReplacementToolArgs =>
  ({
    ...defaultSettings['color-replacement'],
    mode,
    color: '#2850c8',
    sampleColor: { r: PIXEL[0], g: PIXEL[1], b: PIXEL[2], a: 255 },
    tolerance: 0,
    smoothness: 0,
    limits: 'discontinuous',
    lineWidth: 16,
    points: [{ x: 2, y: 2 }],
    ...overrides,
  }) as unknown as ColorReplacementToolArgs;

const describeValue = (value: unknown) =>
  typeof value === 'string' ? JSON.stringify(value) : String(JSON.stringify(value));

const pos = { x: 0, y: 0, width: 4, height: 4 };
const layer: Layer = {
  id: 'layer-1',
  name: 'Layer',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
  operations: [],
};

const convert = (args: ToolArgs) =>
  legacyHistoryToDurable([
    {
      id: 'baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: layer.id,
      documentSource: { layers: { [layer.id]: layer }, size: { width: 4, height: 4 }, frame: pos },
    },
    { id: 'replace', actionName: TOOL_ACTION, layerId: layer.id, args },
  ]);

const processorOf = () => findToolProcessor('color-replacement')!;

describe('a Color Replacement mode that names none of the four', () => {
  it.each(COLOR_REPLACEMENT_MODES)('accepts %s on every path, and a record with no mode', (mode) => {
    expect(() => validateColorReplacementArgs(recordOf(mode) as unknown as ToolArgs)).not.toThrow();
    expect(() => validateColorReplacementArgs(recordOf(undefined) as unknown as ToolArgs)).not.toThrow();
    expect(() => createColorReplacementPlan(fieldOf(4, PIXEL), recordOf(mode))).not.toThrow();
    expect(convert(recordOf(mode) as unknown as ToolArgs).diagnostics).toEqual([]);
  });

  it.each(JUNK.map((value) => [describeValue(value), value] as const))(
    'is refused for %s by validation, the plan, the processor and history conversion',
    (_label, junk) => {
      const args = recordOf(junk);

      expect(() => validateColorReplacementArgs(args as unknown as ToolArgs)).toThrow('has no mode');
      expect(() => createColorReplacementPlan(fieldOf(4, PIXEL), args)).toThrow('has no mode');

      // The refusal comes before any pixel is read, and the layer the processor was handed is not touched.
      const source = fieldOf(4, PIXEL);
      const before = Uint8ClampedArray.from(source.data);
      expect(() =>
        processorOf().imageProcessor({ size: { width: 4, height: 4 }, bitmap: bitmapFrom(source) })(
          args as unknown as ToolArgs
        )
      ).toThrow('has no mode');
      expect(source.data).toEqual(before);

      const { document, diagnostics } = convert(args as unknown as ToolArgs);
      expect(diagnostics).toEqual([
        expect.objectContaining({ message: expect.stringContaining('Color Replacement has no mode') }),
      ]);
      expect(document.history.map(({ operation }) => operation?.kind)).not.toContain('apply-raster-processor');
      expect(replayDurableDocument(document).layers[layer.id]!.operations).toEqual([]);
    }
  );

  it('does not let the applying half draw a mode the planning half would have refused', () => {
    const image = fieldOf(4, PIXEL);
    const plan = createColorReplacementPlan(image, recordOf('color'))!;
    const before = Uint8ClampedArray.from(image.data);

    expect(() => applyColorReplacementPlan(image, plan, recordOf('Color'))).toThrow('has no mode');
    expect(image.data).toEqual(before);
  });
});

/** What the processor draws for one record, as bytes. */
const drawn = (args: ToolArgs) => {
  const [canvas] = processorOf().imageProcessor({
    size: { width: 4, height: 4 },
    bitmap: bitmapFrom(fieldOf(4, PIXEL)),
  })(args);
  return Array.from((canvas as unknown as PixelCanvas).ctx.getImageData(0, 0, 4, 4).data);
};

describe('a stroke recorded with a mode, committed and replayed', () => {
  it.each(COLOR_REPLACEMENT_MODES)('%s draws the same bytes from the committed record and from plain data', (mode) => {
    const committed = recordOf(mode);
    const asPlainData = JSON.parse(JSON.stringify(committed)) as ToolArgs;

    expect(asPlainData).toHaveProperty('mode', mode);
    expect(drawn(asPlainData)).toEqual(drawn(committed as unknown as ToolArgs));
    expect(drawn(committed as unknown as ToolArgs)).toEqual(drawn(committed as unknown as ToolArgs));
  });

  it.each(COLOR_REPLACEMENT_MODES)('%s plans twice to the same strengths and the same changed count', (mode) => {
    const args = recordOf(mode, {
      tolerance: 100,
      smoothness: 20,
      alpha: 0.7,
      points: [
        { x: 1, y: 1 },
        { x: 3, y: 2 },
      ],
    });
    const first = createColorReplacementPlan(fieldOf(4, PIXEL), args)!;
    const second = createColorReplacementPlan(fieldOf(4, PIXEL), args)!;

    expect(Array.from(second.strength)).toEqual(Array.from(first.strength));
    expect(second.changedPixelCount).toBe(first.changedPixelCount);
  });

  it('draws a different picture for each of the four modes', () => {
    const pictures = new Set(
      COLOR_REPLACEMENT_MODES.map((mode) => JSON.stringify(drawn(recordOf(mode) as unknown as ToolArgs)))
    );

    expect(pictures.size).toBe(COLOR_REPLACEMENT_MODES.length);
  });
});
