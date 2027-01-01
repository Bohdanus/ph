import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { markPaintedDocument } from '../../../contexts/painted-document.ts';
import { Derivatives } from '../useWorkspaceThumbnails.ts';
import { REFRESH_DEBOUNCE_MS, ThumbnailCache, type ThumbnailDeps, type ThumbnailRequest } from '../photoThumbnail.ts';

const source = new Blob(['photo']);
const request = (id: string, version = 1): ThumbnailRequest => ({ id, version, source, width: 40, height: 30 });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

afterEach(() => {
  vi.restoreAllMocks();
  resetOpenPhysicalScopeForTests();
});

describe('thumbnail producer custody (PEWORK-2228)', () => {
  it('does not reenter the encoder while a source is being borrowed', async () => {
    let finish!: (blob: Blob) => void;
    const render = vi.fn(
      () =>
        new Promise<Blob>((resolve) => {
          finish = resolve;
        })
    );
    const deps: ThumbnailDeps = { render, createObjectURL: vi.fn(() => 'blob:first'), revokeObjectURL: vi.fn() };
    const cache = new ThumbnailCache(deps);
    let reentered = false;
    const a: ThumbnailRequest = {
      ...request('a'),
      borrow: () => {
        if (!reentered) {
          reentered = true;
          cache.sync([a]);
        }
        return () => {};
      },
    };
    cache.sync([a]);
    expect(render).toHaveBeenCalledTimes(1);
    finish(new Blob(['thumb']));
    await flush();
    cache.dispose();
  });

  it('does not read a source that is closed during its borrow', async () => {
    const render = vi.fn(async () => new Blob(['thumb']));
    const giveBack = vi.fn();
    const deps: ThumbnailDeps = { render, createObjectURL: vi.fn(() => 'blob:a'), revokeObjectURL: vi.fn() };
    const cache = new ThumbnailCache(deps);
    const a: ThumbnailRequest = {
      ...request('a'),
      borrow: () => {
        cache.sync([]);
        return giveBack;
      },
    };
    cache.sync([a]);
    await flush();
    expect(render).not.toHaveBeenCalled();
    expect(giveBack).toHaveBeenCalledOnce();
    cache.dispose();
  });

  it('revokes an object URL if its creation closes the photo reentrantly', async () => {
    const revokeObjectURL = vi.fn();
    const deps: ThumbnailDeps = {
      render: async () => new Blob(['thumb']),
      createObjectURL: () => {
        cache.sync([]);
        return 'blob:closed';
      },
      revokeObjectURL,
    };
    const cache = new ThumbnailCache(deps);
    cache.sync([request('a')]);
    await flush();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:closed');
    expect(cache.getSnapshot().size).toBe(0);
    cache.dispose();
  });

  it('retires the replacement URL if closing reenters while the old URL is revoked', async () => {
    vi.useFakeTimers();
    const live = new Set<string>();
    const revoked: string[] = [];
    let next = 0;
    let closeDuringRevoke = false;
    const deps: ThumbnailDeps = {
      render: async () => new Blob(['thumb']),
      createObjectURL: () => {
        const url = `blob:${++next}`;
        live.add(url);
        return url;
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
        live.delete(url);
        if (closeDuringRevoke) {
          closeDuringRevoke = false;
          cache.sync([]);
        }
      },
    };
    const cache = new ThumbnailCache(deps);
    try {
      cache.sync([request('a', 1)]);
      await flush();
      expect([...live]).toEqual(['blob:1']);
      cache.sync([request('a', 2)]);
      closeDuringRevoke = true;
      vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
      await flush();
      expect(cache.getSnapshot().size).toBe(0);
      expect([...live]).toEqual([]);
      expect(revoked.sort()).toEqual(['blob:1', 'blob:2']);
    } finally {
      cache.dispose();
      vi.useRealTimers();
    }
  });

  it('does not create an object URL for a closed photo after the encode settles', async () => {
    let finish!: (blob: Blob) => void;
    const createObjectURL = vi.fn(() => 'blob:closed');
    const deps: ThumbnailDeps = {
      render: () =>
        new Promise<Blob>((resolve) => {
          finish = resolve;
        }),
      createObjectURL,
      revokeObjectURL: vi.fn(),
    };
    const cache = new ThumbnailCache(deps);
    cache.sync([request('a')]);
    cache.sync([]);
    finish(new Blob(['thumb']));
    await flush();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(cache.getSnapshot().size).toBe(0);
    cache.dispose();
  });

  // The separate page-admission migration remains open; this pins the live defect without claiming it is fixed.
  it.fails('does not make a thumbnail copy while independent heavy editor work is held', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    markPaintedDocument(canvas, 'document-a');
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never);
    const creates = vi.spyOn(document, 'createElement');
    const derivatives = new Derivatives();
    const unhold = derivatives.hold();
    const a = { id: 'a', data: { documentId: 'document-a' } };
    const operation = pageView().holdHeavy('another editor operation');
    expect(operation).not.toBeNull();
    try {
      derivatives.update([a], a, canvas, 'document-a');
      expect(creates).not.toHaveBeenCalled();
    } finally {
      operation?.();
      unhold();
      await flush();
    }
  });

  it.fails('never starts native work while independent heavy editor work is held', async () => {
    const operation = pageView().holdHeavy('another editor operation');
    expect(operation).not.toBeNull();
    const render = vi.fn(async () => new Blob(['thumb']));
    const deps: ThumbnailDeps = { render, createObjectURL: vi.fn(() => 'blob:a'), revokeObjectURL: vi.fn() };
    const cache = new ThumbnailCache(deps);
    try {
      cache.sync([request('a')]);
      expect(render).not.toHaveBeenCalled();
    } finally {
      operation?.();
      cache.dispose();
      await flush();
    }
  });
});
