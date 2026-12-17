/**
 * PEWORK-116 (PH-30-S02): the frozen behaviour corpus for clipping and pass-through (ADR 0007).
 *
 * Each named fixture is a tiny version 1.1 document whose expected pixels were computed BY HAND from the ADR's
 * formulas (the arithmetic is in the comments). All inputs are dyadic fractions, so every intermediate value is exact
 * in Float32 and the expectations are exact numbers. The evaluator and the independent oracle (`clip-oracle.ts`) must
 * both reproduce them exactly. Changing an expectation here is changing the contract: it needs an ADR amendment.
 *
 * Notation: colours are premultiplied RGBA. t = clipped stack, r = base result, a = clip shape, kb = base paint
 * factor, u = unit result, o = base opacity (see ADR 0007, "Clip units").
 */
import type { ContentRaster, MaskRaster } from '../evaluate.ts';
import { group, leaf, maskOf, solid, type RawNode } from './fixtures.ts';

export const RED = [1, 0, 0, 1] as const;
export const GREEN = [0, 1, 0, 1] as const;
export const BLUE = [0, 0, 1, 1] as const;

/** A version 1.1 node: `clipped` defaults to false so fixtures only state it where it matters. */
export const leaf11 = (id: string, overrides: RawNode = {}): RawNode => leaf(id, { clipped: false, ...overrides });
export const group11 = (id: string, overrides: RawNode = {}): RawNode => group(id, { clipped: false, ...overrides });
export const doc11 = (nodes: readonly RawNode[]) => ({ version: 1, minor: 1, nodes });

export type CorpusFixture = Readonly<{
  name: string;
  /** What the fixture freezes, in one line. */
  rule: string;
  nodes: readonly RawNode[];
  contents: Readonly<Record<string, ContentRaster>>;
  masks?: Readonly<Record<string, MaskRaster>>;
  width: number;
  /** Expected premultiplied pixels of the 1-row frame, left to right. */
  expected: readonly (readonly number[])[];
  /** Scratch surfaces the reference evaluator must use. */
  surfaces: number;
}>;

/** A 1-row raster from per-pixel premultiplied values. */
export function row(values: readonly (readonly number[])[], revision = 1): ContentRaster {
  return Object.freeze({ revision, width: values.length, height: 1, pixels: Float32Array.from(values.flat()) });
}

const sized = (id: string, width: number, overrides: RawNode = {}) =>
  leaf11(id, { content: { contentId: id, revision: 1, width, height: 1 }, ...overrides });

export const CORPUS: readonly CorpusFixture[] = [
  {
    name: 'CLIP_PARTIAL_BASE',
    rule: 'the clip shape is the base alpha: an opaque clipped layer takes the base alpha exactly, not more',
    // px0: r = grey at alpha 1/2 = (1/4, 1/4, 1/4, 1/2); t = red (1,0,0,1); a = 1/2; kb = 1; keep = 0
    //      u = t*a = (1/2, 0, 0, 1/2). o = 1, empty backdrop -> (1/2, 0, 0, 1/2)
    // px1: base alpha 0 -> a = 0, r = 0 -> u = 0 -> nothing
    nodes: [sized('base', 2), sized('red', 2, { order: 1, clipped: true })],
    contents: {
      base: row([
        [0.25, 0.25, 0.25, 0.5],
        [0, 0, 0, 0],
      ]),
      red: row([
        [1, 0, 0, 1],
        [1, 0, 0, 1],
      ]),
    },
    width: 2,
    expected: [
      [0.5, 0, 0, 0.5],
      [0, 0, 0, 0],
    ],
    surfaces: 1,
  },
  {
    name: 'CLIP_HIDDEN_BASE',
    rule: 'a hidden base hides its whole run',
    // backdrop blue; base hidden -> the red run is not drawn -> blue
    nodes: [leaf11('back'), leaf11('base', { order: 1, visible: false }), leaf11('red', { order: 2, clipped: true })],
    contents: { back: solid(1, 1, BLUE), base: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0, 0, 1, 1]],
    surfaces: 0,
  },
  {
    name: 'CLIP_BASE_FILL_ZERO',
    rule: 'base Fill paints only the base; the clip shape ignores it (Photoshop Fill 0 base)',
    // r = blue (0,0,1,1), f = 0, red member at opacity 1/2 -> t = (1/2,0,0,1/2); a = 1; kb = 0
    // u = t*1 + r*0*(1/2) = (1/2, 0, 0, 1/2) -> o = 1 -> (1/2, 0, 0, 1/2)
    nodes: [leaf11('base', { fill: 0 }), leaf11('red', { order: 1, clipped: true, opacity: 0.5 })],
    contents: { base: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.5, 0, 0, 0.5]],
    surfaces: 1,
  },
  {
    name: 'CLIP_BASE_FILL_HALF',
    rule: 'a partial base Fill shows the base under a translucent clipped stack',
    // r = blue, f = 1/2, t = (1/2,0,0,1/2); a = 1; kb = 1/2; keep = 1/2
    // u = (1/2,0,0,1/2) + (0,0,1,1)*(1/2)*(1/2) = (1/2, 0, 1/4, 3/4)
    nodes: [leaf11('base', { fill: 0.5 }), leaf11('red', { order: 1, clipped: true, opacity: 0.5 })],
    contents: { base: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.5, 0, 0.25, 0.75]],
    surfaces: 1,
  },
  {
    name: 'CLIP_BASE_OPACITY_HALF',
    rule: 'base opacity fades the whole unit, clipped layers included',
    // r = blue, o = 1/2, t = red; a = 1; kb = 1; keep = 0 -> u = red -> u*o = (1/2, 0, 0, 1/2)
    nodes: [leaf11('base', { opacity: 0.5 }), leaf11('red', { order: 1, clipped: true })],
    contents: { base: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.5, 0, 0, 0.5]],
    surfaces: 1,
  },
  {
    name: 'CLIP_BASE_MASK',
    rule: 'the base mask shapes the clip and the base paint, once each',
    // mask [1, 1/2, 0], r = blue, member red at opacity 1/2 -> t = (1/2,0,0,1/2), keep = 1/2
    // px0: m = 1: a = 1, kb = 1: u = (1/2,0,0,1/2) + (0,0,1/2,1/2) = (1/2, 0, 1/2, 1)
    // px1: m = 1/2: a = 1/2, kb = 1/2: u = (1/4,0,0,1/4) + (0,0,1/4,1/4) = (1/4, 0, 1/4, 1/2)
    // px2: m = 0: u = 0
    nodes: [
      sized('base', 3, { mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 } }),
      sized('red', 3, { order: 1, clipped: true, opacity: 0.5 }),
    ],
    contents: { base: solid(3, 1, BLUE), red: solid(3, 1, RED) },
    masks: { m: maskOf([[1, 0.5, 0]]) },
    width: 3,
    expected: [
      [0.5, 0, 0.5, 1],
      [0.25, 0, 0.25, 0.5],
      [0, 0, 0, 0],
    ],
    surfaces: 1,
  },
  {
    name: 'CLIP_GROUP_BASE',
    rule: 'an isolated group can be a base: its composed alpha is the clip shape',
    // group holds blue at px0 only; red member covers px0..1 -> px0 red, px1 nothing
    nodes: [group11('g'), leaf11('blue', { parentId: 'g' }), sized('red', 2, { order: 1, clipped: true })],
    contents: { blue: solid(1, 1, BLUE), red: solid(2, 1, RED) },
    width: 2,
    expected: [
      [1, 0, 0, 1],
      [0, 0, 0, 0],
    ],
    surfaces: 2,
  },
  {
    name: 'CLIP_RUN_GROUP_AND_LEAF',
    rule: 'a run mixes groups and leaves, composed back to front as the ordinary stack t',
    // base grey alpha 1/2 = (1/4,1/4,1/4,1/2). run: isolated group (opacity 1/2) with red, then green leaf at px1
    // px0: t = red*1/2 = (1/2,0,0,1/2); a = 1/2; keep = 1/2
    //      u = (1/4,0,0,1/4) + (1/4,1/4,1/4,1/2)*1*(1/2) = (3/8, 1/8, 1/8, 1/2)
    // px1: t = green over red*1/2 = (0,1,0,1); keep = 0 -> u = (0, 1/2, 0, 1/2)
    nodes: [
      leaf11('base', { content: { contentId: 'base', revision: 1, width: 2, height: 1 } }),
      group11('g', { order: 1, clipped: true, opacity: 0.5 }),
      sized('red', 2, { parentId: 'g' }),
      leaf11('green', { order: 2, clipped: true, offset: { x: 1, y: 0 } }),
    ],
    contents: {
      base: row([
        [0.25, 0.25, 0.25, 0.5],
        [0.25, 0.25, 0.25, 0.5],
      ]),
      red: solid(2, 1, RED),
      green: solid(1, 1, GREEN),
    },
    width: 2,
    expected: [
      [0.375, 0.125, 0.125, 0.5],
      [0, 0.5, 0, 0.5],
    ],
    surfaces: 2,
  },
  {
    name: 'CLIP_NESTED_IN_GROUP',
    rule: 'a clip unit inside an isolated group is resolved inside that group',
    // group opacity 1/2 holds base blue + clipped red -> group result red -> (1/2, 0, 0, 1/2)
    nodes: [
      group11('g', { opacity: 0.5 }),
      leaf11('base', { parentId: 'g' }),
      leaf11('red', { parentId: 'g', order: 1, clipped: true }),
    ],
    contents: { base: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.5, 0, 0, 0.5]],
    surfaces: 2,
  },
  {
    name: 'CLIP_MEMBERS_ALL_HIDDEN',
    rule: 'a run with nothing drawn leaves the base drawn by the S01 rules, with no scratch',
    // base blue at opacity 1/2 fill 1/2 -> k = 1/4 -> (0, 0, 1/4, 1/4)
    nodes: [leaf11('base', { opacity: 0.5, fill: 0.5 }), leaf11('red', { order: 1, clipped: true, visible: false })],
    contents: { base: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0, 0, 0.25, 0.25]],
    surfaces: 0,
  },
  {
    name: 'CLIP_EMPTY_GROUP_BASE',
    rule: 'a base group that draws nothing has an empty clip shape: the run draws nothing',
    nodes: [group11('g'), leaf11('red', { order: 1, clipped: true })],
    contents: { red: solid(1, 1, RED) },
    width: 1,
    expected: [[0, 0, 0, 0]],
    surfaces: 0,
  },
  {
    name: 'CLIP_LEAF_BASE_ALL_FACTORS',
    rule: 'mask, Fill, opacity and base alpha all at 1/2 on a leaf base, over an opaque backdrop',
    // r = blue at alpha 1/2 = (0, 0, 1/2, 1/2); m = 1/2; f = 1/2; o = 1/2; member red at opacity 1/2: t = (1/2,0,0,1/2)
    // a = 1/2 * 1/2 = 1/4; kb = 1/2 * 1/2 = 1/4; keep = 1/2
    // u = (1/8, 0, 0, 1/8) + (0, 0, 1/2, 1/2) * 1/4 * 1/2 = (1/8, 0, 1/16, 3/16)
    // u*o = (1/16, 0, 1/32, 3/32); over green: (1/16, 1 - 3/32, 1/32, 1) = (0.0625, 0.90625, 0.03125, 1)
    nodes: [
      leaf11('back'),
      leaf11('base', {
        order: 1,
        fill: 0.5,
        opacity: 0.5,
        mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 },
      }),
      leaf11('red', { order: 2, clipped: true, opacity: 0.5 }),
    ],
    contents: { back: solid(1, 1, GREEN), base: row([[0, 0, 0.5, 0.5]]), red: solid(1, 1, RED) },
    masks: { m: maskOf([[0.5]]) },
    width: 1,
    expected: [[0.0625, 0.90625, 0.03125, 1]],
    surfaces: 1,
  },
  {
    name: 'CLIP_GROUP_BASE_NESTED_UNIT',
    rule: 'a masked, faded group base whose clipped member is a group holding its own clip unit',
    // gb (mask 1/2, opacity 1/2) holds blue at alpha 1/2: r = (0, 0, 1/2, 1/2)
    // member cg (clipped, opacity 1/2) holds inner base green + clipped red: cg result = red; t = (1/2, 0, 0, 1/2)
    // a = 1/2 * 1/2 = 1/4; kb = 1/2 * 1 = 1/2; keep = 1/2
    // u = (1/8, 0, 0, 1/8) + (0, 0, 1/2, 1/2) * 1/2 * 1/2 = (1/8, 0, 1/8, 1/4)
    // u*o = (1/16, 0, 1/16, 1/8); over green: (0.0625, 0.875, 0.0625, 1)
    // surfaces: gb result (0), stack t (1), cg result (2), cg's inner stack (3) = 4
    nodes: [
      leaf11('back'),
      group11('gb', {
        order: 1,
        opacity: 0.5,
        mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 },
      }),
      leaf11('blue', { parentId: 'gb' }),
      group11('cg', { order: 2, clipped: true, opacity: 0.5 }),
      leaf11('inner', { parentId: 'cg' }),
      leaf11('red', { parentId: 'cg', order: 1, clipped: true }),
    ],
    contents: {
      back: solid(1, 1, GREEN),
      blue: row([[0, 0, 0.5, 0.5]]),
      inner: solid(1, 1, GREEN),
      red: solid(1, 1, RED),
    },
    masks: { m: maskOf([[0.5]]) },
    width: 1,
    expected: [[0.0625, 0.875, 0.0625, 1]],
    surfaces: 4,
  },
  {
    name: 'PASS_THROUGH_HALF',
    rule: 'pass-through opacity cross-fades the backdrop before and after the children',
    // D0 = blue; child red at opacity 1/2: D1 = (1/2,0,0,1/2) + blue*(1/2) = (1/2, 0, 1/2, 1)
    // k = 1/2: D0*(1 - k) + D1*k = (0, 0, 1/2, 1/2) + (1/4, 0, 1/4, 1/2) = (1/4, 0, 3/4, 1)
    nodes: [
      leaf11('back'),
      group11('p', { order: 1, isolation: 'pass-through', opacity: 0.5 }),
      leaf11('red', { parentId: 'p', opacity: 0.5 }),
    ],
    contents: { back: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.25, 0, 0.75, 1]],
    surfaces: 1,
  },
  {
    name: 'PASS_THROUGH_ONE',
    rule: 'pass-through at opacity 1 without a mask is the children drawn straight into the backdrop, no scratch',
    nodes: [
      leaf11('back'),
      group11('p', { order: 1, isolation: 'pass-through' }),
      leaf11('red', { parentId: 'p', opacity: 0.5 }),
    ],
    contents: { back: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.5, 0, 0.5, 1]],
    surfaces: 0,
  },
  {
    name: 'PASS_THROUGH_ZERO',
    rule: 'pass-through at opacity 0 leaves the backdrop exactly',
    nodes: [
      leaf11('back'),
      group11('p', { order: 1, isolation: 'pass-through', opacity: 0 }),
      leaf11('red', { parentId: 'p' }),
    ],
    contents: { back: solid(1, 1, BLUE), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0, 0, 1, 1]],
    surfaces: 1,
  },
  {
    name: 'PASS_THROUGH_MASK',
    rule: 'a pass-through mask scales the cross-fade per pixel',
    // D0 = blue, D1 = red (opaque child). mask [1, 1/2]: px0 -> red; px1 -> blue/2 + red/2 = (1/2, 0, 1/2, 1)
    nodes: [
      sized('back', 2),
      group11('p', {
        order: 1,
        isolation: 'pass-through',
        mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 },
      }),
      sized('red', 2, { parentId: 'p' }),
    ],
    contents: { back: solid(2, 1, BLUE), red: solid(2, 1, RED) },
    masks: { m: maskOf([[1, 0.5]]) },
    width: 2,
    expected: [
      [1, 0, 0, 1],
      [0.5, 0, 0.5, 1],
    ],
    surfaces: 1,
  },
  {
    name: 'PASS_THROUGH_EMPTY',
    rule: 'an empty pass-through group is a no-op with no scratch',
    nodes: [leaf11('back'), group11('p', { order: 1, isolation: 'pass-through', opacity: 0.5 })],
    contents: { back: solid(1, 1, BLUE) },
    width: 1,
    expected: [[0, 0, 1, 1]],
    surfaces: 0,
  },
  {
    name: 'PASS_THROUGH_HOLDS_CLIP_UNIT',
    rule: 'a clip unit inside a pass-through group draws straight into the backdrop',
    // backdrop green; base grey alpha 1/2 (1/4,1/4,1/4,1/2) + clipped red -> u = (1/2,0,0,1/2)
    // over green: (1/2, 1/2, 0, 1)
    nodes: [
      leaf11('back'),
      group11('p', { order: 1, isolation: 'pass-through' }),
      leaf11('base', { parentId: 'p' }),
      leaf11('red', { parentId: 'p', order: 1, clipped: true }),
    ],
    contents: { back: solid(1, 1, GREEN), base: row([[0.25, 0.25, 0.25, 0.5]]), red: solid(1, 1, RED) },
    width: 1,
    expected: [[0.5, 0.5, 0, 1]],
    surfaces: 1,
  },
];
