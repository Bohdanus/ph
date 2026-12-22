import { expect, test } from './fixtures/extended-test';

test('owned presentation scratch is released after HiDPI publish and rollback', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/contexts/layer-renderer.ts';
    const { drawLayersToCanvas } = await import(/* @vite-ignore */ modulePath);
    const target = document.createElement('canvas');
    target.width = 8;
    target.height = 6;
    target.setAttribute('data-hidpi-ratio', '2');
    const ctx = target.getContext('2d')!;
    const source = document.createElement('canvas');
    source.width = 4;
    source.height = 3;
    const sourceCtx = source.getContext('2d')!;
    sourceCtx.fillStyle = '#00ff00';
    sourceCtx.fillRect(0, 0, 4, 3);
    const paintOld = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 8, 6);
      ctx.setTransform(2, 0, 0, 2, 0, 0);
    };
    const pixel = () => Array.from(ctx.getImageData(7, 5, 1, 1).data);
    const layer = {
      id: 'source',
      name: 'source',
      isBedrock: false,
      bitmap: source,
      tmpCanvas: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 4, height: 3 },
      presentationBounds: null,
      operations: [],
    };
    const frame = { x: 0, y: 0, width: 4, height: 3 };
    const owned: Array<HTMLCanvasElement | OffscreenCanvas> = [];
    const createElement = document.createElement.bind(document);
    const OriginalOffscreen = globalThis.OffscreenCanvas;
    const originalError = console.error;
    const errors: string[] = [];
    const originalDraw = ctx.drawImage;
    let fail = false;
    try {
      document.createElement = ((tag: string, options?: ElementCreationOptions) => {
        const element = createElement(tag, options);
        if (tag === 'canvas') owned.push(element as HTMLCanvasElement);
        return element;
      }) as typeof document.createElement;
      if (OriginalOffscreen) {
        globalThis.OffscreenCanvas = class extends OriginalOffscreen {
          constructor(width: number, height: number) {
            super(width, height);
            owned.push(this);
          }
        };
      }
      console.error = (...args: unknown[]) => {
        errors.push(String(args[0]));
      };
      ctx.drawImage = ((...args: unknown[]) => {
        if (fail) {
          fail = false;
          throw new Error('injected publish failure');
        }
        Reflect.apply(originalDraw, ctx, args);
      }) as typeof ctx.drawImage;
      paintOld();
      const published = drawLayersToCanvas(target, [layer], frame, undefined, 2, true);
      const newPixel = pixel();
      const releasedAfterPublish =
        owned.length >= 2 && owned.every((surface) => surface.width === 0 && surface.height === 0);
      paintOld();
      fail = true;
      const rolledBack = drawLayersToCanvas(target, [layer], frame, undefined, 2, true);
      const restoredPixel = pixel();
      const transform = ctx.getTransform().a;
      const releasedAfterRestore = owned.every((surface) => surface.width === 0 && surface.height === 0);
      // A clear without restore must fail the red-pixel oracle.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, 8, 6);
      return {
        published,
        newPixel,
        rolledBack,
        restoredPixel,
        transform,
        releasedAfterPublish,
        releasedAfterRestore,
        sourceSize: [source.width, source.height],
        sourcePixel: Array.from(sourceCtx.getImageData(3, 2, 1, 1).data),
        targetSize: [target.width, target.height],
        clearedPixel: pixel(),
        errors,
      };
    } finally {
      ctx.drawImage = originalDraw;
      console.error = originalError;
      document.createElement = createElement;
      if (OriginalOffscreen) globalThis.OffscreenCanvas = OriginalOffscreen;
    }
  });
  expect(result).toEqual({
    published: true,
    newPixel: [0, 255, 0, 255],
    rolledBack: false,
    restoredPixel: [255, 0, 0, 255],
    transform: 2,
    releasedAfterPublish: true,
    releasedAfterRestore: true,
    sourceSize: [4, 3],
    sourcePixel: [0, 255, 0, 255],
    targetSize: [8, 6],
    clearedPixel: [0, 0, 0, 0],
    errors: ['Unable to publish runtime layer presentation'],
  });
});
