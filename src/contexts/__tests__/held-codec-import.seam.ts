/**
 * The seam that holds the dynamic `import('ag-psd')` a PSD export awaits (PEWORK-302).
 *
 * The test's `vi.mock('ag-psd')` factory returns a namespace object it keeps; while the hold is on, a `then` on that
 * object makes every `await import('ag-psd')` wait for `endHold`, any number of times in one file. Load the codec once
 * with `await import('ag-psd')` before the hold and before fake timers: the first real import needs real file reads.
 */
export interface HoldSeam {
  ns: Record<string, unknown> | null;
  plain: Record<string, unknown> | null;
  release: () => void;
  promise: Promise<void>;
  /** How many `import('ag-psd')` calls waited at the hold. */
  held: number;
}

/** Holds every `import('ag-psd')` until `endHold`. */
export function beginHold(seam: HoldSeam) {
  seam.promise = new Promise<void>((resolve) => {
    seam.release = resolve;
  });
  seam.held = 0;
  seam.ns!.then = (onFulfilled: (module: unknown) => void) => {
    seam.held += 1;
    void seam.promise.then(() => onFulfilled(seam.plain));
  };
}

export function endHold(seam: HoldSeam) {
  if (seam.ns) delete seam.ns.then;
  seam.release();
}
