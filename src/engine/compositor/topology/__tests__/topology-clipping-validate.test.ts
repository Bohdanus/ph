/**
 * PEWORK-116 (PH-30-S02): validation of the version 1.1 contract (clipping and pass-through), ADR 0007.
 */
import { describe, expect, it } from 'vitest';
import { clipBindingChanges } from '../clipping.ts';
import type { TopologyResult } from '../types.ts';
import { validateTopology, type ValidatedTopology } from '../validate.ts';
import { doc11, group11, leaf11 } from './clip-corpus.ts';
import { doc, group, leaf, prng, type RawNode } from './fixtures.ts';

const codes = (result: TopologyResult<unknown>) =>
  result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.nodeId]);

const mustValidate = (nodes: readonly RawNode[]): ValidatedTopology => {
  const result = validateTopology(doc11(nodes));
  if (!result.ok) throw new Error(`expected valid, got ${JSON.stringify(result.refusals)}`);
  return result.value;
};

describe('version 1.1 is an additive minor revision', () => {
  it('reads minor 1 and keeps it in the frozen copy, with clipped on every node', () => {
    const topology = mustValidate([leaf11('a'), leaf11('b', { order: 1, clipped: true })]);
    expect(topology.document.minor).toBe(1);
    expect(topology.document.version).toBe(1);
    expect(topology.nodesById.b.clipped).toBe(true);
    expect(topology.nodesById.a.clipped).toBe(false);
  });

  it('leaves a 1.0 document exactly as S01 read it: no minor, no clipped key, empty clip index', () => {
    const result = validateTopology(doc([leaf('a')]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect('minor' in result.value.document).toBe(false);
    expect('clipped' in result.value.nodesById.a).toBe(false);
    expect(result.value.clipBaseOf).toEqual({});
    expect(result.value.clipRunOf).toEqual({});
  });

  it('refuses a 1.0 document that uses 1.1 structures (S01 refusals unchanged)', () => {
    expect(codes(validateTopology(doc([leaf('a', { clipped: false })])))).toEqual([['unsupported-structure', 'a']]);
    expect(codes(validateTopology(doc([group('g', { isolation: 'pass-through' })])))).toEqual([
      ['unsupported-structure', 'g'],
    ]);
  });

  it('refuses an unknown minor as unsupported-version and a non-numeric one as malformed', () => {
    expect(codes(validateTopology({ version: 1, minor: 2, nodes: [] }))).toEqual([['unsupported-version', null]]);
    expect(codes(validateTopology({ version: 1, minor: 0, nodes: [] }))).toEqual([['unsupported-version', null]]);
    expect(codes(validateTopology({ version: 1, minor: '1', nodes: [] }))).toEqual([['malformed', null]]);
    expect(codes(validateTopology({ version: 2, minor: 1, nodes: [] }))).toEqual([['unsupported-version', null]]);
  });

  it('requires a boolean clipped flag on every 1.1 node, never defaulting it', () => {
    expect(codes(validateTopology(doc11([leaf('a')])))).toEqual([['malformed', 'a']]);
    expect(codes(validateTopology(doc11([leaf11('a', { clipped: 1 })])))).toEqual([['malformed', 'a']]);
  });
});

describe('pass-through shape refusals', () => {
  it('refuses pass-through on a leaf, in either spelling', () => {
    expect(codes(validateTopology(doc11([leaf11('a', { blendMode: 'pass-through' })])))).toEqual([
      ['pass-through-on-leaf', 'a'],
    ]);
    expect(codes(validateTopology(doc11([leaf11('a', { isolation: 'pass-through' })])))).toEqual([
      ['pass-through-on-leaf', 'a'],
    ]);
  });

  it('still reports other problems on a pass-through leaf, including a non-pass-through isolation key', () => {
    expect(
      codes(validateTopology(doc11([leaf11('a', { blendMode: 'pass-through', isolation: 'isolated', opacity: 2 })])))
    ).toEqual([
      ['pass-through-on-leaf', 'a'],
      ['unsupported-structure', 'a'],
      ['malformed', 'a'],
    ]);
  });

  it('refuses pass-through spelled as a group blend mode, and a pass-through group with its own blend mode', () => {
    expect(codes(validateTopology(doc11([group11('g', { blendMode: 'pass-through' })])))).toEqual([
      ['unsupported-structure', 'g'],
    ]);
    expect(
      codes(validateTopology(doc11([group11('g', { isolation: 'pass-through', blendMode: 'multiply' })])))
    ).toEqual([['unsupported-structure', 'g']]);
  });

  it('refuses a clipped pass-through group', () => {
    const nodes = [leaf11('base'), group11('p', { order: 1, isolation: 'pass-through', clipped: true })];
    expect(codes(validateTopology(doc11(nodes)))).toEqual([['clipped-pass-through', 'p']]);
  });

  it('refuses a pass-through group as a clipping base, naming the base once', () => {
    const nodes = [
      group11('p', { isolation: 'pass-through' }),
      leaf11('a', { order: 1, clipped: true }),
      leaf11('b', { order: 2, clipped: true }),
    ];
    expect(codes(validateTopology(doc11(nodes)))).toEqual([['pass-through-clip-base', 'p']]);
  });

  it('accepts a pass-through group that is neither clipped nor a base, and isolated groups as bases', () => {
    const topology = mustValidate([
      group11('p', { isolation: 'pass-through' }),
      group11('g', { order: 1 }),
      leaf11('c', { order: 2, clipped: true }),
    ]);
    expect(topology.nodesById.p).toMatchObject({ kind: 'group', isolation: 'pass-through' });
    expect(topology.clipBaseOf.c).toBe('g');
  });
});

describe('clip runs and their bases', () => {
  it('binds each clipped node to the nearest unclipped sibling below it', () => {
    const topology = mustValidate([
      leaf11('a'),
      leaf11('b', { order: 1, clipped: true }),
      leaf11('c', { order: 2, clipped: true }),
      leaf11('d', { order: 3 }),
      leaf11('e', { order: 4, clipped: true }),
    ]);
    expect({ ...topology.clipBaseOf }).toEqual({ b: 'a', c: 'a', e: 'd' });
    expect({ ...topology.clipRunOf }).toEqual({ a: ['b', 'c'], d: ['e'] });
    expect(Object.isFrozen(topology.clipRunOf.a)).toBe(true);
    expect(Object.isFrozen(topology.clipBaseOf)).toBe(true);
  });

  it('binds by order, not by array position', () => {
    const nodes = [leaf11('top', { order: 9, clipped: true }), leaf11('base', { order: -3 })];
    expect(mustValidate(nodes).clipBaseOf.top).toBe('base');
    expect(mustValidate([...nodes].reverse()).clipRunOf.base).toEqual(['top']);
  });

  it('never crosses a parent: a clipped first child has no base, even with a sibling of its parent below', () => {
    const nodes = [leaf11('below'), group11('g', { order: 1 }), leaf11('c', { parentId: 'g', clipped: true })];
    expect(codes(validateTopology(doc11(nodes)))).toEqual([['clip-without-base', 'c']]);
  });

  it('refuses every member of a bottom run, in input order, and is not silently unclipped', () => {
    const nodes = [
      leaf11('y', { order: 1, clipped: true }),
      leaf11('x', { order: 0, clipped: true }),
      leaf11('base', { order: 2 }),
    ];
    expect(codes(validateTopology(doc11(nodes)))).toEqual([
      ['clip-without-base', 'y'],
      ['clip-without-base', 'x'],
    ]);
  });

  it('counts a hidden sibling as a base: hiding is evaluation, not structure', () => {
    const topology = mustValidate([leaf11('base', { visible: false }), leaf11('c', { order: 1, clipped: true })]);
    expect(topology.clipBaseOf.c).toBe('base');
  });

  it('lets a group be clipped, and nests runs inside it', () => {
    const topology = mustValidate([
      leaf11('base'),
      group11('g', { order: 1, clipped: true }),
      leaf11('inner-base', { parentId: 'g' }),
      leaf11('inner', { parentId: 'g', order: 1, clipped: true }),
    ]);
    expect({ ...topology.clipBaseOf }).toEqual({ g: 'base', inner: 'inner-base' });
  });

  it('runs clip checks only after the reference phase passed', () => {
    const nodes = [leaf11('c', { clipped: true, parentId: 'missing' }), leaf11('d', { clipped: true, order: 1 })];
    expect(codes(validateTopology(doc11(nodes)))).toEqual([['dangling-parent', 'c']]);
  });

  it('validates a 20,000-node alternating run structure in linear time', () => {
    const nodes: RawNode[] = [];
    for (let index = 0; index < 20_000; index += 1) {
      nodes.push(leaf11(`n${index}`, { order: index, clipped: index % 3 !== 0 }));
    }
    const started = performance.now();
    const topology = mustValidate(nodes);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(topology.clipRunOf.n0).toEqual(['n1', 'n2']);
    expect(Object.keys(topology.clipBaseOf)).toHaveLength(13_333);
  });

  it('derives the same runs for any permutation of the nodes array', () => {
    const nodes = [
      leaf11('a'),
      leaf11('b', { order: 1, clipped: true }),
      group11('g', { order: 2 }),
      leaf11('c', { order: 3, clipped: true }),
      leaf11('d', { parentId: 'g' }),
      leaf11('e', { parentId: 'g', order: 1, clipped: true }),
    ];
    const reference = mustValidate(nodes);
    const random = prng(7);
    for (let trial = 0; trial < 10; trial += 1) {
      const shuffled = [...nodes].sort(() => random() - 0.5);
      const topology = mustValidate(shuffled);
      expect({ ...topology.clipBaseOf }).toEqual({ ...reference.clipBaseOf });
      expect({ ...topology.clipRunOf }).toEqual({ ...reference.clipRunOf });
    }
  });
});

describe('clipBindingChanges: reorder and delete consequences are reported, never silent', () => {
  const before = mustValidate([
    leaf11('a'),
    leaf11('base', { order: 1 }),
    leaf11('c1', { order: 2, clipped: true }),
    leaf11('c2', { order: 3, clipped: true }),
  ]);

  it('reports nothing for an edit that keeps every binding', () => {
    const after = mustValidate([
      leaf11('a', { opacity: 0.5 }),
      leaf11('base', { order: 1, visible: false }),
      leaf11('c1', { order: 2, clipped: true }),
      leaf11('c2', { order: 3, clipped: true }),
    ]);
    expect(clipBindingChanges(before, after)).toEqual([]);
  });

  it('reports the run rebinding to the next base below when its base is deleted', () => {
    const after = mustValidate([
      leaf11('a'),
      leaf11('c1', { order: 2, clipped: true }),
      leaf11('c2', { order: 3, clipped: true }),
    ]);
    expect(clipBindingChanges(before, after)).toEqual([
      { nodeId: 'c1', before: 'base', after: 'a' },
      { nodeId: 'c2', before: 'base', after: 'a' },
    ]);
  });

  it('reports a base moved away from its run, and the run released', () => {
    const moved = mustValidate([
      leaf11('a'),
      leaf11('base', { order: 9 }),
      leaf11('c1', { order: 2, clipped: true }),
      leaf11('c2', { order: 3, clipped: true }),
    ]);
    expect(clipBindingChanges(before, moved).map((change) => [change.nodeId, change.after])).toEqual([
      ['c1', 'a'],
      ['c2', 'a'],
    ]);
    const released = mustValidate([
      leaf11('a'),
      leaf11('base', { order: 1 }),
      leaf11('c1', { order: 2 }),
      leaf11('c2', { order: 3, clipped: true }),
    ]);
    expect(clipBindingChanges(before, released)).toEqual([
      { nodeId: 'c1', before: 'base', after: null },
      { nodeId: 'c2', before: 'base', after: 'c1' },
    ]);
  });

  it('reports a node newly clipped, and ignores added and deleted nodes', () => {
    const after = mustValidate([
      leaf11('base', { order: 1 }),
      leaf11('c1', { order: 2, clipped: true }),
      leaf11('c2', { order: 3, clipped: true }),
      leaf11('new', { order: 4, clipped: true }),
      leaf11('a', { order: 5, clipped: true }),
    ]);
    expect(clipBindingChanges(before, after)).toEqual([{ nodeId: 'a', before: null, after: 'base' }]);
  });

  it('compares a 1.0 document as having no clipping', () => {
    const flat = validateTopology(doc([leaf('a'), leaf('base', { order: 1 })]));
    if (!flat.ok) throw new Error('flat document refused');
    // c1 and c2 do not exist in the flat document: an added node is not a rebinding.
    expect(clipBindingChanges(flat.value, before)).toEqual([]);
    const flatWithRun = validateTopology(doc([leaf('a'), leaf('base', { order: 1 }), leaf('c1', { order: 2 })]));
    if (!flatWithRun.ok) throw new Error('flat document refused');
    expect(clipBindingChanges(flatWithRun.value, before)).toEqual([{ nodeId: 'c1', before: null, after: 'base' }]);
  });
});
