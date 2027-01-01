/**
 * PEWORK-1946, OPEN DEFECT: an outgoing canvas that would not empty is owed to the page, and may be emptied only while the
 * owner that replaced it is still registered. Once that owner unmounts, nothing can ever settle the debt, and every later
 * Open is refused until a reload.
 *
 * The `it.fails` cases state the wanted behaviour and turn red once it holds: make them ordinary and delete the cases that
 * pin today's behaviour. A new surface on the same ref is its own case: letting a retry through only while no owner is
 * registered for the ref would satisfy the first and leave that one stuck.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import {
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  resetUnfreedDocumentSurfacesForTests,
} from '../document-surfaces.ts';
import { createOpenDecodeLane } from '../../contexts/open-decode-lane.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';

afterEach(() => {
  cleanup();
  // Forgets the stuck stage, so that a last retry can drop its obligation instead of handing it to the next case.
  resetUnfreedDocumentSurfacesForTests();
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

/** A mounted surface whose outgoing canvas would not empty at publication, and still will not until `lift`. */
function publishedWithACanvasOwed() {
  const ref = { current: null as HTMLCanvasElement | null };
  const view = render(<DocumentSurface surfaceRef={ref} data-testid="surface" />);
  const old = ref.current!;
  old.width = 3;
  old.height = 2;
  let stuck = true;
  for (const axis of ['width', 'height'] as const) {
    const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
    Object.defineProperty(old, axis, {
      configurable: true,
      get: () => real.get!.call(old),
      set: (value: number) => {
        if (!(stuck && value === 0)) real.set!.call(old, value);
      },
    });
  }
  prepareDocumentSurfaces([ref], 'next', 4, 3, 1, { freeReplaced: true });
  publishDocumentSurfaces(ref, 'next');
  expect(ref.current).not.toBe(old);
  expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
  const lift = () => {
    stuck = false;
  };
  const dimensions = () => [old.width, old.height];
  return { view, ref, dimensions, lift };
}

/** The same ref gets a new surface, as when the host is remounted. */
function remountOnTheSameRef({ view, ref }: ReturnType<typeof publishedWithACanvasOwed>) {
  const before = ref.current;
  view.rerender(<DocumentSurface key="next" surfaceRef={ref} data-testid="surface" />);
  const next = ref.current!;
  expect(next).not.toBe(before);
  next.width = 7;
  next.height = 4;
  return () => [next.width, next.height];
}

/** How many times an Open got as far as the decoder. */
async function openStarts() {
  const starts = vi.fn(async () => ({ image: { removeAttribute: vi.fn() } }) as unknown as ImageUploadResponse);
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() };
  const lane = createOpenDecodeLane(starts, reports, openPhysicalScope());
  lane.mount();
  const claim = await lane.enter(new File(['x'], 'later.png'), () => true);
  claim?.release('refused');
  lane.unmount();
  return starts.mock.calls.length;
}

describe('a canvas owed by a published surface', () => {
  it('is emptied by a retry while its surface is still mounted', async () => {
    const { dimensions, lift } = publishedWithACanvasOwed();
    expect(await openStarts()).toBe(0);
    lift();
    expect(await openStarts()).toBe(1);
    expect(dimensions()).toEqual([0, 0]);
  });

  it('PEWORK-1946, as it is today: unmounted first, it is never emptied and later Opens stay refused', async () => {
    const { view, dimensions, lift } = publishedWithACanvasOwed();
    lift();
    view.unmount();
    render(<DocumentSurface surfaceRef={{ current: null }} data-testid="remounted" />);
    expect(await openStarts()).toBe(0);
    expect(await openStarts()).toBe(0);
    expect(dimensions()).toEqual([3, 2]);
  });

  it.fails('PEWORK-1946: unmounted first, a later retry still empties it and admits an Open', async () => {
    const { view, dimensions, lift } = publishedWithACanvasOwed();
    lift();
    view.unmount();
    expect(await openStarts()).toBe(1);
    expect(dimensions()).toEqual([0, 0]);
  });

  it('PEWORK-1946, as it is today: a new surface on the same ref leaves the outgoing canvas owed', async () => {
    const surface = publishedWithACanvasOwed();
    const current = remountOnTheSameRef(surface);
    surface.lift();
    expect(await openStarts()).toBe(0);
    expect(surface.dimensions()).toEqual([3, 2]);
    expect(current()).toEqual([7, 4]);
  });

  it.fails(
    'PEWORK-1946: after a remount on the same ref, Opens wait for the old canvas and spare the new one',
    async () => {
      const surface = publishedWithACanvasOwed();
      const current = remountOnTheSameRef(surface);
      expect(await openStarts()).toBe(0);
      surface.lift();
      expect(await openStarts()).toBe(1);
      expect(surface.dimensions()).toEqual([0, 0]);
      expect(current()).toEqual([7, 4]);
    }
  );
});
