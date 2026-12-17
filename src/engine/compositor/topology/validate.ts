/**
 * PEWORK-114 (PH-30-S01): topology document validation.
 *
 * `validateTopology` reads an untrusted value and either returns a deep, frozen copy of it plus a derived child index,
 * or refuses it completely. It never throws (a hostile value whose reads throw is refused as `malformed`), never
 * repairs, never drops an unknown field and never flattens a structure it does not support: an unknown key, kind,
 * isolation or blend mode is refused, because silently ignoring it would render an editable document differently
 * from what was recorded.
 *
 * Checks run in phases and a phase only runs when the earlier ones passed, so every refusal is about a document whose
 * earlier invariants hold: shape (`malformed`, `unsupported-version`, `unsupported-structure`), then identity
 * (`duplicate-id`), then references (`dangling-parent`, `leaf-parent`, `duplicate-order`, `ambiguous-ownership`,
 * `cycle`), then `depth-exceeded`. Within a phase every refusal is reported, in node input order.
 */
import {
  MAX_TOPOLOGY_DEPTH,
  TOPOLOGY_BLEND_MODES,
  TOPOLOGY_VERSION,
  type MaskFrame,
  type TopologyBlendMode,
  type TopologyContentRef,
  type TopologyDocument,
  type TopologyMaskRef,
  type TopologyNode,
  type TopologyNodeId,
  type TopologyOffset,
  type TopologyRefusal,
  type TopologyRefusalCode,
  type TopologyResult,
} from './types.ts';

/** A validated document and its derived, frozen index. Ids map to null-prototype records. */
export type ValidatedTopology = Readonly<{
  document: TopologyDocument;
  nodesById: Readonly<Record<TopologyNodeId, TopologyNode>>;
  /** Root-level node ids, back to front. */
  roots: readonly TopologyNodeId[];
  /** Child ids of every group, back to front (an empty group maps to an empty list). */
  childrenOf: Readonly<Record<TopologyNodeId, readonly TopologyNodeId[]>>;
}>;

const NODE_KEYS = new Set([
  'id',
  'kind',
  'parentId',
  'order',
  'visible',
  'opacity',
  'fill',
  'blendMode',
  'offset',
  'mask',
  'content',
  'isolation',
]);
const LEAF_ONLY_KEYS = new Set(['content']);
const GROUP_ONLY_KEYS = new Set(['isolation']);
const MASK_KEYS = new Set(['assetId', 'revision', 'frame', 'origin', 'outside']);
const CONTENT_KEYS = new Set(['contentId', 'revision']);
const OFFSET_KEYS = new Set(['x', 'y']);
const BLEND_MODES: ReadonlySet<string> = new Set(TOPOLOGY_BLEND_MODES);

export const refusal = (code: TopologyRefusalCode, nodeId: TopologyNodeId | null, detail: string): TopologyRefusal =>
  Object.freeze({ code, nodeId, detail });

export const refuse = <T>(refusals: readonly TopologyRefusal[]): TopologyResult<T> =>
  Object.freeze({ ok: false, refusals: Object.freeze([...refusals]) });

export const accept = <T>(value: T): TopologyResult<T> => Object.freeze({ ok: true, value });

/** Own data properties of a plain object, or null. Accessors are not read (a getter could throw or lie). */
function readPlain(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return null;
    out[key] = descriptor.value;
  }
  return out;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isUnit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

type Issues = TopologyRefusal[];

function extraKeys(fields: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(fields).filter((key) => !allowed.has(key));
}

function parseOffset(value: unknown, nodeId: string, label: string, issues: Issues): TopologyOffset | null {
  const fields = readPlain(value);
  if (!fields) {
    issues.push(refusal('malformed', nodeId, `${label} is not a plain object`));
    return null;
  }
  const extra = extraKeys(fields, OFFSET_KEYS);
  if (extra.length > 0) {
    issues.push(refusal('unsupported-structure', nodeId, `${label} has unsupported keys: ${extra.join(', ')}`));
    return null;
  }
  const { x, y } = fields;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    issues.push(refusal('malformed', nodeId, `${label} needs finite numeric x and y`));
    return null;
  }
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
    // A fractional translation needs resampling: content must be materialized first, never rounded here.
    issues.push(refusal('unsupported-structure', nodeId, `${label} is fractional (${x}, ${y})`));
    return null;
  }
  return Object.freeze({ x, y });
}

function parseMask(value: unknown, nodeId: string, issues: Issues): TopologyMaskRef | null | undefined {
  if (value === null) return null;
  const fields = readPlain(value);
  if (!fields) {
    issues.push(refusal('malformed', nodeId, 'mask is neither null nor a plain object'));
    return undefined;
  }
  const extra = extraKeys(fields, MASK_KEYS);
  if (extra.length > 0) {
    issues.push(refusal('unsupported-structure', nodeId, `mask has unsupported keys: ${extra.join(', ')}`));
    return undefined;
  }
  const { assetId, revision, frame, outside } = fields;
  if (!isNonEmptyString(assetId)) issues.push(refusal('malformed', nodeId, 'mask.assetId must be a non-empty string'));
  if (!isRevision(revision)) issues.push(refusal('malformed', nodeId, 'mask.revision must be a non-negative integer'));
  if (frame !== 'node' && frame !== 'parent') {
    issues.push(refusal('malformed', nodeId, `mask.frame must be 'node' or 'parent'`));
  }
  if (outside !== 0 && outside !== 1) issues.push(refusal('malformed', nodeId, 'mask.outside must be 0 or 1'));
  const origin = parseOffset(fields.origin, nodeId, 'mask.origin', issues);
  if (
    !isNonEmptyString(assetId) ||
    !isRevision(revision) ||
    (frame !== 'node' && frame !== 'parent') ||
    (outside !== 0 && outside !== 1) ||
    !origin
  ) {
    return undefined;
  }
  return Object.freeze({ assetId, revision, frame: frame as MaskFrame, origin, outside });
}

function parseContent(value: unknown, nodeId: string, issues: Issues): TopologyContentRef | null {
  const fields = readPlain(value);
  if (!fields) {
    issues.push(refusal('malformed', nodeId, 'leaf content is not a plain object'));
    return null;
  }
  const extra = extraKeys(fields, CONTENT_KEYS);
  if (extra.length > 0) {
    issues.push(refusal('unsupported-structure', nodeId, `content has unsupported keys: ${extra.join(', ')}`));
    return null;
  }
  const { contentId, revision } = fields;
  if (!isNonEmptyString(contentId) || !isRevision(revision)) {
    issues.push(
      refusal('malformed', nodeId, 'content needs a non-empty contentId and a non-negative integer revision')
    );
    return null;
  }
  return Object.freeze({ contentId, revision });
}

function parseNode(value: unknown, index: number, issues: Issues): TopologyNode | null {
  const fields = readPlain(value);
  if (!fields) {
    issues.push(refusal('malformed', null, `nodes[${index}] is not a plain object`));
    return null;
  }
  const id = fields.id;
  if (!isNonEmptyString(id)) {
    issues.push(refusal('malformed', null, `nodes[${index}].id must be a non-empty string`));
    return null;
  }
  const before = issues.length;
  const { kind } = fields;
  if (kind !== 'leaf' && kind !== 'group') {
    issues.push(
      typeof kind === 'string'
        ? refusal('unsupported-structure', id, `node kind '${kind}' is not supported`)
        : refusal('malformed', id, 'node kind must be a string')
    );
    return null;
  }
  const allowed = new Set(
    [...NODE_KEYS].filter((key) => !(kind === 'leaf' ? GROUP_ONLY_KEYS : LEAF_ONLY_KEYS).has(key))
  );
  const extra = extraKeys(fields, allowed);
  if (extra.length > 0) {
    issues.push(refusal('unsupported-structure', id, `${kind} has unsupported keys: ${extra.join(', ')}`));
  }
  const { parentId, order, visible, opacity, fill, blendMode } = fields;
  if (parentId !== null && !isNonEmptyString(parentId)) {
    issues.push(refusal('malformed', id, 'parentId must be null or a non-empty string'));
  }
  if (!Number.isSafeInteger(order)) issues.push(refusal('malformed', id, 'order must be a safe integer'));
  if (typeof visible !== 'boolean') issues.push(refusal('malformed', id, 'visible must be a boolean'));
  if (!isUnit(opacity)) issues.push(refusal('malformed', id, 'opacity must be a finite number in [0, 1]'));
  if (!isUnit(fill)) issues.push(refusal('malformed', id, 'fill must be a finite number in [0, 1]'));
  if (typeof blendMode !== 'string' || !BLEND_MODES.has(blendMode)) {
    issues.push(
      blendMode === 'pass-through'
        ? refusal('unsupported-structure', id, 'pass-through blending is deferred to PH-30-S02')
        : refusal('malformed', id, `blendMode ${String(blendMode)} is not a known blend mode`)
    );
  }
  const offset = parseOffset(fields.offset, id, 'offset', issues);
  const mask = parseMask(fields.mask, id, issues);
  let content: TopologyContentRef | null = null;
  if (kind === 'leaf') {
    content = parseContent(fields.content, id, issues);
  } else if (fields.isolation !== 'isolated') {
    issues.push(
      typeof fields.isolation === 'string'
        ? refusal('unsupported-structure', id, `group isolation '${fields.isolation}' is not supported`)
        : refusal('malformed', id, `group isolation must be 'isolated'`)
    );
  }
  if (issues.length > before || !offset || mask === undefined) return null;

  const common = {
    id,
    parentId: parentId as TopologyNodeId | null,
    order: order as number,
    visible: visible as boolean,
    opacity: opacity as number,
    fill: fill as number,
    blendMode: blendMode as TopologyBlendMode,
    offset,
    mask,
  };
  return kind === 'leaf'
    ? Object.freeze({ ...common, kind: 'leaf' as const, content: content as TopologyContentRef })
    : Object.freeze({ ...common, kind: 'group' as const, isolation: 'isolated' as const });
}

function validateUnsafe(input: unknown): TopologyResult<ValidatedTopology> {
  const top = readPlain(input);
  if (!top) return refuse([refusal('malformed', null, 'document is not a plain object')]);
  const extraTop = extraKeys(top, new Set(['version', 'nodes']));
  if (typeof top.version !== 'number') {
    return refuse([refusal('malformed', null, 'document version must be a number')]);
  }
  if (top.version !== TOPOLOGY_VERSION) {
    return refuse([refusal('unsupported-version', null, `version ${top.version} is not readable by this build`)]);
  }
  if (extraTop.length > 0) {
    return refuse([refusal('unsupported-structure', null, `document has unsupported keys: ${extraTop.join(', ')}`)]);
  }
  if (!Array.isArray(top.nodes)) return refuse([refusal('malformed', null, 'document nodes must be an array')]);
  // Read the array through its descriptors too: holes and accessors are malformed, not skipped.
  const rawNodes: unknown[] = [];
  for (let index = 0; index < top.nodes.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(top.nodes, index);
    if (!descriptor || !('value' in descriptor)) {
      return refuse([refusal('malformed', null, `nodes[${index}] is a hole or an accessor`)]);
    }
    rawNodes.push(descriptor.value);
  }

  // Phase 1: shape.
  const shapeIssues: Issues = [];
  const nodes: TopologyNode[] = [];
  rawNodes.forEach((raw, index) => {
    const node = parseNode(raw, index, shapeIssues);
    if (node) nodes.push(node);
  });
  if (shapeIssues.length > 0) return refuse(shapeIssues);

  // Phase 2: identity.
  const nodesById: Record<string, TopologyNode> = Object.create(null);
  const identityIssues: Issues = [];
  for (const node of nodes) {
    if (node.id in nodesById) identityIssues.push(refusal('duplicate-id', node.id, `node id '${node.id}' is repeated`));
    else nodesById[node.id] = node;
  }
  if (identityIssues.length > 0) return refuse(identityIssues);

  // Phase 3: references.
  const referenceIssues: Issues = [];
  const siblingOrders: Record<string, Record<string, TopologyNodeId>> = Object.create(null);
  const contentOwner: Record<string, TopologyNodeId> = Object.create(null);
  const maskOwner: Record<string, TopologyNodeId> = Object.create(null);
  const ROOT_KEY = '\u0000root';
  for (const node of nodes) {
    if (node.parentId !== null) {
      const parent = nodesById[node.parentId];
      if (!parent) {
        referenceIssues.push(refusal('dangling-parent', node.id, `parent '${node.parentId}' does not exist`));
      } else if (parent.kind !== 'group') {
        referenceIssues.push(refusal('leaf-parent', node.id, `parent '${node.parentId}' is a leaf`));
      }
    }
    const siblingKey = node.parentId === null ? ROOT_KEY : `p:${node.parentId}`;
    const orders = (siblingOrders[siblingKey] ??= Object.create(null) as Record<string, TopologyNodeId>);
    const rival = orders[String(node.order)];
    if (rival !== undefined) {
      referenceIssues.push(
        refusal('duplicate-order', node.id, `order ${node.order} is already used by sibling '${rival}'`)
      );
    } else {
      orders[String(node.order)] = node.id;
    }
    if (node.kind === 'leaf') {
      const owner = contentOwner[node.content.contentId];
      if (owner !== undefined) {
        referenceIssues.push(
          refusal('ambiguous-ownership', node.id, `content '${node.content.contentId}' is also owned by '${owner}'`)
        );
      } else {
        contentOwner[node.content.contentId] = node.id;
      }
    }
    if (node.mask) {
      const owner = maskOwner[node.mask.assetId];
      if (owner !== undefined) {
        referenceIssues.push(
          refusal('ambiguous-ownership', node.id, `mask '${node.mask.assetId}' is also owned by '${owner}'`)
        );
      } else {
        maskOwner[node.mask.assetId] = node.id;
      }
    }
  }
  // A cycle is reported once, on its member that comes first in input order.
  const reported = new Set<TopologyNodeId>();
  for (const node of nodes) {
    const path: TopologyNodeId[] = [];
    const onPath = new Set<TopologyNodeId>();
    let cursor: TopologyNode | undefined = node;
    while (cursor && cursor.parentId !== null && !onPath.has(cursor.id)) {
      onPath.add(cursor.id);
      path.push(cursor.id);
      cursor = nodesById[cursor.parentId];
    }
    if (cursor && onPath.has(cursor.id) && !reported.has(cursor.id)) {
      const cycle = path.slice(path.indexOf(cursor.id));
      cycle.forEach((id) => reported.add(id));
      referenceIssues.push(refusal('cycle', node.id, `parent chain loops: ${[...cycle, cursor.id].join(' -> ')}`));
    }
  }
  if (referenceIssues.length > 0) return refuse(referenceIssues);

  // Phase 4: depth. The graph is now a forest of groups with leaves, so every parent walk ends at the root.
  const depthIssues: Issues = [];
  for (const node of nodes) {
    let depth = 1;
    // Bounded walk: the cycle phase already guarantees termination, this keeps it so if that phase ever regresses.
    for (
      let cursor = node;
      cursor.parentId !== null && depth <= MAX_TOPOLOGY_DEPTH;
      cursor = nodesById[cursor.parentId]
    ) {
      depth += 1;
    }
    if (depth > MAX_TOPOLOGY_DEPTH) {
      depthIssues.push(refusal('depth-exceeded', node.id, `depth ${depth} exceeds ${MAX_TOPOLOGY_DEPTH}`));
    }
  }
  if (depthIssues.length > 0) return refuse(depthIssues);

  const byOrder = (left: TopologyNodeId, right: TopologyNodeId) => nodesById[left].order - nodesById[right].order;
  const childrenOf: Record<string, TopologyNodeId[]> = Object.create(null);
  const roots: TopologyNodeId[] = [];
  for (const node of nodes) if (node.kind === 'group') childrenOf[node.id] = [];
  for (const node of nodes) (node.parentId === null ? roots : childrenOf[node.parentId]).push(node.id);
  roots.sort(byOrder);
  for (const id of Object.keys(childrenOf)) Object.freeze(childrenOf[id].sort(byOrder));

  return accept(
    Object.freeze({
      document: Object.freeze({ version: TOPOLOGY_VERSION, nodes: Object.freeze(nodes) }),
      nodesById: Object.freeze(nodesById),
      roots: Object.freeze(roots),
      childrenOf: Object.freeze(childrenOf),
    })
  );
}

/**
 * Validates an untrusted topology document. On success the returned document is a deep frozen copy (later changes to
 * `input` cannot reach it); on failure nothing is returned but the refusals.
 */
export function validateTopology(input: unknown): TopologyResult<ValidatedTopology> {
  try {
    return validateUnsafe(input);
  } catch (error) {
    // Only a hostile value (a Proxy whose traps throw, say) gets here: refuse it rather than let it escape.
    return refuse([refusal('malformed', null, `document could not be read: ${String(error)}`)]);
  }
}
