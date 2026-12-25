import { readPsd, writePsd } from 'ag-psd';
import { describe, expect, it } from 'vitest';

import {
  MAX_PPI,
  isResolutionChange,
  resolutionBaseline,
  squareResolution,
  toDocumentResolution,
} from '../document-resolution.ts';
import type { HistoryItem } from '../history-types.ts';
import { SET_DOCUMENT_RESOLUTION_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const UNUSABLE = [undefined, null, '300', NaN, Infinity, -Infinity, 0, -72, 0.5, MAX_PPI + 1, 1e300, {}];

describe('document resolution', () => {
  it.each(UNUSABLE)('is unknown for %s', (value) => {
    expect(toDocumentResolution(value)).toBeNull();
    expect(squareResolution(value, 300)).toBeNull();
    expect(squareResolution(300, value)).toBeNull();
    expect(isResolutionChange({ previous: null, next: value })).toBe(false);
  });

  it('keeps values a PSD gives back unchanged', () => {
    for (const value of [1, 72, 299.9994, 118.11, 300, MAX_PPI]) {
      const stored = toDocumentResolution(value)!;
      expect(stored).toBeCloseTo(value, 4);
      expect(toDocumentResolution(stored)).toBe(stored);
      const info = {
        horizontalResolution: stored,
        horizontalResolutionUnit: 'PPI' as const,
        widthUnit: 'Inches' as const,
        verticalResolution: stored,
        verticalResolutionUnit: 'PPI' as const,
        heightUnit: 'Inches' as const,
      };
      const imageData = { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      const file = writePsd({ width: 1, height: 1, imageData, imageResources: { resolutionInfo: info } });
      const read = readPsd(file, { useImageData: true }).imageResources!.resolutionInfo!;
      expect(read.horizontalResolution).toBe(stored);
    }
  });

  it('is unknown when the axes differ by more than rounding', () => {
    expect(squareResolution(300, 300.005)).toBe(300);
    // One PNG unit (a pixel per metre) is 0.0254 ppi: axes rounded apart by it are still square.
    expect(squareResolution(11811 * 0.0254, 11812 * 0.0254)).toBeCloseTo(11811 * 0.0254, 3);
    expect(squareResolution(11811 * 0.0254, 11813 * 0.0254)).toBeNull();
    expect(squareResolution(300, 150)).toBeNull();
  });

  it('takes the baseline from the first valid document entry, and ignores the same name in a tool', () => {
    const item = (actionName: string, resolution: unknown) =>
      ({ id: actionName, actionName, layerId: 'document', args: { resolution } }) as unknown as HistoryItem;
    const tool = item(TOOL_ACTION, { previous: 10, next: 20 });
    expect(resolutionBaseline([tool], 72)).toBe(72);
    const changes = [tool, item(SET_DOCUMENT_RESOLUTION_ACTION, { previous: null, next: 300 })];
    expect(resolutionBaseline(changes, 300)).toBeNull();
  });
});
