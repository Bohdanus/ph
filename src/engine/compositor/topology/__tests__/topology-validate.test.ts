import { describe, expect, it } from 'vitest';
import {
  MAX_TOPOLOGY_DEPTH,
  MAX_TOPOLOGY_NODES,
  type TopologyGroupNode,
  type TopologyRefusalCode,
  type TopologyResult,
} from '../types.ts';
import { validateTopology, walkParents, type ValidatedTopology } from '../validate.ts';
import { UNPRINTABLE_THROWN, doc, group, leaf, type RawNode } from './fixtures.ts';

const mustOk = (result: TopologyResult<ValidatedTopology>): ValidatedTopology => {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.refusals)}`);
  return result.value;
};

const codes = (result: TopologyResult<unknown>): [TopologyRefusalCode, string | null][] => {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.nodeId]);
};

const mask = (assetId: string, overrides: RawNode = {}) => ({
  assetId,
  revision: 1,
  frame: 'node',
  origin: { x: 0, y: 0 },
  outside: 0,
  ...overrides,
});

describe('topology validation: accepted documents', () => {
  it('returns a deep frozen copy with children ranked by order, back to front', () => {
    const input = doc([
      leaf('top', { order: 5 }),
      group('g', { order: 1 }),
      leaf('in-g-front', { parentId: 'g', order: 9 }),
      leaf('in-g-back', { parentId: 'g', order: -3 }),
      group('empty', { order: 3, parentId: 'g' }),
      leaf('bottom', { order: 0, mask: mask('m1') }),
    ]);
    const topology = mustOk(validateTopology(input));

    expect(topology.roots).toEqual(['bottom', 'g', 'top']);
    expect(topology.childrenOf.g).toEqual(['in-g-back', 'empty', 'in-g-front']);
    expect(topology.childrenOf.empty).toEqual([]);
    expect(Object.isFrozen(topology.document.nodes)).toBe(true);
    for (const node of topology.document.nodes) {
      expect(Object.isFrozen(node)).toBe(true);
      expect(Object.isFrozen(node.offset)).toBe(true);
      if (node.mask) expect(Object.isFrozen(node.mask.origin)).toBe(true);
      if (node.kind === 'leaf') expect(Object.isFrozen(node.content)).toBe(true);
    }
    expect(Object.isFrozen(topology.childrenOf.g)).toBe(true);
  });

  it('is a copy: changing the input afterwards does not reach the validated document', () => {
    const node = leaf('a');
    const input = doc([node]);
    const topology = mustOk(validateTopology(input));
    (node.offset as { x: number }).x = 7;
    node.opacity = 0.2;
    expect(topology.document.nodes[0].offset.x).toBe(0);
    expect(topology.document.nodes[0].opacity).toBe(1);
  });

  it('does not mutate its input', () => {
    const input = doc([group('g'), leaf('a', { parentId: 'g' })]);
    const before = structuredClone(input);
    validateTopology(input);
    expect(input).toEqual(before);
  });

  it('is independent of node input order', () => {
    const nodes = [group('g', { order: 2 }), leaf('a', { parentId: 'g', order: 1 }), leaf('b', { order: 1 })];
    const forward = mustOk(validateTopology(doc(nodes)));
    const backward = mustOk(validateTopology(doc([...nodes].reverse())));
    expect(backward.roots).toEqual(forward.roots);
    expect(backward.childrenOf.g).toEqual(forward.childrenOf.g);
  });

  it('accepts an empty document and a null-prototype record', () => {
    expect(mustOk(validateTopology(doc([]))).roots).toEqual([]);
    const bare = Object.assign(Object.create(null), leaf('a'));
    expect(mustOk(validateTopology(doc([bare]))).roots).toEqual(['a']);
  });

  it('accepts ids that collide with Object.prototype names', () => {
    const topology = mustOk(
      validateTopology(doc([group('__proto__'), leaf('constructor', { parentId: '__proto__' })]))
    );
    expect(topology.childrenOf['__proto__']).toEqual(['constructor']);
  });

  it(`accepts nesting exactly ${MAX_TOPOLOGY_DEPTH} deep`, () => {
    const nodes: RawNode[] = [];
    for (let level = 0; level < MAX_TOPOLOGY_DEPTH - 1; level += 1) {
      nodes.push(group(`g${level}`, { parentId: level === 0 ? null : `g${level - 1}` }));
    }
    nodes.push(leaf('deep', { parentId: `g${MAX_TOPOLOGY_DEPTH - 2}` }));
    expect(validateTopology(doc(nodes)).ok).toBe(true);
  });
});

describe('topology validation: refusals', () => {
  it('refuses a version it cannot read, and a non-numeric version as malformed', () => {
    expect(codes(validateTopology({ version: 2, nodes: [] }))).toEqual([['unsupported-version', null]]);
    expect(codes(validateTopology({ version: 0, nodes: [] }))).toEqual([['unsupported-version', null]]);
    expect(codes(validateTopology({ version: '1', nodes: [] }))).toEqual([['malformed', null]]);
    expect(codes(validateTopology({ nodes: [] }))).toEqual([['malformed', null]]);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a class instance', new (class Doc {})()],
    ['nodes not an array', { version: 1, nodes: {} }],
    ['a sparse nodes array', { version: 1, nodes: [, leaf('a')] }], // eslint-disable-line no-sparse-arrays
  ])('refuses %s as malformed', (_label, input) => {
    expect(codes(validateTopology(input))[0][0]).toBe('malformed');
  });

  it.each([
    ['opacity above 1', { opacity: 1.5 }],
    ['negative fill', { fill: -0.1 }],
    ['NaN opacity', { opacity: Number.NaN }],
    ['fractional order', { order: 0.5 }],
    ['string visible', { visible: 'yes' }],
    ['a non-string blend mode', { blendMode: 3 }],
    ['content without a size', { content: { contentId: 'a', revision: 1 } }],
    ['content of zero width', { content: { contentId: 'a', revision: 1, width: 0, height: 1 } }],
    [
      'content wider than the coordinate bound',
      { content: { contentId: 'a', revision: 1, width: 2 ** 30 + 1, height: 1 } },
    ],
    ['empty parent id', { parentId: '' }],
    ['non-finite offset', { offset: { x: Infinity, y: 0 } }],
    ['missing content', { content: undefined }],
    ['content without revision', { content: { contentId: 'a' } }],
    ['negative content revision', { content: { contentId: 'a', revision: -1 } }],
    ['mask frame unknown', { mask: mask('m', { frame: 'canvas' }) }],
    ['mask outside not 0/1', { mask: mask('m', { outside: 0.5 }) }],
    ['mask without asset id', { mask: mask('') }],
    ['mask as a string', { mask: 'm' }],
  ])('refuses a leaf with %s as malformed', (_label, overrides) => {
    expect(codes(validateTopology(doc([leaf('a', overrides)])))).toEqual([['malformed', 'a']]);
  });

  it('refuses a node without a usable id, or with a non-string kind, as malformed', () => {
    expect(codes(validateTopology(doc([leaf('')])))).toEqual([['malformed', null]]);
    expect(codes(validateTopology(doc([leaf('a', { kind: 3 })])))).toEqual([['malformed', 'a']]);
    expect(codes(validateTopology(doc([group('g', { isolation: undefined })])))).toEqual([['malformed', 'g']]);
  });

  it('refuses accessors instead of reading them, and survives a hostile proxy', () => {
    const withGetter = leaf('a');
    Object.defineProperty(withGetter, 'opacity', { get: () => 1, enumerable: true });
    expect(codes(validateTopology(doc([withGetter])))[0][0]).toBe('malformed');

    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      }
    );
    expect(codes(validateTopology(hostile))).toEqual([['malformed', null]]);
  });

  it.each([
    ['a clipping flag', leaf('a', { clipping: true })],
    ['an adjustment kind', leaf('a', { kind: 'adjustment' })],
    ['pass-through blending', group('a', { blendMode: 'pass-through' })],
    ['pass-through isolation', group('a', { isolation: 'pass-through' })],
    ['a fractional offset', leaf('a', { offset: { x: 0.5, y: 0 } })],
    ['a rotated offset', leaf('a', { offset: { x: 0, y: 0, rotation: 90 } })],
    ['content on a group', group('a', { content: { contentId: 'a', revision: 1 } })],
    ['isolation on a leaf', leaf('a', { isolation: 'isolated' })],
    ['a linked-mask flag', leaf('a', { mask: mask('m', { linked: true }) })],
    ['a fractional mask origin', leaf('a', { mask: mask('m', { origin: { x: 0, y: 0.25 } }) })],
    [
      'content with a transform',
      leaf('a', { content: { contentId: 'a', revision: 1, width: 1, height: 1, matrix: [] } }),
    ],
    ['a legacy-unknown blend mode', leaf('a', { blendMode: 'plus-lighter' })],
    ['a group Fill below 1', group('a', { fill: 0.5 })],
    ['an offset beyond 2^30', leaf('a', { offset: { x: 2 ** 30 + 1, y: 0 } })],
    ['a negative offset beyond 2^30', leaf('a', { offset: { x: 0, y: -(2 ** 30) - 1 } })],
    ['a mask origin beyond 2^30', leaf('a', { mask: mask('m', { origin: { x: 2 ** 31, y: 0 } }) })],
  ])('refuses %s as unsupported-structure, never dropping it', (_label, node) => {
    expect(codes(validateTopology(doc([node])))).toEqual([['unsupported-structure', 'a']]);
  });

  it('refuses unknown document keys as unsupported-structure', () => {
    expect(codes(validateTopology({ version: 1, nodes: [], guides: [] }))).toEqual([['unsupported-structure', null]]);
  });

  it('reports every shape refusal, in input order', () => {
    const result = validateTopology(doc([leaf('a', { opacity: 2 }), leaf('b'), leaf('c', { clipping: true })]));
    expect(codes(result)).toEqual([
      ['malformed', 'a'],
      ['unsupported-structure', 'c'],
    ]);
  });

  it('refuses a repeated id and stops before reference checks', () => {
    const result = validateTopology(doc([leaf('a'), leaf('a', { order: 1, parentId: 'missing' })]));
    expect(codes(result)).toEqual([['duplicate-id', 'a']]);
  });

  it('refuses a parent that does not exist and a parent that is a leaf', () => {
    expect(codes(validateTopology(doc([leaf('a', { parentId: 'nope' })])))).toEqual([['dangling-parent', 'a']]);
    expect(
      codes(
        validateTopology(
          doc([leaf('p'), leaf('a', { parentId: 'p', content: { contentId: 'x', revision: 1, width: 1, height: 1 } })])
        )
      )
    ).toEqual([['leaf-parent', 'a']]);
  });

  it('refuses two siblings with one order, but not cousins', () => {
    expect(codes(validateTopology(doc([leaf('a', { order: 2 }), leaf('b', { order: 2 })])))).toEqual([
      ['duplicate-order', 'b'],
    ]);
    const cousins = doc([
      group('g1', { order: 0 }),
      group('g2', { order: 1 }),
      leaf('a', { parentId: 'g1', order: 0 }),
      leaf('b', { parentId: 'g2', order: 0 }),
    ]);
    expect(validateTopology(cousins).ok).toBe(true);
  });

  it('refuses shared content and shared mask assets as ambiguous ownership', () => {
    const sharedContent = doc([
      leaf('a'),
      leaf('b', { order: 1, content: { contentId: 'a', revision: 1, width: 1, height: 1 } }),
    ]);
    expect(codes(validateTopology(sharedContent))).toEqual([['ambiguous-ownership', 'b']]);
    const sharedMask = doc([group('g', { mask: mask('m') }), leaf('b', { order: 1, mask: mask('m') })]);
    expect(codes(validateTopology(sharedMask))).toEqual([['ambiguous-ownership', 'b']]);
  });

  it('refuses a self-parent and a longer cycle, each once', () => {
    expect(codes(validateTopology(doc([group('g', { parentId: 'g' })])))).toEqual([['cycle', 'g']]);
    const loop = doc([
      group('a', { parentId: 'c' }),
      group('b', { parentId: 'a' }),
      group('c', { parentId: 'b' }),
      leaf('x', { parentId: 'a', order: 1 }),
    ]);
    expect(codes(validateTopology(loop))).toEqual([['cycle', 'a']]);
  });

  it('refuses a cycle that hangs below a root group', () => {
    const tail = doc([
      group('root'),
      group('a', { parentId: 'b' }),
      group('b', { parentId: 'a' }),
      leaf('l', { parentId: 'a', order: 1 }),
    ]);
    expect(codes(validateTopology(tail))).toEqual([['cycle', 'a']]);
  });

  it(`refuses nesting deeper than ${MAX_TOPOLOGY_DEPTH}`, () => {
    const nodes: RawNode[] = [];
    for (let level = 0; level < MAX_TOPOLOGY_DEPTH; level += 1) {
      nodes.push(group(`g${level}`, { parentId: level === 0 ? null : `g${level - 1}` }));
    }
    nodes.push(leaf('deep', { parentId: `g${MAX_TOPOLOGY_DEPTH - 1}` }));
    expect(codes(validateTopology(doc(nodes)))).toEqual([['depth-exceeded', 'deep']]);
  });
});

describe('topology validation: size, linear cost and refusal order', () => {
  it('accepts an offset of exactly 2^30 and a leaf Fill below 1', () => {
    const nodes = [leaf('a', { offset: { x: 2 ** 30, y: -(2 ** 30) }, fill: 0.25 })];
    expect(validateTopology(doc(nodes)).ok).toBe(true);
  });

  it(`refuses more than ${MAX_TOPOLOGY_NODES} nodes before reading any`, () => {
    const nodes = new Array(MAX_TOPOLOGY_NODES + 1).fill(null);
    expect(codes(validateTopology(doc(nodes)))).toEqual([['too-many-nodes', null]]);
  });

  it('refuses extra own properties on the nodes array, and a nodes array with another prototype', () => {
    const nodes = Object.assign([leaf('a')], { extra: true });
    expect(codes(validateTopology(doc(nodes)))).toEqual([['unsupported-structure', null]]);
    const symbolKeyed = Object.assign([leaf('a')], { [Symbol('s')]: 1 });
    expect(codes(validateTopology(doc(symbolKeyed)))).toEqual([['unsupported-structure', null]]);
    class Nodes extends Array {}
    expect(codes(validateTopology(doc(Nodes.from([leaf('a')]))))).toEqual([['malformed', null]]);
  });

  it('validates the depth refusals of a 20k-node chain', () => {
    const chain: RawNode[] = [];
    const length = 20_000;
    // Listed leaf-first so that every walk starts at the bottom: the quadratic worst case of a naive walk.
    for (let index = length - 1; index >= 0; index -= 1) {
      chain.push(
        index === length - 1
          ? leaf(`n${index}`, { parentId: `n${index - 1}` })
          : group(`n${index}`, { parentId: index === 0 ? null : `n${index - 1}` })
      );
    }
    const result = validateTopology(doc(chain));
    expect(result.ok).toBe(false);
    expect(result.ok ? 0 : result.refusals.length).toBe(length - MAX_TOPOLOGY_DEPTH);
  });

  it('finds a cycle at the top of a 20k-node chain', () => {
    const chain: RawNode[] = [];
    const length = 20_000;
    for (let index = length - 1; index >= 0; index -= 1) {
      // n0's parent is n1: n0 and n1 form a cycle above everything else.
      chain.push(group(`n${index}`, { parentId: index === 0 ? 'n1' : `n${index - 1}`, order: index === 0 ? 1 : 0 }));
    }
    const result = validateTopology(doc(chain));
    expect(codes(result)).toEqual([['cycle', 'n1']]);
  });

  it.each(['chain', 'cycle', 'missing parent'] as const)('settles a reverse %s with linear parent lookups', (shape) => {
    const length = 2_000;
    const nodes: TopologyGroupNode[] = [];
    const nodesById: Record<string, TopologyGroupNode> = Object.create(null);
    const indexOf: Record<string, number> = Object.create(null);
    for (let index = length - 1; index >= 0; index -= 1) {
      const node: TopologyGroupNode = {
        id: `n${index}`,
        kind: 'group',
        isolation: 'isolated',
        parentId:
          index === 0 ? (shape === 'cycle' ? 'n1' : shape === 'missing parent' ? 'missing' : null) : `n${index - 1}`,
        order: 0,
        visible: true,
        opacity: 1,
        fill: 1,
        blendMode: 'source-over',
        offset: { x: 0, y: 0 },
        mask: null,
      };
      indexOf[node.id] = nodes.length;
      nodesById[node.id] = node;
      nodes.push(node);
    }

    let lookups = 0;
    const counted = new Proxy(nodesById, {
      get(target, key, receiver) {
        if (typeof key === 'string' && ++lookups > 2 * length) {
          throw new Error('Parent lookup budget exceeded for ' + shape);
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const { depthOf, cycles } = walkParents(nodes, counted, indexOf);
    expect(lookups).toBeGreaterThan(0);
    expect(lookups).toBeLessThanOrEqual(2 * length);
    if (shape === 'cycle') {
      expect(cycles).toHaveLength(1);
      expect(cycles[0].reportedOn).toBe('n1');
      expect(new Set(cycles[0].members)).toEqual(new Set(['n0', 'n1']));
      expect(depthOf[`n${length - 1}`]).toBe(Infinity);
    } else {
      expect(cycles).toEqual([]);
      if (shape === 'missing parent') {
        expect(Number.isNaN(depthOf.n0)).toBe(true);
        expect(Number.isNaN(depthOf[`n${length - 1}`])).toBe(true);
      } else {
        expect(depthOf.n0).toBe(1);
        expect(depthOf[`n${length - 1}`]).toBe(length);
      }
    }
  });

  it('names a cycle by its member that comes first in input order, not by the node that led to it', () => {
    const nodes = [
      leaf('below', { parentId: 'c', order: 1 }),
      group('b', { parentId: 'c' }),
      group('c', { parentId: 'b' }),
    ];
    expect(codes(validateTopology(doc(nodes)))).toEqual([['cycle', 'b']]);
  });

  it('orders reference refusals by the input index of the node they name', () => {
    const nodes = [
      group('a', { parentId: 'b' }),
      group('b', { parentId: 'a' }),
      leaf('z', { parentId: 'missing' }),
      leaf('y', { order: 0 }),
      leaf('x', { order: 0 }),
    ];
    expect(codes(validateTopology(doc(nodes)))).toEqual([
      ['cycle', 'a'],
      ['dangling-parent', 'z'],
      ['duplicate-order', 'x'],
    ]);
  });

  it('returns the same validated value for a document it already produced', () => {
    const first = validateTopology(doc([leaf('a')]));
    if (!first.ok) throw new Error('refused');
    const again = validateTopology(first.value.document);
    expect(again.ok && again.value).toBe(first.value);
  });
});

describe('a thrown value that cannot be printed', () => {
  it.each(UNPRINTABLE_THROWN)('is refused, not rethrown, when validating throws %s', (_label, thrown) => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw thrown();
        },
      }
    );
    const result = validateTopology(hostile);
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual([['malformed', null]]);
    expect(result.ok ? '' : result.refusals[0].detail).toBe('document could not be read: unprintable thrown value');
  });

  it('keeps the detail of an ordinary thrown Error', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      }
    );
    const result = validateTopology(hostile);
    expect(result.ok ? '' : result.refusals[0].detail).toBe('document could not be read: Error: boom');
  });
});
