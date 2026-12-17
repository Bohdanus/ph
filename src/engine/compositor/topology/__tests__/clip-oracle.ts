/**
 * PEWORK-116 (PH-30-S02): an independent per-pixel reference for clipping and pass-through (ADR 0007).
 *
 * It restates the written formulas pixel by pixel, straight from a raw (assumed valid) document: it builds its own
 * child lists, finds clip runs from the `clipped` flags itself, and recurses per pixel with no surfaces, no scratch
 * stack and no shared code with `evaluate.ts`. Values are rounded to `Float32` exactly where the ADR says a surface
 * stores them (after every blend step into a surface), so equality with the evaluator is asserted with tolerance 0.
 */
import type { ContentRaster, MaskRaster } from '../evaluate.ts';

type Px = readonly [number, number, number, number];
type Frame = Readonly<{ x: number; y: number; width: number; height: number }>;
type RawMask = Readonly<{
  assetId: string;
  frame: 'node' | 'parent';
  origin: { x: number; y: number };
  outside: number;
}>;
type RawNode = Readonly<{
  id: string;
  kind: 'leaf' | 'group';
  parentId: string | null;
  order: number;
  visible: boolean;
  opacity: number;
  fill: number;
  clipped?: boolean;
  isolation?: 'isolated' | 'pass-through';
  offset: { x: number; y: number };
  mask: RawMask | null;
  content?: { contentId: string };
}>;

const CLEAR: Px = [0, 0, 0, 0];
const f32 = (values: readonly number[]): Px => values.map((value) => Math.fround(value)) as unknown as Px;

export function clipOracle(
  document: Readonly<{ nodes: readonly unknown[] }>,
  contents: Readonly<Record<string, ContentRaster>>,
  masks: Readonly<Record<string, MaskRaster>>,
  frame: Frame
): Float32Array {
  const nodes = document.nodes as readonly RawNode[];
  const kids = new Map<string | null, RawNode[]>();
  for (const node of nodes) {
    const list = kids.get(node.parentId) ?? [];
    list.push(node);
    kids.set(node.parentId, list);
  }
  for (const list of kids.values()) list.sort((a, b) => a.order - b.order);
  const childrenOf = (id: string | null) => kids.get(id) ?? [];

  // ADR 0007: a node draws something when it is visible and is a leaf, or is a group with a drawing unclipped child.
  const draws = (node: RawNode): boolean =>
    node.visible && (node.kind === 'leaf' || childrenOf(node.id).some((child) => !child.clipped && draws(child)));

  const coverage = (
    node: RawNode,
    local: { x: number; y: number },
    space: { x: number; y: number },
    x: number,
    y: number
  ) => {
    const mask = node.mask as RawMask;
    const raster = masks[mask.assetId];
    const base = mask.frame === 'node' ? local : space;
    const mx = x - (base.x + mask.origin.x);
    const my = y - (base.y + mask.origin.y);
    if (mx < 0 || my < 0 || mx >= raster.width || my >= raster.height) return mask.outside;
    return raster.coverage[my * raster.width + mx];
  };

  const sample = (node: RawNode, local: { x: number; y: number }, x: number, y: number): Px | null => {
    const raster = contents[(node.content as { contentId: string }).contentId];
    const rx = x - local.x;
    const ry = y - local.y;
    if (rx < 0 || ry < 0 || rx >= raster.width || ry >= raster.height) return null;
    const i = (ry * raster.width + rx) * 4;
    return [raster.pixels[i], raster.pixels[i + 1], raster.pixels[i + 2], raster.pixels[i + 3]];
  };

  // dst = src * k + dst * (1 - src.alpha * k)
  const over = (src: Px, k: number, dst: Px): Px => {
    const inverse = 1 - src[3] * k;
    return f32([0, 1, 2, 3].map((c) => src[c] * k + dst[c] * inverse));
  };

  const factor = (
    node: RawNode,
    local: { x: number; y: number },
    space: { x: number; y: number },
    x: number,
    y: number
  ) => (node.mask ? coverage(node, local, space, x, y) * (node.opacity * node.fill) : node.opacity * node.fill);

  const plain = (node: RawNode, dst: Px, space: { x: number; y: number }, x: number, y: number): Px => {
    const local = { x: space.x + node.offset.x, y: space.y + node.offset.y };
    if (node.kind === 'leaf') {
      const src = sample(node, local, x, y);
      return src ? over(src, factor(node, local, space, x, y), dst) : dst;
    }
    if (node.isolation === 'pass-through') {
      const after = compose(childrenOf(node.id), dst, local, x, y);
      // No shortcut at k = 1: the formula itself is exact there, which is what lets the evaluator skip the snapshot.
      const k = factor(node, local, space, x, y);
      return f32([0, 1, 2, 3].map((c) => dst[c] * (1 - k) + after[c] * k));
    }
    return over(compose(childrenOf(node.id), CLEAR, local, x, y), factor(node, local, space, x, y), dst);
  };

  const unit = (
    base: RawNode,
    members: RawNode[],
    dst: Px,
    space: { x: number; y: number },
    x: number,
    y: number
  ): Px => {
    const local = { x: space.x + base.offset.x, y: space.y + base.offset.y };
    const r = base.kind === 'leaf' ? sample(base, local, x, y) : compose(childrenOf(base.id), CLEAR, local, x, y);
    if (!r) return dst;
    let t: Px = CLEAR;
    for (const member of members) t = plain(member, t, space, x, y);
    const m = base.mask ? coverage(base, local, space, x, y) : null;
    const a = m === null ? r[3] : r[3] * m;
    const kb = m === null ? base.fill : m * base.fill;
    const keep = 1 - t[3];
    const u = [0, 1, 2, 3].map((c) => t[c] * a + r[c] * kb * keep);
    const o = base.opacity;
    const inverse = 1 - u[3] * o;
    return f32([0, 1, 2, 3].map((c) => u[c] * o + dst[c] * inverse));
  };

  const compose = (list: readonly RawNode[], start: Px, space: { x: number; y: number }, x: number, y: number): Px => {
    let dst = start;
    for (let i = 0; i < list.length; i += 1) {
      const base = list[i];
      if (base.clipped) continue;
      const run: RawNode[] = [];
      for (let j = i + 1; j < list.length && list[j].clipped; j += 1) run.push(list[j]);
      if (!draws(base)) continue;
      const members = run.filter(draws);
      dst = members.length === 0 ? plain(base, dst, space, x, y) : unit(base, members, dst, space, x, y);
    }
    return dst;
  };

  const out = new Float32Array(frame.width * frame.height * 4);
  for (let row = 0; row < frame.height; row += 1) {
    for (let column = 0; column < frame.width; column += 1) {
      const value = compose(childrenOf(null), CLEAR, { x: 0, y: 0 }, frame.x + column, frame.y + row);
      out.set(value, (row * frame.width + column) * 4);
    }
  }
  return out;
}
