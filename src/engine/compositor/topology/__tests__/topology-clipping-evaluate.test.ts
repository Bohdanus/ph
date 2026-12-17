/**
 * PEWORK-116 (PH-30-S02): evaluation of clip units and pass-through groups (ADR 0007).
 *
 * Three independent anchors: the hand-computed corpus (`clip-corpus.ts`), the per-pixel oracle (`clip-oracle.ts`,
 * shares no code with the evaluator) on seeded random documents, and the S01 evaluator's own behaviour on documents
 * that use no 1.1 structure.
 */
import { describe, expect, it } from 'vitest';
import {
  SURFACE_BYTES_PER_PIXEL,
  evaluateTopology,
  pinTopologySnapshot,
  type ContentRaster,
  type EvaluationFrame,
  type MaskRaster,
  type TopologyEvaluation,
} from '../evaluate.ts';
import type { TopologyResult } from '../types.ts';
import { BLUE, CORPUS, GREEN, RED, doc11, group11, leaf11, row } from './clip-corpus.ts';
import { clipOracle } from './clip-oracle.ts';
import { doc, group, leaf, maskOf, noise, prng, solid, type RawNode } from './fixtures.ts';

const BIG_BUDGET = 1 << 30;

type Case = {
  document: unknown;
  contents: Record<string, ContentRaster>;
  masks?: Record<string, MaskRaster>;
  frame: EvaluationFrame;
};

const run = (
  { document, contents, masks = {}, frame }: Case,
  budget = BIG_BUDGET
): TopologyResult<TopologyEvaluation> => {
  const pinned = pinTopologySnapshot({ document, frame, contents, masks });
  return pinned.ok ? evaluateTopology(pinned.value, { scratchBudgetBytes: budget }) : pinned;
};

const mustOk = (result: TopologyResult<TopologyEvaluation>): TopologyEvaluation => {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.refusals)}`);
  return result.value;
};

const refusedWith = (result: TopologyResult<TopologyEvaluation>) => {
  expect(result.ok).toBe(false);
  expect('value' in result).toBe(false);
  return result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.nodeId]);
};

const frameBytes = (width: number, height: number) => width * height * SURFACE_BYTES_PER_PIXEL;
const row1 = (width: number): EvaluationFrame => ({ x: 0, y: 0, width, height: 1 });

describe('the frozen behaviour corpus (hand-computed)', () => {
  for (const fixture of CORPUS) {
    it(`${fixture.name}: ${fixture.rule}`, () => {
      const input: Case = {
        document: doc11(fixture.nodes),
        contents: { ...fixture.contents },
        masks: { ...(fixture.masks ?? {}) },
        frame: row1(fixture.width),
      };
      const result = mustOk(run(input));
      expect(Array.from(result.pixels)).toEqual(fixture.expected.flat());
      expect(Array.from(clipOracle(doc11(fixture.nodes), input.contents, input.masks ?? {}, input.frame))).toEqual(
        fixture.expected.flat()
      );
      expect(result.scratch.surfacesAllocated).toBe(fixture.surfaces);
      expect(result.scratch.peakBytes).toBe(fixture.surfaces * frameBytes(fixture.width, 1));
      // The plan is exact: the corpus fits a budget of exactly its surfaces, and not one byte less.
      expect(run(input, fixture.surfaces * frameBytes(fixture.width, 1)).ok).toBe(true);
      if (fixture.surfaces > 0) {
        expect(refusedWith(run(input, fixture.surfaces * frameBytes(fixture.width, 1) - 1))).toEqual([
          ['scratch-budget-exceeded', null],
        ]);
      }
    });
  }

  it('names every fixture once', () => {
    expect(new Set(CORPUS.map((fixture) => fixture.name)).size).toBe(CORPUS.length);
  });
});

/** A random valid 1.1 document: clipped runs, pass-through and isolated groups, masks, hidden nodes, offsets. */
function randomCase(seed: number): Case {
  const random = prng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
  const unit = () => pick([0, 0.25, 0.5, 0.75, 1, Math.fround(random())]);
  const nodes: RawNode[] = [];
  const contents: Record<string, ContentRaster> = {};
  const masks: Record<string, MaskRaster> = {};
  let counter = 0;
  const maybeMask = (id: string) => {
    if (random() > 0.3) return null;
    const width = 1 + Math.floor(random() * 4);
    const height = 1 + Math.floor(random() * 3);
    const rows = Array.from({ length: height }, () => Array.from({ length: width }, () => unit()));
    masks[`m-${id}`] = maskOf(rows);
    return {
      assetId: `m-${id}`,
      revision: 1,
      frame: pick(['node', 'parent'] as const),
      origin: { x: Math.floor(random() * 3) - 1, y: Math.floor(random() * 3) - 1 },
      outside: pick([0, 1] as const),
    };
  };
  const build = (parentId: string | null, depth: number) => {
    const count = Math.floor(random() * (depth === 0 ? 6 : 4));
    let previousPassThrough = false;
    for (let order = 0; order < count; order += 1) {
      const id = `n${counter++}`;
      const isGroup = depth < 3 && random() < 0.35;
      const passThrough = isGroup && random() < 0.4;
      // Valid by construction: never clip the first sibling, a pass-through group, or onto a pass-through base.
      const clipped = order > 0 && !passThrough && !previousPassThrough && random() < 0.45;
      const common = {
        parentId,
        order: order * 2 - 3,
        clipped,
        visible: random() > 0.12,
        opacity: unit(),
        offset: { x: Math.floor(random() * 5) - 2, y: Math.floor(random() * 3) - 1 },
        mask: maybeMask(id),
      };
      if (isGroup) {
        nodes.push(group11(id, { ...common, isolation: passThrough ? 'pass-through' : 'isolated' }));
        build(id, depth + 1);
      } else {
        const width = 1 + Math.floor(random() * 4);
        const height = 1 + Math.floor(random() * 3);
        contents[id] = noise(width, height, random);
        nodes.push(leaf11(id, { ...common, fill: unit(), content: { contentId: id, revision: 1, width, height } }));
      }
      if (!clipped) previousPassThrough = passThrough;
    }
  };
  build(null, 0);
  return { document: doc11(nodes), contents, masks, frame: { x: -1, y: -1, width: 6, height: 4 } };
}

describe('evaluator against the independent per-pixel oracle', () => {
  it('matches the oracle with tolerance 0 on 300 seeded random documents', () => {
    let units = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const input = randomCase(seed);
      const result = mustOk(run(input));
      const expected = clipOracle(
        input.document as { nodes: unknown[] },
        input.contents,
        input.masks ?? {},
        input.frame
      );
      expect(Array.from(result.pixels), `seed ${seed}`).toEqual(Array.from(expected));
      units += (input.document as { nodes: RawNode[] }).nodes.filter((node) => node.clipped).length;
    }
    // The generator must actually exercise clipping, not only plain stacks.
    expect(units).toBeGreaterThan(200);
  });

  it('is deterministic and independent of the nodes array order', () => {
    for (let seed = 400; seed < 420; seed += 1) {
      const input = randomCase(seed);
      const first = mustOk(run(input));
      const nodes = [...(input.document as { nodes: RawNode[] }).nodes].reverse();
      const second = mustOk(run({ ...input, document: doc11(nodes) }));
      expect(Array.from(second.pixels)).toEqual(Array.from(first.pixels));
      expect(second.scratch).toEqual(first.scratch);
    }
  });
});

describe('pass-through against isolated', () => {
  const asIsolated = (nodes: readonly RawNode[]) =>
    nodes.map((node) => (node.isolation === 'pass-through' ? { ...node, isolation: 'isolated' } : node));

  it('is byte-identical to an isolated group on a transparent backdrop, at opacity 0, 1/2, 1 and random', () => {
    const random = prng(11);
    for (const opacity of [0, 0.5, 1, Math.fround(random()), Math.fround(random())]) {
      for (let trial = 0; trial < 10; trial += 1) {
        const children = 1 + Math.floor(random() * 3);
        const nodes: RawNode[] = [group11('p', { isolation: 'pass-through', opacity })];
        const contents: Record<string, ContentRaster> = {};
        for (let index = 0; index < children; index += 1) {
          contents[`c${index}`] = noise(3, 2, random);
          nodes.push(
            leaf11(`c${index}`, {
              parentId: 'p',
              order: index,
              opacity: Math.fround(random()),
              fill: Math.fround(random()),
              offset: { x: index - 1, y: 0 },
              content: { contentId: `c${index}`, revision: 1, width: 3, height: 2 },
            })
          );
        }
        const frame = { x: -1, y: 0, width: 5, height: 2 };
        const through = mustOk(run({ document: doc11(nodes), contents, frame }));
        const isolated = mustOk(run({ document: doc11(asIsolated(nodes)), contents, frame }));
        expect(Array.from(through.pixels)).toEqual(Array.from(isolated.pixels));
      }
    }
  });

  it('freezes the cross-fade so k = 1 is exact: the no-snapshot path and an all-ones mask give identical bits', () => {
    // D0 = opaque white; the child is opaque with red 1e-30, so D1.red = 1e-30. A difference form
    // D0 + (D1 - D0) * k would round 1e-30 - 1 to -1 and give 0; D0 * (1 - k) + D1 * k gives 1e-30 exactly.
    const tiny = Math.fround(1e-30);
    const contents = { back: solid(1, 1, [1, 1, 1, 1]), c: row([[tiny, 0, 0, 1]]) };
    const nodes = (mask: RawNode['mask']) => [
      leaf11('back'),
      group11('p', { order: 1, isolation: 'pass-through', mask }),
      leaf11('c', { parentId: 'p' }),
    ];
    const plain = mustOk(run({ document: doc11(nodes(null)), contents, frame: row1(1) }));
    const masked = mustOk(
      run({
        document: doc11(nodes({ assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 1 })),
        contents,
        masks: { m: maskOf([[1]]) },
        frame: row1(1),
      })
    );
    expect(plain.scratch.surfacesAllocated).toBe(0);
    expect(masked.scratch.surfacesAllocated).toBe(1);
    expect(Array.from(plain.pixels)).toEqual([tiny, 0, 0, 1]);
    expect(Array.from(masked.pixels)).toEqual(Array.from(plain.pixels));
  });

  it('equals an isolated group within Float32 rounding on an opaque backdrop (source-over is associative)', () => {
    const random = prng(12);
    let maxDifference = 0;
    for (let trial = 0; trial < 50; trial += 1) {
      const contents = { back: noise(4, 1, random), a: noise(4, 1, random), b: noise(4, 1, random) };
      const nodes = [
        leaf11('back', { content: { contentId: 'back', revision: 1, width: 4, height: 1 } }),
        group11('p', { order: 1, isolation: 'pass-through', opacity: Math.fround(random()) }),
        leaf11('a', {
          parentId: 'p',
          opacity: Math.fround(random()),
          content: { contentId: 'a', revision: 1, width: 4, height: 1 },
        }),
        leaf11('b', { parentId: 'p', order: 1, content: { contentId: 'b', revision: 1, width: 4, height: 1 } }),
      ];
      const through = mustOk(run({ document: doc11(nodes), contents, frame: row1(4) })).pixels;
      const isolated = mustOk(run({ document: doc11(asIsolated(nodes)), contents, frame: row1(4) })).pixels;
      through.forEach((value, index) => (maxDifference = Math.max(maxDifference, Math.abs(value - isolated[index]))));
    }
    expect(maxDifference).toBeLessThan(1e-6);
  });
});

describe('isolated-group behaviour is unchanged', () => {
  it('renders a 1.0 document and the same document lifted to 1.1 (clipped: false) byte-identically', () => {
    const random = prng(21);
    for (let trial = 0; trial < 30; trial += 1) {
      const contents = { a: noise(3, 2, random), b: noise(2, 2, random), c: noise(3, 1, random) };
      const masks = {
        m: maskOf([
          [1, 0.5],
          [0.25, 0],
        ]),
      };
      const nodes: RawNode[] = [
        group('g', {
          opacity: Math.fround(random()),
          mask: { assetId: 'm', revision: 1, frame: 'node', origin: { x: 0, y: 0 }, outside: 1 },
        }),
        leaf('a', { parentId: 'g', content: { contentId: 'a', revision: 1, width: 3, height: 2 } }),
        group('h', { parentId: 'g', order: 1, opacity: Math.fround(random()) }),
        leaf('b', {
          parentId: 'h',
          fill: Math.fround(random()),
          content: { contentId: 'b', revision: 1, width: 2, height: 2 },
          offset: { x: 1, y: 0 },
        }),
        leaf('c', {
          order: 1,
          opacity: Math.fround(random()),
          content: { contentId: 'c', revision: 1, width: 3, height: 1 },
        }),
      ];
      const frame = { x: 0, y: 0, width: 4, height: 2 };
      const v10 = mustOk(run({ document: doc(nodes), contents, masks, frame }));
      const lifted = nodes.map((node) => ({ ...node, clipped: false }));
      const v11 = mustOk(run({ document: doc11(lifted), contents, masks, frame }));
      expect(Array.from(v11.pixels)).toEqual(Array.from(v10.pixels));
      expect(v11.scratch).toEqual(v10.scratch);
      // And the oracle agrees with both (it restates S01 for documents without 1.1 structures).
      expect(Array.from(clipOracle(doc11(lifted), contents, masks, frame))).toEqual(Array.from(v10.pixels));
    }
  });
});

describe('scratch accounting', () => {
  it('counts a clip unit with a leaf base as one surface and with a group base as two', () => {
    const leafBase = mustOk(
      run({
        document: doc11([leaf11('base'), leaf11('c', { order: 1, clipped: true })]),
        contents: { base: solid(1, 1, BLUE), c: solid(1, 1, RED) },
        frame: row1(1),
      })
    );
    expect(leafBase.scratch.surfacesAllocated).toBe(1);
    const groupBase = mustOk(
      run({
        document: doc11([group11('g'), leaf11('b', { parentId: 'g' }), leaf11('c', { order: 1, clipped: true })]),
        contents: { b: solid(1, 1, BLUE), c: solid(1, 1, RED) },
        frame: row1(1),
      })
    );
    expect(groupBase.scratch.surfacesAllocated).toBe(2);
  });

  it('stacks surfaces: a clipped group inside a pass-through group under a group base', () => {
    // p (snapshot, depth 0) > unit with group base gb (depth 1) + stack (depth 2) > clipped group cg (depth 3)
    const input: Case = {
      document: doc11([
        leaf11('back'),
        group11('p', { order: 1, isolation: 'pass-through', opacity: 0.5 }),
        group11('gb', { parentId: 'p' }),
        leaf11('b', { parentId: 'gb' }),
        group11('cg', { parentId: 'p', order: 1, clipped: true }),
        leaf11('c', { parentId: 'cg' }),
      ]),
      contents: { back: solid(1, 1, GREEN), b: solid(1, 1, BLUE), c: solid(1, 1, RED) },
      frame: row1(2),
    };
    const result = mustOk(run(input));
    expect(result.scratch.surfacesAllocated).toBe(4);
    expect(run(input, 4 * frameBytes(2, 1)).ok).toBe(true);
    expect(refusedWith(run(input, 4 * frameBytes(2, 1) - 1))).toEqual([['scratch-budget-exceeded', null]]);
    expect(Array.from(result.pixels.subarray(0, 4))).toEqual(
      Array.from(clipOracle(input.document as { nodes: unknown[] }, input.contents, {}, input.frame).subarray(0, 4))
    );
  });

  it('reuses surfaces across sibling units', () => {
    const result = mustOk(
      run({
        document: doc11([
          leaf11('b1'),
          leaf11('c1', { order: 1, clipped: true }),
          leaf11('b2', { order: 2 }),
          leaf11('c2', { order: 3, clipped: true }),
        ]),
        contents: { b1: solid(1, 1, BLUE), c1: solid(1, 1, RED), b2: solid(1, 1, BLUE), c2: solid(1, 1, GREEN) },
        frame: row1(1),
      })
    );
    expect(result.scratch.surfacesAllocated).toBe(1);
    expect(Array.from(result.pixels)).toEqual([0, 1, 0, 1]);
  });

  it('treats a group whose only visible children are clipped onto a hidden base as empty', () => {
    // Clipped members never draw without their base, so they cannot make their group contribute: no scratch, and
    // the group's own (unevaluated) blend mode is not capability-checked because the group is not drawn.
    const result = mustOk(
      run(
        {
          document: doc11([
            group11('g', { blendMode: 'screen' }),
            leaf11('base', { parentId: 'g', visible: false }),
            leaf11('c', { parentId: 'g', order: 1, clipped: true }),
          ]),
          contents: { base: solid(1, 1, BLUE), c: solid(1, 1, RED) },
          frame: row1(1),
        },
        0
      )
    );
    expect(result.scratch.surfacesAllocated).toBe(0);
    expect(Array.from(result.pixels)).toEqual([0, 0, 0, 0]);
  });

  it('needs no scratch for a unit whose base is hidden', () => {
    const result = mustOk(
      run(
        {
          document: doc11([
            leaf11('base', { visible: false }),
            group11('c', { order: 1, clipped: true }),
            leaf11('x', { parentId: 'c' }),
          ]),
          contents: { base: solid(1, 1, BLUE), x: solid(1, 1, RED) },
          frame: row1(1),
        },
        0
      )
    );
    expect(result.scratch.surfacesAllocated).toBe(0);
    expect(Array.from(result.pixels)).toEqual([0, 0, 0, 0]);
  });
});

describe('capability and refusals', () => {
  it('refuses a non-Normal blend mode on a drawn clipped member and on a drawn base', () => {
    const contents = { base: solid(1, 1, BLUE), c: solid(1, 1, RED) };
    expect(
      refusedWith(
        run({
          document: doc11([leaf11('base'), leaf11('c', { order: 1, clipped: true, blendMode: 'multiply' })]),
          contents,
          frame: row1(1),
        })
      )
    ).toEqual([['unsupported-blend-mode', 'c']]);
    expect(
      refusedWith(
        run({
          document: doc11([leaf11('base', { blendMode: 'screen' }), leaf11('c', { order: 1, clipped: true })]),
          contents,
          frame: row1(1),
        })
      )
    ).toEqual([['unsupported-blend-mode', 'base']]);
  });

  it('does not capability-check a run whose base is hidden: it is not drawn', () => {
    const result = run({
      document: doc11([
        leaf11('base', { visible: false }),
        leaf11('c', { order: 1, clipped: true, blendMode: 'multiply' }),
      ]),
      contents: { base: solid(1, 1, BLUE), c: solid(1, 1, RED) },
      frame: row1(1),
    });
    expect(result.ok).toBe(true);
  });

  it('never publishes a snapshot of an invalid clip structure, and pins hidden run members too', () => {
    const contents = { c: solid(1, 1, RED), base: solid(1, 1, BLUE) };
    const invalid = pinTopologySnapshot({
      document: doc11([leaf11('c', { clipped: true })]),
      frame: row1(1),
      contents,
      masks: {},
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.ok ? [] : invalid.refusals.map((entry) => entry.code)).toEqual(['clip-without-base']);
    const missing = pinTopologySnapshot({
      document: doc11([leaf11('base'), leaf11('c', { order: 1, clipped: true, visible: false })]),
      frame: row1(1),
      contents: { base: contents.base },
      masks: {},
    });
    expect(missing.ok ? [] : missing.refusals.map((entry) => [entry.code, entry.nodeId])).toEqual([
      ['missing-content', 'c'],
    ]);
  });

  it('does not mutate any input', () => {
    const input = randomCase(77);
    const document = JSON.parse(JSON.stringify(input.document));
    const pixelCopies = Object.fromEntries(
      Object.entries(input.contents).map(([id, raster]) => [id, Array.from(raster.pixels)])
    );
    const maskCopies = Object.fromEntries(
      Object.entries(input.masks ?? {}).map(([id, raster]) => [id, Array.from(raster.coverage)])
    );
    mustOk(run(input));
    expect(input.document).toEqual(document);
    for (const [id, raster] of Object.entries(input.contents))
      expect(Array.from(raster.pixels)).toEqual(pixelCopies[id]);
    for (const [id, raster] of Object.entries(input.masks ?? {}))
      expect(Array.from(raster.coverage)).toEqual(maskCopies[id]);
  });

  it('is not affected by caller mutation after pinning', () => {
    const contents = { base: solid(1, 1, [1, 1, 1, 0.5]), c: solid(1, 1, RED) };
    const pinned = pinTopologySnapshot({
      document: doc11([leaf11('base'), leaf11('c', { order: 1, clipped: true })]),
      frame: row1(1),
      contents,
      masks: {},
    });
    if (!pinned.ok) throw new Error('pin refused');
    contents.base.pixels.fill(1);
    const result = mustOk(evaluateTopology(pinned.value, { scratchBudgetBytes: BIG_BUDGET }));
    expect(Array.from(result.pixels)).toEqual([0.5, 0, 0, 0.5]);
  });
});
