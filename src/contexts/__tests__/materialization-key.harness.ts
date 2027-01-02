import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

/** Document fixtures shared by the PEWORK-2193 nested materialization key test files. */

export const size = { width: 40, height: 20 };
export const frame = { x: 0, y: 0, ...size };
/** The entry bound of the private nested key table in `materialization.ts`. */
export const LRU_LIMIT = 1024;

export const codeUnits = (keys: readonly string[]) => keys.reduce((sum, key) => sum + key.length, 0);

export const blank = (id: string, order: number, color: string): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { ...frame },
  presentationBounds: null,
  source: { kind: 'blank', color, opacity: 1, isBedrock: false, pos: { ...frame } },
  operations: [],
});

export const baseline = (layers: LayersRecord): HistoryItem => ({
  id: 'baseline',
  actionName: OPEN_DOCUMENT_ACTION,
  layerId: 'bottom',
  documentSource: { layers, size, frame },
});

/** A Sample All Layers Smudge; even strokes land on `top` and odd ones on `bottom`. */
export const stroke = (documentId: string, index: number, layerId?: string, strength = 80): HistoryItem => ({
  id: `${documentId}-s${index}`,
  actionName: TOOL_ACTION,
  layerId: layerId ?? (index % 2 === 0 ? 'top' : 'bottom'),
  args: {
    toolName: 'smudge',
    size: 4,
    hardness: 100,
    strength,
    points: [
      { x: 2 + index, y: 10 },
      { x: 8 + index, y: 10 },
    ],
    algorithm: 2,
    layerBounds: { ...frame },
    documentBounds: { ...frame },
    sampleAllLayers: true,
  },
});
