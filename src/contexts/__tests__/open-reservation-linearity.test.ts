import { describe, expect, it, vi } from 'vitest';
import { foregroundAdmits } from '../foreground-authority.ts';
import { createOpenDecodeLane, type OpenCustody, type OpenReservation } from '../open-decode-lane.ts';
import { createOpenPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

// PEWORK-1752. Exercise the actual lane. The injected gesture reader is a synchronous
// reentry port in these tests. The mounted reader currently just reads the gesture.
function setup() {
  const scope = createOpenPhysicalScope();
  const decode = vi.fn((file: File): Promise<ImageUploadResponse> =>
    Promise.resolve({ fileName: file.name, image: document.createElement('img') })
  );
  const reports = { started: vi.fn(), idle: vi.fn(), dropped: vi.fn(), busy: vi.fn() };
  const gesture = vi.fn(() => false);
  const lane = createOpenDecodeLane(decode, reports, scope, gesture);
  lane.mount();
  return { scope, lane, gesture, reports, decode };
}

function required<T>(value: T | null): T {
  if (value === null) throw new Error('Expected admission');
  return value;
}

const file = () => new File(['x'], 'same.png');

describe('one issued Open reservation authorizes one producer', () => {
  it.each(['holds', 'begin', 'enter'] as const)(
    'rejects a spread copy at %s without consuming the original',
    async (entry) => {
      const { lane, decode, reports } = setup();
      const hold = required(lane.reserve());
      const copy = { ...hold };
      const wanted = vi.fn(() => true);
      try {
        if (entry === 'holds') expect(lane.holds(copy)).toBe(false);
        if (entry === 'begin') {
          const unexpected = lane.begin(copy, 'copy');
          unexpected?.();
          expect(unexpected).toBeNull();
        }
        if (entry === 'enter') {
          const unexpected = await lane.enter(file(), wanted, copy);
          unexpected?.release('refused');
          expect(unexpected).toBeNull();
        }
        expect(wanted).not.toHaveBeenCalled();
        expect(decode).not.toHaveBeenCalled();
        expect(reports.idle).not.toHaveBeenCalled();
        expect(lane.holds(hold)).toBe(true);
        const accepted = required(await lane.enter(file(), () => true, hold));
        try {
          expect(accepted.isLive()).toBe(true);
          expect(decode).toHaveBeenCalledTimes(1);
          expect(lane.begin(hold, 'duplicate')).toBeNull();
        } finally {
          accepted.release('refused');
        }
        expect(reports.idle).toHaveBeenCalledTimes(1);
      } finally {
        hold.release();
        lane.unmount();
      }
    }
  );

  it('cannot overwrite a reservation made by a synchronous callback or strand the next request', () => {
    const { lane, gesture, reports } = setup();
    const nested: OpenReservation[] = [];
    gesture.mockImplementationOnce(() => {
      const request = lane.reserve();
      if (request) nested.push(request);
      return false;
    });
    try {
      const outer = lane.reserve();
      const grants = outer ? [outer, ...nested] : nested;
      const live = grants.map((grant) => lane.holds(grant));
      for (const grant of grants) grant.release();
      expect.soft(live).toEqual([true]);
      expect.soft(reports.started).toHaveBeenCalledTimes(1);
      expect.soft(reports.idle).toHaveBeenCalledTimes(1);
      required(lane.reserve()).release();
    } finally {
      lane.unmount();
    }
  });

  it('does not start a second producer if the final gesture read already promoted this hold', async () => {
    const { lane, gesture, reports, decode } = setup();
    const hold = required(lane.reserve());
    const nested: OpenCustody[] = [];
    const reenter = vi.fn(() => {
      const custody = lane.begin(hold, 'nested');
      if (custody) nested.push(custody);
      return false;
    });
    const wanted = vi
      .fn(() => true)
      .mockImplementationOnce(() => {
        gesture.mockImplementationOnce(reenter);
        return true;
      });
    try {
      const outer = await lane.enter(file(), wanted, hold);
      try {
        expect(reenter).toHaveBeenCalledTimes(1);
        expect.soft(decode.mock.calls.length + nested.length).toBe(1);
        if (nested.length) {
          expect(nested[0].isLive()).toBe(true);
          expect.soft(outer).toBeNull();
        } else {
          expect(required(outer).isLive()).toBe(true);
        }
        hold.release();
        expect(lane.reserve()).toBeNull();
        expect(reports.idle).not.toHaveBeenCalled();
      } finally {
        outer?.release('refused');
        for (const finish of nested) finish();
      }
      expect(reports.idle).toHaveBeenCalledTimes(1);
      const fresh = required(lane.reserve());
      for (const finish of nested) finish();
      expect(lane.holds(fresh)).toBe(true);
      fresh.release();
    } finally {
      lane.unmount();
    }
  });

  it('does not retire a nested producer when the outer begin probe reports a gesture', () => {
    const { lane, gesture, reports } = setup();
    const hold = required(lane.reserve());
    const nested: OpenCustody[] = [];
    gesture.mockImplementationOnce(() => {
      const custody = lane.begin(hold, 'nested');
      if (custody) nested.push(custody);
      return true;
    });
    try {
      expect(lane.begin(hold, 'outer')).toBeNull();
      if (nested.length) {
        expect.soft(nested[0].isLive()).toBe(true);
        expect.soft(reports.idle).not.toHaveBeenCalled();
        expect(lane.reserve()).toBeNull();
      } else {
        expect(reports.idle).toHaveBeenCalledTimes(1);
      }
    } finally {
      for (const finish of nested) finish();
      lane.unmount();
    }
    expect(reports.idle).toHaveBeenCalledTimes(1);
  });

  it.each(['begin', 'enter'] as const)(
    'revokes %s publication on unmount inside the owner callback, retaining custody',
    async (entry) => {
      const { lane, scope, reports } = setup();
      const hold = required(lane.reserve());
      const owner =
        entry === 'begin'
          ? required(lane.begin(hold, 'same.png'))
          : required(await lane.enter(file(), () => true, hold));
      const finish = () => (typeof owner === 'function' ? owner() : owner.release('refused'));
      try {
        const permitted = owner.runAsOwner(() => {
          expect(foregroundAdmits(scope)).toBe(true);
          lane.unmount();
          lane.mount();
          expect(owner.isLive()).toBe(false);
          return foregroundAdmits(scope);
        });
        expect.soft(permitted).toBe(false);
        expect(lane.reserve()).toBeNull();
        expect(reports.idle).not.toHaveBeenCalled();
        finish();
        expect(reports.idle).toHaveBeenCalledTimes(1);
        const next = required(lane.begin(required(lane.reserve()), 'same.png'));
        try {
          finish();
          expect(next.isLive()).toBe(true);
          expect(foregroundAdmits(scope)).toBe(false);
          expect(next.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
        } finally {
          next();
        }
        expect(reports.idle).toHaveBeenCalledTimes(2);
      } finally {
        finish();
        lane.unmount();
      }
    }
  );
});
