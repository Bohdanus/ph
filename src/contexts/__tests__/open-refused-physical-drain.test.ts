import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createOpenDecodeLane,
  discardUnpublished,
  holdUpload,
  markRefusedBeforePublication,
  publishUpload,
} from '../open-decode-lane.ts';
import { createOpenPhysicalScope, openPhysicalScope, type OpenPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

// Decoder-issued stand-ins, not live/borrowed layer surfaces. Setter receipts model faults at the
// actual retirement boundary; zero dimensions here are not a measurement of browser RSS.
function raster(fail: readonly ('width' | 'height')[] = []) {
  let width = 4;
  let height = 4;
  const attempts: string[] = [];
  const bitmap = {
    getContext: () => null,
    get width() {
      return width;
    },
    set width(value: number) {
      attempts.push('width');
      if (fail.includes('width')) throw new Error('injected width reset refusal');
      width = value;
    },
    get height() {
      return height;
    },
    set height(value: number) {
      attempts.push('height');
      if (fail.includes('height')) throw new Error('injected height reset refusal');
      height = value;
    },
  };
  return { bitmap, attempts };
}

type Raster = ReturnType<typeof raster>;

function decoded(layers: Record<string, { bitmap: Raster['bitmap'] }>): ImageUploadResponse {
  // Only these fields are read by the real lane's retirement path; no fake publication or PsdDocument conversion.
  return { fileName: 'a.psd', document: { layers } } as unknown as ImageUploadResponse;
}

function oneRaster(source: Raster) {
  return decoded({ first: { bitmap: source.bitmap }, alias: { bitmap: source.bitmap } });
}

function lane(physical: OpenPhysicalScope, decode: () => Promise<ImageUploadResponse>) {
  return createOpenDecodeLane(decode, { dropped() {}, busy() {}, started() {}, idle() {} }, physical);
}

const file = (name = 'a.psd') => new File([], name);
const wanted = () => true;

// Exercise the real lane twice, once through enter (Open/drop) and once through begin
// (Add/Recover). Count synchronous decoder/producer starts, not completed promises.
// Release unexpected successful claims too, so intentionally red diagnostics do not leak timers.
async function independentAttempts(physical: OpenPhysicalScope) {
  let openStarts = 0;
  let delegatedStarts = 0;
  const next = lane(physical, async () => {
    openStarts++;
    return oneRaster(raster());
  });
  const delegated = lane(physical, async () => {
    throw new Error('delegated commands must not call the ordinary decoder');
  });
  try {
    const claim = await next.enter(file('b.psd'), wanted);
    claim?.release('refused');
    const reservation = delegated.reserve();
    try {
      const custody = delegated.begin(reservation, 'c.psd');
      if (custody) {
        delegatedStarts++;
        custody();
      }
    } finally {
      reservation?.release();
    }
    return { openStarts, delegatedStarts };
  } finally {
    next.unmount();
    delegated.unmount();
  }
}

const blocked = { openStarts: 0, delegatedStarts: 0 };
const admitted = { openStarts: 1, delegatedStarts: 1 };

describe('PEWORK-1747 refused Open physical drain', () => {
  beforeEach(() => {
    // The global test setup drains and restores fake timers after every case. A conservative
    // unresolved custody must not leave the test process waiting for a real 60-second notice.
    vi.useFakeTimers();
  });

  for (const fail of [['width'], ['width', 'height']] as const) {
    it(`does not return admission after an unconfirmed ${fail.join('+')} reset`, async () => {
      const physical = createOpenPhysicalScope();
      const source = raster(fail);
      const owner = lane(physical, async () => oneRaster(source));
      try {
        const claim = (await owner.enter(file(), wanted))!;
        expect(claim.isLive()).toBe(true);
        claim.release('refused');
        claim.release('refused');
        owner.unmount();
        // Physical admission must survive replacement of the logical provider.
        expect(source.attempts).toEqual(['width', 'height']);
        expect(source.bitmap.width).toBe(4);
        expect(source.bitmap.height).toBe(fail.length === 2 ? 4 : 0);
        expect(await independentAttempts(physical)).toEqual(blocked);
      } finally {
        owner.unmount();
      }
    });
  }

  it('retains custody across unmount, late decode settlement and failed retirement', async () => {
    const physical = createOpenPhysicalScope();
    const source = raster(['width', 'height']);
    let finish!: (data: ImageUploadResponse) => void;
    let starts = 0;
    const owner = lane(physical, () => {
      starts++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = owner.enter(file(), wanted);
    try {
      expect(starts).toBe(1);
      owner.unmount();
      expect(await independentAttempts(physical)).toEqual(blocked);
      finish(oneRaster(source));
      expect(await pending).toBeNull();
      expect(source.attempts).toEqual(['width', 'height']);
      expect(await independentAttempts(physical)).toEqual(blocked);
    } finally {
      // Also drain if the assertion before explicit settlement was the failure.
      owner.unmount();
      finish?.(oneRaster(source));
      await pending;
    }
  });

  it('retains custody when the original wanted predicate lapses before the claim', async () => {
    const physical = createOpenPhysicalScope();
    const source = raster(['width']);
    let current = true;
    const owner = lane(physical, async () => {
      current = false;
      return oneRaster(source);
    });
    try {
      const claim = (await owner.enter(file(), () => current))!;
      expect(claim.isLive()).toBe(false);
      // A refused-by-caller claim is discarded even without an explicit result.
      claim.release();
      expect(source.attempts).toEqual(['width', 'height']);
      expect(await independentAttempts(physical)).toEqual(blocked);
    } finally {
      owner.unmount();
    }
  });

  it('retires readable siblings despite an unreadable layer record and retains uncertainty', async () => {
    const physical = createOpenPhysicalScope();
    const first = raster();
    const last = raster();
    let unreadable = 0;
    const data = decoded({
      first: { bitmap: first.bitmap },
      get broken(): { bitmap: Raster['bitmap'] } {
        unreadable++;
        throw new Error('injected layer enumeration failure');
      },
      again: { bitmap: first.bitmap },
      last: { bitmap: last.bitmap },
    });
    const owner = lane(physical, async () => data);
    try {
      const claim = (await owner.enter(file(), wanted))!;
      claim.release('refused');
      expect(unreadable).toBe(1);
      const subsequent = await independentAttempts(physical);
      expect({ first: first.attempts, last: last.attempts, subsequent }).toEqual({
        first: ['width', 'height'],
        last: ['width', 'height'],
        subsequent: blocked,
      });
    } finally {
      owner.unmount();
    }
  });

  it('retires readable siblings despite a throwing bitmap getter and retains uncertainty', async () => {
    const physical = createOpenPhysicalScope();
    const intact = raster();
    const data = decoded({
      broken: {
        get bitmap(): Raster['bitmap'] {
          throw new Error('injected bitmap access failure');
        },
      },
      intact: { bitmap: intact.bitmap },
    });
    const owner = lane(physical, async () => data);
    try {
      const claim = (await owner.enter(file(), wanted))!;
      claim.release('refused');
      expect(intact.attempts).toEqual(['width', 'height']);
      expect(await independentAttempts(physical)).toEqual(blocked);
    } finally {
      owner.unmount();
    }
  });

  it('does not interpret failed HTML image source retirement as physical settlement', async () => {
    const physical = createOpenPhysicalScope();
    let removals = 0;
    const data = {
      fileName: 'a.png',
      image: {
        removeAttribute(name: string) {
          expect(name).toBe('src');
          removals++;
          throw new Error('injected source reset failure');
        },
      },
    } as unknown as ImageUploadResponse;
    const owner = lane(physical, async () => data);
    try {
      const claim = (await owner.enter(file('a.png'), wanted))!;
      claim.release('refused');
      expect(removals).toBe(1);
      expect(await independentAttempts(physical)).toEqual(blocked);
    } finally {
      owner.unmount();
    }
  });

  it('preserves the original pre-publication exception without granting new producer credit', async () => {
    const physical = createOpenPhysicalScope();
    const source = raster(['width']);
    const data = oneRaster(source);
    const owner = lane(physical, async () => data);
    try {
      const claim = (await owner.enter(file(), wanted))!;
      holdUpload(claim);
      const primary = new Error('original importer failure');
      markRefusedBeforePublication(primary, data);
      await expect(
        publishUpload(data, async () => {
          throw primary;
        })
      ).rejects.toBe(primary);
      expect(source.attempts).toEqual(['width', 'height']);
      expect(await independentAttempts(physical)).toEqual(blocked);
    } finally {
      owner.unmount();
    }
  });

  it('keeps Recover discard uncertainty visible to the page scope after delegated work ends', async () => {
    const physical = openPhysicalScope();
    const originalQuestions = new Map(physical.unconfirmed);
    const owner = lane(physical, async () => oneRaster(raster()));
    const source = raster(['width']);
    const reservation = owner.reserve();
    const custody = owner.begin(reservation, 'recover.psd');
    try {
      expect(custody).not.toBeNull();
      discardUnpublished(oneRaster(source));
      custody?.();
      expect(source.attempts).toEqual(['width', 'height']);
      expect(await independentAttempts(physical)).toEqual(blocked);
    } finally {
      custody?.();
      reservation?.release();
      owner.unmount();
      // This test alone intentionally creates uncertainty in the module's actual page scope.
      // Restore existing registrations verbatim; do not remove other tests' application questions.
      physical.unconfirmed.clear();
      for (const [key, question] of originalQuestions) physical.unconfirmed.set(key, question);
    }
  });

  it('resets both axes of aliased owned backing only once and admits fresh work when clean', async () => {
    const physical = createOpenPhysicalScope();
    const source = raster();
    const owner = lane(physical, async () => oneRaster(source));
    try {
      const claim = (await owner.enter(file(), wanted))!;
      claim.release('refused');
      claim.release('refused');
      expect(source.attempts).toEqual(['width', 'height']);
      expect([source.bitmap.width, source.bitmap.height]).toEqual([0, 0]);
      expect(await independentAttempts(physical)).toEqual(admitted);
    } finally {
      owner.unmount();
    }
  });

  it('still admits new work when a retired provider cleanly discards its late result', async () => {
    const physical = createOpenPhysicalScope();
    const source = raster();
    let finish!: (data: ImageUploadResponse) => void;
    const owner = lane(
      physical,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const pending = owner.enter(file(), wanted);
    try {
      owner.unmount();
      expect(await independentAttempts(physical)).toEqual(blocked);
      finish(oneRaster(source));
      expect(await pending).toBeNull();
      expect(source.attempts).toEqual(['width', 'height']);
      expect(await independentAttempts(physical)).toEqual(admitted);
    } finally {
      owner.unmount();
      finish?.(oneRaster(source));
      await pending;
    }
  });

  it('does not retire accepted backing and admits fresh work after actual handoff', async () => {
    const physical = createOpenPhysicalScope();
    const source = raster();
    const owner = lane(physical, async () => oneRaster(source));
    try {
      const claim = (await owner.enter(file(), wanted))!;
      expect(await independentAttempts(physical)).toEqual(blocked);
      claim.release('accepted');
      claim.release('refused');
      expect(source.attempts).toEqual([]);
      expect([source.bitmap.width, source.bitmap.height]).toEqual([4, 4]);
      expect(await independentAttempts(physical)).toEqual(admitted);
    } finally {
      owner.unmount();
    }
  });
});
