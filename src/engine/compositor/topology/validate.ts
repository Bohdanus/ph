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
 * earlier invariants hold: size (`too-many-nodes`), shape (`malformed`, `unsupported-version`,
 * `unsupported-structure`), then identity (`duplicate-id`), then references (`dangling-parent`, `leaf-parent`,
 * `duplicate-order`, `ambiguous-ownership`, `cycle`), then `depth-exceeded`. Within a phase every refusal is reported,
 * ordered by the input index of the node it names (a cycle names its member that comes first in input order).
 *
 * Cost is linear in the number of nodes: the parent walk settles each node once (see `walkParents`).
 *
 * PEWORK-116 (PH-30-S02, ADR 0007) adds the version 1.1 contract (`minor: 1`): a required `clipped` flag on every
 * node and `isolation: 'pass-through'` on groups. Node-local refusals (`pass-through-on-leaf`, `clipped-pass-through`)
 * belong to the shape phase; refusals that need sibling order (`clip-without-base`, `pass-through-clip-base`) run in a
 * last phase, after depth, over the already-sorted child lists. A 1.0 document is validated exactly as in S01.
 */
import { describeTopologyError } from './diagnostics.ts';
import {
  MAX_TOPOLOGY_COORDINATE,
  MAX_TOPOLOGY_DEPTH,
  MAX_TOPOLOGY_NODES,
  TOPOLOGY_BLEND_MODES,
  TOPOLOGY_MINOR_CLIPPING,
  TOPOLOGY_VERSION,
  type MaskFrame,
  type TopologyBlendMode,
  type TopologyContentRef,
  type TopologyDocument,
  type TopologyIsolation,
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
  /**
   * PEWORK-116: the base of every clipped node (the nearest non-clipped sibling below it). Empty for a 1.0 document.
   * Derived from `clipped` flags and sibling order; never stored in the document.
   */
  clipBaseOf: Readonly<Record<TopologyNodeId, TopologyNodeId>>;
  /** PEWORK-116: the clip run over every base that has one, back to front. A node with no run is absent. */
  clipRunOf: Readonly<Record<TopologyNodeId, readonly TopologyNodeId[]>>;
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
/** Keys a version 1.1 node may carry in addition to `NODE_KEYS`. */
const MINOR_CLIPPING_KEYS = new Set(['clipped']);
const GROUP_ONLY_KEYS = new Set(['isolation']);
const MASK_KEYS = new Set(['assetId', 'revision', 'frame', 'origin', 'outside']);
const CONTENT_KEYS = new Set(['contentId', 'revision', 'width', 'height']);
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
const isSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_TOPOLOGY_COORDINATE;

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
  if (Math.abs(x) > MAX_TOPOLOGY_COORDINATE || Math.abs(y) > MAX_TOPOLOGY_COORDINATE) {
    issues.push(refusal('unsupported-structure', nodeId, `${label} exceeds ±${MAX_TOPOLOGY_COORDINATE}`));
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
  const { contentId, revision, width, height } = fields;
  if (!isNonEmptyString(contentId) || !isRevision(revision)) {
    issues.push(
      refusal('malformed', nodeId, 'content needs a non-empty contentId and a non-negative integer revision')
    );
    return null;
  }
  if (!isSize(width) || !isSize(height)) {
    issues.push(
      refusal('malformed', nodeId, `content width and height must be integers in [1, ${MAX_TOPOLOGY_COORDINATE}]`)
    );
    return null;
  }
  return Object.freeze({ contentId, revision, width, height });
}

function parseNode(value: unknown, index: number, issues: Issues, clipping: boolean): TopologyNode | null {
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
    [...NODE_KEYS, ...(clipping ? MINOR_CLIPPING_KEYS : [])].filter(
      (key) => !(kind === 'leaf' ? GROUP_ONLY_KEYS : LEAF_ONLY_KEYS).has(key)
    )
  );
  const { parentId, order, visible, opacity, fill, blendMode, clipped, isolation } = fields;
  // Version 1.1: pass-through is a group-only structure. A leaf that asks for it (either spelling) gets its own code.
  const leafPassThrough = clipping && kind === 'leaf' && (blendMode === 'pass-through' || isolation === 'pass-through');
  if (leafPassThrough) issues.push(refusal('pass-through-on-leaf', id, 'only a group can be pass-through'));
  const extra = extraKeys(fields, allowed).filter(
    (key) => !(leafPassThrough && key === 'isolation' && isolation === 'pass-through')
  );
  if (extra.length > 0) {
    issues.push(refusal('unsupported-structure', id, `${kind} has unsupported keys: ${extra.join(', ')}`));
  }
  if (clipping && typeof clipped !== 'boolean') {
    issues.push(refusal('malformed', id, 'clipped must be a boolean in a version 1.1 document'));
  }
  if (parentId !== null && !isNonEmptyString(parentId)) {
    issues.push(refusal('malformed', id, 'parentId must be null or a non-empty string'));
  }
  if (!Number.isSafeInteger(order)) issues.push(refusal('malformed', id, 'order must be a safe integer'));
  if (typeof visible !== 'boolean') issues.push(refusal('malformed', id, 'visible must be a boolean'));
  if (!isUnit(opacity)) issues.push(refusal('malformed', id, 'opacity must be a finite number in [0, 1]'));
  if (!isUnit(fill)) issues.push(refusal('malformed', id, 'fill must be a finite number in [0, 1]'));
  if (typeof blendMode !== 'string') {
    issues.push(refusal('malformed', id, 'blendMode must be a string'));
  } else if (leafPassThrough && blendMode === 'pass-through') {
    // Already refused as pass-through-on-leaf.
  } else if (clipping && blendMode === 'pass-through') {
    issues.push(
      refusal('unsupported-structure', id, `pass-through is recorded as isolation 'pass-through', not as a blend mode`)
    );
  } else if (!BLEND_MODES.has(blendMode)) {
    // A string the legacy layer model never records (pass-through, plus-lighter, ...) is a structure this version
    // cannot carry: refused, never drawn as Normal.
    issues.push(refusal('unsupported-structure', id, `blend mode '${blendMode}' is not supported in version 1`));
  }
  if (kind === 'group' && isUnit(fill) && fill !== 1) {
    issues.push(refusal('unsupported-structure', id, 'a group Fill other than 1 is not supported in version 1'));
  }
  const offset = parseOffset(fields.offset, id, 'offset', issues);
  const mask = parseMask(fields.mask, id, issues);
  let content: TopologyContentRef | null = null;
  if (kind === 'leaf') {
    content = parseContent(fields.content, id, issues);
  } else if (clipping && isolation === 'pass-through') {
    if (blendMode !== 'source-over' && blendMode !== 'pass-through') {
      issues.push(
        refusal('unsupported-structure', id, `a pass-through group has no blend mode of its own; record 'source-over'`)
      );
    }
    if (clipped === true) {
      issues.push(refusal('clipped-pass-through', id, 'a pass-through group cannot be clipped'));
    }
  } else if (isolation !== 'isolated') {
    issues.push(
      typeof isolation === 'string'
        ? refusal('unsupported-structure', id, `group isolation '${isolation}' is not supported`)
        : refusal('malformed', id, `group isolation must be 'isolated'`)
    );
  }
  if (issues.length > before || !offset || mask === undefined) return null;

  const common = {
    ...(clipping ? { clipped: clipped as boolean } : {}),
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
    : Object.freeze({ ...common, kind: 'group' as const, isolation: isolation as TopologyIsolation });
}

type CycleFound = { members: TopologyNodeId[]; reportedOn: TopologyNodeId };

/**
 * Walks every parent chain once. Each node is settled exactly once, with its depth (top-level nodes are 1), so the
 * whole walk is linear in the number of nodes even for a 100k-node chain. A chain that ends at a missing parent
 * settles as depth NaN; one that reaches a node already on the current path has found a cycle, and every node on that
 * path settles as depth Infinity, so later walks that reach them stop at once and the cycle is reported only once.
 *
 * @internal Exported for deterministic traversal-cost tests.
 */
export function walkParents(
  nodes: readonly TopologyNode[],
  nodesById: Readonly<Record<TopologyNodeId, TopologyNode>>,
  indexOf: Readonly<Record<TopologyNodeId, number>>
): { depthOf: Record<TopologyNodeId, number>; cycles: CycleFound[] } {
  const depthOf: Record<TopologyNodeId, number> = Object.create(null);
  const onPath: Record<TopologyNodeId, number> = Object.create(null);
  const cycles: CycleFound[] = [];
  for (const start of nodes) {
    if (start.id in depthOf) continue;
    const path: TopologyNodeId[] = [];
    let cursor: TopologyNode | undefined = start;
    let base: number;
    for (;;) {
      if (!cursor) {
        base = Number.NaN;
        break;
      }
      if (cursor.id in depthOf) {
        base = depthOf[cursor.id];
        break;
      }
      if (cursor.id in onPath) {
        const members = path.slice(onPath[cursor.id]);
        const reportedOn = members.reduce((best, id) => (indexOf[id] < indexOf[best] ? id : best));
        cycles.push({ members, reportedOn });
        base = Number.POSITIVE_INFINITY;
        break;
      }
      onPath[cursor.id] = path.length;
      path.push(cursor.id);
      if (cursor.parentId === null) {
        base = 0;
        break;
      }
      cursor = nodesById[cursor.parentId];
    }
    // Settle the path from the top down: each node is one deeper than the node above it.
    for (let index = path.length - 1, depth = base + 1; index >= 0; index -= 1, depth += 1) {
      depthOf[path[index]] = depth;
      delete onPath[path[index]];
    }
  }
  return { depthOf, cycles };
}

/** Documents this module produced, with their index: a validated document is never re-read. */
const validatedDocuments = new WeakMap<object, ValidatedTopology>();

/** The validated index of a document `validateTopology` produced, or undefined for any other value. */
export function validatedTopologyOf(document: unknown): ValidatedTopology | undefined {
  return typeof document === 'object' && document !== null ? validatedDocuments.get(document) : undefined;
}

function validateUnsafe(input: unknown): TopologyResult<ValidatedTopology> {
  const known = validatedTopologyOf(input);
  if (known) return accept(known);
  const top = readPlain(input);
  if (!top) return refuse([refusal('malformed', null, 'document is not a plain object')]);
  const extraTop = extraKeys(top, new Set(['version', 'nodes', 'minor']));
  if (typeof top.version !== 'number') {
    return refuse([refusal('malformed', null, 'document version must be a number')]);
  }
  if (top.version !== TOPOLOGY_VERSION) {
    return refuse([refusal('unsupported-version', null, `version ${top.version} is not readable by this build`)]);
  }
  if (extraTop.length > 0) {
    return refuse([refusal('unsupported-structure', null, `document has unsupported keys: ${extraTop.join(', ')}`)]);
  }
  // Version 1.1 (ADR 0007): `minor: 1` admits clipping and pass-through. An absent `minor` is 1.0, exactly S01.
  const hasMinor = 'minor' in top;
  if (hasMinor && typeof top.minor !== 'number') {
    return refuse([refusal('malformed', null, 'document minor version must be a number')]);
  }
  if (hasMinor && top.minor !== TOPOLOGY_MINOR_CLIPPING) {
    return refuse([
      refusal('unsupported-version', null, `version 1.${String(top.minor)} is not readable by this build`),
    ]);
  }
  const clipping = hasMinor;
  if (!Array.isArray(top.nodes)) return refuse([refusal('malformed', null, 'document nodes must be an array')]);
  const count = top.nodes.length;
  if (count > MAX_TOPOLOGY_NODES) {
    return refuse([refusal('too-many-nodes', null, `${count} nodes exceed ${MAX_TOPOLOGY_NODES}`)]);
  }
  if (Object.getPrototypeOf(top.nodes) !== Array.prototype) {
    return refuse([refusal('malformed', null, 'document nodes must be a plain array')]);
  }
  const extraArrayKeys = Reflect.ownKeys(top.nodes).filter(
    (key) => key !== 'length' && !(typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && Number(key) < count)
  );
  if (extraArrayKeys.length > 0) {
    const names = extraArrayKeys.map((key) => String(key)).join(', ');
    return refuse([refusal('unsupported-structure', null, `document nodes array has extra properties: ${names}`)]);
  }
  // Read the array through its descriptors too: holes and accessors are malformed, not skipped.
  const rawNodes: unknown[] = [];
  for (let index = 0; index < count; index += 1) {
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
    const node = parseNode(raw, index, shapeIssues, clipping);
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

  // Phase 3: references. Refusals are collected with the input index of the node they name, then ordered by it.
  const indexOf: Record<string, number> = Object.create(null);
  nodes.forEach((node, index) => (indexOf[node.id] = index));
  const referenceIssues: { index: number; issue: TopologyRefusal }[] = [];
  const report = (issue: TopologyRefusal) => referenceIssues.push({ index: indexOf[issue.nodeId as string], issue });
  const siblingOrders: Record<string, Record<string, TopologyNodeId>> = Object.create(null);
  const contentOwner: Record<string, TopologyNodeId> = Object.create(null);
  const maskOwner: Record<string, TopologyNodeId> = Object.create(null);
  const ROOT_KEY = '\u0000root';
  for (const node of nodes) {
    if (node.parentId !== null) {
      const parent = nodesById[node.parentId];
      if (!parent) {
        report(refusal('dangling-parent', node.id, `parent '${node.parentId}' does not exist`));
      } else if (parent.kind !== 'group') {
        report(refusal('leaf-parent', node.id, `parent '${node.parentId}' is a leaf`));
      }
    }
    const siblingKey = node.parentId === null ? ROOT_KEY : `p:${node.parentId}`;
    const orders = (siblingOrders[siblingKey] ??= Object.create(null) as Record<string, TopologyNodeId>);
    const rival = orders[String(node.order)];
    if (rival !== undefined) {
      report(refusal('duplicate-order', node.id, `order ${node.order} is already used by sibling '${rival}'`));
    } else {
      orders[String(node.order)] = node.id;
    }
    if (node.kind === 'leaf') {
      const owner = contentOwner[node.content.contentId];
      if (owner !== undefined) {
        report(
          refusal('ambiguous-ownership', node.id, `content '${node.content.contentId}' is also owned by '${owner}'`)
        );
      } else {
        contentOwner[node.content.contentId] = node.id;
      }
    }
    if (node.mask) {
      const owner = maskOwner[node.mask.assetId];
      if (owner !== undefined) {
        report(refusal('ambiguous-ownership', node.id, `mask '${node.mask.assetId}' is also owned by '${owner}'`));
      } else {
        maskOwner[node.mask.assetId] = node.id;
      }
    }
  }
  const { depthOf, cycles } = walkParents(nodes, nodesById, indexOf);
  for (const cycle of cycles) {
    report(
      refusal('cycle', cycle.reportedOn, `parent chain loops: ${[...cycle.members, cycle.members[0]].join(' -> ')}`)
    );
  }
  if (referenceIssues.length > 0) {
    // Array.prototype.sort is stable: refusals about one node keep the order they were found in.
    return refuse(referenceIssues.sort((left, right) => left.index - right.index).map((entry) => entry.issue));
  }

  // Phase 4: depth. The graph is now a forest of groups with leaves, so every depth is finite.
  const depthIssues: Issues = [];
  for (const node of nodes) {
    const depth = depthOf[node.id];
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

  // Phase 5 (version 1.1): clipping. Runs are maximal stretches of consecutive clipped siblings; the base of a run is
  // the sibling directly below it, which is unclipped by maximality. Linear: each child list is scanned once.
  const clipBaseOf: Record<string, TopologyNodeId> = Object.create(null);
  const clipRunOf: Record<string, TopologyNodeId[]> = Object.create(null);
  const clipIssues: { index: number; issue: TopologyRefusal }[] = [];
  if (clipping) {
    const scan = (siblings: readonly TopologyNodeId[]) => {
      let base: TopologyNodeId | null = null;
      for (const id of siblings) {
        const node = nodesById[id];
        if (!node.clipped) {
          base = id;
          continue;
        }
        if (base === null) {
          clipIssues.push({
            index: indexOf[id],
            issue: refusal('clip-without-base', id, 'a clipped node has no unclipped sibling below it'),
          });
          continue;
        }
        const baseNode = nodesById[base];
        if (!(base in clipRunOf)) {
          clipRunOf[base] = [];
          if (baseNode.kind === 'group' && baseNode.isolation === 'pass-through') {
            clipIssues.push({
              index: indexOf[base],
              issue: refusal('pass-through-clip-base', base, 'a pass-through group cannot be a clipping base'),
            });
          }
        }
        clipRunOf[base].push(id);
        clipBaseOf[id] = base;
      }
    };
    scan(roots);
    for (const id of Object.keys(childrenOf)) scan(childrenOf[id]);
  }
  if (clipIssues.length > 0) {
    return refuse(clipIssues.sort((left, right) => left.index - right.index).map((entry) => entry.issue));
  }
  for (const id of Object.keys(clipRunOf)) Object.freeze(clipRunOf[id]);

  const validated: ValidatedTopology = Object.freeze({
    document: Object.freeze(
      clipping
        ? { version: TOPOLOGY_VERSION, minor: TOPOLOGY_MINOR_CLIPPING, nodes: Object.freeze(nodes) }
        : { version: TOPOLOGY_VERSION, nodes: Object.freeze(nodes) }
    ),
    nodesById: Object.freeze(nodesById),
    roots: Object.freeze(roots),
    childrenOf: Object.freeze(childrenOf),
    clipBaseOf: Object.freeze(clipBaseOf),
    clipRunOf: Object.freeze(clipRunOf),
  });
  validatedDocuments.set(validated.document, validated);
  return accept(validated);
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
    return refuse([refusal('malformed', null, `document could not be read: ${describeTopologyError(error)}`)]);
  }
}
