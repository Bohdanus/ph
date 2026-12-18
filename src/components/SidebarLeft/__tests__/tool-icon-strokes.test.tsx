import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { createAssetIcon } from '../icons/AssetIcon';

const sources = import.meta.glob('../../../assets/tool-icons/currentColor/*.svg', {
  eager: true,
  import: 'default',
  query: '?raw',
}) as Record<string, string>;

const shapes = 'path, rect, circle, ellipse, line, polyline, polygon';
const strokeAttributes = ['stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'];

const inheritedStroke = (element: Element) =>
  strokeAttributes.map((attribute) => element.closest(`[${attribute}]`)?.getAttribute(attribute) ?? null);

describe('toolbar icon stroke inheritance', () => {
  it('preserves the supplied stroke for every rendered shape, including stroke-free fills', () => {
    let strokeFreeShapes = 0;
    expect(Object.keys(sources).length).toBeGreaterThan(0);

    for (const [path, source] of Object.entries(sources)) {
      const name = path
        .split('/')
        .at(-1)
        ?.replace(/\.svg$/, '');
      if (!name) throw new Error(`Invalid icon path: ${path}`);
      const original = new DOMParser().parseFromString(source, 'image/svg+xml');
      const expected = [...original.querySelectorAll(shapes)];
      const { container, unmount } = render(createAssetIcon(name)({ title: '' }));
      const rendered = [...container.querySelectorAll(shapes)];

      expect(rendered.length, path).toBe(expected.length);
      for (const [index, shape] of expected.entries()) {
        const stroke = inheritedStroke(shape);
        if (stroke[0] === 'none') strokeFreeShapes += 1;
        expect(inheritedStroke(rendered[index]), `${path} shape ${index}`).toEqual(stroke);
      }
      unmount();
    }

    expect(strokeFreeShapes).toBeGreaterThan(0);
  });
});
