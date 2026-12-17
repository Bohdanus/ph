/**
 * PEWORK-114 (PH-30-S01): lossless migration of today's flat layer record to a version-1 topology.
 *
 * The input is a minimal structural view of `LayersRecord` (`src/contexts/layer-types.ts`), declared here so this
 * module does not depend on a shared file that other cards change. Every layer becomes a root-level leaf; nothing is
 * grouped, masked or reinterpreted:
 *  - z-order: layers are ranked exactly as the durable compositor ranks them (a stable sort of the record's values by
 *    `order`, so ties keep record enumeration order) and the rank becomes the leaf's integer `order`;
 *  - `visible`, `opacity` and `blendMode` are copied; a missing `fillOpacity` (a pre-Fill record) becomes 1, as the
 *    legacy renderers read it;
 *  - the leaf's offset is the layer's materialized top-left (`pos.x`, `pos.y`); its content is the layer's own
 *    materialization, `contentId` = layer id, at the revision the caller pins.
 *
 * A layer that the topology cannot carry without changing its pixels (a fractional position, which the legacy path
 * resamples) is refused through `validateTopology`, never rounded. The input is only read.
 */
import { refusal, refuse, validateTopology, type ValidatedTopology } from './validate.ts';
import { TOPOLOGY_VERSION, type TopologyResult } from './types.ts';

/** The fields of a legacy `Layer` the migration reads. */
export type FlatLayerLike = Readonly<{
  id: string;
  visible: boolean;
  opacity: number;
  fillOpacity?: number;
  blendMode: string;
  order: number;
  pos: Readonly<{ x: number; y: number }>;
}>;

export type FlatLayersLike = Readonly<Record<string, FlatLayerLike>>;

export type MigrateFlatOptions = Readonly<{
  /** The revision of each layer's materialized content that the new leaf pins. */
  contentRevisionOf: (layerId: string) => number;
}>;

function migrateUnsafe(layers: FlatLayersLike, options: MigrateFlatOptions): TopologyResult<ValidatedTopology> {
  const entries = Object.entries(layers);
  for (const [key, layer] of entries) {
    if (typeof layer !== 'object' || layer === null || layer.id !== key) {
      return refuse([refusal('malformed', key, `record key '${key}' is not the id of its layer`)]);
    }
    if (typeof layer.order !== 'number' || !Number.isFinite(layer.order)) {
      return refuse([refusal('malformed', key, 'layer order must be a finite number')]);
    }
  }
  // Same ranking as the durable compositor's `orderedLayers`: Array.prototype.sort is stable.
  const ranked = entries.map(([, layer]) => layer).sort((left, right) => left.order - right.order);
  const nodes = ranked.map((layer, rank) => ({
    id: layer.id,
    kind: 'leaf',
    parentId: null,
    order: rank,
    visible: layer.visible,
    opacity: layer.opacity,
    fill: layer.fillOpacity ?? 1,
    blendMode: layer.blendMode,
    offset: { x: layer.pos?.x, y: layer.pos?.y },
    mask: null,
    content: { contentId: layer.id, revision: options.contentRevisionOf(layer.id) },
  }));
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
    return refuse([refusal('malformed', null, `flat record could not be read: ${String(error)}`)]);
  }
}
