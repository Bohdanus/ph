import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FRAME_PIXELS,
  SURFACE_BYTES_PER_PIXEL,
  evaluateTopology,
  pinTopologySnapshot,
  type ContentRaster,
  type EvaluationFrame,
  type MaskRaster,
  type PinInput,
  type TopologyEvaluation,
  type TopologySnapshot,
} from '../evaluate.ts';
import type { TopologyRefusalCode, TopologyResult } from '../types.ts';
import {
  UNPRINTABLE_THROWN,
  doc,
  group,
  leaf,
  maskOf,
  noise,
  pixelAt,
  premul,
  prng,
  solid,
  type RawNode,
} from './fixtures.ts';

const RED = [1, 0, 0, 1] as const;
const BLUE = [0, 0, 1, 1] as const;
const BIG_BUDGET = 1 << 30;

type Inputs = {
  nodes: readonly RawNode[];
  contents?: Record<string, ContentRaster>;
  masks?: Record<string, MaskRaster>;
  frame?: EvaluationFrame;
  /** Copy each leaf's pinned content size from its raster (default true), so fixtures only state sizes once. */
  autoSize?: boolean;
};

const isSize = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

/** Leaves whose content ref takes the size of the raster supplied for it. */
function sizedFrom(nodes: readonly RawNode[], contents: Record<string, ContentRaster>): RawNode[] {
  return nodes.map((node) => {
    const content = node.content as { contentId?: string } | undefined;
    const raster = content?.contentId !== undefined ? contents[content.contentId] : undefined;
    if (node.kind !== 'leaf' || !raster || !isSize(raster.width) || !isSize(raster.height)) return node;
    return { ...node, content: { ...content, width: raster.width, height: raster.height } };
  });
}

const snapshotOf = ({
  nodes,
  contents = {},
  masks = {},
  frame = { x: 0, y: 0, width: 4, height: 1 },
  autoSize = true,
}: Inputs): TopologyResult<TopologySnapshot> =>
  pinTopologySnapshot({ document: doc(autoSize ? sizedFrom(nodes, contents) : nodes), frame, contents, masks });

const mustPin = (inputs: Inputs): TopologySnapshot => {
  const result = snapshotOf(inputs);
  if (!result.ok) throw new Error(`expected a pin, got ${JSON.stringify(result.refusals)}`);
  return result.value;
};

/** Pins then evaluates; a pinning refusal is returned as the result. */
const run = (inputs: Inputs, budget = BIG_BUDGET): TopologyResult<TopologyEvaluation> => {
  const pinned = snapshotOf(inputs);
  return pinned.ok ? evaluateTopology(pinned.value, { scratchBudgetBytes: budget }) : pinned;
};

const mustOk = (result: TopologyResult<TopologyEvaluation>): TopologyEvaluation => {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.refusals)}`);
  return result.value;
};

const refusedWith = (result: TopologyResult<TopologyEvaluation>): TopologyRefusalCode[] => {
  expect(result.ok).toBe(false);
  expect('value' in result).toBe(false);
  return result.ok ? [] : result.refusals.map((entry) => entry.code);
};

const pixels = (result: TopologyResult<TopologyEvaluation>, width = 4) => {
  const value = mustOk(result);
  return (x: number, y = 0) => pixelAt(value.pixels, width, x, y);
};

const frameBytes = (width: number, height: number) => width * height * SURFACE_BYTES_PER_PIXEL;

describe('isolated groups: the frozen order of operations', () => {
  it('composes children in isolation before applying group opacity', () => {
    const contents = { red: solid(1, 1, RED), blue: solid(1, 1, BLUE) };
    const grouped = run({
      nodes: [group('g', { opacity: 0.5 }), leaf('red', { parentId: 'g' }), leaf('blue', { parentId: 'g', order: 1 })],
      contents,
    });
    // Blue fully covers red inside the group; only then is the result halved.
    expect(pixels(grouped)(0)).toEqual([0, 0, 0.5, 0.5]);

    const flat = run({ nodes: [leaf('red', { opacity: 0.5 }), leaf('blue', { order: 1, opacity: 0.5 })], contents });
    // The same opacities on flat layers let red show through.
    expect(pixels(flat)(0)).toEqual([0.25, 0, 0.5, 0.75]);
  });

  it('multiplies leaf opacity and Fill into one factor', () => {
    const result = run({ nodes: [leaf('red', { opacity: 0.5, fill: 0.5 })], contents: { red: solid(1, 1, RED) } });
    expect(pixels(result)(0)).toEqual([0.25, 0, 0, 0.25]);
  });

  it('applies group opacity to the composed group result', () => {
    const result = run({
      nodes: [group('g', { opacity: 0.25 }), leaf('red', { parentId: 'g' })],
      contents: { red: solid(1, 1, RED) },
    });
    expect(pixels(result)(0)).toEqual([0.25, 0, 0, 0.25]);
  });

  it('applies mask coverage, then opacity, then blends into the parent', () => {
    const result = run({
      nodes: [
        leaf('blue'),
        leaf('red', {
          order: 1,
          opacity: 0.5,
          mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 },
        }),
      ],
      contents: { blue: solid(2, 1, BLUE), red: solid(2, 1, RED) },
      masks: { m: maskOf([[0.5, 0]]) },
    });
    const at = pixels(result);
    // k = 0.5 coverage * 0.5 opacity = 0.25 of red over opaque blue.
    expect(at(0)).toEqual([0.25, 0, 0.75, 1]);
    expect(at(1)).toEqual([0, 0, 1, 1]);
  });

  it('uses the mask outside value beyond the mask rectangle', () => {
    const nodes = (outside: 0 | 1) => [
      leaf('red', { mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside } }),
    ];
    const contents = { red: solid(3, 1, RED) };
    const masks = { m: maskOf([[0.5]]) };
    const hidden = pixels(run({ nodes: nodes(0), contents, masks }));
    const revealed = pixels(run({ nodes: nodes(1), contents, masks }));
    expect([hidden(0), hidden(1), hidden(2)]).toEqual([premul(RED, 0.5), [0, 0, 0, 0], [0, 0, 0, 0]]);
    expect([revealed(0), revealed(1), revealed(2)]).toEqual([premul(RED, 0.5), premul(RED), premul(RED)]);
  });

  it('masks a group result as a whole, not each child', () => {
    const result = run({
      nodes: [
        group('g', { mask: { assetId: 'gm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 } }),
        leaf('red', { parentId: 'g' }),
        leaf('blue', { parentId: 'g', order: 1, offset: { x: 1, y: 0 } }),
      ],
      contents: { red: solid(2, 1, RED), blue: solid(2, 1, BLUE) },
      masks: { gm: maskOf([[1, 0.5, 0]]) },
    });
    const at = pixels(result);
    expect(at(0)).toEqual(premul(RED));
    expect(at(1)).toEqual(premul(BLUE, 0.5));
    expect(at(2)).toEqual([0, 0, 0, 0]);
  });
});

describe('isolated groups: offsets and mask frames', () => {
  it('accumulates group and leaf offsets through nesting', () => {
    const result = run({
      nodes: [
        group('outer', { offset: { x: 1, y: 0 } }),
        group('inner', { parentId: 'outer', offset: { x: 1, y: 0 } }),
        leaf('red', { parentId: 'inner', offset: { x: 1, y: 0 } }),
      ],
      contents: { red: solid(1, 1, RED) },
    });
    const at = pixels(result);
    expect([at(0), at(1), at(2), at(3)]).toEqual([[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], premul(RED)]);
  });

  it('moves a node-frame mask with its node and leaves a parent-frame mask in place', () => {
    const maskFor = (frame: 'node' | 'parent', x: number) => ({
      assetId: 'm',
      revision: 1,
      frame,
      origin: { x, y: 0 },
      outside: 0,
    });
    const contents = { red: solid(2, 1, RED) };
    const masks = { m: maskOf([[1]]) };
    const node = pixels(
      run({ nodes: [leaf('red', { offset: { x: 2, y: 0 }, mask: maskFor('node', 0) })], contents, masks })
    );
    expect([node(2), node(3)]).toEqual([premul(RED), [0, 0, 0, 0]]);

    const parentAtZero = pixels(
      run({ nodes: [leaf('red', { offset: { x: 2, y: 0 }, mask: maskFor('parent', 0) })], contents, masks })
    );
    expect([parentAtZero(2), parentAtZero(3)]).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]);

    const parentAtThree = pixels(
      run({ nodes: [leaf('red', { offset: { x: 2, y: 0 }, mask: maskFor('parent', 3) })], contents, masks })
    );
    expect([parentAtThree(2), parentAtThree(3)]).toEqual([[0, 0, 0, 0], premul(RED)]);
  });

  it('places a group mask in the group children space (node) or the space the group is in (parent)', () => {
    const nodes = (frame: 'node' | 'parent') => [
      group('g', {
        offset: { x: 2, y: 0 },
        mask: { assetId: 'm', revision: 1, frame, origin: { x: 0, y: 0 }, outside: 0 },
      }),
      leaf('red', { parentId: 'g' }),
    ];
    const contents = { red: solid(2, 1, RED) };
    const masks = { m: maskOf([[1]]) };
    const linked = pixels(run({ nodes: nodes('node'), contents, masks }));
    expect([linked(2), linked(3)]).toEqual([premul(RED), [0, 0, 0, 0]]);
    const unlinked = pixels(run({ nodes: nodes('parent'), contents, masks }));
    expect([unlinked(2), unlinked(3)]).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]);
  });

  it('clips content to a frame that does not start at the document origin', () => {
    const contents = { noise: noise(6, 5, prng(9)) };
    const frame = { x: 2, y: 1, width: 3, height: 2 };
    const result = mustOk(run({ nodes: [leaf('noise', { offset: { x: 1, y: 0 } })], contents, frame }));
    // Document (2, 1) is raster (1, 1).
    expect(pixelAt(result.pixels, 3, 0, 0)).toEqual(pixelAt(contents.noise.pixels, 6, 1, 1));
    expect(pixelAt(result.pixels, 3, 2, 1)).toEqual(pixelAt(contents.noise.pixels, 6, 3, 2));
  });
});

describe('isolated groups: nested, empty and hidden', () => {
  it('multiplies nested group opacities and uses one scratch surface per level', () => {
    const result = mustOk(
      run({
        nodes: [
          group('outer', { opacity: 0.5 }),
          group('inner', { parentId: 'outer', opacity: 0.5 }),
          leaf('red', { parentId: 'inner' }),
        ],
        contents: { red: solid(1, 1, RED) },
      })
    );
    expect(pixelAt(result.pixels, 4, 0, 0)).toEqual(premul(RED, 0.25));
    expect(result.scratch).toEqual({ surfacesAllocated: 2, peakBytes: 2 * frameBytes(4, 1), budgetBytes: BIG_BUDGET });
  });

  it('reuses one scratch surface for sibling groups', () => {
    const result = mustOk(
      run({
        nodes: [
          group('a', { opacity: 0.5 }),
          group('b', { order: 1 }),
          leaf('red', { parentId: 'a' }),
          leaf('blue', { parentId: 'b', offset: { x: 1, y: 0 } }),
        ],
        contents: { red: solid(1, 1, RED), blue: solid(1, 1, BLUE) },
      })
    );
    const at = (x: number) => pixelAt(result.pixels, 4, x, 0);
    // The second group starts from a cleared surface: the unfaded red of the first does not leak into it.
    expect([at(0), at(1)]).toEqual([premul(RED, 0.5), premul(BLUE)]);
    expect(result.scratch.surfacesAllocated).toBe(1);
  });

  it('treats empty groups, groups of hidden leaves and groups of empty groups as no-ops needing no scratch', () => {
    const contents = { red: solid(1, 1, RED), ghost: solid(1, 1, BLUE) };
    const base = mustOk(run({ nodes: [leaf('red')], contents: { red: contents.red } }, 0));
    const withEmpty = mustOk(
      run(
        {
          nodes: [
            leaf('red'),
            group('empty', { order: 1, opacity: 0.5, mask: null }),
            group('ghosts', { order: 2 }),
            leaf('ghost', { parentId: 'ghosts', visible: false }),
            group('outer', { order: 3 }),
            group('inner', { parentId: 'outer' }),
          ],
          contents,
        },
        0
      )
    );
    expect(Array.from(withEmpty.pixels)).toEqual(Array.from(base.pixels));
    expect(withEmpty.scratch.surfacesAllocated).toBe(0);
  });

  it('skips a hidden group whole: no pixels, no scratch, no blend-mode capability check', () => {
    const result = mustOk(
      run(
        {
          nodes: [
            group('hidden', { visible: false, blendMode: 'screen' }),
            leaf('red', { parentId: 'hidden', blendMode: 'multiply' }),
          ],
          contents: { red: solid(1, 1, RED) },
        },
        0
      )
    );
    expect(Array.from(result.pixels).every((value) => value === 0)).toBe(true);
    expect(result.scratch.surfacesAllocated).toBe(0);
  });

  it('skips a hidden leaf', () => {
    const result = run({
      nodes: [leaf('red'), leaf('blue', { order: 1, visible: false })],
      contents: { red: solid(1, 1, RED), blue: solid(1, 1, BLUE) },
    });
    expect(pixels(result)(0)).toEqual(premul(RED));
  });

  it('still requires hidden content to be pinned', () => {
    const result = run({ nodes: [leaf('red', { visible: false })], contents: {} });
    expect(refusedWith(result)).toEqual(['missing-content']);
  });
});

describe('scratch budget', () => {
  const nested = {
    nodes: [group('outer'), group('inner', { parentId: 'outer' }), leaf('red', { parentId: 'inner' })],
    contents: { red: solid(1, 1, RED) },
  };

  it('accepts a budget of exactly the nesting requirement', () => {
    expect(mustOk(run(nested, 2 * frameBytes(4, 1))).scratch.peakBytes).toBe(2 * frameBytes(4, 1));
  });

  it('refuses one byte less, before drawing anything', () => {
    expect(refusedWith(run(nested, 2 * frameBytes(4, 1) - 1))).toEqual(['scratch-budget-exceeded']);
  });

  it('refuses a malformed budget', () => {
    expect(refusedWith(run(nested, -1))).toEqual(['malformed']);
    expect(refusedWith(run(nested, Number.NaN))).toEqual(['malformed']);
    expect(refusedWith(run(nested, 1.5))).toEqual(['malformed']);
  });
});

describe('snapshot pinning refusals', () => {
  const base = (): Inputs => ({
    nodes: [leaf('red', { mask: { assetId: 'm', revision: 2, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 } })],
    contents: { red: solid(1, 1, RED) },
    masks: { m: maskOf([[1]], 2) },
  });

  it('accepts the consistent base snapshot', () => {
    expect(run(base()).ok).toBe(true);
  });

  it('refuses to evaluate a snapshot it did not mint, however it looks', () => {
    const pinned = mustPin(base());
    const options = { scratchBudgetBytes: BIG_BUDGET };
    expect(refusedWith(evaluateTopology({ ...pinned }, options))).toEqual(['unpinned-snapshot']);
    expect(refusedWith(evaluateTopology(Object.freeze({ ...pinned }), options))).toEqual(['unpinned-snapshot']);
    expect(refusedWith(evaluateTopology(null as unknown as TopologySnapshot, options))).toEqual(['unpinned-snapshot']);
    expect(evaluateTopology(pinned, options).ok).toBe(true);
  });

  it('exposes only the frozen validated document and frame', () => {
    const pinned = mustPin(base());
    expect(Object.keys(pinned).sort()).toEqual(['document', 'frame']);
    expect(Object.isFrozen(pinned)).toBe(true);
    expect(Object.isFrozen(pinned.frame)).toBe(true);
    expect(Object.isFrozen(pinned.document.nodes[0])).toBe(true);
  });

  it('refuses a raster whose size differs from the size the leaf pins, instead of scaling it', () => {
    const nodes = [leaf('red', { content: { contentId: 'red', revision: 1, width: 2, height: 1 } })];
    const result = run({ nodes, contents: { red: solid(1, 1, RED) }, autoSize: false });
    expect(refusedWith(result)).toEqual(['content-size-mismatch']);
    const taller = run({ nodes, contents: { red: solid(2, 2, RED) }, autoSize: false });
    expect(refusedWith(taller)).toEqual(['content-size-mismatch']);
  });

  it.each([
    ['a fractional origin', { x: 0.5, y: 0, width: 4, height: 1 }],
    ['a zero width', { x: 0, y: 0, width: 0, height: 1 }],
    ['too many pixels', { x: 0, y: 0, width: MAX_FRAME_PIXELS + 1, height: 1 }],
  ])('refuses a frame with %s', (_label, frame) => {
    expect(refusedWith(run({ ...base(), frame }))).toEqual(['malformed-frame']);
  });

  it('refuses missing and stale content', () => {
    expect(refusedWith(run({ ...base(), contents: {} }))).toEqual(['missing-content']);
    expect(refusedWith(run({ ...base(), contents: { red: solid(1, 1, RED, 7) } }))).toEqual(['stale-content']);
  });

  it('does not resolve content through the prototype chain', () => {
    const nodes = [leaf('a', { content: { contentId: 'toString', revision: 1, width: 1, height: 1 } })];
    expect(refusedWith(run({ nodes, contents: {} }))).toEqual(['missing-content']);
    // The tables above keep Object.prototype: masks must not resolve through it either.
    const maskNodes = [
      leaf('b', { mask: { assetId: 'valueOf', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 } }),
    ];
    expect(refusedWith(run({ nodes: maskNodes, contents: { b: solid(1, 1, RED) }, masks: {} }))).toEqual([
      'dangling-mask',
    ]);
  });

  it.each([
    ['the wrong pixel count', () => Object.freeze({ revision: 1, width: 2, height: 1, pixels: new Float32Array(4) })],
    ['a zero size', () => Object.freeze({ revision: 1, width: 0, height: 1, pixels: new Float32Array(0) })],
    [
      'non-premultiplied colour',
      () => Object.freeze({ revision: 1, width: 1, height: 1, pixels: Float32Array.of(1, 0, 0, 0.5) }),
    ],
    ['alpha above 1', () => Object.freeze({ revision: 1, width: 1, height: 1, pixels: Float32Array.of(0, 0, 0, 2) })],
    ['NaN', () => Object.freeze({ revision: 1, width: 1, height: 1, pixels: Float32Array.of(Number.NaN, 0, 0, 1) })],
    ['a Uint8 array', () => Object.freeze({ revision: 1, width: 1, height: 1, pixels: Uint8Array.of(0, 0, 0, 1) })],
    [
      'a shared buffer',
      () => Object.freeze({ revision: 1, width: 1, height: 1, pixels: new Float32Array(new SharedArrayBuffer(16)) }),
    ],
  ])('refuses content with %s', (_label, make) => {
    const contents = { red: make() as unknown as ContentRaster };
    expect(refusedWith(run({ ...base(), contents }))).toEqual(['malformed-content']);
  });

  it('refuses dangling, stale and malformed masks', () => {
    expect(refusedWith(run({ ...base(), masks: {} }))).toEqual(['dangling-mask']);
    expect(refusedWith(run({ ...base(), masks: { m: maskOf([[1]], 1) } }))).toEqual(['stale-mask']);
    expect(refusedWith(run({ ...base(), masks: { m: maskOf([[1.5]], 2) } }))).toEqual(['malformed-mask']);
    const short = Object.freeze({ revision: 2, width: 2, height: 1, coverage: new Float32Array(1) });
    expect(refusedWith(run({ ...base(), masks: { m: short } }))).toEqual(['malformed-mask']);
  });

  it('reports every pinning problem at once', () => {
    const result = run({
      nodes: [
        leaf('a', { mask: { assetId: 'ma', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 } }),
        leaf('b', { order: 1 }),
      ],
      contents: { b: solid(1, 1, RED, 3) },
      masks: {},
    });
    expect(refusedWith(result)).toEqual(['missing-content', 'dangling-mask', 'stale-content']);
  });

  it('passes document refusals through before reading any content', () => {
    const result = run({
      nodes: [group('g', { parentId: 'g' }), leaf('x', { parentId: 'g', order: 1 })],
      contents: {},
    });
    expect(refusedWith(result)).toEqual(['cycle']);
  });
});

describe('capability refusals', () => {
  it('refuses a recorded but unevaluated blend mode on a drawn leaf or group', () => {
    const contents = { red: solid(1, 1, RED) };
    expect(refusedWith(run({ nodes: [leaf('red', { blendMode: 'multiply' })], contents }))).toEqual([
      'unsupported-blend-mode',
    ]);
    expect(
      refusedWith(run({ nodes: [group('g', { blendMode: 'screen' }), leaf('red', { parentId: 'g' })], contents }))
    ).toEqual(['unsupported-blend-mode']);
  });

  it('does not check a hidden leaf or an empty group', () => {
    const result = run({
      nodes: [
        leaf('red', { visible: false, blendMode: 'multiply' }),
        group('empty', { order: 1, blendMode: 'overlay' }),
      ],
      contents: { red: solid(1, 1, RED) },
    });
    expect(result.ok).toBe(true);
  });
});

describe('determinism and inputs', () => {
  const scene = () => {
    const random = prng(42);
    const contents: Record<string, ContentRaster> = {};
    for (const id of ['a', 'b', 'c', 'd']) contents[id] = noise(5, 4, random);
    const masks = {
      m: maskOf([
        [0.25, 0.5, 0.75],
        [1, 0, 0.5],
      ]),
    };
    const nodes = [
      leaf('a', { order: 0, opacity: 0.75 }),
      group('g', {
        order: 1,
        offset: { x: 1, y: 1 },
        opacity: 0.6,
        mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 1, y: 0 }, outside: 1 },
      }),
      leaf('b', { parentId: 'g', order: 0, fill: 0.9, offset: { x: -1, y: 0 } }),
      group('h', { parentId: 'g', order: 1, opacity: 0.5 }),
      leaf('c', { parentId: 'h', order: 0, fill: 0.5, offset: { x: 2, y: -1 } }),
      leaf('d', { order: 2, visible: false }),
    ];
    return { nodes, contents, masks, frame: { x: 0, y: 0, width: 7, height: 6 } };
  };

  it('produces identical bytes on repeated runs and for any node input order', () => {
    const first = mustOk(run(scene()));
    const second = mustOk(run(scene()));
    const shuffled = scene();
    const reordered = mustOk(run({ ...shuffled, nodes: [...shuffled.nodes].reverse() }));
    expect(Array.from(second.pixels)).toEqual(Array.from(first.pixels));
    expect(Array.from(reordered.pixels)).toEqual(Array.from(first.pixels));
    expect(first.pixels.some((value) => value !== 0)).toBe(true);
  });

  it('does not mutate the document, the contents or the masks', () => {
    const inputs = scene();
    const document = doc(inputs.nodes);
    const documentBefore = structuredClone(document);
    const contentBefore = Object.fromEntries(
      Object.entries(inputs.contents).map(([id, r]) => [id, Array.from(r.pixels)])
    );
    const maskBefore = Array.from(inputs.masks.m.coverage);
    const snapshot = mustPin({ ...inputs, nodes: document.nodes });
    mustOk(evaluateTopology(snapshot, { scratchBudgetBytes: BIG_BUDGET }));
    expect(document).toEqual(documentBefore);
    for (const [id, raster] of Object.entries(inputs.contents))
      expect(Array.from(raster.pixels)).toEqual(contentBefore[id]);
    expect(Array.from(inputs.masks.m.coverage)).toEqual(maskBefore);
  });

  it('returns a fresh output surface each time', () => {
    const first = mustOk(run(scene()));
    const second = mustOk(run(scene()));
    expect(first.pixels).not.toBe(second.pixels);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('pins by copy: changing the caller document, records or pixels after pinning changes nothing', () => {
    const inputs = scene();
    const expected = mustOk(run(scene())).pixels;
    const document = doc(sizedFrom(inputs.nodes, inputs.contents));
    const snapshot = mustPin({ ...inputs, nodes: document.nodes, autoSize: false });

    // Same-revision mutation of every input the caller still holds.
    (document.nodes[0] as { opacity: number }).opacity = 0;
    (document.nodes as RawNode[]).push(leaf('late'));
    for (const raster of Object.values(inputs.contents)) raster.pixels.fill(0);
    inputs.masks.m.coverage.fill(0);
    inputs.contents.a = solid(5, 4, BLUE);

    const after = mustOk(evaluateTopology(snapshot, { scratchBudgetBytes: BIG_BUDGET }));
    expect(Array.from(after.pixels)).toEqual(Array.from(expected));
  });

  it('copies only what the document references', () => {
    const result = run({
      nodes: [leaf('red')],
      contents: {
        red: solid(1, 1, RED),
        unused: Object.freeze({ revision: 1, width: 1, height: 1, pixels: Float32Array.of(Number.NaN, 0, 0, 1) }),
      },
    });
    expect(result.ok).toBe(true);
  });
});

describe('pinning reads every caller-supplied value once', () => {
  /** An object whose properties are counting getters; `values[key]` lists the answer for each successive read. */
  const shifty = <T extends object>(values: Record<string, readonly unknown[]>) => {
    const reads: Record<string, number> = {};
    const target = {};
    for (const [key, answers] of Object.entries(values)) {
      reads[key] = 0;
      Object.defineProperty(target, key, {
        enumerable: true,
        get: () => answers[Math.min(reads[key]++, answers.length - 1)],
      });
    }
    return { object: target as T, reads };
  };

  const redLeaf = [leaf('red')];

  it('reads the frame once: a size that grows on the second read is never allocated', () => {
    const { object: frame, reads } = shifty<EvaluationFrame>({ x: [0], y: [0], width: [1, 3000], height: [1, 3000] });
    const pinned = pinTopologySnapshot({
      document: doc(redLeaf),
      frame,
      contents: { red: solid(1, 1, RED) },
      masks: {},
    });
    if (!pinned.ok) throw new Error('refused');
    expect(pinned.value.frame).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(reads).toEqual({ x: 1, y: 1, width: 1, height: 1 });
    expect(mustOk(evaluateTopology(pinned.value, { scratchBudgetBytes: 0 })).pixels.length).toBe(4);
  });

  it('reads the frame once: an oversized first answer is refused whatever later reads say', () => {
    const { object: frame } = shifty<EvaluationFrame>({
      x: [0],
      y: [0],
      width: [MAX_FRAME_PIXELS + 1, 1],
      height: [1],
    });
    const pinned = pinTopologySnapshot({
      document: doc(redLeaf),
      frame,
      contents: { red: solid(1, 1, RED) },
      masks: {},
    });
    expect(refusedWith(pinned as TopologyResult<never>)).toEqual(['malformed-frame']);
  });

  it('reads content pixels, size and revision once: what was checked is what is drawn', () => {
    const good = solid(1, 1, RED);
    const { object: raster, reads } = shifty<ContentRaster>({
      revision: [1, 99],
      width: [1, 2],
      height: [1, 2],
      pixels: [good.pixels, new Float32Array(0)],
    });
    // autoSize off: the helper must not read the raster before pinning does.
    const result = run({ nodes: redLeaf, contents: { red: raster }, autoSize: false });
    expect(pixels(result)(0)).toEqual(premul(RED));
    expect(reads).toEqual({ revision: 1, width: 1, height: 1, pixels: 1 });
  });

  it('reads mask coverage once', () => {
    const { object: mask, reads } = shifty<MaskRaster>({
      revision: [1],
      width: [1],
      height: [1],
      coverage: [Float32Array.of(0.5), new Float32Array(0)],
    });
    const nodes = [
      leaf('red', { mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 } }),
    ];
    const result = run({ nodes, contents: { red: solid(1, 1, RED) }, masks: { m: mask }, autoSize: false });
    expect(pixels(result)(0)).toEqual(premul(RED, 0.5));
    expect(reads.coverage).toBe(1);
  });

  it('does not invoke an accessor in the content or mask table', () => {
    let calls = 0;
    const contents = {};
    Object.defineProperty(contents, 'red', { enumerable: true, get: () => (calls++, solid(1, 1, RED)) });
    expect(refusedWith(run({ nodes: redLeaf, contents, autoSize: false }))).toEqual(['missing-content']);
    expect(calls).toBe(0);
  });

  it('refuses a Float32Array subclass, which could override length', () => {
    class Lying extends Float32Array {}
    const contents = { red: Object.freeze({ revision: 1, width: 1, height: 1, pixels: Lying.of(1, 0, 0, 1) }) };
    expect(refusedWith(run({ nodes: redLeaf, contents }))).toEqual(['malformed-content']);
  });
});

describe('the pin byte limit (PEWORK-1202)', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Pins an already built input while counting every `Float32Array` construction, so only the pin is counted. */
  const countingPin = (input: PinInput) => {
    let copies = 0;
    const counting = new Proxy(Float32Array, {
      construct(target, args, newTarget) {
        copies += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal('Float32Array', counting);
    try {
      const result = pinTopologySnapshot(input);
      return { result, copies };
    } finally {
      vi.unstubAllGlobals();
    }
  };

  const maskRef = (assetId: string) => ({ assetId, revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 0 });
  const frame = { x: 0, y: 0, width: 1, height: 1 };
  /** One 1x1 RGBA raster (16 bytes) and one 1x1 mask (4 bytes). */
  const twenty = (extra: object = {}) => ({
    document: doc([leaf('red', { mask: maskRef('m') })]),
    frame,
    contents: { red: solid(1, 1, RED) },
    masks: { m: maskOf([[1]]) },
    ...extra,
  });
  const codes = (result: TopologyResult<TopologySnapshot>) => {
    expect('value' in result).toBe(false);
    return result.ok ? [] : result.refusals.map((entry) => entry.code);
  };

  it('accepts exactly the bytes it copies, and draws what an unlimited pin draws', () => {
    const { result, copies } = countingPin(twenty({ pinBudgetBytes: 20 }));
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect(copies).toBe(2);
    expect(Array.from(mustOk(evaluateTopology(result.value, { scratchBudgetBytes: 0 })).pixels)).toEqual([1, 0, 0, 1]);
  });

  it('refuses one byte less before the first copy and mints no snapshot', () => {
    const { result, copies } = countingPin(twenty({ pinBudgetBytes: 19 }));
    expect(codes(result)).toEqual(['pin-budget-exceeded']);
    expect(copies).toBe(0);
  });

  it('has no limit unless the caller states one', () => {
    expect(pinTopologySnapshot(twenty()).ok).toBe(true);
    expect(pinTopologySnapshot(twenty({ pinBudgetBytes: undefined })).ok).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '20', null])(
    'refuses the invalid limit %s without copying',
    (pinBudgetBytes) => {
      const { result, copies } = countingPin(twenty({ pinBudgetBytes }));
      expect(codes(result)).toEqual(['malformed']);
      expect(copies).toBe(0);
    }
  );

  const sharedMask = maskOf([[1]]);
  it('counts hidden nodes and one array copied under two ids, and not unreferenced entries', () => {
    const input = (pinBudgetBytes: number) => ({
      document: doc([
        leaf('a', { visible: false, mask: maskRef('m') }),
        leaf('b', { order: 1, visible: false, mask: maskRef('n') }),
      ]),
      frame,
      contents: { a: solid(1, 1, RED), b: solid(1, 1, BLUE), unused: solid(8, 8, RED) },
      masks: { m: sharedMask, n: sharedMask },
      pinBudgetBytes,
    });
    const accepted = countingPin(input(40));
    expect(accepted.result.ok).toBe(true);
    expect(accepted.copies).toBe(4);
    const refused = countingPin(input(39));
    expect(codes(refused.result)).toEqual(['pin-budget-exceeded']);
    expect(refused.copies).toBe(0);
  });

  it('reports what it already knows is wrong beside the exceeded limit', () => {
    const { result, copies } = countingPin(twenty({ masks: {}, pinBudgetBytes: 15 }));
    expect(codes(result)).toEqual(['dangling-mask', 'pin-budget-exceeded']);
    expect(copies).toBe(0);
  });

  it('refuses a wrong count before copying it, with or without a limit', () => {
    const contents = { red: { revision: 1, width: 1, height: 1, pixels: new Float32Array(8) } };
    const content = countingPin({ ...twenty({ contents }), masks: {} });
    expect(codes(content.result)).toEqual(['malformed-content', 'dangling-mask']);
    expect(content.copies).toBe(0);
    const masks = { m: { revision: 1, width: 1, height: 1, coverage: new Float32Array(2) } };
    const mask = countingPin(twenty({ contents: {}, masks }));
    expect(codes(mask.result)).toEqual(['missing-content', 'malformed-mask']);
    expect(mask.copies).toBe(0);
  });

  it('refuses dimensions whose product is not a safe integer', () => {
    const size = 2 ** 30;
    const four = new Float32Array(4);
    const { result, copies } = countingPin({
      document: doc([leaf('red', { content: { contentId: 'red', revision: 1, width: size, height: size } })]),
      frame,
      contents: { red: { revision: 1, width: size, height: size, pixels: four } },
      masks: {},
    });
    expect(codes(result)).toEqual(['malformed-content']);
    expect(copies).toBe(0);
  });

  it('measures the real array, not an own length, byteLength or buffer property', () => {
    const lying = new Float32Array(8);
    Object.defineProperty(lying, 'length', { value: 4 });
    Object.defineProperty(lying, 'byteLength', { value: 16 });
    const shared = new Float32Array(new SharedArrayBuffer(16));
    Object.defineProperty(shared, 'buffer', { value: new ArrayBuffer(16) });
    const wrapped = new Proxy(new Float32Array(8), {
      get: (target, key) => (key === 'length' ? 4 : Reflect.get(target, key, target)),
    });
    for (const values of [lying, shared, wrapped]) {
      const contents = { red: { revision: 1, width: 1, height: 1, pixels: values } };
      const { result, copies } = countingPin({
        document: doc([leaf('red')]),
        frame,
        contents,
        masks: {},
        pinBudgetBytes: 16,
      });
      expect(codes(result)).toEqual(['malformed-content']);
      expect(copies).toBe(0);
    }
  });

  it('measures after the last caller getter, so a buffer that getter resizes cannot pass the limit', () => {
    type Resizable = ArrayBuffer & { resize(bytes: number): void };
    const ResizableBuffer = ArrayBuffer as unknown as new (bytes: number, options: object) => Resizable;
    const buffer = new ResizableBuffer(16, { maxByteLength: 64 });
    const contents = { red: { revision: 1, width: 1, height: 1, pixels: new Float32Array(buffer) } };
    const mask = {
      revision: 1,
      width: 1,
      height: 1,
      get coverage() {
        buffer.resize(64);
        return Float32Array.of(1);
      },
    };
    const input = twenty({ contents, masks: { m: mask }, pinBudgetBytes: 20 });
    expect(codes(pinTopologySnapshot(input))).toEqual(['malformed-content']);
  });

  it('reads the limit once', () => {
    let reads = 0;
    const input = twenty();
    Object.defineProperty(input, 'pinBudgetBytes', { get: () => (reads++ === 0 ? 19 : 20) });
    expect(codes(pinTopologySnapshot(input))).toEqual(['pin-budget-exceeded']);
    expect(reads).toBe(1);
  });

  it('keeps the pinned copy when the caller mutates the rasters afterwards', () => {
    const input = twenty({ pinBudgetBytes: 20 });
    const result = pinTopologySnapshot(input);
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    input.contents.red.pixels.fill(0);
    input.masks.m.coverage.fill(0);
    expect(Array.from(mustOk(evaluateTopology(result.value, { scratchBudgetBytes: 0 })).pixels)).toEqual([1, 0, 0, 1]);
  });
});

describe('a thrown value that cannot be printed', () => {
  const frame = { x: 0, y: 0, width: 1, height: 1 };

  it.each(UNPRINTABLE_THROWN)('is refused, not rethrown, when reading the pin input throws %s', (_label, thrown) => {
    const result = pinTopologySnapshot({
      get document(): unknown {
        throw thrown();
      },
      frame,
      contents: {},
      masks: {},
    });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.nodeId])).toEqual([['malformed', null]]);
    expect(result.ok ? '' : result.refusals[0].detail).toBe('pin input could not be read: unprintable thrown value');
  });

  it.each(UNPRINTABLE_THROWN)('is refused, not rethrown, when reading the options throws %s', (_label, thrown) => {
    const snapshot = mustPin({ nodes: [leaf('red')], contents: { red: solid(1, 1, RED) } });
    const result = evaluateTopology(snapshot, {
      get scratchBudgetBytes(): number {
        throw thrown();
      },
    });
    expect(refusedWith(result)).toEqual(['malformed']);
    expect(result.ok ? '' : result.refusals[0].detail).toBe(
      'snapshot could not be evaluated: unprintable thrown value'
    );
  });

  it('keeps the detail of an ordinary thrown Error on both boundaries', () => {
    const pin = pinTopologySnapshot({
      get document(): unknown {
        throw new Error('boom');
      },
      frame,
      contents: {},
      masks: {},
    });
    expect(pin.ok ? '' : pin.refusals[0].detail).toBe('pin input could not be read: Error: boom');

    const snapshot = mustPin({ nodes: [leaf('red')], contents: { red: solid(1, 1, RED) } });
    const evaluated = evaluateTopology(snapshot, {
      get scratchBudgetBytes(): number {
        throw new Error('boom');
      },
    });
    expect(evaluated.ok ? '' : evaluated.refusals[0].detail).toBe('snapshot could not be evaluated: Error: boom');
  });
});
