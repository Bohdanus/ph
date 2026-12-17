/**
 * PEWORK-114 (PH-30-S01): versioned layer topology, isolated groups and masks. A pure core with no app wiring; see
 * docs/adr/0006-layer-topology-and-isolated-groups.md for the contract and the integration handoff.
 */
export {
  MAX_TOPOLOGY_DEPTH,
  TOPOLOGY_BLEND_MODES,
  TOPOLOGY_VERSION,
  type MaskFrame,
  type TopologyBlendMode,
  type TopologyContentRef,
  type TopologyDocument,
  type TopologyGroupNode,
  type TopologyLeafNode,
  type TopologyMaskRef,
  type TopologyNode,
  type TopologyNodeId,
  type TopologyOffset,
  type TopologyRefusal,
  type TopologyRefusalCode,
  type TopologyResult,
} from './types.ts';
export { validateTopology, type ValidatedTopology } from './validate.ts';
export { migrateFlatLayers, type FlatLayerLike, type FlatLayersLike, type MigrateFlatOptions } from './migrate.ts';
export {
  MAX_FRAME_PIXELS,
  SURFACE_BYTES_PER_PIXEL,
  evaluateTopology,
  pinTopologySnapshot,
  type ContentRaster,
  type EvaluateOptions,
  type EvaluationFrame,
  type MaskRaster,
  type TopologyEvaluation,
  type TopologySnapshot,
} from './evaluate.ts';
