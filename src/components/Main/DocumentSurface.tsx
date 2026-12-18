import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { registerDocumentSurface } from '../../util/document-surfaces.ts';

type Props = {
  surfaceRef: RefObject<HTMLCanvasElement | null>;
  className?: string;
  style?: CSSProperties;
  'data-testid': string;
};

/** React owns the empty host; this component alone owns its canvas and publishes staged replacements. */
export function DocumentSurface({ surfaceRef, className, style, 'data-testid': testId }: Props) {
  const props = useRef({ className, style, testId });
  useLayoutEffect(() => {
    props.current = { className, style, testId };
  });
  const apply = (canvas: HTMLCanvasElement) => {
    canvas.className = props.current.className ?? '';
    canvas.dataset.testid = props.current.testId;
    canvas.removeAttribute('style');
    Object.assign(canvas.style, props.current.style);
  };
  const host = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const container = host.current!;
    const canvas = document.createElement('canvas');
    container.appendChild(canvas);
    surfaceRef.current = canvas;
    const owner = {
      current: () => surfaceRef.current,
      replace(next: HTMLCanvasElement) {
        apply(next);
        container.replaceChildren(next);
        surfaceRef.current = next;
      },
    };
    const unregister = registerDocumentSurface(surfaceRef, owner);
    return () => {
      unregister();
      surfaceRef.current = null;
      container.replaceChildren();
    };
  }, [surfaceRef]);
  useLayoutEffect(() => {
    const canvas = surfaceRef.current;
    if (!canvas) return;
    apply(canvas);
  });
  return <span ref={host} style={{ display: 'contents' }} />;
}
