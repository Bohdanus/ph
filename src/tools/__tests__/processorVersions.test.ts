import { describe, expect, it } from 'vitest';

import {
  ProcessorVersionError,
  RETIRED_TOOL_PROCESSORS,
  UNVERSIONED_PROCESSOR_VERSION,
  currentProcessorVersion,
  readProcessorVersion,
  resolveItemToolProcessor,
  resolveToolProcessorVersion,
  tryResolveToolProcessorVersion,
  withProcessorRegistryForTesting,
} from '../processorVersions.ts';
import { findToolProcessor, toolProcessors, type ToolProcessorDefinition } from '../toolProcessors.ts';

const at = (name: 'blur' | 'brush', version: number): ToolProcessorDefinition =>
  ({
    ...(toolProcessors[name] as ToolProcessorDefinition),
    replay: Object.freeze({ ...(toolProcessors[name] as ToolProcessorDefinition).replay, version }),
  }) as ToolProcessorDefinition;

const codeOf = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return error instanceof ProcessorVersionError ? error.code : `other:${String(error)}`;
  }
  return undefined;
};

describe('readProcessorVersion', () => {
  it('reads an absent version as version 1', () => {
    expect(UNVERSIONED_PROCESSOR_VERSION).toBe(1);
    expect(readProcessorVersion(undefined)).toBe(1);
  });

  it.each([1, 2, 7, 1000])('accepts the positive integer %s', (version) => {
    expect(readProcessorVersion(version)).toBe(version);
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['beyond the safe integers', 2 ** 60],
    ['a numeric string', '1'],
    ['null, which is not absent', null],
    ['an object', {}],
    ['a boolean', true],
  ])('refuses %s as an invalid version', (_label, value) => {
    expect(codeOf(() => readProcessorVersion(value, 'blur'))).toBe('invalid-version');
  });

  it('names the tool and the offending value in the message', () => {
    expect(() => readProcessorVersion('one', 'blur')).toThrow(/blur.*"one"/);
  });
});

describe('resolveToolProcessorVersion with the shipped registry', () => {
  it('returns the registry entry itself for version 1, so production behaviour is unchanged', () => {
    for (const name of Object.keys(toolProcessors)) {
      expect(resolveToolProcessorVersion(name, 1)).toBe(findToolProcessor(name as never));
      expect(resolveToolProcessorVersion(name, undefined)).toBe(findToolProcessor(name as never));
    }
  });

  it('ships every processor at version 1 and no retired implementations', () => {
    // When a tool's algorithm changes, this is the line that must change WITH its retired copy.
    for (const processor of Object.values(toolProcessors)) expect(processor.replay.version).toBe(1);
    expect(Object.keys(RETIRED_TOOL_PROCESSORS)).toEqual([]);
  });

  it('refuses a version the registry is not at, instead of substituting the registered one', () => {
    expect(codeOf(() => resolveToolProcessorVersion('blur', 2))).toBe('unsupported-version');
    expect(codeOf(() => resolveToolProcessorVersion('blur', 99))).toBe('unsupported-version');
  });

  it('distinguishes an unknown tool from an unsupported version', () => {
    expect(codeOf(() => resolveToolProcessorVersion('no-such-tool', 1))).toBe('unknown-processor');
  });

  it('returns the failure from the non-throwing form', () => {
    const failed = tryResolveToolProcessorVersion('blur', 0);
    expect('error' in failed && failed.error.code).toBe('invalid-version');
    const resolved = tryResolveToolProcessorVersion('blur', 1);
    expect('processor' in resolved && resolved.processor).toBe(toolProcessors.blur);
  });
});

describe('resolveToolProcessorVersion after a tool moved to version 2', () => {
  const v1 = at('blur', 1);
  const v2 = at('blur', 2);
  const registry = { current: { blur: v2 }, retired: { blur: { 1: v1 } } };

  it('routes each version to its own implementation', () => {
    withProcessorRegistryForTesting(registry, () => {
      expect(resolveToolProcessorVersion('blur', 1)).toBe(v1);
      expect(resolveToolProcessorVersion('blur', undefined)).toBe(v1);
      expect(resolveToolProcessorVersion('blur', 2)).toBe(v2);
      expect(currentProcessorVersion('blur')).toBe(2);
    });
  });

  it('calls a tool with no implementation of any version unknown, even with an empty retired table', () => {
    withProcessorRegistryForTesting({ current: {}, retired: { gone: {} } }, () => {
      expect(codeOf(() => resolveToolProcessorVersion('gone', 1))).toBe('unknown-processor');
    });
  });

  it('still resolves a tool the registry dropped but kept a retired implementation of', () => {
    const old = at('blur', 1);
    withProcessorRegistryForTesting({ current: {}, retired: { dropped: { 1: old } } }, () => {
      expect(resolveToolProcessorVersion('dropped', 1)).toBe(old);
      expect(codeOf(() => resolveToolProcessorVersion('dropped', 2))).toBe('unsupported-version');
    });
  });

  it('refuses a version above the registry and one nobody retired', () => {
    withProcessorRegistryForTesting(registry, () => {
      expect(codeOf(() => resolveToolProcessorVersion('blur', 3))).toBe('unsupported-version');
    });
    withProcessorRegistryForTesting({ current: { blur: v2 }, retired: {} }, () => {
      // Version 1 was never retired: the old algorithm is gone, and saying so beats guessing.
      expect(codeOf(() => resolveToolProcessorVersion('blur', 1))).toBe('unsupported-version');
    });
  });

  it('puts the shipped registry back afterwards, including when the body throws', () => {
    expect(() =>
      withProcessorRegistryForTesting(registry, () => {
        throw new Error('boom');
      })
    ).toThrow('boom');
    expect(currentProcessorVersion('blur')).toBe(1);
    expect(resolveToolProcessorVersion('blur', 1)).toBe(toolProcessors.blur);
  });

  it('keeps the override until an async body settles', async () => {
    await withProcessorRegistryForTesting(registry, async () => {
      await Promise.resolve();
      expect(currentProcessorVersion('blur')).toBe(2);
    });
    expect(currentProcessorVersion('blur')).toBe(1);
  });
});

describe('resolveItemToolProcessor', () => {
  it('reads an item without the field as version 1', () => {
    expect(resolveItemToolProcessor({}, 'blur').version).toBe(1);
  });

  it('reads an own data property', () => {
    withProcessorRegistryForTesting(
      { current: { blur: at('blur', 2) }, retired: { blur: { 1: at('blur', 1) } } },
      () => {
        expect(resolveItemToolProcessor({ processorVersion: 2 }, 'blur').version).toBe(2);
      }
    );
  });

  it('refuses a getter and a non-enumerable property, which could answer differently on a re-read', () => {
    const getter = {};
    Object.defineProperty(getter, 'processorVersion', { enumerable: true, get: () => 1 });
    const hidden = {};
    Object.defineProperty(hidden, 'processorVersion', { enumerable: false, value: 1 });
    expect(codeOf(() => resolveItemToolProcessor(getter, 'blur'))).toBe('invalid-version');
    expect(codeOf(() => resolveItemToolProcessor(hidden, 'blur'))).toBe('invalid-version');
  });

  it('does not read the version from the prototype', () => {
    const inherited = Object.create({ processorVersion: 5 });
    expect(resolveItemToolProcessor(inherited, 'blur').version).toBe(1);
  });
});
