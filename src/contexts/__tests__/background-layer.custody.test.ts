import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBacking } from '../background-layer.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope, pageView } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

function lane() {
  const starts = vi.fn(async () => ({ image: { removeAttribute: vi.fn() } }) as unknown as ImageUploadResponse);
  const a = createOpenDecodeLane(
    starts,
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() },
    openPhysicalScope()
  );
  a.mount();
  const enter = async () => {
    const claim = await a.enter(new File(['x'], 'next.png'), () => true);
    claim?.release('refused');
  };
  return { a, starts, enter };
}
function configure(gated: boolean, bytes = 1000) {
  const ledger = new WorkspaceMemoryLedger(bytes);
  setExportMemoryPolicy(gated ? { ledger, canvasCopies: 1, encoderCopies: 0, qualified: true } : null);
  return ledger;
}
const memoryBytes = (ledger: WorkspaceMemoryLedger) => {
  const snapshot = ledger.snapshot();
  return snapshot.liveBytes + snapshot.unmaterializedBytes;
};
function source(alpha = 255) {
  const raster = { width: 4, height: 3, alpha };
  const layer = { id: 'base', isBedrock: true } as Layer;
  const history = [
    {
      id: 'opened',
      layerId: 'base',
      actionName: 'new layer',
      layerSource: {
        kind: 'image',
        bitmap: raster as unknown as ImageBitmap,
        name: 'photo',
        isBedrock: true,
        size: { width: 4, height: 3 },
      },
    } as HistoryItem,
  ];
  return { raster, read: () => readBacking(layer, history) };
}
function setup(observeBytes: () => number = () => 0) {
  let stuck = false;
  let callback: (() => void) | undefined;
  let drawing: (() => void) | undefined;
  let readbacks = 0;
  let clearCalls = 0;
  const constructionBytes: number[] = [];
  class Band {
    #width: number;
    #height: number;
    #alpha = 0;
    constructor(w: number, h: number) {
      this.#width = w;
      this.#height = h;
      made.push(this);
      constructionBytes.push(observeBytes());
    }
    get width() {
      return this.#width;
    }
    set width(v: number) {
      if (!stuck || v !== 0) this.#width = v;
    }
    get height() {
      return this.#height;
    }
    set height(v: number) {
      if (!stuck || v !== 0) this.#height = v;
    }
    getContext() {
      return {
        clearRect: () => {
          clearCalls += 1;
          this.#alpha = 0;
        },
        drawImage: (r: { alpha: number }) => {
          drawing?.();
          this.#alpha = r.alpha;
        },
        getImageData: () => {
          readbacks += 1;
          callback?.();
          const data = new Uint8ClampedArray(this.width * this.height * 4);
          for (let i = 3; i < data.length; i += 4) data[i] = this.#alpha;
          return { data };
        },
      };
    }
    seedAlpha(value: number) {
      this.#alpha = value;
    }
    alphaSnapshot() {
      return this.#alpha;
    }
  }
  const made: Band[] = [];
  vi.stubGlobal('OffscreenCanvas', Band);
  return {
    made,
    constructionBytes,
    clearCalls: () => clearCalls,
    readbacks: () => readbacks,
    setStuck: (v: boolean) => {
      stuck = v;
    },
    makeCanvas: (width: number, height: number) => new Band(width, height),
    onRead: (fn: () => void) => {
      callback = fn;
    },
    onDraw: (fn: () => void) => {
      drawing = fn;
    },
  };
}
let startingQuestions = 0;
beforeEach(() => {
  startingQuestions = pageView().observe().questions;
  expect(startingQuestions).toBe(0);
});
afterEach(() => {
  setExportMemoryPolicy(null);
  if (startingQuestions === 0 && pageView().observe().questions > 0) pageView().retryUnsettledMemory();
  const endingQuestions = pageView().observe().questions;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(endingQuestions).toBe(startingQuestions);
});
describe.each([true, false])('Background alpha scan respects physical page custody (accounted=%s)', (gated) => {
  it('refuses uncached scan during an independent Open reservation, then permits ordinary retry', () => {
    const ledger = configure(gated);
    const fixture = setup(() => memoryBytes(ledger));
    const p = lane();
    const image = source();
    const hold = p.a.reserve();
    try {
      expect(hold).not.toBeNull();
      const first = { result: image.read(), allocations: fixture.made.length, readbacks: fixture.readbacks() };
      hold?.release();
      const second = { result: image.read(), allocations: fixture.made.length, readbacks: fixture.readbacks() };
      const observed = {
        first,
        second,
        constructionBytes: fixture.constructionBytes,
        dimensions: fixture.made.map((band) => [band.width, band.height]),
        settledBytes: memoryBytes(ledger),
        questions: pageView().observe().questions,
      };
      expect(observed).toEqual({
        first: { result: 'unknown', allocations: 0, readbacks: 0 },
        second: { result: 'background', allocations: 1, readbacks: 1 },
        constructionBytes: [gated ? 48 : 0],
        dimensions: [[0, 0]],
        settledBytes: 0,
        questions: 0,
      });
    } finally {
      hold?.release();
      p.a.unmount();
    }
  });
  it('does not start a reentrant decoder from a band readback; permits fresh Open after scan settles', async () => {
    const ledger = configure(gated);
    const fixture = setup(() => memoryBytes(ledger));
    const p = lane();
    let inside: Promise<unknown> | undefined;
    let duringReadback:
      { starts: number; decoding: string[]; reserved: number; bytes: number; readbacks: number } | undefined;
    fixture.onRead(() => {
      inside = p.enter();
      const scope = pageView().observe();
      duringReadback = {
        starts: p.starts.mock.calls.length,
        decoding: [...scope.decoding],
        reserved: scope.reserved,
        bytes: memoryBytes(ledger),
        readbacks: fixture.readbacks(),
      };
    });
    try {
      const scan = source(0).read();
      await inside;
      const afterRefusal = {
        starts: p.starts.mock.calls.length,
        decoding: [...pageView().observe().decoding],
        reserved: pageView().observe().reserved,
      };
      await p.enter();
      const observed = {
        scan,
        readbacks: fixture.readbacks(),
        duringReadback,
        afterRefusal,
        afterFreshOpen: {
          starts: p.starts.mock.calls.length,
          decoding: [...pageView().observe().decoding],
          reserved: pageView().observe().reserved,
        },
        constructionBytes: fixture.constructionBytes,
        dimensions: fixture.made.map((band) => [band.width, band.height]),
        settledBytes: memoryBytes(ledger),
      };
      expect(observed).toEqual({
        scan: 'ordinary',
        readbacks: 1,
        duringReadback: { starts: 0, decoding: [], reserved: 0, bytes: gated ? 48 : 0, readbacks: 1 },
        afterRefusal: { starts: 0, decoding: [], reserved: 0 },
        afterFreshOpen: { starts: 1, decoding: [], reserved: 0 },
        constructionBytes: [gated ? 48 : 0],
        dimensions: [[0, 0]],
        settledBytes: 0,
      });
    } finally {
      p.a.unmount();
    }
  });
  it('retains the exact failed scan band until it is reset before next independent Open', async () => {
    const ledger = configure(gated);
    const fixture = setup(() => memoryBytes(ledger));
    const p = lane();
    const image = source();
    fixture.setStuck(true);
    try {
      const initialResult = image.read();
      const band = fixture.made[0];
      const initial = {
        result: initialResult,
        allocations: fixture.made.length,
        readbacks: fixture.readbacks(),
        dimensions: band ? [band.width, band.height] : null,
        bytes: memoryBytes(ledger),
        debt: pageView().observe().questions,
      };
      const secondImage = source(0);
      const secondResult = secondImage.read();
      const second = {
        result: secondResult,
        allocations: fixture.made.length,
        readbacks: fixture.readbacks(),
      };
      await p.enter();
      const before = {
        starts: p.starts.mock.calls.length,
        debt: pageView().observe().questions,
        bytes: memoryBytes(ledger),
        dimensions: band ? [band.width, band.height] : null,
      };
      fixture.setStuck(false);
      await p.enter();
      const after = {
        starts: p.starts.mock.calls.length,
        debt: pageView().observe().questions,
        dimensions: band ? [band.width, band.height] : null,
        bytes: memoryBytes(ledger),
      };
      const retry = {
        first: image.read(),
        second: secondImage.read(),
        allocations: fixture.made.length,
        readbacks: fixture.readbacks(),
        dimensions: fixture.made.map((row) => [row.width, row.height]),
        bytes: memoryBytes(ledger),
      };
      expect({ initial, second, before, after, retry }).toEqual({
        initial: {
          result: 'unknown',
          allocations: 1,
          readbacks: 1,
          dimensions: [4, 3],
          bytes: gated ? 48 : 0,
          debt: 1,
        },
        second: { result: 'unknown', allocations: 1, readbacks: 1 },
        before: { starts: 0, debt: 1, bytes: gated ? 48 : 0, dimensions: [4, 3] },
        after: { starts: 1, debt: 0, dimensions: [0, 0], bytes: 0 },
        retry: {
          first: 'background',
          second: 'ordinary',
          allocations: 3,
          readbacks: 3,
          dimensions: [
            [0, 0],
            [0, 0],
            [0, 0],
          ],
          bytes: 0,
        },
      });
    } finally {
      fixture.setStuck(false);
      if (startingQuestions === 0 && pageView().observe().questions > 0) pageView().retryUnsettledMemory();
      p.a.unmount();
    }
  });
  it('does not destroy a known foreign backing returned by the allocation boundary', () => {
    const ledger = configure(gated);
    const fixture = setup(() => memoryBytes(ledger));
    const foreign = fixture.makeCanvas(4, 3);
    foreign.seedAlpha(73);
    const holder = ledger.adopt(foreign, 48);
    pageView().noteBacking(foreign);
    const draw = vi.fn();
    fixture.onDraw(draw);
    vi.stubGlobal('OffscreenCanvas', function () {
      return foreign;
    });
    try {
      const result = source().read();
      const observed = {
        result,
        draws: draw.mock.calls.length,
        readbacks: fixture.readbacks(),
        clearCalls: fixture.clearCalls(),
        dimensions: [foreign.width, foreign.height],
        alpha: foreign.alphaSnapshot(),
        liveBytes: ledger.snapshot().liveBytes,
        unmaterializedBytes: ledger.snapshot().unmaterializedBytes,
        debt: pageView().observe().questions,
      };
      expect(observed).toEqual({
        result: 'unknown',
        draws: 0,
        readbacks: 0,
        clearCalls: 0,
        dimensions: [4, 3],
        alpha: 73,
        liveBytes: 48,
        unmaterializedBytes: 0,
        debt: 0,
      });
    } finally {
      holder.release();
    }
  });
});
it('refuses a qualified scan without enough bytes before any band construction, then retries without poisoning cache', () => {
  let activeLedger = configure(true, 95);
  const fixture = setup(() => memoryBytes(activeLedger));
  const img = source();
  const first = {
    result: img.read(),
    allocations: fixture.made.length,
    readbacks: fixture.readbacks(),
    bytes: memoryBytes(activeLedger),
  };
  activeLedger = configure(true, 1000);
  const second = {
    result: img.read(),
    allocations: fixture.made.length,
    readbacks: fixture.readbacks(),
    bytes: memoryBytes(activeLedger),
  };
  expect({
    first,
    second,
    constructionBytes: fixture.constructionBytes,
    dimensions: fixture.made.map((band) => [band.width, band.height]),
  }).toEqual({
    first: { result: 'unknown', allocations: 0, readbacks: 0, bytes: 0 },
    second: { result: 'background', allocations: 1, readbacks: 1, bytes: 0 },
    constructionBytes: [48],
    dimensions: [[0, 0]],
  });
});
