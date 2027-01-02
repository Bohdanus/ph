import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, OPEN_STUCK_AFTER_MS } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function raster(name: string, detachFails = false) {
  const removeAttribute = vi.fn(() => {
    if (detachFails) throw new Error('injected source retirement failure');
  });
  const result: ImageUploadResponse = {
    image: { removeAttribute } as unknown as HTMLImageElement,
    fileName: name,
  };
  return { result, removeAttribute };
}

function setup(detachFails = false) {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const aFile = new File(['a'], 'a.png');
  const bFile = new File(['b'], 'b.png');
  const a = raster(aFile.name, detachFails);
  const b = raster(bFile.name);
  const producer = deferred<ImageUploadResponse>();
  const decode = vi.fn((file: File) => (file === aFile ? producer.promise : Promise.resolve(b.result)));
  const reports = { started: vi.fn(), idle: vi.fn(), busy: vi.fn(), dropped: vi.fn() };
  const lane = createOpenDecodeLane(decode, reports);
  const reservation = lane.reserve();
  if (!reservation) throw new Error('initial reservation was refused');
  const opening = lane.enter(aFile, () => true, reservation);
  return { a, b, bFile, producer, decode, reports, lane, reservation, opening };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Open producer settlement custody (PEWORK-1636)', () => {
  it('refuses another decode after cancellation and a diagnostic timeout, then admits it after confirmed detach', async () => {
    const { a, b, bFile, producer, decode, reports, lane, reservation, opening } = setup();
    expect(decode).toHaveBeenCalledTimes(1);

    lane.unmount();
    lane.mount();
    reservation.release();
    vi.advanceTimersByTime(OPEN_STUCK_AFTER_MS + 1);
    expect(await lane.enter(bFile, () => true)).toBeNull();
    expect(reports.busy).toHaveBeenLastCalledWith('a.png', true);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(a.removeAttribute).not.toHaveBeenCalled();

    producer.resolve(a.result);
    expect(await opening).toBeNull();
    expect(a.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');

    const current = await lane.enter(bFile, () => true);
    expect(current?.data).toBe(b.result);
    reservation.release();
    expect(current?.isLive()).toBe(true);
    current?.release('accepted');
    expect(b.removeAttribute).not.toHaveBeenCalled();
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it('admits a fresh request after a cancelled producer rejects without an output', async () => {
    const { a, b, bFile, producer, decode, lane, opening } = setup();
    lane.unmount();
    lane.mount();
    vi.advanceTimersByTime(OPEN_STUCK_AFTER_MS + 1);
    expect(await lane.enter(bFile, () => true)).toBeNull();

    producer.reject(new Error('decode rejected before returning data'));
    expect(await opening).toBeNull();
    expect(a.removeAttribute).not.toHaveBeenCalled();
    const current = await lane.enter(bFile, () => true);
    expect(current?.data).toBe(b.result);
    current?.release('accepted');
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it.each(['unmounted producer', 'refused publication'] as const)(
    'withholds a new decode when source retirement is uncertain after %s',
    async (path) => {
      const { a, bFile, producer, decode, reports, lane, reservation, opening } = setup(true);
      expect(decode).toHaveBeenCalledTimes(1);
      if (path === 'unmounted producer') {
        lane.unmount();
        lane.mount();
      }

      reservation.release();
      vi.advanceTimersByTime(OPEN_STUCK_AFTER_MS + 1);
      expect(await lane.enter(bFile, () => true)).toBeNull();
      expect(decode).toHaveBeenCalledTimes(1);
      expect(a.removeAttribute).not.toHaveBeenCalled();

      producer.resolve(a.result);
      const claim = await opening;
      if (path === 'unmounted producer') {
        expect(claim).toBeNull();
      } else {
        expect(claim?.data).toBe(a.result);
        claim?.release('refused');
        claim?.release('refused');
      }
      expect(a.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
      expect(console.error).toHaveBeenCalled();

      // A reported exception is not a settlement receipt. Neither an obsolete reservation nor elapsed time can return custody.
      reservation.release();
      vi.advanceTimersByTime(OPEN_STUCK_AFTER_MS + 1);
      const unexpected = await lane.enter(bFile, () => true);
      // Retire the negative control if the current, unsafe implementation admits it.
      unexpected?.release('accepted');
      expect(unexpected).toBeNull();
      expect(decode).toHaveBeenCalledTimes(1);
      expect(reports.started).toHaveBeenCalledTimes(1);
    }
  );
});
