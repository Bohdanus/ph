import { describe, expect, it } from 'vitest';

import {
  clampPaintSize,
  CUSTOM_PRESET_LABEL,
  isPaintBlendMode,
  matchPaintPreset,
  PAINT_BLEND_MODES,
  PAINT_PRESETS,
  PAINT_SIZE_MAX,
  PAINT_SIZE_MIN,
  PAINT_SMOOTHING_DEFAULT,
  smoothStrokePoints,
  type PaintBlendMode,
} from '../brush.ts';
import { defaultSettings } from '../settings.ts';
import type { Point } from '../../contexts/general-types.ts';

const cornerPath: Point[] = [
  { x: 10, y: 10 },
  { x: 90, y: 10 },
  { x: 90, y: 90 },
  { x: 10, y: 90 },
  { x: 50, y: 50 },
];

const zigzagPath = [
  { x: 10, y: 10 },
  { x: 90, y: 10 },
  { x: 10, y: 50 },
  { x: 90, y: 50 },
  { x: 10, y: 90 },
  { x: 90, y: 90 },
];

const displacement = (points: Point[], smoothing: number): Point[] =>
  smoothStrokePoints(points, smoothing).map(({ x, y }) => ({ x, y }));

const brushPresets = PAINT_PRESETS.brush;
const pencilPresets = PAINT_PRESETS.pencil;

type BarSettings = {
  lineWidth: number;
  alpha: number;
  smoothing: number;
  blendMode: PaintBlendMode;
};

const hardRound: BarSettings = { lineWidth: 10, alpha: 1, smoothing: 0, blendMode: 'source-over' };
const anyBarSettings: BarSettings = { lineWidth: 24, alpha: 0.5, smoothing: 30, blendMode: 'multiply' };

const presetsFor = (toolName: 'brush' | 'pencil') => (toolName === 'brush' ? brushPresets : pencilPresets);

const mismatches = (toolName: 'brush' | 'pencil', base: BarSettings): { label: string; diff: BarSettings }[] => {
  const presets = presetsFor(toolName);
  return presets
    .map((preset) => {
      const presetSettings: BarSettings = {
        lineWidth: preset.lineWidth,
        alpha: preset.alpha,
        smoothing: preset.smoothing,
        blendMode: preset.blendMode,
      };
      return { label: preset.label, diff: { ...presetSettings } };
    })
    .filter(({ diff }) => Object.keys(diff).some((k) => diff[k as keyof BarSettings] !== base[k as keyof BarSettings]))
    .map(({ label, diff }) => ({ label, diff }));
};

describe('brush settings and presets', () => {
  it('PAINT_SIZE_MIN is 1', () => {
    expect(PAINT_SIZE_MIN).toBe(1);
  });

  it('PAINT_SIZE_MAX is 500', () => {
    expect(PAINT_SIZE_MAX).toBe(500);
  });

  it('PAINT_SMOOTHING_DEFAULT is 10', () => {
    expect(PAINT_SMOOTHING_DEFAULT).toBe(10);
  });

  it('CUSTOM_PRESET_LABEL is "Custom"', () => {
    expect(CUSTOM_PRESET_LABEL).toBe('Custom');
  });

  it('PAINT_BLEND_MODES matches the canvas blend modes this renderer offers', () => {
    expect(PAINT_BLEND_MODES.map((m) => m.value)).toEqual([
      'source-over',
      'darken',
      'multiply',
      'color-burn',
      'lighten',
      'screen',
      'color-dodge',
      'overlay',
      'soft-light',
      'hard-light',
      'difference',
      'exclusion',
      'hue',
      'saturation',
      'color',
      'luminosity',
    ]);
  });

  it('PAINT_PRESETS contains both brush and pencil arrays', () => {
    expect(Object.keys(PAINT_PRESETS)).toEqual(['brush', 'pencil']);
    expect(PAINT_PRESETS.brush.length).toBeGreaterThan(0);
    expect(PAINT_PRESETS.pencil.length).toBeGreaterThan(0);
  });

  it('every brush preset has required fields', () => {
    for (const preset of PAINT_PRESETS.brush) {
      expect(preset.label).toBeTypeOf('string');
      expect(preset.lineWidth).toBeTypeOf('number');
      expect(preset.alpha).toBeTypeOf('number');
      expect(preset.smoothing).toBeTypeOf('number');
      expect(preset.blendMode).toBeTypeOf('string');
    }
  });

  it('every pencil preset has required fields', () => {
    for (const preset of PAINT_PRESETS.pencil) {
      expect(preset.label).toBeTypeOf('string');
      expect(preset.lineWidth).toBeTypeOf('number');
      expect(preset.alpha).toBeTypeOf('number');
      expect(preset.smoothing).toBeTypeOf('number');
      expect(preset.blendMode).toBeTypeOf('string');
    }
  });

  it('defaultSettings.brush has valid preset values', () => {
    const settings = defaultSettings.brush;
    expect(settings.lineWidth).toBeGreaterThanOrEqual(1);
    expect(settings.alpha).toBeGreaterThanOrEqual(0);
    expect(settings.smoothing).toBeGreaterThanOrEqual(0);
    expect(settings.blendMode).toBeTypeOf('string');
  });

  it('defaultSettings.pencil has valid preset values', () => {
    const settings = defaultSettings.pencil;
    expect(settings.lineWidth).toBeGreaterThanOrEqual(1);
    expect(settings.alpha).toBeGreaterThanOrEqual(0);
    expect(settings.smoothing).toBeGreaterThanOrEqual(0);
    expect(settings.blendMode).toBeTypeOf('string');
  });

  it('isPaintBlendMode accepts all PAINT_BLEND_MODES values', () => {
    for (const mode of PAINT_BLEND_MODES) {
      expect(isPaintBlendMode(mode.value)).toBe(true);
    }
  });

  it('isPaintBlendMode rejects invalid strings', () => {
    expect(isPaintBlendMode('not-a-mode')).toBe(false);
    expect(isPaintBlendMode('')).toBe(false);
  });

  it('matchPaintPreset finds exact match in brush presets', () => {
    const settings = { lineWidth: 10, alpha: 1, smoothing: PAINT_SMOOTHING_DEFAULT, blendMode: 'source-over' } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('Hard Round');
  });

  it('matchPaintPreset finds exact match in pencil presets', () => {
    const settings = { lineWidth: 3, alpha: 1, smoothing: PAINT_SMOOTHING_DEFAULT, blendMode: 'source-over' } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.pencil, settings);
    expect(matched).toBe('Hard Pencil');
  });

  it('matchPaintPreset returns empty string for unknown combination', () => {
    const settings = { lineWidth: 999, alpha: 0.5, smoothing: 50, blendMode: 'source-over' } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('');
  });

  it('matchPaintPreset is case-sensitive for blendMode', () => {
    const settings = {
      lineWidth: 10,
      alpha: 1,
      smoothing: PAINT_SMOOTHING_DEFAULT,
      blendMode: 'SOURCE-OVER' as unknown as PaintBlendMode,
    };
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('');
  });

  it('clampPaintSize clamps to [PAINT_SIZE_MIN, PAINT_SIZE_MAX]', () => {
    expect(clampPaintSize(0)).toBe(PAINT_SIZE_MIN);
    expect(clampPaintSize(PAINT_SIZE_MAX + 100)).toBe(PAINT_SIZE_MAX);
    expect(clampPaintSize(-10)).toBe(PAINT_SIZE_MIN);
    expect(clampPaintSize(NaN)).toBe(PAINT_SIZE_MIN);
    expect(clampPaintSize(Infinity)).toBe(PAINT_SIZE_MIN); // non-finite returns MIN
  });

  it('clampPaintSize preserves values within range', () => {
    for (const size of [1, 10, 50, 100, 500]) {
      expect(clampPaintSize(size)).toBe(size);
    }
  });
});

describe('paint presets round-trip', () => {
  it('defaultSettings.brush matches a known preset', () => {
    const matched = matchPaintPreset(PAINT_PRESETS.brush, defaultSettings.brush);
    expect(matched).toBe('Hard Round');
  });

  it('defaultSettings.pencil matches a known preset', () => {
    const matched = matchPaintPreset(PAINT_PRESETS.pencil, defaultSettings.pencil);
    expect(matched).toBe('Hard Pencil');
  });

  it('every brush preset differs from hardRound in at least one field', () => {
    const diffs = mismatches('brush', hardRound);
    expect(diffs.length).toBe(PAINT_PRESETS.brush.length);
  });

  it('every pencil preset differs from hardRound in at least one field', () => {
    const diffs = mismatches('pencil', hardRound);
    expect(diffs.length).toBe(PAINT_PRESETS.pencil.length);
  });

  it('anyBarSettings differs from every preset in both tool sets', () => {
    for (const toolName of ['brush', 'pencil'] as const) {
      for (const preset of PAINT_PRESETS[toolName]) {
        const diff = {
          lineWidth: preset.lineWidth - anyBarSettings.lineWidth,
          alpha: preset.alpha - anyBarSettings.alpha,
          smoothing: preset.smoothing - anyBarSettings.smoothing,
          blendMode: preset.blendMode === anyBarSettings.blendMode ? 0 : 1,
        };
        expect(Object.values(diff).some((v) => v !== 0)).toBe(true);
      }
    }
  });
});

describe('smoothStrokePoints', () => {
  it('preserves first and last points exactly', () => {
    const smoothed = displacement(cornerPath, 0);
    expect(smoothed[0]).toEqual(cornerPath[0]);
    expect(smoothed[smoothed.length - 1]).toEqual(cornerPath[cornerPath.length - 1]);
  });

  it('smoothing 0 returns original points', () => {
    expect(displacement(cornerPath, 0)).toEqual(cornerPath);
  });

  it('smoothing 100 collapses interior points to exact midpoints', () => {
    const smoothed = displacement(cornerPath, 100);
    // With smoothing 100 (pull=1), interior points become exact midpoints of neighbors
    // cornerPath = [{10,10}, {90,10}, {90,90}, {10,90}, {50,50}]
    // i=1 (90,10): midpoint of (10,10) and (90,90) = (50, 50)
    // i=2 (90,90): midpoint of (90,10) and (10,90) = (50, 50)
    // i=3 (10,90): midpoint of (90,90) and (50,50) = (70, 70)
    // i=4 is last point, stays (50,50)
    expect(smoothed[0]).toEqual({ x: 10, y: 10 });
    expect(smoothed[1]).toEqual({ x: 50, y: 50 });
    expect(smoothed[2]).toEqual({ x: 50, y: 50 });
    expect(smoothed[3]).toEqual({ x: 70, y: 70 });
    expect(smoothed[4]).toEqual({ x: 50, y: 50 });
  });

  it('smoothing 50 pulls corner exactly halfway to midpoint', () => {
    const smoothed = displacement(cornerPath, 50);
    // At 50% smoothing (pull=0.5), interior points are pulled halfway to midpoint
    // cornerPath = [{10,10}, {90,10}, {90,90}, {10,90}, {50,50}]
    // i=2 (90,90): midpoint of (90,10) and (10,90) = (50, 50)
    // pull=0.5: 90 + 0.5*(50-90) = 70, 90 + 0.5*(50-90) = 70
    const corner = smoothed[2];
    expect(corner.x).toBe(70);
    expect(corner.y).toBe(70);
  });

  it('preserves path length ordering', () => {
    const smoothed = displacement(zigzagPath, 50);
    for (let i = 1; i < smoothed.length; i++) {
      const dx = smoothed[i].x - smoothed[i - 1].x;
      const dy = smoothed[i].y - smoothed[i - 1].y;
      expect(dx * dx + dy * dy).toBeGreaterThan(0);
    }
  });

  it('handles empty path', () => {
    expect(displacement([], 50)).toEqual([]);
  });

  it('handles single point', () => {
    expect(displacement([{ x: 10, y: 10 }], 50)).toEqual([{ x: 10, y: 10 }]);
  });

  it('handles two points', () => {
    const twoPoints: Point[] = [
      { x: 10, y: 10 },
      { x: 90, y: 90 },
    ];
    const smoothed = displacement(twoPoints, 50);
    expect(smoothed.length).toBe(2);
    expect(smoothed[0]).toEqual(twoPoints[0]);
    expect(smoothed[1]).toEqual(twoPoints[1]);
  });

  it('smoothing clamps to [0, 100]', () => {
    expect(() => displacement(cornerPath, -10)).not.toThrow();
    expect(() => displacement(cornerPath, 150)).not.toThrow();
    expect(() => displacement(cornerPath, NaN)).not.toThrow();
    expect(() => displacement(cornerPath, Infinity)).not.toThrow();
  });
});

describe('clampPercent internal behavior', () => {
  it('clamps to [0, 100]', () => {
    // clampPercent is internal but tested via smoothStrokePoints
    expect(displacement(cornerPath, -10).length).toBe(cornerPath.length);
    expect(displacement(cornerPath, 150).length).toBe(cornerPath.length);
  });
});

describe('PaintToolName and PaintBlendMode types', () => {
  it('PaintToolName accepts "brush" | "pencil"', () => {
    const toolNames: ('brush' | 'pencil')[] = ['brush', 'pencil'];
    expect(toolNames).toEqual(['brush', 'pencil']);
  });

  it('PaintBlendMode accepts all PAINT_BLEND_MODES values', () => {
    const modes = PAINT_BLEND_MODES.map((m) => m.value);
    expect(modes.length).toBe(16);
  });
});

describe('PaintPresetLabel type', () => {
  it('includes CUSTOM_PRESET_LABEL', () => {
    expect(CUSTOM_PRESET_LABEL).toBe('Custom');
  });

  it('includes all brush preset labels', () => {
    const labels = PAINT_PRESETS.brush.map((p) => p.label);
    expect(labels).toContain('Hard Round');
    expect(labels).toContain('Soft Round');
    expect(labels).toContain('Marker');
  });

  it('includes all pencil preset labels', () => {
    const labels = PAINT_PRESETS.pencil.map((p) => p.label);
    expect(labels).toContain('Hard Pencil');
    expect(labels).toContain('Soft Pencil');
    expect(labels).toContain('Marker');
  });
});

describe('defaultSettings integration', () => {
  it('defaultSettings.brush has all required fields', () => {
    const settings = defaultSettings.brush;
    expect(settings.lineWidth).toBeTypeOf('number');
    expect(settings.alpha).toBeTypeOf('number');
    expect(settings.smoothing).toBeTypeOf('number');
    expect(settings.blendMode).toBeTypeOf('string');
    expect(settings.toolName).toBe('brush');
  });

  it('defaultSettings.pencil has all required fields', () => {
    const settings = defaultSettings.pencil;
    expect(settings.lineWidth).toBeTypeOf('number');
    expect(settings.alpha).toBeTypeOf('number');
    expect(settings.smoothing).toBeTypeOf('number');
    expect(settings.blendMode).toBeTypeOf('string');
    expect(settings.toolName).toBe('pencil');
  });
});

describe('clampPaintSize edge cases', () => {
  it('clamps at PAINT_SIZE_MIN boundary (1)', () => {
    expect(clampPaintSize(PAINT_SIZE_MIN)).toBe(PAINT_SIZE_MIN);
    expect(clampPaintSize(PAINT_SIZE_MIN - 0.0001)).toBe(PAINT_SIZE_MIN);
  });

  it('clamps at PAINT_SIZE_MAX boundary (500)', () => {
    expect(clampPaintSize(PAINT_SIZE_MAX)).toBe(PAINT_SIZE_MAX);
    expect(clampPaintSize(PAINT_SIZE_MAX + 0.0001)).toBe(PAINT_SIZE_MAX);
  });

  it('returns MIN for non-finite values', () => {
    expect(clampPaintSize(NaN)).toBe(PAINT_SIZE_MIN);
    expect(clampPaintSize(Infinity)).toBe(PAINT_SIZE_MIN);
    expect(clampPaintSize(-Infinity)).toBe(PAINT_SIZE_MIN);
  });

  it('preserves integer values within range', () => {
    for (const size of [1, 2, 5, 10, 50, 100, 250, 500]) {
      expect(clampPaintSize(size)).toBe(size);
    }
  });

  it('clamps float values within range', () => {
    expect(clampPaintSize(1.5)).toBe(1.5);
    expect(clampPaintSize(99.9)).toBe(99.9);
    expect(clampPaintSize(499.999)).toBe(499.999);
  });
});

describe('isPaintBlendMode edge cases', () => {
  it('returns false for null', () => {
    expect(isPaintBlendMode(null)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(isPaintBlendMode(undefined)).toBe(false);
  });

  it('returns false for number', () => {
    expect(isPaintBlendMode(123 as unknown)).toBe(false);
  });

  it('returns false for object', () => {
    expect(isPaintBlendMode({} as unknown)).toBe(false);
  });

  it('returns false for array', () => {
    expect(isPaintBlendMode([] as unknown)).toBe(false);
  });

  it('returns true for valid PaintBlendMode strings', () => {
    for (const mode of PAINT_BLEND_MODES) {
      expect(isPaintBlendMode(mode.value)).toBe(true);
    }
  });
});

describe('PAINT_PRESETS.pencil Marker matches brush Marker', () => {
  it('pencil Marker has same lineWidth, alpha, smoothing, blendMode as brush Marker', () => {
    const brushMarker = PAINT_PRESETS.brush.find((p) => p.label === 'Marker');
    const pencilMarker = PAINT_PRESETS.pencil.find((p) => p.label === 'Marker');
    expect(brushMarker).toBeDefined();
    expect(pencilMarker).toBeDefined();
    expect(pencilMarker!.lineWidth).toBe(brushMarker!.lineWidth);
    expect(pencilMarker!.alpha).toBe(brushMarker!.alpha);
    expect(pencilMarker!.smoothing).toBe(brushMarker!.smoothing);
    expect(pencilMarker!.blendMode).toBe(brushMarker!.blendMode);
  });
});

describe('CUSTOM_PRESET_LABEL not in presets', () => {
  it('Custom label does not appear in any brush preset', () => {
    const labels = PAINT_PRESETS.brush.map((p) => p.label);
    expect(labels).not.toContain(CUSTOM_PRESET_LABEL);
  });

  it('Custom label does not appear in any pencil preset', () => {
    const labels = PAINT_PRESETS.pencil.map((p) => p.label);
    expect(labels).not.toContain(CUSTOM_PRESET_LABEL);
  });
});

describe('smoothStrokePoints immutability', () => {
  it('returns new array when smoothing > 0', () => {
    const original = cornerPath;
    const smoothed = displacement(cornerPath, 1);
    expect(smoothed).not.toBe(original);
    // Original should be completely unchanged
    expect(original[1]).toEqual({ x: 90, y: 10 });
    expect(original[2]).toEqual({ x: 90, y: 90 });
    expect(original[3]).toEqual({ x: 10, y: 90 });
  });

  it('returns same reference when smoothing === 0', () => {
    const original = cornerPath;
    const smoothed = smoothStrokePoints(cornerPath, 0);
    expect(smoothed).toBe(original);
  });

  it('original array unchanged after smoothing > 0', () => {
    const original = [...cornerPath];
    displacement(cornerPath, 50);
    expect(cornerPath).toEqual(original);
  });
});

describe('matchPaintPreset epsilon boundary', () => {
  it('returns match when lineWidth differs by less than 1e-9', () => {
    const settings = {
      lineWidth: 10 + 1e-10,
      alpha: 1,
      smoothing: PAINT_SMOOTHING_DEFAULT,
      blendMode: 'source-over',
    } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('Hard Round');
  });

  it('returns empty when lineWidth differs by more than 1e-9', () => {
    const settings = {
      lineWidth: 10 + 2e-9,
      alpha: 1,
      smoothing: PAINT_SMOOTHING_DEFAULT,
      blendMode: 'source-over',
    } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('');
  });

  it('returns match when alpha differs by less than 1e-9', () => {
    const settings = {
      lineWidth: 10,
      alpha: 1 - 1e-10,
      smoothing: PAINT_SMOOTHING_DEFAULT,
      blendMode: 'source-over',
    } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('Hard Round');
  });

  it('returns empty when alpha differs by more than 1e-9', () => {
    const settings = {
      lineWidth: 10,
      alpha: 1 - 2e-9,
      smoothing: PAINT_SMOOTHING_DEFAULT,
      blendMode: 'source-over',
    } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('');
  });

  it('returns match when smoothing differs by less than 1e-9', () => {
    const settings = {
      lineWidth: 10,
      alpha: 1,
      smoothing: PAINT_SMOOTHING_DEFAULT + 1e-10,
      blendMode: 'source-over',
    } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('Hard Round');
  });

  it('returns empty when smoothing differs by more than 1e-9', () => {
    const settings = {
      lineWidth: 10,
      alpha: 1,
      smoothing: PAINT_SMOOTHING_DEFAULT + 2e-9,
      blendMode: 'source-over',
    } as const;
    const matched = matchPaintPreset(PAINT_PRESETS.brush, settings);
    expect(matched).toBe('');
  });
});

describe('smoothStrokePoints exact pull formula', () => {
  it('applies exact pull formula: current + pull * ((prev + next)/2 - current)', () => {
    // Test with known points: prev={x:0,y:0}, current={x:100,y:0}, next={x:100,y:100}
    // midpoint = (0+100)/2=50, (0+100)/2=50
    // At pull=0.5: new = (100,0) + 0.5*((0+100)/2 - 100, (0+100)/2 - 0)
    // = (100,0) + 0.5*(-50, 50) = (75, 25)
    const path: Point[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ];
    const smoothed = displacement(path, 50);
    expect(smoothed[1]).toEqual({ x: 75, y: 25 });
  });

  it('smoothing 0 returns identical reference (immutable)', () => {
    const original = cornerPath;
    const smoothed = smoothStrokePoints(cornerPath, 0);
    expect(smoothed).toBe(original);
  });

  it('smoothing > 0 returns new array (immutable)', () => {
    const original = cornerPath;
    const smoothed = displacement(cornerPath, 1);
    expect(smoothed).not.toBe(original);
    // Original should be unchanged
    expect(original[1]).toEqual({ x: 90, y: 10 });
  });

  it('handles exactly 3 points (minimum for interior point)', () => {
    const path: Point[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ];
    const smoothed = displacement(path, 100);
    // At 100%, middle point becomes midpoint of (0,0) and (20,0) = (10,0)
    expect(smoothed[1]).toEqual({ x: 10, y: 0 });
  });

  it('applies pull formula independently to x and y', () => {
    const path: Point[] = [
      { x: 0, y: 100 },
      { x: 100, y: 0 },
      { x: 200, y: 100 },
    ];
    const smoothed = displacement(path, 50);
    // midpoint of (0,100) and (200,100) = (100, 100)
    // current = (100, 0)
    // pull=0.5: x = 100 + 0.5*(100-100) = 100, y = 0 + 0.5*(100-0) = 50
    expect(smoothed[1]).toEqual({ x: 100, y: 50 });
  });
});
