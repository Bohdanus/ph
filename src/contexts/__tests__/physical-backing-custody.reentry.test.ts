import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import type { DurableReplayResult } from '../durable-replay.ts';
import { pageView } from '../open-physical-scope.ts';
import { BackingAliasRefusedError, FreshBacking } from '../physical-backing-custody.ts';

/** PEWORK-1939: what a private backing receipt does when it is used out of turn, or handed someone else's pixels. */
const bitmap = (width = 2, height = 3) =>
  ({ width, height, close: vi.fn() }) as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([true, false])('a receipt used out of turn (numeric policy: %s)', (gated) => {
  const make = () => {
    const ledger = gated ? new WorkspaceMemoryLedger(128) : null;
    return { ledger, grant: new FreshBacking(ledger, 2, 3) };
  };
  const credit = (ledger: WorkspaceMemoryLedger | null) =>
    ledger ? [ledger.snapshot().liveBytes, ledger.snapshot().unmaterializedBytes] : [0, 0];

  it('takes no raster after being released empty', () => {
    const { ledger, grant } = make();
    grant.release();
    const late = bitmap();

    expect(() => grant.bind(late)).toThrow('already bound or settled');
    grant.release();
    expect(late.close).not.toHaveBeenCalled();
    expect(credit(ledger)).toEqual([0, 0]);
  });

  // Which error the width read ends in is not pinned: the receipt has dropped the raster before the height is read.
  it.each(['width', 'height'] as const)('refuses to confirm a raster whose %s getter released it', (axis) => {
    const { ledger, grant } = make();
    const raster = bitmap();
    const size = raster[axis];
    Object.defineProperty(raster, axis, {
      get: () => {
        grant.release();
        return size;
      },
    });
    grant.bind(raster);

    expect(() => grant.confirm()).toThrow();
    grant.release();
    expect(raster.close).toHaveBeenCalledOnce();
    expect(grant.settled).toBe(true);
    expect(credit(ledger)).toEqual([0, 0]);
  });

  it('keeps its first raster when cleanup re-enters release and bind', () => {
    const { ledger, grant } = make();
    const first = bitmap();
    const foreign = bitmap();
    const refused: string[] = [];
    first.close.mockImplementation(() => {
      for (const reentry of [() => grant.release(), () => grant.bind(foreign)]) {
        try {
          reentry();
        } catch (error) {
          refused.push((error as Error).message);
        }
      }
    });
    grant.bind(first);
    grant.confirm();
    grant.release();

    expect(refused).toEqual([
      expect.stringContaining('remains unsettled'),
      expect.stringContaining('already bound or settled'),
    ]);
    expect(first.close).toHaveBeenCalledOnce();
    expect(foreign.close).not.toHaveBeenCalled();
    expect(grant.settled).toBe(true);
    expect(credit(ledger)).toEqual([0, 0]);
  });
});

const frame = { x: 0, y: 0, width: 4, height: 3 };

/** The real compositor, with only the surface and the final native conversion stood in for. */
function composition(ledger: WorkspaceMemoryLedger | null, convert: (source: unknown) => unknown) {
  const made: Array<{ width: number; height: number }> = [];
  class Canvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      made.push(this);
    }
    getContext() {
      return { setTransform: vi.fn(), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn() };
    }
  }
  vi.stubGlobal('OffscreenCanvas', Canvas);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => convert(source))
  );
  const registry = new AssetRegistry();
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
  return { made, registry, compose: () => composeDurableDocument(replay, request) };
}

const pageTakesWork = () => {
  const release = pageView().holdHeavy('next operation');
  release?.();
  return release !== null;
};

describe('a conversion that returns a bitmap someone else owns', () => {
  it.each([
    ['of the frame size', 4, 3, 48],
    ['of another size', 2, 3, 24],
  ])('leaves a ledger-owned bitmap %s open and still charged', async (_, width, height, bytes) => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const foreign = bitmap(width, height);
    const owner = ledger.adopt(foreign, bytes);
    const run = composition(ledger, () => foreign);

    await expect(run.compose()).rejects.toBeInstanceOf(BackingAliasRefusedError);
    expect(foreign.close).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: bytes, unmaterializedBytes: 0, openReservations: 0 });
    expect(run.made.map((canvas) => [canvas.width, canvas.height])).toEqual([[0, 0]]);
    expect(pageTakesWork()).toBe(true);
    owner.release();
    run.registry.shutdown();
  });

  it('leaves a published bitmap open where there is no numeric policy', async () => {
    const foreign = bitmap(4, 3);
    pageView().noteBacking(foreign);
    const run = composition(null, () => foreign);

    await expect(run.compose()).rejects.toBeInstanceOf(BackingAliasRefusedError);
    expect(foreign.close).not.toHaveBeenCalled();
    expect(run.made.map((canvas) => [canvas.width, canvas.height])).toEqual([[0, 0]]);
    expect(pageTakesWork()).toBe(true);
    run.registry.shutdown();
  });

  it.each([true, false])('refuses the frame itself as the result (numeric policy: %s)', async (gated) => {
    const ledger = gated ? new WorkspaceMemoryLedger(1000) : null;
    const run = composition(ledger, (source) => source);

    await expect(run.compose()).rejects.toBeInstanceOf(BackingAliasRefusedError);
    expect(run.made.map((canvas) => [canvas.width, canvas.height])).toEqual([[0, 0]]);
    expect(ledger?.snapshot().liveBytes ?? 0).toBe(0);
    expect(ledger?.snapshot().openReservations ?? 0).toBe(0);
    expect(pageTakesWork()).toBe(true);
    run.registry.shutdown();
  });
});
