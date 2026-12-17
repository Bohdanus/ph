import { describe, expect, it } from 'vitest';
import {
  activateSession,
  closeSession,
  createSessionRegistry,
  openSession,
  updateSessionData,
  type SessionRegistry,
} from '../session-registry.ts';
import {
  beginPinnedSave,
  runPinnedSave,
  settlePinnedSave,
  type EncodeResult,
  type PinnedSave,
} from '../pinned-save.ts';

/** Same-size, contrasting payloads: a length check cannot tell them apart, only the bytes can. */
type Doc = { bytes: Uint8Array; dirty: boolean };
const doc = (fill: number, dirty = true): Doc => ({ bytes: new Uint8Array(8).fill(fill), dirty });
const A_BYTES = [1, 1, 1, 1, 1, 1, 1, 1];
const B_BYTES = [2, 2, 2, 2, 2, 2, 2, 2];

const twoPhotos = () => {
  const a = openSession(createSessionRegistry<Doc>(), { label: 'photo.jpg', data: doc(1) });
  const b = openSession(a.registry, { label: 'photo.jpg', data: doc(2) });
  return { registry: b.registry, a: a.id, b: b.id };
};
const must = <T>(r: { ok: boolean; registry: SessionRegistry<T> }) => {
  expect(r.ok).toBe(true);
  return r.registry;
};
const begin = (registry: SessionRegistry<Doc>, id: string, encode: (d: Doc) => Promise<EncodeResult<string>>) => {
  const r = beginPinnedSave(registry, id, encode);
  if (!r.ok) throw new Error(`begin refused: ${r.reason}`);
  return r;
};
const okEncode = async (): Promise<EncodeResult<string>> => ({ status: 'success', output: 'blob' });

describe('beginPinnedSave: capture', () => {
  it('hands the encoder A bytes even when the active tab switched to B before encode began', async () => {
    const { registry, a } = twoPhotos();
    const switched = must(activateSession(registry, 'session-2'));
    let seen: number[] = [];
    const r = begin(switched, a, async (d) => {
      seen = [...d.bytes];
      return { status: 'success', output: 'x' };
    });
    await r.outcome;
    expect(seen).toEqual(A_BYTES);
    expect(seen).not.toEqual(B_BYTES);
    expect(r.pinned.data.bytes).toHaveLength(8);
  });

  it('keeps encoding A bytes after the workspace later changes (captured once, never re-read)', async () => {
    const { registry, a } = twoPhotos();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let seen: number[] = [];
    const r = begin(registry, a, async (d) => {
      await gate;
      seen = [...d.bytes];
      return { status: 'success', output: 'x' };
    });
    // A is edited while the encoder is paused; the encoder still holds the original capture.
    must(updateSessionData(registry, a, { data: doc(9) }));
    release();
    await r.outcome;
    expect(seen).toEqual(A_BYTES);
  });

  it('refuses missing, closed and malformed targets with typed reasons and never falls back to active', () => {
    const { registry, a } = twoPhotos();
    const closed = must(closeSession(registry, a));
    expect(beginPinnedSave(closed, a, okEncode)).toEqual({ ok: false, reason: 'closed' });
    expect(beginPinnedSave(registry, 'session-99', okEncode)).toEqual({ ok: false, reason: 'missing-target' });
    expect(beginPinnedSave(registry, '', okEncode)).toEqual({ ok: false, reason: 'malformed-target' });
    expect(beginPinnedSave(registry, undefined, okEncode)).toEqual({ ok: false, reason: 'malformed-target' });
    expect(beginPinnedSave(registry, 7, okEncode)).toEqual({ ok: false, reason: 'malformed-target' });
  });

  it('does not call the encoder when the target is refused', () => {
    const { registry } = twoPhotos();
    let calls = 0;
    beginPinnedSave(registry, 'nope', async () => {
      calls += 1;
      return { status: 'cancelled' };
    });
    expect(calls).toBe(0);
  });
});

describe('settlePinnedSave: acknowledgement', () => {
  it('acknowledges success for the unchanged A while A is active', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const d = settlePinnedSave(registry, r.pinned, await r.outcome);
    expect(d).toMatchObject({ acknowledge: true, sessionId: a, revision: 0, branchRevision: 0, output: 'blob' });
  });

  it('activation alone is not stale: A in the background still acknowledges its exact unchanged version', async () => {
    const { registry, a, b } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const switched = must(activateSession(registry, b));
    const d = settlePinnedSave(switched, r.pinned, await r.outcome);
    expect(d.acknowledge).toBe(true);
    // A -> B -> A round trip is not stale either.
    const back = must(activateSession(switched, a));
    const r2 = begin(back, a, okEncode);
    const away = must(activateSession(back, b));
    expect(settlePinnedSave(away, r2.pinned, await r2.outcome).acknowledge).toBe(true);
  });

  it('refuses a late success after A was edited mid-encode (edited), also for a branch-only change', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const edited = must(updateSessionData(registry, a, { data: doc(9) }));
    expect(settlePinnedSave(edited, r.pinned, await r.outcome)).toMatchObject({ acknowledge: false, reason: 'edited' });

    const r2 = begin(registry, a, okEncode);
    const branched = must(updateSessionData(registry, a, { data: doc(1), branchChanged: true }));
    expect(settlePinnedSave(branched, r2.pinned, await r2.outcome)).toMatchObject({
      acknowledge: false,
      reason: 'edited',
    });
  });

  it('refuses a late success after A was closed mid-encode (closed)', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const closed = must(closeSession(registry, a));
    expect(settlePinnedSave(closed, r.pinned, await r.outcome)).toMatchObject({ acknowledge: false, reason: 'closed' });
  });

  it('refuses a late success after a same-name replacement with a different lifetime id (replaced)', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const closed = must(closeSession(registry, a));
    const reopened = openSession(closed, { label: 'photo.jpg', data: doc(1) });
    expect(reopened.id).not.toBe(a);
    expect(settlePinnedSave(reopened.registry, r.pinned, await r.outcome)).toMatchObject({
      acknowledge: false,
      reason: 'replaced',
    });
  });

  it('reports missing for an id that never existed in the registry it is settled against', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    expect(settlePinnedSave(createSessionRegistry<Doc>(), r.pinned, await r.outcome)).toMatchObject({
      acknowledge: false,
      reason: 'missing',
    });
  });

  it('never acknowledges failure or cancellation, even for an untouched A', async () => {
    const { registry, a } = twoPhotos();
    const failing = begin(registry, a, async () => {
      throw new Error('boom');
    });
    const fo = await failing.outcome;
    expect(fo.status).toBe('failure');
    expect(settlePinnedSave(registry, failing.pinned, fo)).toMatchObject({ acknowledge: false, reason: 'failure' });

    const cancelled = begin(registry, a, async () => ({ status: 'cancelled' }));
    const co = await cancelled.outcome;
    expect(settlePinnedSave(registry, cancelled.pinned, co)).toMatchObject({ acknowledge: false, reason: 'cancelled' });
  });

  it('treats an encoder that returns garbage as a failure, not a success', async () => {
    const { registry, a } = twoPhotos();
    const r = beginPinnedSave(registry, a, (async () => ({ status: 'weird' })) as never);
    if (!r.ok) throw new Error('refused');
    const out = await r.outcome;
    expect(out.status).toBe('failure');
    expect(settlePinnedSave(registry, r.pinned, out).acknowledge).toBe(false);
  });
});

describe('settlePinnedSave: drains exactly once', () => {
  it.each([
    ['success', async (): Promise<EncodeResult<string>> => ({ status: 'success', output: 'o' })],
    [
      'failure',
      async (): Promise<EncodeResult<string>> => {
        throw new Error('x');
      },
    ],
    ['cancel', async (): Promise<EncodeResult<string>> => ({ status: 'cancelled' })],
  ])('a %s settles once; the second settle is refused whatever it says', async (_name, encode) => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, encode);
    const outcome = await r.outcome;
    expect(r.pinned.drained).toBe(false);
    const first = settlePinnedSave(registry, r.pinned, outcome);
    expect(r.pinned.drained).toBe(true);
    const second = settlePinnedSave(registry, r.pinned, outcome);
    expect(second).toMatchObject({ acknowledge: false, reason: 'already-settled' });
    // Even a success arriving after a failure drain cannot acknowledge.
    const late = settlePinnedSave(registry, r.pinned, { status: 'success', output: 'late' });
    expect(late).toMatchObject({ acknowledge: false, reason: 'already-settled' });
    expect(first.acknowledge).toBe(_name === 'success');
  });

  it('a failure then a late success acknowledges nothing; a success then a failure does not revoke it', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const first = settlePinnedSave(registry, r.pinned, { status: 'success', output: 'o' });
    expect(first.acknowledge).toBe(true);
    expect(settlePinnedSave(registry, r.pinned, { status: 'failure', error: 1 }).acknowledge).toBe(false);

    const r2 = begin(registry, a, okEncode);
    settlePinnedSave(registry, r2.pinned, { status: 'failure', error: 1 });
    expect(settlePinnedSave(registry, r2.pinned, { status: 'success', output: 'o' }).acknowledge).toBe(false);
  });

  it('does not consume the save on a malformed outcome or a forged save handle', async () => {
    const { registry, a } = twoPhotos();
    const r = begin(registry, a, okEncode);
    expect(settlePinnedSave(registry, r.pinned, null as never)).toMatchObject({ reason: 'malformed-outcome' });
    expect(settlePinnedSave(registry, r.pinned, { status: 'nope' } as never)).toMatchObject({
      reason: 'malformed-outcome',
    });
    expect(r.pinned.drained).toBe(false);
    expect(settlePinnedSave(registry, r.pinned, { status: 'success', output: 'o' }).acknowledge).toBe(true);
    const forged = { ...r.pinned } as PinnedSave<Doc>;
    expect(settlePinnedSave(registry, forged, { status: 'success', output: 'o' })).toMatchObject({
      acknowledge: false,
      reason: 'malformed-save',
    });
    expect(settlePinnedSave(registry, null as never, { status: 'success', output: 'o' })).toMatchObject({
      reason: 'malformed-save',
    });
  });
});

describe('purity and ordering', () => {
  it('mutates nothing: B and the registry are untouched by a settle in any order', async () => {
    const { registry, a, b } = twoPhotos();
    const r = begin(registry, a, okEncode);
    const switched = must(activateSession(registry, b));
    const snapshot = JSON.stringify(switched.sessions.map((s) => [s.id, s.revision, s.data.dirty]));
    const bRecord = switched.sessions.find((s) => s.id === b);
    const outcome = await r.outcome;
    const d = settlePinnedSave(switched, r.pinned, outcome);
    expect(d).toMatchObject({ acknowledge: true, sessionId: a });
    expect(JSON.stringify(switched.sessions.map((s) => [s.id, s.revision, s.data.dirty]))).toBe(snapshot);
    expect(switched.sessions.find((s) => s.id === b)).toBe(bRecord);
    expect(switched.sessions.find((s) => s.id === b)?.data.dirty).toBe(true);
    // The decision names A only; it carries nothing about B.
    expect(JSON.stringify(d)).not.toContain(b);
  });

  it('a success acknowledged for A does not clear a later A edit: replaying against the edited A refuses', async () => {
    const { registry, a } = twoPhotos();
    const first = begin(registry, a, okEncode);
    const edited = must(updateSessionData(registry, a, { data: doc(9) }));
    const second = begin(edited, a, okEncode);
    // Settle order: later save first, then the earlier one.
    expect(settlePinnedSave(edited, second.pinned, await second.outcome).acknowledge).toBe(true);
    expect(settlePinnedSave(edited, first.pinned, await first.outcome)).toMatchObject({ reason: 'edited' });
  });

  it('runPinnedSave reads the registry AFTER the await, not at start', async () => {
    const { registry, a } = twoPhotos();
    let current = registry;
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const p = runPinnedSave(
      registry,
      a,
      async () => {
        await gate;
        return { status: 'success', output: 'o' } as const;
      },
      () => current
    );
    current = must(updateSessionData(current, a, { data: doc(9) }));
    release();
    const res = await p;
    expect(res.started && res.decision).toMatchObject({ acknowledge: false, reason: 'edited' });
  });

  it('runPinnedSave drains once and returns the typed begin refusal for a closed target', async () => {
    const { registry, a } = twoPhotos();
    const ok = await runPinnedSave(registry, a, okEncode, () => registry);
    expect(ok.started && ok.pinned.drained).toBe(true);
    expect(ok.started && ok.decision.acknowledge).toBe(true);
    const closed = must(closeSession(registry, a));
    const refused = await runPinnedSave(closed, a, okEncode, () => closed);
    expect(refused).toEqual({ started: false, reason: 'closed' });
  });
});
