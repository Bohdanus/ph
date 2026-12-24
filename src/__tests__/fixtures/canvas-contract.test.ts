import { describe, expect, it } from 'vitest';

import { createMockCanvasContext as createFixtureContext } from './canvas.ts';
import { PixelContext } from './pixelCanvas.ts';
import { createMockCanvasContext as createSetupContext } from '../../test/setup.ts';

describe('canvas fixture contract: both createMockCanvasContext exports share the same base API', () => {
  const fixtureCtx = createFixtureContext();
  const setupCtx = createSetupContext();

  it('both provide filter as a writable data property (not a getter)', () => {
    const fixtureDesc = Object.getOwnPropertyDescriptor(fixtureCtx, 'filter');
    const setupDesc = Object.getOwnPropertyDescriptor(setupCtx, 'filter');

    expect(fixtureDesc).toBeDefined();
    expect(setupDesc).toBeDefined();
    expect(fixtureDesc?.get).toBeUndefined();
    expect(setupDesc?.get).toBeUndefined();
    expect(fixtureDesc?.set).toBeUndefined();
    expect(setupDesc?.set).toBeUndefined();
    expect(fixtureDesc?.writable).toBe(true);
    expect(setupDesc?.writable).toBe(true);
  });

  it('both provide createPattern method', () => {
    expect(typeof fixtureCtx.createPattern).toBe('function');
    expect(typeof setupCtx.createPattern).toBe('function');
  });

  it('both provide the same core CanvasRenderingContext2D methods', () => {
    const coreMethods = [
      'clearRect',
      'beginPath',
      'closePath',
      'moveTo',
      'lineTo',
      'bezierCurveTo',
      'quadraticCurveTo',
      'rect',
      'roundRect',
      'arcTo',
      'stroke',
      'fill',
      'fillRect',
      'strokeRect',
      'fillText',
      'strokeText',
      'measureText',
      'arc',
      'ellipse',
      'save',
      'restore',
      'reset',
      'setLineDash',
      'getLineDash',
      'drawImage',
      'clip',
      'isPointInPath',
      'isPointInStroke',
      'createRadialGradient',
      'createLinearGradient',
      'createConicGradient',
      'translate',
      'rotate',
      'scale',
      'transform',
      'setTransform',
      'resetTransform',
    ];

    for (const method of coreMethods) {
      expect(typeof (fixtureCtx as unknown as Record<string, unknown>)[method]).toBe('function');
      expect(typeof (setupCtx as unknown as Record<string, unknown>)[method]).toBe('function');
    }
  });

  it('both provide the same core CanvasRenderingContext2D properties', () => {
    const coreProperties = [
      'strokeStyle',
      'fillStyle',
      'lineWidth',
      'lineCap',
      'lineJoin',
      'miterLimit',
      'font',
      'textAlign',
      'textBaseline',
      'direction',
      'imageSmoothingEnabled',
      'shadowBlur',
      'shadowColor',
      'shadowOffsetX',
      'shadowOffsetY',
      'globalAlpha',
      'globalCompositeOperation',
    ];

    for (const prop of coreProperties) {
      expect(prop in fixtureCtx).toBe(true);
      expect(prop in setupCtx).toBe(true);
    }
  });

  it('filter writes are observable on both contexts', () => {
    fixtureCtx.filter = 'blur(4px)';
    setupCtx.filter = 'blur(4px)';

    expect(fixtureCtx.filter).toBe('blur(4px)');
    expect(setupCtx.filter).toBe('blur(4px)');
  });

  it('createPattern returns a mock pattern on both contexts', () => {
    const fixturePattern = (fixtureCtx as unknown as CanvasRenderingContext2D).createPattern(
      {} as CanvasImageSource,
      'repeat'
    );
    const setupPattern = setupCtx.createPattern({} as CanvasImageSource, 'repeat');

    expect(fixturePattern).toBeNull();
    expect(setupPattern).toBeNull();
  });
});

describe('pixel canvas fixture: clearRect', () => {
  const filled = () => {
    const context = new PixelContext(3, 2);
    context.fillStyle = '#c86432';
    context.fillRect(0, 0, 3, 2);
    return context;
  };
  /** The alpha of every pixel, row by row. */
  const alphas = (context: PixelContext) =>
    Array.from(context.getImageData(0, 0, 3, 2).data).filter((_, i) => i % 4 === 3);

  it('zeroes every channel of the covered pixels and no others', () => {
    const context = filled();
    context.clearRect(1, 0, 1, 2);
    expect(Array.from(context.getImageData(0, 0, 3, 1).data)).toEqual([
      200, 100, 50, 255, 0, 0, 0, 0, 200, 100, 50, 255,
    ]);
    expect(alphas(context)).toEqual([255, 0, 255, 255, 0, 255]);
  });

  it('clips a rectangle that overhangs the surface', () => {
    const context = filled();
    context.clearRect(2, 1, 10, 10);
    expect(alphas(context)).toEqual([255, 255, 255, 255, 255, 0]);
  });

  it.each([
    ['left of the surface', [-5, 0, 2, 2]],
    ['above the surface', [0, -5, 3, 2]],
    ['of no width', [1, 0, 0, 2]],
    ['at a non-number', [Number.NaN, 0, 3, 2]],
  ] as const)('leaves everything for a rectangle %s', (_name, [x, y, width, height]) => {
    const context = filled();
    context.clearRect(x, y, width, height);
    expect(alphas(context)).toEqual([255, 255, 255, 255, 255, 255]);
  });
});
