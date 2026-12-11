import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  FILTER_REGISTRY,
  getFilterDefinition,
  isRegisteredFilterType,
  registeredFilterTypes,
} from '../filter-registry.ts';
import { FILTER_CATALOG } from '../filter-stack.ts';
import { invertPixels } from '../../tools/invert.ts';

/** PEWORK-241 (FLT-03): what every registry entry promises, checked over the whole registry. */

const defaults = (type: keyof typeof FILTER_REGISTRY) =>
  Object.fromEntries(getFilterDefinition(type).params.map((schema) => [schema.key, schema.default]));

describe('filter registry', () => {
  it('registers Invert and Box Blur, under their stored ids', () => {
    expect(registeredFilterTypes()).toEqual(['adjustment.invert', 'blur.box']);
    expect(isRegisteredFilterType('adjustment.invert')).toBe(true);
    expect(isRegisteredFilterType('toString')).toBe(false);
    expect(isRegisteredFilterType('blur.gaussian')).toBe(false);
  });

  it('keeps every version 1 type, so version 1 history has an entry to read', () => {
    for (const entry of FILTER_CATALOG.filter((candidate) => candidate.available)) {
      expect(isRegisteredFilterType(entry.type), entry.type).toBe(true);
    }
  });

  it.each(registeredFilterTypes())('%s: a sound schema, a halo, and an implementation of its current algo', (type) => {
    const definition = getFilterDefinition(type);
    expect(definition.type).toBe(type);
    expect(definition.label.length).toBeGreaterThan(0);
    expect(definition.menuPath.length).toBeGreaterThan(0);
    expect(['point', 'neighbourhood', 'geometric', 'generator']).toContain(definition.kind);
    expect(new Set(definition.params.map((schema) => schema.key)).size).toBe(definition.params.length);
    for (const schema of definition.params) {
      expect(schema.type).toBe('integer');
      for (const value of [schema.min, schema.max, schema.step, schema.default])
        expect(Number.isSafeInteger(value)).toBe(true);
      expect(schema.step).toBeGreaterThan(0);
      expect(schema.min).toBeLessThanOrEqual(schema.default);
      expect(schema.default).toBeLessThanOrEqual(schema.max);
      expect((schema.default - schema.min) % schema.step).toBe(0);
    }
    // A random filter stores its seed, so replay draws the same numbers.
    if (definition.usesSeed) expect(definition.params.map((schema) => schema.key)).toContain('seed');
    const halo = definition.halo(defaults(type));
    expect(Number.isSafeInteger(halo) && halo >= 0).toBe(true);
    expect(halo === 0).toBe(definition.kind === 'point');
    expect(Object.prototype.hasOwnProperty.call(definition.algorithms, definition.algo)).toBe(true);
  });

  it.each(registeredFilterTypes())(
    '%s: the CPU function returns new pixels of the same size and leaves its input alone',
    (type) => {
      const data = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0, 30, 60, 90, 128, 4, 5, 6, 7]);
      const copy = data.slice();
      const definition = getFilterDefinition(type);
      const out = definition.algorithms[definition.algo].cpu({ width: 2, height: 2, data }, defaults(type), 'clamp');
      expect(out).not.toBe(data);
      expect(out).toHaveLength(data.length);
      expect([...data]).toEqual([...copy]);
    }
  );

  it('Invert algo 1 is version 1’s arithmetic', () => {
    const data = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0, 30, 60, 90, 128]);
    const v1 = data.slice();
    invertPixels(v1, null);
    const definition = getFilterDefinition('adjustment.invert');
    expect([...definition.algorithms[1].cpu({ width: 3, height: 1, data }, {}, 'clamp')]).toEqual([...v1]);
  });

  it('Box Blur reaches as far as its radius', () => {
    expect(getFilterDefinition('blur.box').halo({ radius: 7 })).toBe(7);
  });

  it('decides stored pixels with integer arithmetic only: no engine-dependent Math function', () => {
    // Every module a registered algorithm or the coverage step runs through.
    const modules = ['../filter-registry.ts', '../filter-contract.ts', '../box-blur.ts', '../../tools/invert.ts'];
    for (const module of modules) {
      // Code only: the rule itself is written down in comments.
      const source = readFileSync(fileURLToPath(new URL(module, import.meta.url)), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(
        source.match(/Math\.(exp|expm1|pow|sin|cos|tan|asin|acos|atan2?|log\w*|sqrt|cbrt|hypot|random)\b/g),
        module
      ).toBeNull();
    }
  });
});
