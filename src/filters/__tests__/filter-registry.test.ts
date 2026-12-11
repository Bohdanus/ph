import { createHash } from 'node:crypto';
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
import { gaussianWeights } from '../gaussian.ts';
import { GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER, GAUSSIAN_VERTICAL_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';

/** PEWORK-241 (FLT-03): what every registry entry promises, checked over the whole registry. */

const defaults = (type: keyof typeof FILTER_REGISTRY) =>
  Object.fromEntries(getFilterDefinition(type).params.map((schema) => [schema.key, schema.default]));

describe('filter registry', () => {
  it('registers Invert, Box Blur and Gaussian Blur under their stored ids', () => {
    expect(registeredFilterTypes()).toEqual(['adjustment.invert', 'blur.box', 'blur.gaussian']);
    expect(isRegisteredFilterType('adjustment.invert')).toBe(true);
    expect(isRegisteredFilterType('blur.gaussian')).toBe(true);
    expect(isRegisteredFilterType('toString')).toBe(false);
  });

  it('registers Gaussian for v2 while keeping it unavailable to the v1 Gallery', () => {
    expect(FILTER_CATALOG.find((entry) => entry.type === 'blur.gaussian')).toMatchObject({
      available: false,
      unavailableReason: expect.any(String),
    });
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
      if (schema.type === 'integer') {
        for (const value of [schema.min, schema.max, schema.step, schema.default])
          expect(Number.isSafeInteger(value)).toBe(true);
      } else {
        expect(Number.isSafeInteger(schema.precision) && schema.precision > 0 && schema.precision <= 6).toBe(true);
        const scale = 10 ** schema.precision;
        for (const value of [schema.min, schema.max, schema.step, schema.default]) {
          expect(Number.isSafeInteger(value * scale)).toBe(true);
          expect(Math.round(value * scale) / scale).toBe(value);
        }
      }
      expect(schema.step).toBeGreaterThan(0);
      expect(schema.min).toBeLessThanOrEqual(schema.default);
      expect(schema.default).toBeLessThanOrEqual(schema.max);
      const gridScale = schema.type === 'decimal' ? 10 ** schema.precision : 1;
      expect(((schema.default - schema.min) * gridScale) % (schema.step * gridScale)).toBe(0);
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

  it('Gaussian Blur stores tenths of a pixel and reserves three sigma of halo', () => {
    const definition = getFilterDefinition('blur.gaussian');
    expect(definition.params).toEqual([
      { key: 'radius', type: 'decimal', precision: 1, min: 0.1, max: 64, step: 0.1, default: 1, unit: 'px' },
    ]);
    expect(definition.halo({ radius: 0.1 })).toBe(1);
    expect(definition.halo({ radius: 1.1 })).toBe(4);
    expect(definition.halo({ radius: 64 })).toBe(192);
  });

  it('describes the exact two-pass WebGL2 Gaussian pipeline', () => {
    const gpu = getFilterDefinition('blur.gaussian').algorithms[1].gpu;
    expect(gpu).toMatchObject({
      kind: 'multi-pass',
      backend: 'webgl2',
      intermediateFormat: 'rgba16ui',
      outputFormat: 'rgba8ui',
      weights: { source: 'gaussianWeights', parameter: 'radius', format: 'r32ui', upload: 'texture' },
      passes: [
        {
          program: 'gaussian.horizontal',
          fragmentShader: GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER,
          inputs: [
            { uniform: 'u_source', role: 'source', format: 'rgba8ui' },
            { uniform: 'u_weights', role: 'weights', format: 'r32ui' },
          ],
          targetFormat: 'rgba16ui',
        },
        {
          program: 'gaussian.vertical',
          fragmentShader: GAUSSIAN_VERTICAL_FRAGMENT_SHADER,
          inputs: [
            { uniform: 'u_pass1', role: 'intermediate', format: 'rgba16ui' },
            { uniform: 'u_source', role: 'source', format: 'rgba8ui' },
            { uniform: 'u_weights', role: 'weights', format: 'r32ui' },
          ],
          targetFormat: 'rgba8ui',
        },
      ],
    });
  });

  it('pins the algo 1 weight corpus across the full supported 0.1 px grid', () => {
    const definition = getFilterDefinition('blur.gaussian');
    const digest = createHash('sha256');
    let tableCount = 0;
    let weightCount = 0;
    for (let tenths = 1; tenths <= 640; tenths++) {
      const radius = tenths / 10;
      const weights = gaussianWeights(radius);
      tableCount++;
      weightCount += weights.length;
      digest.update(`${radius.toFixed(1)}:${Array.from(weights).join(',')}\n`, 'utf8');
    }
    expect(definition.algo).toBe(1);
    expect(tableCount).toBe(640);
    expect(weightCount).toBe(124_288);
    expect(digest.digest('hex')).toBe('1700738443e39996a3ead159bc0e56c49896c32c6977a3815ae8f88275faebfd');
  });

  it('decides stored pixels with integer arithmetic only: no engine-dependent Math function', () => {
    // Every module a registered algorithm or the coverage step runs through.
    const modules = [
      '../filter-registry.ts',
      '../filter-contract.ts',
      '../box-blur.ts',
      '../gaussian.ts',
      '../webgl2-filter-runner.ts',
      '../../tools/invert.ts',
    ];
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
