import { useEffect, useRef, useState } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installFaultCanvas, releaseAttempts } from '../../../../__tests__/fixtures/canvasFaults.ts';
import Shape from '../Shape.tsx';

/**
 * The thumbnail in the Shape options bar is drawn from the surface the Shape tool makes for it (`shape({ size })(args)`).
 * Every render of the thumbnail (each change of the thickness, the figure, the colour or the zoom) makes a new surface of
 * the thumbnail's size, and the bar gives each one back, each side set to zero once, when the next render replaces it and
 * when the bar goes away, so none waits for collection. The Shape tool gives back what it makes and cannot hand out, and
 * the layer renderer gives back every surface the tool hands out to it; this caller is the third place that holds one.
 * (This was an `it.fails` tripwire until PEWORK-1605 released the surface.)
 */

const storeState = vi.hoisted(() => ({
  containerRef: { current: null as HTMLDivElement | null },
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: { width: 800, height: 600 },
}));

const toolArgs = vi.hoisted(() => ({
  toolName: 'shape' as const,
  figure: 'oval' as const,
  alpha: 1,
  color: '#000000',
  backgroundColor: '#ffffff',
  hasFill: false,
  lineWidth: 5,
  lineDash: null as null | number[],
}));

vi.mock('../../../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => {
    const [args, setArgs] = useState<typeof toolArgs>({ ...toolArgs });
    return {
      toolArgs: args,
      isDocumentBacked: false,
      setToolArgs: (next: Partial<typeof toolArgs>) => setArgs({ ...args, ...next }),
    };
  },
}));

vi.mock('../../../../hooks/usePointerPosition.ts', () => ({
  // Notified once with scale 1, so the thumbnail's effect runs.
  usePointerPosition: ({ onResize }: { onResize?: (arg: { scale: number }) => void }) => {
    const notified = useRef(false);
    useEffect(() => {
      if (notified.current) return;
      notified.current = true;
      onResize?.({ scale: 1 });
    });
    return {
      isPointerDownValid: vi.fn(() => false),
      isPointerMoveValid: vi.fn(() => false),
      isPointerUpValid: vi.fn(() => false),
      getLocalCoords: vi.fn(() => ({ x: 0, y: 0 })),
      isMouseDown: { current: false },
    };
  },
}));

afterEach(() => vi.unstubAllGlobals());

const thickness = () => document.getElementById('thickness-slider') as HTMLInputElement;

/** Mounts the bar, changes the thickness twice, takes the bar away, and answers every surface made along the way. */
const useBarThroughThreeRenders = () => {
  const made = installFaultCanvas();
  const view = render(<Shape />);
  fireEvent.change(thickness(), { target: { value: '7' } });
  fireEvent.change(thickness(), { target: { value: '9' } });
  view.unmount();
  return made;
};

describe('the surface the Shape options bar draws its thumbnail from', () => {
  it('is made once per render of the thumbnail, at the thumbnail size', () => {
    const made = useBarThroughThreeRenders();
    expect(made.map((canvas) => canvas.constructedAs)).toEqual([
      [96, 48],
      [96, 48],
      [96, 48],
    ]);
  });

  it('is given back once per side when the next render replaces it and when the bar goes away', () => {
    const made = useBarThroughThreeRenders();
    expect(
      made.filter((canvas) => releaseAttempts(canvas).width === 0 && releaseAttempts(canvas).height === 0)
    ).toEqual([]);
  });

  it('is given back once per side after each drawing', () => {
    const made = useBarThroughThreeRenders();
    expect(made.map((canvas) => releaseAttempts(canvas))).toEqual([
      { width: 1, height: 1 },
      { width: 1, height: 1 },
      { width: 1, height: 1 },
    ]);
  });
});
