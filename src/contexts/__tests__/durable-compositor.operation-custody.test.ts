import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeDurableDocument } from '../durable-compositor.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { reserveCompositionBacking } from '../physical-backing-custody.ts';
import { openPhysicalScope, pageView, createOpenPhysicalScope, type HeavyRelease } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { DurableReplayResult } from '../durable-replay.ts';

const frame = { x: 0, y: 0, width: 4, height: 3 };
function fixture(qualified: boolean) {
  const scope = openPhysicalScope();
  const registry = new AssetRegistry();
  const ledger = qualified ? new WorkspaceMemoryLedger(1000) : null;
  const made: Array<{ width: number; height: number }> = [];
  let onMake = () => {};
  class Canvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      made.push(this);
      onMake();
    }
    getContext() {
      return { setTransform: vi.fn(), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn() };
    }
  }
  vi.stubGlobal('OffscreenCanvas', Canvas);
  const close = vi.fn();
  const convert = vi.fn(async () => ({ width: 4, height: 3, close }) as unknown as ImageBitmap);
  vi.stubGlobal('createImageBitmap', convert);
  const replay: DurableReplayResult = {
    documentId: 'doc',
    documentRevision: 1,
    branchRevision: 0,
    durableRevision: 1,
    cursor: 0,
    frame,
    totalSize: { width: 4, height: 3 },
    layers: {},
    selections: { selections: [], activeSelectionId: null },
    activeLayerId: null,
  };
  const request = {
    documentId: 'doc',
    baselineAssetGeneration: registry.getDocumentGeneration('doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
    memoryLedger: ledger,
  };
  return {
    scope,
    registry,
    ledger,
    made,
    close,
    convert,
    replay,
    request,
    onMake: (fn: () => void) => {
      onMake = fn;
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe.each([true, false])('compositor operation gate, qualified=%s', (qualified) => {
  it('refuses direct independent, forged and foreign owner before allocation while Open owns page', async () => {
    const f = fixture(qualified);
    const hold = Symbol('Open');
    expect(f.scope.hold(hold)).toBe(true);
    const otherScope = createOpenPhysicalScope();
    const wrong = otherScope.holdHeavy('other scope')!;
    try {
      await expect(composeDurableDocument(f.replay, f.request)).rejects.toMatchObject({ name: 'AbortError' });
      await expect(
        composeDurableDocument(f.replay, { ...f.request, operationOwner: (() => {}) as HeavyRelease })
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(composeDurableDocument(f.replay, { ...f.request, operationOwner: wrong })).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(f.made).toHaveLength(0);
      expect(f.convert).not.toHaveBeenCalled();
      expect(f.ledger?.snapshot().openReservations ?? 0).toBe(0);
    } finally {
      f.scope.release(hold);
      wrong();
      f.registry.shutdown();
    }
  });
  it('the lower frame/result reserve refuses a structural fake before charging the ledger', () => {
    const f = fixture(qualified);
    const hold = Symbol('independent Open');
    expect(f.scope.hold(hold)).toBe(true);
    try {
      expect(() =>
        reserveCompositionBacking(f.ledger, 4, 3, true, {
          start() {},
          current: () => true,
          settlementCurrent: () => true,
          finish() {},
        })
      ).toThrow('no live authority');
      expect(f.ledger?.snapshot().openReservations ?? 0).toBe(0);
    } finally {
      f.scope.release(hold);
      f.registry.shutdown();
    }
  });
  it('pins real asynchronous conversion after logical owner release and retires the late result', async () => {
    const f = fixture(qualified);
    let resolveBitmap!: (value: ImageBitmap) => void;
    let nativeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      nativeStarted = resolve;
    });
    f.convert.mockImplementation(() => {
      nativeStarted();
      return new Promise((resolve) => {
        resolveBitmap = resolve;
      });
    });
    const owner = f.scope.holdHeavy('history')!;
    const p = composeDurableDocument(f.replay, { ...f.request, operationOwner: owner });
    const hold = Symbol('Open');
    try {
      await started;
      expect(f.made).toHaveLength(1);
      owner();
      expect(f.scope.heavyHeld()).toBe(true);
      expect(f.scope.hold(hold)).toBe(false);
      resolveBitmap({ width: 4, height: 3, close: f.close } as unknown as ImageBitmap);
      await expect(p).rejects.toMatchObject({ name: 'AbortError' });
      expect(f.close).toHaveBeenCalledOnce();
      expect(f.made.map((c) => [c.width, c.height])).toEqual([[0, 0]]);
      expect(f.ledger?.snapshot().liveBytes ?? 0).toBe(0);
      expect(f.ledger?.snapshot().openReservations ?? 0).toBe(0);
      expect(f.scope.hold(hold)).toBe(true);
    } finally {
      owner();
      f.scope.release(hold);
      await p.catch(() => {});
      f.registry.shutdown();
    }
  });
  it('allows explicit same owner nested composites without independent acquisition', async () => {
    const f = fixture(qualified);
    const owner = f.scope.holdHeavy('Save')!;
    let first: Awaited<ReturnType<typeof composeDurableDocument>> | undefined;
    let second: typeof first;
    try {
      // Each native result must be distinct; fixture returns fresh object each time.
      first = await composeDurableDocument(f.replay, { ...f.request, operationOwner: owner });
      await expect(composeDurableDocument(f.replay, f.request)).rejects.toMatchObject({ name: 'AbortError' });
      second = await composeDurableDocument(f.replay, { ...f.request, operationOwner: owner });
      expect(f.made).toHaveLength(2);
      first.release();
      second.release();
      expect(f.scope.heavyHeld()).toBe(true);
      expect(f.close).toHaveBeenCalledTimes(2);
    } finally {
      first?.release();
      second?.release();
      owner();
      f.registry.shutdown();
    }
    expect(f.scope.heavyHeld()).toBe(false);
  });
  it('holds a standalone private composite until caller releases its exact result', async () => {
    const f = fixture(qualified);
    const composite = await composeDurableDocument(f.replay, f.request);
    const another = Symbol('Open');
    try {
      expect(f.scope.hold(another)).toBe(false);
      composite.release();
      expect(f.scope.hold(another)).toBe(true);
      expect(f.close).toHaveBeenCalledOnce();
    } finally {
      composite.release();
      f.scope.release(another);
      f.registry.shutdown();
    }
    expect(pageView().observe().questions).toBe(0);
  });
});
