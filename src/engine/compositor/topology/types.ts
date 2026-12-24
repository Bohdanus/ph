/**
 * PEWORK-114 (PH-30-S01): the versioned layer topology document, as plain immutable data.
 *
 * WHY. Today's document is a flat record of layers ordered by a numeric `order`. Groups and masks need a persistent
 * tree: stable node identities, a parent and an order per node, and per-node render attributes. This module only
 * defines the data and its refusal vocabulary. It holds no React, store, DOM, history or canvas; validation lives in
 * `validate.ts`, the flat-record migration in `migrate.ts` and the CPU reference evaluator in `evaluate.ts`.
 *
 * The contract is frozen in docs/adr/0006-layer-topology-and-isolated-groups.md; read it before changing anything here.
 */

/** The only topology schema version this build reads. Any other value is refused as `unsupported-version`. */
export const TOPOLOGY_VERSION = 1;

/**
 * PEWORK-116 (PH-30-S02): the additive minor revision that carries clipping and pass-through groups. A version-1
 * document without a `minor` key is exactly the S01 contract (no `clipped` key, `isolation: 'isolated'` only). A
 * document with `minor: 1` requires `clipped: boolean` on every node and may record `isolation: 'pass-through'`.
 * Any other `minor` value is `unsupported-version`. An S01 build refuses a 1.1 document (`minor` is an unknown top
 * key there), so a 1.1 document can never be read by a build that would drop its clipping. See ADR 0007.
 */
export const TOPOLOGY_MINOR_CLIPPING = 1;

/**
 * The deepest group nesting accepted (top-level nodes are depth 1). It bounds recursion and scratch use; a deeper
 * document is refused as `depth-exceeded`, never truncated.
 */
export const MAX_TOPOLOGY_DEPTH = 32;

/** The most nodes a document may hold. A larger document is refused (`too-many-nodes`) before any node is read. */
export const MAX_TOPOLOGY_NODES = 100_000;

/**
 * The largest magnitude of an offset or mask origin, and the largest content size. Larger values are refused as
 * `unsupported-structure`; the bound keeps every accumulated coordinate (32 levels deep) a safe integer.
 */
export const MAX_TOPOLOGY_COORDINATE = 2 ** 30;

/**
 * Blend modes a node may record. The values mirror `LAYER_BLEND_MODES` in `src/contexts/layer-types.ts` without
 * importing it (a test pins the two lists together). Recording a mode is not evaluating it: the S01 evaluator draws
 * `source-over` only and refuses any other mode on a node that would be drawn (`unsupported-blend-mode`).
 */
export const TOPOLOGY_BLEND_MODES = [
  'source-over',
  'darken',
  'multiply',
  'color-burn',
  'lighten',
  'screen',
  'color-dodge',
  'overlay',
  'soft-light',
  'hard-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
] as const;

export type TopologyBlendMode = (typeof TOPOLOGY_BLEND_MODES)[number];

export type TopologyNodeId = string;

/** An integer translation. The only transform S01 evaluates; anything richer is materialized into content first. */
export type TopologyOffset = Readonly<{ x: number; y: number }>;

/**
 * Where a mask's `origin` is measured from.
 *  - `node`: the node's own local space (a leaf's raster top-left; a group's children space). The mask moves with the
 *    node's offset, like a Photoshop mask linked to its layer.
 *  - `parent`: the space the node itself is placed in. The mask stays put when the node's offset changes (unlinked).
 */
export type MaskFrame = 'node' | 'parent';

/**
 * A reference to a soft-mask asset at an exact revision. The mask's pixels are coverage in [0, 1]; outside its
 * rectangle the coverage is `outside` (0 hides, 1 reveals: Photoshop's mask background colour).
 */
export type TopologyMaskRef = Readonly<{
  assetId: string;
  revision: number;
  frame: MaskFrame;
  origin: TopologyOffset;
  outside: 0 | 1;
}>;

/**
 * A reference to a leaf's materialized raster content at an exact revision, with the size it must have. The raster is
 * drawn 1:1 at the leaf's offset: a pinned raster of any other size is refused (`content-size-mismatch`), never scaled.
 */
export type TopologyContentRef = Readonly<{ contentId: string; revision: number; width: number; height: number }>;

type NodeCommon = Readonly<{
  /**
   * Version 1.1 only (absent in a 1.0 document, which has no clipping). A clipped node is clipped to its base: the
   * nearest sibling below it (lower `order`, same parent) that is not clipped. Consecutive clipped siblings form one
   * clip run over one base. See ADR 0007.
   */
  clipped?: boolean;
  id: TopologyNodeId;
  /** `null` places the node at the document root. */
  parentId: TopologyNodeId | null;
  /** Integer rank among siblings; lower is further back. Two siblings may not share one. */
  order: number;
  visible: boolean;
  /** [0, 1]. */
  opacity: number;
  /**
   * [0, 1]. Multiplied with `opacity` as one factor (see the ADR for why the order is frozen). A group's `fill` must
   * be 1 in version 1: Photoshop has no group Fill, so anything else is refused as `unsupported-structure`.
   */
  fill: number;
  blendMode: TopologyBlendMode;
  offset: TopologyOffset;
  mask: TopologyMaskRef | null;
}>;

export type TopologyLeafNode = NodeCommon & Readonly<{ kind: 'leaf'; content: TopologyContentRef }>;

/**
 * An isolated group: its children are composed onto a transparent scratch surface, and only the result is masked,
 * faded and blended into the parent. `isolation` is a literal so that pass-through (PH-30-S02) needs a new value, not
 * a reinterpretation of an old document.
 */
export type TopologyGroupNode = NodeCommon & Readonly<{ kind: 'group'; isolation: TopologyIsolation }>;

/**
 * `isolated` (S01): children compose onto a transparent scratch. `pass-through` (version 1.1 only, ADR 0007):
 * children compose straight into the parent's backdrop and the group's opacity and mask cross-fade between the
 * backdrop before and after them. A pass-through group has no blend mode of its own and records `source-over`.
 */
export type TopologyIsolation = 'isolated' | 'pass-through';

export type TopologyNode = TopologyLeafNode | TopologyGroupNode;

export type TopologyDocument = Readonly<{
  version: typeof TOPOLOGY_VERSION;
  /** Absent for a 1.0 document; `1` for a 1.1 document (clipping and pass-through). */
  minor?: typeof TOPOLOGY_MINOR_CLIPPING;
  nodes: readonly TopologyNode[];
}>;

/**
 * Every reason a document, a migration or an evaluation is refused. A refusal is returned, never thrown, and a refused
 * evaluation writes no pixels anywhere.
 */
export type TopologyRefusalCode =
  // document shape
  | 'malformed'
  | 'too-many-nodes'
  | 'unsupported-version'
  | 'unsupported-structure'
  | 'duplicate-id'
  | 'duplicate-order'
  | 'dangling-parent'
  | 'leaf-parent'
  | 'cycle'
  | 'depth-exceeded'
  | 'ambiguous-ownership'
  // clipping and pass-through (version 1.1, ADR 0007)
  | 'clip-without-base'
  | 'pass-through-on-leaf'
  | 'clipped-pass-through'
  | 'pass-through-clip-base'
  // snapshot pinning
  | 'unpinned-snapshot'
  | 'malformed-frame'
  | 'missing-content'
  | 'stale-content'
  | 'content-size-mismatch'
  | 'malformed-content'
  | 'dangling-mask'
  | 'stale-mask'
  | 'malformed-mask'
  | 'pin-budget-exceeded'
  // evaluation capability
  | 'unsupported-blend-mode'
  | 'scratch-budget-exceeded';

export type TopologyRefusal = Readonly<{
  code: TopologyRefusalCode;
  /** The node the refusal is about, when there is one. */
  nodeId: TopologyNodeId | null;
  /** Human-readable detail for logs. Never parsed. */
  detail: string;
}>;

export type TopologyResult<T> =
  Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; refusals: readonly TopologyRefusal[] }>;
