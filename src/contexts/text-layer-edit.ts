import { documentToCanvasPos, type DocumentFrame } from './document-frame.ts';
import {
  getLayerAffineTransform,
  isIdentityAffineTransform,
  isPointInLayer,
  type AffineTransform,
} from './affine-transform.ts';
import { getSortedLayersArray } from './layer-utils.ts';
import type { Layer, LayerId, LayerOperation, LayersRecord, ToolLayerSource } from './layer-types.ts';
import type { Point, Pos, RectXY } from './general-types.ts';
import { rectCenter, sortRect } from '../util/rect.ts';
import { resolveTextKind, type TextToolArgs } from '../tools/text.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';

export type TextLayerEditTarget = {
  layerId: LayerId;
  args: TextToolArgs;
  pos: Pos;
  /**
   * The layer's composed affine transform, for the DOM overlay to mirror at draw time.
   * Identity when the layer has no affine operations. Never includes filter operations
   * (those are refused by the gate above).
   */
  affine: AffineTransform;
};

export function isValidTextRect(rect: TextToolArgs['rect']): rect is NonNullable<TextToolArgs['rect']> {
  return Boolean(
    rect &&
    Number.isFinite(rect.x1) &&
    Number.isFinite(rect.y1) &&
    Number.isFinite(rect.x2) &&
    Number.isFinite(rect.y2) &&
    rect.x2 > rect.x1 &&
    rect.y2 > rect.y1
  );
}

function isValidTextPosition(pos: Pos): boolean {
  return (
    Number.isFinite(pos.x) &&
    Number.isFinite(pos.y) &&
    Number.isFinite(pos.width) &&
    Number.isFinite(pos.height) &&
    pos.width > 0 &&
    pos.height > 0
  );
}

export function isValidTextLayerGeometry(
  rect: TextToolArgs['rect'],
  pos: Pos
): rect is NonNullable<TextToolArgs['rect']> {
  return isValidTextRect(rect) && isValidTextPosition(pos);
}

/**
 * Where a layer with a linear transform keeps its raster's corner, in canvas space; null when it may go wherever the text
 * needs it. The corner stays as far as it is now from what typing leaves in place, the centre of a point box and the
 * corner of a paragraph box: so typing leaves the origin the transform is measured from, and moving the box moves both.
 */
export function pinnedRasterOrigin(layer: Layer | undefined, box: RectXY): Point | null {
  const source = layer?.source;
  if (!isTextOriginPinned(layer) || source?.kind !== 'tool' || source.args.toolName !== 'text') return null;
  const local = (source.args as TextToolArgs).rect;
  if (!local) return null;
  const paragraph = resolveTextKind(source.args as TextToolArgs) === 'paragraph';
  const anchor = (rect: RectXY) => (paragraph ? { x: rect.x1, y: rect.y1 } : rectCenter(rect));
  const held = anchor(sortRect(local));
  const drafted = anchor(sortRect(box));
  return { x: drafted.x - held.x, y: drafted.y - held.y };
}

/**
 * Whether a draft's box starts where the layer's text box does. The raster's own corner does not say: turning the text
 * moves it.
 */
export function startsAtTextOrigin(layer: Layer, box: RectXY, frame: DocumentFrame): boolean {
  const source = layer.source;
  if (source?.kind !== 'tool' || source.args.toolName !== 'text') return false;
  const local = (source.args as TextToolArgs).rect;
  if (!local) return false;
  const at = documentToCanvasPos(layer.pos, frame);
  const held = sortRect(local);
  const drafted = sortRect(box);
  return Math.abs(at.x + held.x1 - drafted.x1) < 1e-6 && Math.abs(at.y + held.y1 - drafted.y1) < 1e-6;
}

/**
 * Whether a layer's operations include a filter (non-affine) operation.
 *
 * Pure affine transforms (scale/rotate/skew/mirror) are composable matrices
 * applied at draw time, and disabled filters are ignored by the renderer. An
 * enabled or unspecified filter alters pixels in ways that cannot be
 * round-tripped through the DOM overlay.
 */
function hasFilterOperation(operations: readonly LayerOperation[]): boolean {
  return operations.some((op) => op.kind !== 'affine-transform' && op.enabled !== false);
}

/** Whether the layer is rotated, scaled or skewed about its origin, so that moving the origin would move its pixels. */
export function isTextOriginPinned(layer: Layer | undefined): boolean {
  return Boolean(layer) && !isIdentityAffineTransform({ ...getLayerAffineTransform(layer!), e: 0, f: 0 });
}

/**
 * Hydrate the layer-local source rect into the canvas space used by the live editor.
 *
 * The returned `args.rect` stays in the layer's ORIGINAL local coordinate frame
 * (offset by the canvas position), so `calculateNewRect` measures text against the
 * un-transformed box. The `affine` field carries the layer's composed transform so
 * `TextEditOverlay` can apply a matching CSS matrix on top.
 */
export function textLayerEditTarget(layer: Layer, frame: DocumentFrame): TextLayerEditTarget | null {
  if (layer.locked) return null;

  const source = layer.source;
  if (
    !source ||
    source.kind !== 'tool' ||
    source.args.toolName !== 'text' ||
    !isValidTextLayerGeometry(source.args.rect, layer.pos)
  ) {
    return null;
  }

  const operations = layer.operations ?? [];
  if (hasFilterOperation(operations)) return null;

  const rect = source.args.rect;
  const affine = getLayerAffineTransform(layer);
  const canvasPos = documentToCanvasPos(layer.pos, frame);

  return {
    layerId: layer.id,
    pos: layer.pos,
    affine,
    args: {
      ...source.args,
      editingLayerId: layer.id,
      rect: {
        x1: rect.x1 + canvasPos.x,
        y1: rect.y1 + canvasPos.y,
        x2: rect.x2 + canvasPos.x,
        y2: rect.y2 + canvasPos.y,
      },
    },
  };
}

export function isTextLayerSource(source: Layer['source']): source is ToolLayerSource & { args: TextToolArgs } {
  return Boolean(source && source.kind === 'tool' && source.args.toolName === 'text');
}

/**
 * The text layer a Type tool press at `point` (document space) is aimed at: the topmost visible one
 * whose box contains it. Layers that are not type do not block it, and hidden ones are never targets.
 * Whether it can be edited is `textLayerEditTarget`'s answer, not this one's: a locked or filtered
 * layer is still the target, so the press can be refused instead of falling through to new text.
 */
export function getTextLayerByPoint(layers: LayersRecord, point: Point, excludedLayerId?: LayerId): Layer | null {
  for (const layer of getSortedLayersArray(layers).reverse()) {
    if (!layer.visible || layer.id === excludedLayerId || !isTextLayerSource(layer.source)) continue;
    try {
      if (isPointInLayer(layer, point)) return layer;
    } catch {
      // Invalid historical geometry must not make pointer hit testing fail.
    }
  }
  return null;
}

/** Why `textLayerEditTarget` refused a text layer, in words for the person who pressed on it. */
export function textLayerEditRefusal(layer: Layer): RasterCommandRefusal {
  if (layer.locked) {
    return {
      code: 'locked',
      message: 'This text layer is locked. Unlock it to edit it, or Shift-click to add new text.',
    };
  }
  if (hasFilterOperation(layer.operations ?? [])) {
    return {
      code: 'filtered-text',
      message: 'This text layer has a filter, so its text cannot be edited. Shift-click to add new text.',
    };
  }
  return { code: 'text-not-editable', message: 'This text layer cannot be edited. Shift-click to add new text.' };
}
