import { describe, expect, it } from 'vitest';

import { classifyHistoryProcessor } from '../historyProcessorClassification.ts';
import { ProcessorVersionError, withProcessorRegistryForTesting } from '../processorVersions.ts';
import { PIXEL_FREE_TOOLS, toolProcessors, type ToolProcessorDefinition } from '../toolProcessors.ts';

const failure = (item: object, name: string) => {
  try {
    classifyHistoryProcessor(item, name);
  } catch (error) {
    if (error instanceof ProcessorVersionError) return error.code;
    throw error;
  }
  return undefined;
};

describe('recorded history processor classification', () => {
  it('uses the recorded implementation, including a retired version', () => {
    const v1 = toolProcessors.brush as ToolProcessorDefinition;
    const v2 = { ...v1, replay: { ...v1.replay, version: 2 } };
    withProcessorRegistryForTesting({ current: { brush: v2 }, retired: { brush: { 1: v1 } } }, () => {
      expect(classifyHistoryProcessor({}, 'brush')).toEqual({ kind: 'processor', version: 1, processor: v1 });
      expect(classifyHistoryProcessor({ processorVersion: 2 }, 'brush')).toEqual({
        kind: 'processor',
        version: 2,
        processor: v2,
      });
      expect(failure({ processorVersion: 3 }, 'brush')).toBe('unsupported-version');
    });
  });

  it.each(PIXEL_FREE_TOOLS)('recognizes %s only at the original version', (name) => {
    expect(classifyHistoryProcessor({}, name)).toEqual({ kind: 'pixel-free', version: 1 });
    expect(classifyHistoryProcessor({ processorVersion: 1 }, name)).toEqual({ kind: 'pixel-free', version: 1 });
    expect(failure({ processorVersion: 2 }, name)).toBe('unsupported-version');
  });

  it.each([0, -1, 1.5, NaN, null, '1'])(
    'refuses malformed explicit version %s even for pixel-free tools',
    (version) => {
      expect(failure({ processorVersion: version }, 'eyedropper')).toBe('invalid-version');
      expect(failure({ processorVersion: version }, 'brush')).toBe('invalid-version');
      expect(failure({ processorVersion: version }, 'unknown-tool')).toBe('invalid-version');
    }
  );

  it('refuses unknown tools and distinguishes registered unimplemented tools', () => {
    expect(failure({}, 'unknown-tool')).toBe('unknown-processor');
    const result = classifyHistoryProcessor({}, 'pen');
    expect(result.kind).toBe('unimplemented');
    expect(result).toHaveProperty('processor', toolProcessors.pen);
  });

  it.each(['constructor', '__proto__', 'toString'])('refuses inherited object key %s as unknown', (name) => {
    expect(failure({}, name)).toBe('unknown-processor');
    expect(failure({ processorVersion: null }, name)).toBe('invalid-version');
  });

  it('resolves a retired implementation before considering a pixel-free name', () => {
    const retired = toolProcessors.brush as ToolProcessorDefinition;
    withProcessorRegistryForTesting({ retired: { eyedropper: { 1: retired } } }, () => {
      expect(classifyHistoryProcessor({}, 'eyedropper')).toEqual({ kind: 'processor', version: 1, processor: retired });
      expect(failure({ processorVersion: 2 }, 'eyedropper')).toBe('unsupported-version');
    });
  });

  it('does not execute a version getter or accept a hidden version', () => {
    const getter = Object.defineProperty({}, 'processorVersion', {
      enumerable: true,
      get: () => {
        throw new Error('getter executed');
      },
    });
    const hidden = Object.defineProperty({}, 'processorVersion', { value: 1 });
    expect(failure(getter, 'eyedropper')).toBe('invalid-version');
    expect(failure(hidden, 'brush')).toBe('invalid-version');
  });
});
