// Reviewer proposal for PEWORK-628 (the card's tiny synthetic case; the missing "headless dirty A plus held export" test).
// Goes at src/contexts/__tests__/open-admission.dirty-a-held-export.test.tsx. Passes at HEAD.
// Cap 100. Dirty A (a REAL store document) retains 40 through a ticket; an export holds 35; B needs final 20 + peakExtra 10.
// 40 + 35 + 30 = 105 > 100: B is refused after reading only the 33 header bytes, BEFORE any whole-file read, decode or store
// call; a logical cancel of the export alone releases nothing; after the export drains, 40 + 30 = 70 fits; adoption keeps 20
// and gives the 10 back; closing B returns to 40; A is never touched (same document id, still dirty, same Undo cursor, same
// registry session). Because no production route exists yet (S2), "the route" here is the sequence a route has to perform:
// reserveFileOpen -> (grant) -> addPhoto -> ticket.adopt, and the refusal path touches only the ledger.
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { createStoreWorkspace } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveFileOpen } from '../open-admission-gate.ts';
import { createOpenTicket } from '../open-ticket.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

function pngHeader(width: number, height: number): Uint8Array {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13);
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  out[24] = 8;
  out[25] = 6;
  let crc = 0xffffffff;
  for (let i = 12; i < 29; i += 1) {
    crc ^= out[i];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(29, (crc ^ 0xffffffff) >>> 0);
  return out;
}
const pngFile = (name: string, width: number, height: number): File => {
  const bytes = new Uint8Array(33 + 500);
  bytes.set(pngHeader(width, height));
  return new File([bytes], name, { type: 'image/png' });
};
const bitmap = (width: number, height: number): ImageBitmap =>
  ({ width, height, close: () => undefined }) as unknown as ImageBitmap;

const size = { width: 64, height: 48 };
const frame = documentFrameFromSize(size);
function photo(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layer = {
    ...createMockLayer({ id: 'base', name: documentId, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: true, size },
  } as Layer;
  const layers: LayersRecord = { base: layer };
  return {
    documentId,
    history: [
      {
        id: `b-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

describe('PEWORK-628 headless: dirty A + held export makes B refuse early, then admit after the actual drain', () => {
  it('cap 100: A 40 retained and dirty, export 35, B 20 + 10', async () => {
    const registry = getAssetRegistry();
    const ledger = new WorkspaceMemoryLedger(100);
    const { result } = renderHook(() => ({ s: useStore() }), { wrapper: StoreProvider });
    const store = () => result.current.s[0].getCurrentState();
    const ws = createStoreWorkspace({
      getCurrentState: () => result.current.s[0].getCurrentState(),
      dispatch: (action) => withFixtureTopology(store, result.current.s[1])(action),
    });

    // A: opened through its own grant, adopted by a ticket (40 bytes), made dirty.
    const grantA = await reserveFileOpen(pngFile('a.png', 10, 1), ledger);
    expect(grantA).toMatchObject({ ok: true, finalBytes: 40 });
    if (!grantA.ok) throw new Error('A must be admitted');
    act(() => result.current.s[1]({ type: 'REPLACE_DOCUMENT', payload: photo('doc-a') }));
    const aSession = ws.adoptLive('a.png')!;
    expect(
      createOpenTicket(grantA.pending, registry).adopt(
        'doc-a',
        bitmap(10, 1),
        10,
        1,
        registry.getDocumentGeneration('doc-a')
      )
    ).toEqual({ ok: true });
    act(() => result.current.s[1]({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 40, openReservations: 0, availableBytes: 60 });

    // The export holds 35.
    const held = ledger.tryReserve(35, 0);
    if (!held.ok) throw new Error('the export must fit beside A');
    const aBefore = {
      id: store().documentId,
      dirty: store().hasUnsavedChanges,
      cursor: store().historyIndex,
      rows: store().history.length,
    };
    const registryBefore = ws.workspace.getSnapshot();

    // B is refused on its header alone.
    const fileB = pngFile('b.png', 5, 1);
    const slice = vi.spyOn(fileB, 'slice');
    const whole = vi.spyOn(fileB, 'arrayBuffer');
    const refused = await reserveFileOpen(fileB, ledger, { peakExtraBytes: 10 });
    expect(refused).toMatchObject({ ok: false, reason: 'over-budget', needed: 30, available: 25 });
    expect(slice).toHaveBeenCalledTimes(1);
    expect(slice).toHaveBeenCalledWith(0, 33);
    expect(whole).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 40,
      unmaterializedBytes: 35,
      headroomBytes: 0,
      openReservations: 1,
    });
    expect(store()).toMatchObject({
      documentId: aBefore.id,
      hasUnsavedChanges: aBefore.dirty,
      historyIndex: aBefore.cursor,
    });
    expect(store().history.length).toBe(aBefore.rows);
    expect(ws.workspace.getSnapshot()).toBe(registryBefore);

    // A logical cancel of the export releases nothing: B is still refused.
    held.reservation.cancel();
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 35, availableBytes: 25 });
    expect(await reserveFileOpen(fileB, ledger, { peakExtraBytes: 10 })).toMatchObject({
      ok: false,
      reason: 'over-budget',
    });

    // The actual drain frees it: B now fits (40 + 20 + 10 = 70).
    held.reservation.drain();
    const grantB = await reserveFileOpen(fileB, ledger, { peakExtraBytes: 10 });
    expect(grantB).toMatchObject({ ok: true, finalBytes: 20, peakExtraBytes: 10 });
    if (!grantB.ok) throw new Error('B must be admitted after the drain');
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 40,
      unmaterializedBytes: 20,
      headroomBytes: 10,
      availableBytes: 30,
    });

    // Adoption keeps 20 and returns the 10 of headroom; A is parked with its own dirty flag.
    let added!: ReturnType<typeof ws.addPhoto>;
    act(() => {
      added = ws.addPhoto({ label: 'b.png', payload: photo('doc-b') });
    });
    expect(added.ok).toBe(true);
    expect(
      createOpenTicket(grantB.pending, registry).adopt(
        'doc-b',
        bitmap(5, 1),
        5,
        1,
        registry.getDocumentGeneration('doc-b')
      )
    ).toEqual({ ok: true });
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 60,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      openReservations: 0,
    });
    expect(store().hasUnsavedChanges).toBe(false);
    expect(ws.workspace.getSnapshot().sessions.find((s) => s.id === aSession)?.data.hasUnsavedChanges).toBe(true);

    // Closing B releases exactly its 20; A is untouched, still dirty and still the same document.
    await act(async () => {
      await expect(ws.closePhoto(added.ok ? added.sessionId : '', async () => 'discard')).resolves.toMatchObject({
        ok: true,
      });
    });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 40, openReservations: 0, availableBytes: 60 });
    expect(store()).toMatchObject({ documentId: aBefore.id, hasUnsavedChanges: true, historyIndex: aBefore.cursor });

    // Closing A (the last photo) returns the ledger to zero.
    await act(async () => {
      await expect(ws.closePhoto(aSession, async () => 'discard')).resolves.toMatchObject({ ok: true });
    });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 100 });
  });

  it('exact fit admits and one byte over refuses, with two simultaneous opens reserving before either awaits a decode', async () => {
    const ledger = new WorkspaceMemoryLedger(80);
    const one = pngFile('x.png', 10, 1); // 40
    const two = pngFile('y.png', 10, 1); // 40
    const three = pngFile('z.png', 1, 1); // 4
    const [a, b] = await Promise.all([reserveFileOpen(one, ledger), reserveFileOpen(two, ledger)]);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(ledger.snapshot().availableBytes).toBe(0);
    expect(await reserveFileOpen(three, ledger)).toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: 4,
      available: 0,
    });
    if (a.ok) a.pending.fail();
    expect((await reserveFileOpen(three, ledger)).ok).toBe(true);
    if (b.ok) b.pending.fail();
  });
});
