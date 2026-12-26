import { describe, expect, it } from 'vitest';
import { LAYER_BLEND_MODES } from '../../../../contexts/layer-types.ts';
import { BLEND_MODE_REGISTRY } from '../../../../util/blend-mode-registry.ts';
import { evaluateTopology, pinTopologySnapshot } from '../evaluate.ts';
import { TOPOLOGY_BLEND_MODES } from '../types.ts';
import { validateTopology } from '../validate.ts';
import { doc, group, leaf, solid } from './fixtures.ts';

describe('blend admission boundaries', () => {
  it('preserves the crosswalk IDs and exact PSD keys, including trailing spaces', () => {
    expect(Object.fromEntries(BLEND_MODE_REGISTRY.map(({ id, psdKey }) => [id, psdKey]))).toEqual({
      'normal': 'norm',
      'dissolve': 'diss',
      'darken': 'dark',
      'multiply': 'mul ',
      'color-burn': 'idiv',
      'linear-burn': 'lbrn',
      'darker-color': 'dkCl',
      'lighten': 'lite',
      'screen': 'scrn',
      'color-dodge': 'div ',
      'linear-dodge': 'lddg',
      'lighter-color': 'lgCl',
      'overlay': 'over',
      'soft-light': 'sLit',
      'hard-light': 'hLit',
      'vivid-light': 'vLit',
      'linear-light': 'lLit',
      'pin-light': 'pLit',
      'hard-mix': 'hMix',
      'difference': 'diff',
      'exclusion': 'smud',
      'subtract': 'fsub',
      'divide': 'fdiv',
      'hue': 'hue ',
      'saturation': 'sat ',
      'color': 'colr',
      'luminosity': 'lum ',
    });
  });

  it('maps every legacy operation to one registry entry and the recorded topology vocabulary', () => {
    const native = BLEND_MODE_REGISTRY.filter((mode) => mode.canvasNative);
    expect(native.map((mode) => mode.canvasOperation).sort()).toEqual([...TOPOLOGY_BLEND_MODES].sort());
    expect(LAYER_BLEND_MODES.map(({ value, psd }) => [value, psd]).sort()).toEqual(
      native.map((mode) => [mode.canvasOperation, mode.psdName]).sort()
    );
    expect(native.find((mode) => mode.id === 'normal')?.canvasOperation).toBe('source-over');
  });

  it.each(TOPOLOGY_BLEND_MODES)('admits only source-over for a contributing %s leaf', (blendMode) => {
    const pinned = pinTopologySnapshot({
      document: doc([leaf('a', { blendMode })]),
      frame: { x: 0, y: 0, width: 1, height: 1 },
      contents: { a: solid(1, 1, [1, 0, 0, 1]) },
      masks: {},
    });
    if (!pinned.ok) throw new Error(JSON.stringify(pinned.refusals));
    const result = evaluateTopology(pinned.value, { scratchBudgetBytes: 1 << 20 });
    if (blendMode === 'source-over') expect(result.ok).toBe(true);
    else expect(!result.ok && result.refusals.map((entry) => entry.code)).toContain('unsupported-blend-mode');
  });

  it('rejects registry-only modes at the topology validation boundary', () => {
    for (const mode of BLEND_MODE_REGISTRY.filter((entry) => !entry.canvasNative)) {
      const result = validateTopology(doc([leaf('a', { blendMode: mode.id })]));
      expect(result.ok, mode.id).toBe(false);
    }
  });
});

describe('render evidence for admitted and noncontributing modes', () => {
  function render(document: unknown) {
    const pinned = pinTopologySnapshot({
      document,
      frame: { x: 0, y: 0, width: 1, height: 1 },
      contents: { a: solid(1, 1, [1, 0, 0, 0.5]) },
      masks: {},
    });
    if (!pinned.ok) throw new Error(JSON.stringify(pinned.refusals));
    return evaluateTopology(pinned.value, { scratchBudgetBytes: 1 << 20 });
  }

  it('produces the expected premultiplied pixel through a v1.1 pass-through group', () => {
    const result = render({
      ...doc([
        group('g', { isolation: 'pass-through', clipped: false }),
        leaf('a', { parentId: 'g', opacity: 0.5, clipped: false }),
      ]),
      minor: 1,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect(Array.from(result.value.pixels)).toEqual([0.25, 0, 0, 0.25]);
  });

  it('skips hidden unsupported modes but refuses visible modes even at zero opacity', () => {
    const hidden = render(doc([leaf('a', { blendMode: 'multiply', visible: false })]));
    if (!hidden.ok) throw new Error(JSON.stringify(hidden.refusals));
    expect(Array.from(hidden.value.pixels)).toEqual([0, 0, 0, 0]);
    const visible = render(doc([leaf('a', { blendMode: 'multiply', opacity: 0 })]));
    expect(!visible.ok && visible.refusals.map(({ code }) => code)).toContain('unsupported-blend-mode');
  });
});
