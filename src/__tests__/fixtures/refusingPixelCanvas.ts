import { PixelOffscreenCanvas, type PixelContext } from './pixelCanvas.ts';

/**
 * A pixel-capable `OffscreenCanvas` (everything `PixelOffscreenCanvas` does, so a fill or a composite still produces
 * real bytes) that can also refuse what a browser may refuse: resizing a canvas to release it, drawing, or handing out
 * a context. It is for tests of cleanup after a failure; the tests of the pixels themselves run without a refusal.
 *
 * A refusal names a canvas by its position in the order the code under test creates them (`index`), or, with
 * `refuseEveryReset`, every reset of every canvas made while it is on. Every value written to `width` and `height` is
 * recorded, refused or not, so a test can see that both sides were attempted and which canvases were ever reset.
 * Nothing here is installed by importing it: call `vi.stubGlobal('OffscreenCanvas', RefusingPixelCanvas)` and
 * `resetFaults()` before each test.
 */
export type CanvasFaults = {
  widthResetRefused: Set<number>;
  heightResetRefused: Set<number>;
  /** Canvas index to the exact error its `drawImage` throws, so a test can assert the identity of a primary failure. */
  drawRefused: Map<number, Error>;
  noContext: Set<number>;
  /** Every reset of every canvas refuses, whatever its index. */
  refuseEveryReset: boolean;
  /**
   * Resets refuse on the canvases whose creation stack satisfies this. For a test that mounts a whole tool, where the
   * surfaces under test are made among others (the document-sample cache of the layer hook, a layer's own raster) that
   * this test is not about.
   */
  refuseResetsCreatedUnder: ((stack: string) => boolean) | null;
};

export const faults: CanvasFaults = {
  widthResetRefused: new Set(),
  heightResetRefused: new Set(),
  drawRefused: new Map(),
  noContext: new Set(),
  refuseEveryReset: false,
  refuseResetsCreatedUnder: null,
};

/** Forgets every refusal and every canvas made so far. */
export function resetFaults(): void {
  faults.widthResetRefused.clear();
  faults.heightResetRefused.clear();
  faults.drawRefused.clear();
  faults.noContext.clear();
  faults.refuseEveryReset = false;
  faults.refuseResetsCreatedUnder = null;
  RefusingPixelCanvas.made = [];
}

function creationStack(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  try {
    return new Error().stack ?? '';
  } finally {
    Error.stackTraceLimit = limit;
  }
}

export class RefusingPixelCanvas extends PixelOffscreenCanvas {
  /** The canvases made since the last `resetFaults`, in order. */
  static made: RefusingPixelCanvas[] = [];

  readonly index: number;
  /** The size it was made at, since a reset empties it. */
  readonly createdWidth: number;
  readonly createdHeight: number;
  /** Every value written to `width` and to `height`, refused or not. */
  readonly widthWrites: number[] = [];
  readonly heightWrites: number[] = [];

  constructor(width: number, height: number) {
    super(width, height);
    this.index = RefusingPixelCanvas.made.length;
    this.createdWidth = this.width;
    this.createdHeight = this.height;
    RefusingPixelCanvas.made.push(this);

    // Decided when the canvas is made, whatever the plan says later: the stack that made it is gone by then. The
    // default stack depth would cut off the frames of a deep call, so it is widened for this one capture.
    const refusedByCreator = faults.refuseResetsCreatedUnder?.(creationStack()) ?? false;
    const refuses = (side: Set<number>) => refusedByCreator || faults.refuseEveryReset || side.has(this.index);
    let currentWidth = this.width;
    let currentHeight = this.height;
    Object.defineProperty(this, 'width', {
      configurable: true,
      get: () => currentWidth,
      set: (value: number) => {
        this.widthWrites.push(value);
        if (refuses(faults.widthResetRefused)) {
          throw new Error(`width reset refused on canvas ${this.index}`);
        }
        currentWidth = value;
      },
    });
    Object.defineProperty(this, 'height', {
      configurable: true,
      get: () => currentHeight,
      set: (value: number) => {
        this.heightWrites.push(value);
        if (refuses(faults.heightResetRefused)) {
          throw new Error(`height reset refused on canvas ${this.index}`);
        }
        currentHeight = value;
      },
    });

    const context = this.ctx as unknown as { drawImage: (...args: unknown[]) => unknown };
    const draw = context.drawImage.bind(context);
    context.drawImage = (...args: unknown[]) => {
      const refusal = faults.drawRefused.get(this.index);
      if (refusal) throw refusal;
      return draw(...args);
    };
  }

  /** Whether anything tried to release this canvas, on either side. */
  get wasReset(): boolean {
    return this.widthWrites.length > 0 || this.heightWrites.length > 0;
  }

  /** `null` for a canvas planned to have no context, as a browser answers; typed as the base class has it. */
  getContext(): PixelContext {
    return (faults.noContext.has(this.index) ? null : super.getContext()) as PixelContext;
  }
}
