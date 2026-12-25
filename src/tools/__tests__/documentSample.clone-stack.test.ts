import { describe, expect, it } from 'vitest';
import { documentSampleStack, requiresDocumentSample } from '../documentSample.ts';

/**
 * PEWORK-1302: which Clone Stamp records ask for a composite, and which layers that composite is built from.
 * Both are pure, and every replay path (live preview, history replay, durable replay) leans on them.
 */

describe('requiresDocumentSample for Clone Stamp', () => {
  it.each([
    ['current-and-below', true],
    ['all-layers', true],
    ['current-layer', false],
    [undefined, false],
    [null, false],
    ['', false],
    ['all', false],
    ['All Layers', false],
    ['ALL-LAYERS', false],
    ['all-layers ', false],
    [1, false],
    [true, false],
    ['__proto__', false],
    [['all-layers'], false],
    [{ value: 'all-layers' }, false],
  ])('a clone-stamp record with sample %j: %s', (sample, expected) => {
    expect(requiresDocumentSample({ toolName: 'clone-stamp', sample })).toBe(expected);
  });

  it('only a Clone Stamp record is read this way, and an empty or missing record never is', () => {
    for (const toolName of ['smudge', 'paint-bucket', 'draw', 'healing-brush', 'eraser']) {
      expect(requiresDocumentSample({ toolName, sample: 'all-layers' })).toBe(false);
      expect(requiresDocumentSample({ toolName, sample: 'current-and-below' })).toBe(false);
    }
    expect(requiresDocumentSample({ sample: 'all-layers' })).toBe(false);
    expect(requiresDocumentSample({})).toBe(false);
    expect(requiresDocumentSample(null)).toBe(false);
    expect(requiresDocumentSample(undefined)).toBe(false);
  });

  it('keeps the Smudge and Paint Bucket rule it shares the function with', () => {
    expect(requiresDocumentSample({ toolName: 'paint-bucket', sampleAllLayers: true })).toBe(true);
    expect(requiresDocumentSample({ toolName: 'smudge', algorithm: 2, sampleAllLayers: true })).toBe(true);
    expect(requiresDocumentSample({ toolName: 'smudge', algorithm: 1, sampleAllLayers: true })).toBe(false);
    expect(requiresDocumentSample({ toolName: 'clone-stamp', sampleAllLayers: true })).toBe(false);
  });
});

describe('documentSampleStack', () => {
  const stack = ['background', 'red', 'active', 'green', 'top'];
  const isActive = (layer: string) => layer === 'active';

  it('Current & Below stops at the painted layer, inclusive', () => {
    expect(documentSampleStack(stack, { toolName: 'clone-stamp', sample: 'current-and-below' }, isActive)).toEqual([
      'background',
      'red',
      'active',
    ]);
  });

  it('Current & Below on the bottom and the top layer', () => {
    expect(
      documentSampleStack(
        stack,
        { toolName: 'clone-stamp', sample: 'current-and-below' },
        (layer) => layer === 'background'
      )
    ).toEqual(['background']);
    expect(
      documentSampleStack(stack, { toolName: 'clone-stamp', sample: 'current-and-below' }, (layer) => layer === 'top')
    ).toEqual(stack);
  });

  it.each([
    [{ toolName: 'clone-stamp', sample: 'all-layers' }],
    [{ toolName: 'clone-stamp', sample: 'current-layer' }],
    [{ toolName: 'clone-stamp' }],
    [{ toolName: 'smudge', algorithm: 2, sampleAllLayers: true }],
    [{ toolName: 'paint-bucket', sampleAllLayers: true }],
    [{ toolName: 'smudge', sample: 'current-and-below' }],
  ])('every other reading takes the whole stack: %j', (args) => {
    expect(documentSampleStack(stack, args, isActive)).toEqual(stack);
  });

  it('does not change the stack it is given', () => {
    const copy = [...stack];
    documentSampleStack(copy, { toolName: 'clone-stamp', sample: 'current-and-below' }, isActive);
    expect(copy).toEqual(stack);
  });
});
