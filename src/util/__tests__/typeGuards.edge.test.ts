import { describe, expect, it } from 'vitest';
import {
  isTextToolArgs,
  isDrawToolArgs,
  isShapeToolArgs,
  isCropToolArgs,
  isTransformToolArgs,
  isColorsToolArgs,
  isBlurToolArgs,
  isLevelsToolArgs,
  isRepositionToolArgs,
  hasPendingText,
  hasPendingCrop,
} from '../typeGuards.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

const textBase = { toolName: 'text' as const, text: 'hello', rect: { x1: 0, y1: 0, x2: 10, y2: 10 } };
const shapeBase = { toolName: 'shape' as const, figure: 'rectangle' as const, alpha: 1, color: '#000000' };
const drawBase = {
  toolName: 'draw' as const,
  penType: 'brush' as const,
  points: [],
  size: 4,
  alpha: 1,
  color: '#000000',
};

describe('type guard edge cases', () => {
  describe('hasPendingCrop', () => {
    const box = { x1: 0, y1: 0, x2: 10, y2: 10 };

    it.each([
      ['a crop box', { toolName: 'crop', rect: box }, true],
      ['the crop tool with no rect', { toolName: 'crop' }, false],
      ['the crop tool with a null rect', { toolName: 'crop', rect: null }, false],
      ['a text draft, which has a rect too', textBase, false],
      ['another tool carrying a rect', { toolName: 'zoom', rect: box }, false],
      ['null', null, false],
      ['undefined', undefined, false],
    ])('%s', (_name, args, expected) => {
      expect(hasPendingCrop(args as ToolArgs | null | undefined)).toBe(expected);
    });
  });

  describe.each([
    ['isTextToolArgs', isTextToolArgs, textBase],
    ['isDrawToolArgs', isDrawToolArgs, drawBase],
    ['isShapeToolArgs', isShapeToolArgs, shapeBase],
    ['isCropToolArgs', isCropToolArgs, { toolName: 'crop' as const }],
    ['isTransformToolArgs', isTransformToolArgs, { toolName: 'transform' as const }],
    ['isColorsToolArgs', isColorsToolArgs, { toolName: 'color' as const }],
    ['isBlurToolArgs', isBlurToolArgs, { toolName: 'blur' as const }],
    ['isLevelsToolArgs', isLevelsToolArgs, { toolName: 'levels' as const }],
    ['isRepositionToolArgs', isRepositionToolArgs, { toolName: 'reposition' as const }],
  ] as const)('%s', (_name, guard, baseArgs) => {
    it('returns true for matching toolName', () => {
      expect(guard(baseArgs as unknown as ToolArgs)).toBe(true);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['a number', 42],
      ['an empty object', {}],
    ])('returns false for %s', (_label, args) => {
      expect(guard(args as unknown as ToolArgs)).toBe(false);
    });

    it('returns false when toolName is NaN', () => {
      const args = { ...baseArgs, toolName: NaN } as unknown;
      expect(guard(args as ToolArgs)).toBe(false);
    });

    it('returns false when toolName is Infinity', () => {
      const args = { ...baseArgs, toolName: Infinity } as unknown;
      expect(guard(args as ToolArgs)).toBe(false);
    });

    it('returns false when toolName is -Infinity', () => {
      const args = { ...baseArgs, toolName: -Infinity } as unknown;
      expect(guard(args as ToolArgs)).toBe(false);
    });

    it('returns false when toolName is a number', () => {
      const args = { ...baseArgs, toolName: 0 } as unknown;
      expect(guard(args as ToolArgs)).toBe(false);
    });

    it('returns false when toolName is a boolean', () => {
      const args = { ...baseArgs, toolName: false } as unknown;
      expect(guard(args as ToolArgs)).toBe(false);
    });

    it('returns false when toolName does not match', () => {
      const wrong = { ...baseArgs, toolName: 'wrong-tool-name' } as unknown;
      expect(guard(wrong as ToolArgs)).toBe(false);
    });
  });

  describe('hasPendingText', () => {
    it('returns true when text and rect are both present', () => {
      expect(hasPendingText(textBase as unknown as ToolArgs)).toBe(true);
    });

    it('returns false when text args lack a rect', () => {
      const noRect = { toolName: 'text' as const, text: 'hello' };
      expect(hasPendingText(noRect as unknown as ToolArgs)).toBe(false);
    });

    it('returns false when rect is null', () => {
      const nullRect = { toolName: 'text' as const, text: 'hi', rect: null };
      expect(hasPendingText(nullRect as unknown as ToolArgs)).toBe(false);
    });

    it('returns false when rect is undefined', () => {
      const undefinedRect = { toolName: 'text' as const, text: 'hi', rect: undefined };
      expect(hasPendingText(undefinedRect as unknown as ToolArgs)).toBe(false);
    });

    it('returns false when text is undefined', () => {
      const noText = { toolName: 'text' as const, rect: { x1: 0, y1: 0, x2: 10, y2: 10 } };
      expect(hasPendingText(noText as unknown as ToolArgs)).toBe(false);
    });

    it('returns false when text is an empty string', () => {
      const emptyText = { toolName: 'text' as const, text: '', rect: { x1: 0, y1: 0, x2: 10, y2: 10 } };
      expect(hasPendingText(emptyText as unknown as ToolArgs)).toBe(false);
    });

    it('returns false when text is NaN', () => {
      const nanText = { toolName: 'text' as const, text: NaN, rect: { x1: 0, y1: 0, x2: 10, y2: 10 } };
      expect(hasPendingText(nanText as unknown as ToolArgs)).toBe(false);
    });

    it('returns true when text is Infinity (truthy non-string, rect present)', () => {
      const infText = { toolName: 'text' as const, text: Infinity, rect: { x1: 0, y1: 0, x2: 10, y2: 10 } };
      expect(hasPendingText(infText as unknown as ToolArgs)).toBe(true);
    });

    it('returns false for non-text tool args', () => {
      expect(hasPendingText(shapeBase as unknown as ToolArgs)).toBe(false);
    });

    it('returns false for non-text tool args that happen to have text and rect', () => {
      expect(
        hasPendingText({
          toolName: 'draw',
          text: 'hello',
          rect: { x1: 0, y1: 0, x2: 10, y2: 10 },
        } as unknown as ToolArgs)
      ).toBe(false);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
    ] as const)('returns false for %s', (_label, args) => {
      expect(hasPendingText(args as unknown as ToolArgs)).toBe(false);
    });
  });
});
