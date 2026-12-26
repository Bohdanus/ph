/**
 * PEWORK-114 (PH-30-S01): migration of today's flat layer record to a version-1 topology.
 *
 * The input is a minimal structural view of `LayersRecord` (`src/contexts/layer-types.ts`), declared here so this
 * module does not depend on a shared file that other cards change. Every layer becomes a root-level leaf; nothing is
 * grouped, masked or reinterpreted.
 *
 * WHAT IS CARRIED, EXACTLY.
 *  - z-order: layers are ranked as the durable compositor ranks them (a stable sort of the record's values by
 *    `order`, so ties keep record enumeration order) and the rank becomes the leaf's integer `order`;
 *  - `visible`, `opacity` and `blendMode` are copied; a missing `fillOpacity` (a pre-Fill record) becomes 1, as the
 *    legacy renderers read it;
 *  - placement: the legacy renderer draws a layer's raster scaled into its draw bounds, `presentationBounds` when a
 *    baked presentation exists, else `pos`, after any operations not baked into it. The topology draws content 1:1 at
 *    an integer offset. So a leaf is produced only when that drawing is the same: bounds with integer x and y whose
 *    width and height equal the materialized raster's size, and no enabled operation left unbaked. The leaf records
 *    that size in its content ref, and pinning refuses a raster of any other size.
 *
 * WHAT IS REFUSED (`unsupported-structure`, never guessed): a fractional bound, a raster whose size differs from its
 * bounds (the legacy path would scale it), enabled operations without a baked presentation, and empty bounds. The
 * caller is responsible for supplying the materialized raster that the legacy path draws (the baked presentation when
 * `presentationBounds` is set); `contentOf` reports its revision and size. The input is only read.
 */
import { refusal, refuse, validateTopology, type ValidatedTopology } from './validate.ts';
import { describeTopologyError } from './diagnostics.ts';
import { TOPOLOGY_VERSION, type TopologyResult } from './types.ts';

/** A legacy draw rectangle (`Pos`). */
export type FlatPlacement = Readonly<{ x: number; y: number; width: number; height: number }>;

/** The fields of a legacy `Layer` the migration reads. */
export type FlatLayerLike = Readonly<{
  id: string;
  visible: boolean;
  opacity: number;
  fillOpacity?: number;
  blendMode: string;
  order: number;
  pos: FlatPlacement;
  presentationBounds: FlatPlacement | null;
  operations: readonly Readonly<{ enabled: boolean }>[];
}>;

export type FlatLayersLike = Readonly<Record<string, FlatLayerLike>>;

/** The materialized raster the legacy path draws for a layer: its revision and its pixel size. */
export type MaterializedContent = Readonly<{ revision: number; width: number; height: number }>;

export type MigrateFlatOptions = Readonly<{
  contentOf: (layerId: string) => MaterializedContent;
}>;

/** One layer's fields, each read from the caller's record exactly once. */
type LayerReading = Readonly<{
  id: string;
  visible: unknown;
  opacity: unknown;
  fill: unknown;
  blendMode: unknown;
  order: number;
  baked: boolean;
  bounds: Readonly<{ x: unknown; y: unknown; width: unknown; height: unknown }> | null;
  unbakedOperations: boolean;
}>;

/**
 * Reads a layer once. READ-ONCE RULE: the caller's objects may be Proxies or carry getters, so every field (and the
 * chosen bounds and each operation's `enabled`) is read exactly once here; sorting, checks and the emitted node use only
 * the locals, so a field cannot pass a check with one value and be emitted with another.
 */
function readLayer(key: string, layer: unknown): LayerReading | string {
  if (typeof layer !== 'object' || layer === null) return `record key '${key}' does not hold a layer`;
  const { id, visible, opacity, fillOpacity, blendMode, order, pos, presentationBounds, operations } =
    layer as FlatLayerLike;
  if (id !== key) return `record key '${key}' is not the id of its layer`;
  if (typeof order !== 'number' || !Number.isFinite(order)) return 'layer order must be a finite number';
  const baked = presentationBounds !== null && presentationBounds !== undefined;
  const chosen: unknown = baked ? presentationBounds : pos;
  let bounds: LayerReading['bounds'] = null;
  if (typeof chosen === 'object' && chosen !== null) {
    const { x, y, width, height } = chosen as FlatPlacement;
    bounds = { x, y, width, height };
  }
  let enabled = false;
  if (!baked) {
    for (const operation of (operations ?? []) as readonly unknown[]) {
      if (typeof operation === 'object' && operation !== null && (operation as { enabled?: unknown }).enabled) {
        enabled = true;
      }
    }
  }
  return {
    id: key,
    visible,
    opacity,
    fill: fillOpacity ?? 1,
    blendMode,
    order,
    baked,
    bounds,
    unbakedOperations: enabled,
  };
}

function migrateUnsafe(layers: FlatLayersLike, options: MigrateFlatOptions): TopologyResult<ValidatedTopology> {
  const readings: LayerReading[] = [];
  for (const [key, layer] of Object.entries(layers)) {
    const reading = readLayer(key, layer);
    if (typeof reading === 'string') return refuse([refusal('malformed', key, reading)]);
    readings.push(reading);
  }
  // Same ranking as the durable compositor's `orderedLayers`: Array.prototype.sort is stable.
  const ranked = readings.sort((left, right) => left.order - right.order);
  const issues = [];
  const nodes = [];
  for (const [rank, layer] of ranked.entries()) {
    const { bounds } = layer;
    if (!bounds) {
      issues.push(refusal('malformed', layer.id, 'layer has no draw bounds'));
      continue;
    }
    if (layer.unbakedOperations) {
      issues.push(
        refusal('unsupported-structure', layer.id, 'enabled operations are not baked into a presentation raster')
      );
      continue;
    }
    if (bounds.width === 0 || bounds.height === 0) {
      issues.push(refusal('unsupported-structure', layer.id, 'empty draw bounds'));
      continue;
    }
    const { revision, width, height } = options.contentOf(layer.id);
    if (width !== bounds.width || height !== bounds.height) {
      issues.push(
        refusal(
          'unsupported-structure',
          layer.id,
          `raster ${String(width)}x${String(height)} would be scaled into bounds ${String(bounds.width)}x${String(bounds.height)}`
        )
      );
      continue;
    }
    nodes.push({
      id: layer.id,
      kind: 'leaf',
      parentId: null,
      order: rank,
      visible: layer.visible,
      opacity: layer.opacity,
      fill: layer.fill,
      blendMode: layer.blendMode,
      offset: { x: bounds.x, y: bounds.y },
      mask: null,
      content: { contentId: layer.id, revision, width, height },
    });
  }
  if (issues.length > 0) return refuse(issues);
  // `validateTopology` reads this plain, locally built document; it never re-reads the caller's layers.
  return validateTopology({ version: TOPOLOGY_VERSION, nodes });
}

/** Migrates a flat layer record to a validated version-1 topology, or refuses it. Never throws, never mutates. */
export function migrateFlatLayers(
  layers: FlatLayersLike,
  options: MigrateFlatOptions
): TopologyResult<ValidatedTopology> {
  try {
    return migrateUnsafe(layers, options);
  } catch (error) {
    return refuse([refusal('malformed', null, `flat record could not be read: ${describeTopologyError(error)}`)]);
  }
}
