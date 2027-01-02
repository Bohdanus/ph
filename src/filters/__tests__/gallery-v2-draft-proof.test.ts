import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import {
  applyFilterStackV2,
  normalizeFilterStackV2,
  readStoredFilterStack,
  runFilterCpu,
  type FilterStackV2,
} from '../filter-contract.ts';
import { FILTER_CATALOG } from '../filter-gallery-catalog.ts';
import { getFilterDefinition } from '../filter-registry.ts';
import {
  addFilter,
  applyFilterStackCpu,
  MAX_FILTER_STACK_LENGTH,
  moveFilter,
  removeFilter,
  setFilterEnabled,
  type FilterStack,
} from '../filter-stack.ts';
import {
  createGalleryV2Draft,
  editGalleryV2Draft,
  prepareGalleryV2Apply,
  readGalleryV2Draft,
  upgradeGalleryV1EditorDraft,
  type GalleryV2DraftIntent,
} from './gallery-v2-draft-proof.ts';

const invertType = 'adjustment.invert' as const;
const entry = (id: string, enabled = true) => ({ id, type: invertType, algo: 1, enabled, params: {} });
const v2 = (filters: FilterStackV2['filters'] = []): FilterStackV2 => ({ version: 2, edge: 'clamp', filters });
const v1 = (ids: string[]): FilterStack => ({
  version: 1,
  filters: ids.map((id) => ({ id, type: invertType, enabled: true })),
});
const accepted = <T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
};
const mutate = (draft: FilterStackV2, intent: GalleryV2DraftIntent) =>
  accepted(editGalleryV2Draft(draft, intent)).draft;
const add = (draft: FilterStackV2, id: string) => mutate(draft, { kind: 'add', id, type: invertType });
const first = (draft: FilterStackV2) => draft.filters[0];
const ids = (draft: FilterStackV2) => draft.filters.map(({ id }) => id);
const forged = (input: unknown) => input as GalleryV2DraftIntent;

describe('isolated Gallery V2 draft contract (PEWORK-2202)', () => {
  it('creates an empty fresh immutable V2 draft; does not change the derived catalog', () => {
    const before = JSON.stringify(FILTER_CATALOG);
    const a = createGalleryV2Draft();
    const b = createGalleryV2Draft();
    assert.deepEqual(a, v2());
    assert.notEqual(a, b);
    assert.notEqual(a.filters, b.filters);
    assert.ok(Object.isFrozen(a) && Object.isFrozen(a.filters));
    assert.deepEqual(
      FILTER_CATALOG.filter(({ available }) => available).map(({ type }) => type),
      [invertType]
    );
    assert.equal(JSON.stringify(FILTER_CATALOG), before);
  });

  it('opens a validated V2 snapshot without leaking the caller-owned stack or params', () => {
    const raw = { version: 2, edge: 'clamp', filters: [entry('a')] };
    const draft = accepted(readGalleryV2Draft(raw)).draft;
    assert.deepEqual(draft, v2([entry('a')]));
    assert.notEqual(draft.filters[0], raw.filters[0]);
    assert.notEqual(draft.filters[0].params, raw.filters[0].params);
    raw.filters[0].id = 'edited-outside';
    raw.filters[0].enabled = false;
    Object.assign(raw.filters[0].params, { bogus: 42 });
    raw.filters.push(entry('b'));
    assert.deepEqual(draft, v2([entry('a')]));
    assert.ok(Object.isFrozen(draft) && Object.isFrozen(draft.filters));
    assert.ok(Object.isFrozen(first(draft)) && Object.isFrozen(first(draft).params));
  });

  it('requires explicit V1 editor-draft upgrade, preserving the original History data and its format', () => {
    const historyV1 = {
      version: 1,
      filters: [
        { id: 'legacy', type: invertType },
        { id: 'b', type: invertType, enabled: false },
      ],
    };
    const original = JSON.stringify(historyV1);
    assert.deepEqual(readGalleryV2Draft(historyV1), { ok: false, reason: 'wrong-version' });
    assert.deepEqual(prepareGalleryV2Apply(historyV1, { isBedrock: false }), { ok: false, reason: 'wrong-version' });
    assert.deepEqual(upgradeGalleryV1EditorDraft(v2()), { ok: false, reason: 'wrong-version' });
    const newDraft = accepted(upgradeGalleryV1EditorDraft(historyV1)).draft;
    assert.deepEqual(newDraft, v2([entry('legacy'), entry('b', false)]));
    const changed = mutate(newDraft, { kind: 'set-enabled', id: 'b', enabled: true });
    assert.deepEqual(changed, v2([entry('legacy'), entry('b')]));
    assert.equal(JSON.stringify(historyV1), original);
    assert.deepEqual(readStoredFilterStack(historyV1), {
      version: 1,
      filters: [
        { id: 'legacy', type: invertType, enabled: true },
        { id: 'b', type: invertType, enabled: false },
      ],
    });
  });

  it('keeps stable descriptors through add, disable, move by stable id, enable and remove', () => {
    const a = add(createGalleryV2Draft(), 'a');
    const b = add(a, 'b');
    const c = mutate(b, { kind: 'set-enabled', id: 'b', enabled: false });
    const d = mutate(c, { kind: 'move', id: 'b', to: -10 });
    const e = mutate(d, { kind: 'set-enabled', id: 'b', enabled: true });
    const f = mutate(e, { kind: 'remove', id: 'a' });
    assert.deepEqual(a, v2([entry('a')]));
    assert.deepEqual(b, v2([entry('a'), entry('b')]));
    assert.deepEqual(c, v2([entry('a'), entry('b', false)]));
    assert.deepEqual(d, v2([entry('b', false), entry('a')]));
    assert.deepEqual(e, v2([entry('b'), entry('a')]));
    assert.deepEqual(f, v2([entry('b')]));
    assert.deepEqual(mutate(f, { kind: 'remove', id: 'b' }), v2());
    assert.deepEqual(readStoredFilterStack(JSON.parse(JSON.stringify(d))), d);
    assert.deepEqual(first(a), entry('a'));
  });

  it('clamps a whole-number destination like V1, and marks valid no-ops without an edit', () => {
    const original = add(add(add(createGalleryV2Draft(), 'a'), 'b'), 'c');
    assert.deepEqual(ids(mutate(original, { kind: 'move', id: 'b', to: 999 })), ['a', 'c', 'b']);
    assert.deepEqual(ids(mutate(original, { kind: 'move', id: 'c', to: -999 })), ['c', 'a', 'b']);
    for (const intent of [
      { kind: 'set-enabled', id: 'a', enabled: true },
      { kind: 'move', id: 'a', to: -999 },
      { kind: 'move', id: 'b', to: 1 },
    ] as const) {
      const result = accepted(editGalleryV2Draft(original, intent));
      assert.equal(result.changed, false);
      assert.deepEqual(result.draft, original);
    }
  });

  it('refuses invalid/stale intents atomically instead of normalising garbage into an edit', () => {
    const original = add(add(createGalleryV2Draft(), 'a'), 'b');
    const source = JSON.stringify(original);
    const cases: { input: unknown; reason: string }[] = [
      { input: null, reason: 'invalid-intent' },
      { input: { kind: 'remove', id: 'missing' }, reason: 'missing-entry' },
      { input: { kind: 'move', id: 'missing', to: 0 }, reason: 'missing-entry' },
      { input: { kind: 'set-enabled', id: 'missing', enabled: false }, reason: 'missing-entry' },
      { input: { kind: 'set-enabled', id: 'a', enabled: 'false' }, reason: 'invalid-intent' },
      { input: { kind: 'add', id: 'a', type: invertType }, reason: 'duplicate-id' },
      { input: { kind: 'add', id: '', type: invertType }, reason: 'invalid-intent' },
      { input: { kind: 'add', id: 'x'.repeat(65), type: invertType }, reason: 'invalid-intent' },
      { input: { kind: 'add', id: 'c', type: invertType, algo: 99 }, reason: 'invalid-intent' },
      { input: { kind: 'add', id: 'c', type: 'not.registered' }, reason: 'unavailable-filter' },
      { input: { kind: 'set-params', id: 'a', params: {} }, reason: 'invalid-intent' },
      { input: Object.create({ kind: 'remove', id: 'a' }), reason: 'invalid-intent' },
      { input: { kind: 'remove', id: 'a', [Symbol('extra')]: true }, reason: 'invalid-intent' },
    ];
    for (const value of [NaN, Infinity, -Infinity, 0.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      cases.push({ input: { kind: 'move', id: 'b', to: value }, reason: 'invalid-intent' });
    }
    let getterReads = 0;
    cases.push({
      input: {
        kind: 'remove',
        get id() {
          getterReads++;
          return 'a';
        },
      },
      reason: 'invalid-intent',
    });
    for (const { input, reason } of cases) {
      const result = editGalleryV2Draft(original, forged(input));
      assert.deepEqual(result, { ok: false, reason });
      assert.equal(JSON.stringify(original), source);
      assert.ok(!('draft' in result));
    }
    assert.equal(getterReads, 0);
  });

  it('enforces capacity and permits another fresh id after a legitimate removal', () => {
    let draft = createGalleryV2Draft();
    for (let i = 0; i < MAX_FILTER_STACK_LENGTH; ++i) draft = add(draft, `row-${i}`);
    const original = draft;
    assert.deepEqual(editGalleryV2Draft(original, { kind: 'add', id: 'extra', type: invertType }), {
      ok: false,
      reason: 'capacity',
    });
    draft = mutate(original, { kind: 'remove', id: 'row-0' });
    draft = add(draft, 'extra');
    assert.equal(original.filters.length, MAX_FILTER_STACK_LENGTH);
    assert.equal(draft.filters.length, MAX_FILTER_STACK_LENGTH);
    assert.equal(ids(draft)[0], 'row-1');
    assert.equal(ids(draft).at(-1), 'extra');
  });

  it('refuses malformed/sparse/unknown history and editor rows before normalization can drop them', () => {
    // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
    const sparse = [entry('a'), , entry('b')];
    const bad: [unknown, string][] = [
      [{ ...v2(), filters: sparse }, 'malformed-entry'],
      [v2([entry('a'), entry('a')]), 'duplicate-id'],
      [{ ...v2(), filters: [{ ...entry('a'), algo: 999 }] }, 'unknown-algo'],
      [{ ...v2(), filters: [{ ...entry('a'), type: 'not.registered' }] }, 'unknown-type'],
      [{ ...v2(), filters: [{ ...entry('a'), params: { bogus: 1 } }] }, 'bad-param'],
      [{ ...v2(), filters: [{ ...entry('a'), enabled: 'false' }] }, 'malformed-entry'],
      [{ ...v2(), edge: 'not-an-edge' }, 'unknown-edge'],
      [v2(Array.from({ length: MAX_FILTER_STACK_LENGTH + 1 }, (_, i) => entry(String(i)))), 'too-many-filters'],
    ];
    for (const [invalid, contractCode] of bad) {
      const expected = { ok: false, reason: 'invalid-stack', contractCode };
      assert.deepEqual(readGalleryV2Draft(invalid), expected);
      assert.deepEqual(editGalleryV2Draft(invalid, { kind: 'remove', id: 'a' }), expected);
      assert.deepEqual(prepareGalleryV2Apply(invalid, { isBedrock: false }), expected);
    }
    const invalidV1 = {
      version: 1,
      filters: [
        { id: 'a', type: invertType },
        { id: 'b', type: 'not.registered' },
      ],
    };
    assert.deepEqual(upgradeGalleryV1EditorDraft(invalidV1), {
      ok: false,
      reason: 'invalid-stack',
      contractCode: 'unknown-type',
    });
    // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
    const sparseV1 = { version: 1, filters: [{ id: 'a', type: invertType }, , { id: 'b', type: invertType }] };
    assert.deepEqual(upgradeGalleryV1EditorDraft(sparseV1), {
      ok: false,
      reason: 'invalid-stack',
      contractCode: 'malformed-entry',
    });
  });

  it('keeps every non-available registered descriptor out of the Gallery, even if disabled or otherwise valid', () => {
    const unavailable = [
      'blur.box',
      'blur.gaussian',
      'sharpen.unsharp-mask',
      'other.high-pass',
      'other.fringe-reduction',
      'blur.surface',
      'noise.median',
      'noise.dust-and-scratches',
    ] as const;
    const before = JSON.stringify(FILTER_CATALOG);
    const stable = add(createGalleryV2Draft(), 'existing');
    for (const type of unavailable) {
      const descriptor = normalizeFilterStackV2({ version: 2, filters: [{ id: 'a', type, enabled: false }] });
      assert.equal(descriptor.filters[0].type, type);
      assert.equal(descriptor.filters[0].algo, getFilterDefinition(type).algo);
      assert.deepEqual(readStoredFilterStack(descriptor), descriptor); // legal V2 contract, not legal Gallery
      assert.deepEqual(readGalleryV2Draft(descriptor), { ok: false, reason: 'unavailable-filter' });
      assert.deepEqual(prepareGalleryV2Apply(descriptor, { isBedrock: true }), {
        ok: false,
        reason: 'unavailable-filter',
      });
      assert.deepEqual(editGalleryV2Draft(stable, { kind: 'add', id: 'a', type }), {
        ok: false,
        reason: 'unavailable-filter',
      });
    }
    for (const type of ['blur.surface', 'noise.median', 'noise.dust-and-scratches'] as const) {
      assert.equal(getFilterDefinition(type).execution, 'async-cpu-sliced');
      assert.ok(!FILTER_CATALOG.some((row) => row.type === type));
    }
    assert.deepEqual(stable, v2([entry('existing')]));
    assert.equal(JSON.stringify(FILTER_CATALOG), before);
  });

  it('resolves target edge only in the Apply builder, leaves the draft unchanged and returns a strict candidate', () => {
    const draft = mutate(add(add(createGalleryV2Draft(), 'a'), 'b'), { kind: 'set-enabled', id: 'a', enabled: false });
    const before = JSON.stringify(draft);
    for (const isBedrock of [false, true]) {
      let reads = 0;
      const layer = {
        get isBedrock() {
          reads++;
          return isBedrock;
        },
      };
      assert.equal(reads, 0);
      const prepared = accepted(prepareGalleryV2Apply(draft, layer)).candidate;
      assert.equal(reads, 1);
      assert.deepEqual(prepared, draft);
      assert.notEqual(prepared, draft);
      assert.notEqual(prepared.filters, draft.filters);
      assert.deepEqual(readStoredFilterStack(JSON.parse(JSON.stringify(prepared))), prepared);
      assert.equal(JSON.stringify(draft), before);
    }
  });

  it('preserves the known V1 partial-mask two-Invert replay instead of silently upgrading it', () => {
    const persisted = v1(['a', 'b']);
    const source = Uint8ClampedArray.from([20, 100, 230, 200]);
    const old = source.slice();
    const mask = Uint8Array.of(128);
    const read = readStoredFilterStack(persisted);
    assert.equal(read.version, 1);
    if (read.version !== 1) throw new Error('expected legacy version');
    applyFilterStackCpu(old, read, mask);
    assert.deepEqual([...old], [127, 127, 128, 200]);
    const prepared = accepted(
      prepareGalleryV2Apply(accepted(upgradeGalleryV1EditorDraft(persisted)).draft, { isBedrock: false })
    ).candidate;
    const next = applyFilterStackV2(source, 1, 1, prepared, mask, runFilterCpu);
    assert.deepEqual([...next], [20, 100, 230, 200]);
    assert.notDeepEqual(next, old);
    assert.equal(persisted.version, 1);
    const replayAgain = source.slice();
    applyFilterStackCpu(replayAgain, read, mask);
    assert.deepEqual(replayAgain, old);
  });

  it('retains exact hidden RGB for V2 partial coverage at zero alpha and preserves hard-mask/no-mask equivalence', () => {
    const source = Uint8ClampedArray.from([20, 100, 230, 0, 9, 249, 57, 200, 17, 26, 35, 255]);
    for (const count of [1, 2, 3]) {
      const old = v1(Array.from({ length: count }, (_, i) => String(i)));
      const draft = accepted(upgradeGalleryV1EditorDraft(old)).draft;
      for (const mask of [null, Uint8Array.of(0, 255, 0), Uint8Array.of(255, 0, 255)]) {
        const a = source.slice();
        applyFilterStackCpu(a, old, mask);
        assert.deepEqual(applyFilterStackV2(source, 3, 1, draft, mask, runFilterCpu), a);
      }
    }
    const once = v1(['a']);
    const partial = Uint8Array.of(128, 128, 128);
    const v1Result = source.slice();
    applyFilterStackCpu(v1Result, once, partial);
    const v2Result = applyFilterStackV2(
      source,
      3,
      1,
      accepted(upgradeGalleryV1EditorDraft(once)).draft,
      partial,
      runFilterCpu
    );
    assert.deepEqual([...v2Result.slice(0, 4)], [20, 100, 230, 0]);
    assert.notDeepEqual(v1Result.slice(0, 4), v2Result.slice(0, 4));
    assert.deepEqual(source, Uint8ClampedArray.from([20, 100, 230, 0, 9, 249, 57, 200, 17, 26, 35, 255]));
  });

  it('applies exactly one final selection blend after zero/one/two/three enabled entries on seeded RGBA', () => {
    let seed = 0x883b6fa1;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let trial = 0; trial < 240; ++trial) {
      const count = 1 + (next() % 9);
      const source = Uint8ClampedArray.from({ length: count * 4 }, (_, i) =>
        i % 4 === 3 && next() % 3 === 0 ? 0 : next() & 255
      );
      const mask = Uint8Array.from({ length: count }, () => next() & 255);
      const before = source.slice();
      const maskBefore = mask.slice();
      let draft = createGalleryV2Draft();
      const enabled = trial % 4;
      for (let i = 0; i < 3; i++) {
        const id = String(i);
        draft = add(draft, id);
        if (i >= enabled) draft = mutate(draft, { kind: 'set-enabled', id, enabled: false });
      }
      const result = applyFilterStackV2(source, count, 1, draft, mask, runFilterCpu);
      // Independent integer oracle for Invert-only stack: even parity is identity; an odd parity
      // changes each RGB once, with selection blended once and alpha unchanged.
      const oracle = source.slice();
      if (enabled % 2 !== 0) {
        for (let p = 0; p < count; ++p) {
          const o = 4 * p,
            k = mask[p];
          if (k === 0 || (source[o + 3] === 0 && k !== 255)) continue;
          for (let c = 0; c < 3; ++c) {
            oracle[o + c] = Math.floor((source[o + c] * (255 - k) + (255 - source[o + c]) * k + 127) / 255);
          }
        }
      }
      assert.deepEqual(result, oracle, `seeded trial ${trial}`);
      assert.deepEqual(source, before);
      assert.deepEqual(mask, maskBefore);
    }
  });

  it('matches genuine V1 editor row operations across 9,600 deterministic edit steps, but never changes old snapshots', () => {
    let seed = 0xbe514029;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let trial = 0; trial < 120; ++trial) {
      let old = v1([]);
      let draft = createGalleryV2Draft();
      for (let step = 0; step < 80; ++step) {
        const before = draft;
        const previous = JSON.stringify(before);
        const op = old.filters.length === 0 ? 0 : next() % 4;
        if (op === 0) {
          const id = `${trial}-${step}`;
          if (old.filters.length >= MAX_FILTER_STACK_LENGTH) {
            assert.deepEqual(editGalleryV2Draft(draft, { kind: 'add', id, type: invertType }), {
              ok: false,
              reason: 'capacity',
            });
          } else {
            old = addFilter(old, invertType, id);
            draft = add(draft, id);
          }
        } else {
          const from = next() % old.filters.length;
          const id = old.filters[from].id;
          if (op === 1) {
            old = removeFilter(old, id);
            draft = mutate(draft, { kind: 'remove', id });
          } else if (op === 2) {
            const enabled = next() % 2 === 0;
            old = setFilterEnabled(old, id, enabled);
            draft = mutate(draft, { kind: 'set-enabled', id, enabled });
          } else {
            const to = (next() % (old.filters.length + 6)) - 3;
            old = moveFilter(old, from, to);
            draft = mutate(draft, { kind: 'move', id, to });
          }
        }
        assert.equal(JSON.stringify(before), previous);
        assert.deepEqual(draft, normalizeFilterStackV2(old), `trial ${trial}/step ${step}`);
      }
    }
  });
});
