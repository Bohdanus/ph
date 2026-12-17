/**
 * PEWORK-116 (PH-30-S02): what an edit does to clipping bindings (ADR 0007, "Reorder and delete consequences").
 *
 * Clipping is positional: a clipped node's base is derived from sibling order and `clipped` flags, never stored. So
 * reordering, deleting, reparenting or unclipping a node can silently move a clipped node onto a different base (or
 * release it). The topology itself cannot know whether that was intended; this pure function makes it visible, so the
 * history owner (PH-11) can require every binding change to be part of an explicit, titled edit. It reads two
 * validated documents and allocates only its answer.
 */
import type { TopologyNodeId } from './types.ts';
import type { ValidatedTopology } from './validate.ts';

/** One node, present before and after an edit, whose clipping base changed. `null` means "not clipped". */
export type ClipBindingChange = Readonly<{
  nodeId: TopologyNodeId;
  before: TopologyNodeId | null;
  after: TopologyNodeId | null;
}>;

/**
 * Every node present in both documents whose base differs, in the input order of `after`. Added and deleted nodes are
 * not reported (the edit names them itself); a base's deletion shows up as its surviving run's rebinding or release.
 */
export function clipBindingChanges(before: ValidatedTopology, after: ValidatedTopology): readonly ClipBindingChange[] {
  const changes: ClipBindingChange[] = [];
  for (const node of after.document.nodes) {
    if (!(node.id in before.nodesById)) continue;
    const was = before.clipBaseOf[node.id] ?? null;
    const now = after.clipBaseOf[node.id] ?? null;
    if (was !== now) changes.push(Object.freeze({ nodeId: node.id, before: was, after: now }));
  }
  return Object.freeze(changes);
}
