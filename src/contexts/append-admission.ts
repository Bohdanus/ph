/** Reserve the mutable append copy before allocation; bind exclusive physical custody before publication. */
import { rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import type { Size } from './general-types.ts';
import type { ImageLayerSource } from './layer-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { borrowOwnedScratch } from './owned-raster-scratch.ts';
import { finishDisposals } from './disposal-errors.ts';
import { FreshBacking } from './physical-backing-custody.ts';
import { beginHeavyResource, pageView, type HeavyRelease } from './open-physical-scope.ts';

export type AppendCharge = Readonly<{
  /** Last check before this producer submits its native work. */
  start(): void;
  current(): boolean;
  /** Gives back an untransferred grant, including a private result that failed confirmation. */
  abandon(): void;
  /** Bind and confirm exactly once BEFORE publication. The release owns only the exact fresh copy. */
  keep(copy: ImageBitmap): (() => void) | undefined;
  /** Called after the exact Store edit was accepted and its retained result handed to the document. */
  transfer(): void;
}>;

// Only the issuer populates the identity/owner proof. A structurally identical
// callback object, another bitmap, or another owner's charge is not a grant.
//
// `claimAppendBacking` answers null, or a closure the caller asks again after every callback and before it publishes. It answers a
// closure only if this exact charge was kept for exactly this bitmap, under exactly this operation, and has not been released; the
// closure then stays true until the charge is transferred, abandoned or released. A claim that is refused consumes nothing. Only a
// successful claim is one-shot: the next claim of the same charge is null, so two holders cannot both be its publisher.
const transferProofs = new WeakMap<
  AppendCharge,
  (owner: HeavyRelease, bitmap: ImageBitmap) => (() => boolean) | null
>();
export function claimAppendBacking(
  charge: AppendCharge | undefined,
  owner: HeavyRelease | undefined,
  bitmap: ImageLayerSource['bitmap']
): (() => boolean) | null {
  return charge && owner ? (transferProofs.get(charge)?.(owner, bitmap as ImageBitmap) ?? null) : null;
}

export type AppendAdmission =
  Readonly<{ ok: true; charge: AppendCharge }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (message: string): AppendAdmission => ({ ok: false, refusal: { code: 'over-memory-budget', message } });
const refusalMessage = 'Layer not added: the image size or available memory cannot be admitted.';
function dimensions(source: ImageLayerSource['bitmap'] | Size) {
  const { naturalWidth, naturalHeight, width, height } = source as {
    naturalWidth?: number;
    naturalHeight?: number;
    width: number;
    height: number;
  };
  return { w: naturalWidth ?? width, h: naturalHeight ?? height };
}

/** A real independent or explicitly delegated heavy owner is required even with no ledger. */
export function admitAppendCopy(
  source: ImageLayerSource['bitmap'] | Size | undefined,
  owner: HeavyRelease
): AppendAdmission {
  const producer = beginHeavyResource(owner);
  if (!producer) return refused('Layer not added: another operation owns the editor.');
  let backing: FreshBacking | undefined;
  let sourceBorrow: (() => void) | null | undefined;
  const dropSource = () => {
    const release = sourceBorrow;
    sourceBorrow = undefined;
    release?.();
  };
  try {
    const ledger = getWorkspaceLedger();
    const size = source ? dimensions(source) : undefined;
    sourceBorrow = source ? borrowOwnedScratch(source, owner) : undefined;
    if (sourceBorrow === null) throw new Error('Scratch source has no live same-owner custody');
    if (!producer.current()) throw new Error('Append authority ended before reservation');
    // Without a qualified numerical policy an unmeasured native decoder still
    // receives an exclusive receipt BEFORE submission; size is validated after bind.
    backing = new FreshBacking(ledger, size?.w, size?.h, size && !sourceBorrow ? rgba8Bytes(size.w, size.h) : 0);
    if (source && ('getContext' in source || 'close' in source || 'naturalWidth' in source))
      pageView().noteBacking(source);
    const owned = backing;
    let started = false;
    let spent = false;
    let kept = false;
    let exactBitmap: ImageBitmap | undefined;
    let abandoned = false;
    let released = false;
    const release = () => {
      released = true;
      try {
        owned.release();
      } finally {
        // An unsettled exact retirement receipt outlives this child and blocks new allocation admission.
        if (owned.settled || owned.retirementTracked) producer.finish();
      }
    };
    const charge: AppendCharge = Object.freeze({
      start() {
        producer.start();
        started = true;
      },
      current: producer.current,
      abandon() {
        if (kept || abandoned) return;
        abandoned = true;
        spent = true;
        finishDisposals([release, dropSource]);
      },
      keep(copy) {
        if (spent || !started) return undefined;
        spent = true;
        // Even a logically revoked producer must take custody of its genuine late result.
        owned.bind(copy);
        if (!producer.current()) throw new Error('Append authority ended during the native producer');
        owned.confirm();
        if (!producer.current()) throw new Error('Append authority ended during confirmation');
        dropSource(); // the native result settled; no further source read is required
        if (!producer.current()) throw new Error('Append authority ended during source settlement');
        kept = true;
        exactBitmap = copy;
        return release;
      },
      transfer() {
        if (!kept) throw new Error('No private append result to transfer');
        producer.finish();
      },
    });
    let claimed = false;
    transferProofs.set(charge, (candidate, bitmap) => {
      const current = () => candidate === owner && exactBitmap === bitmap && kept && !released && producer.current();
      if (claimed || !current()) return null;
      claimed = true;
      return current;
    });
    return { ok: true, charge };
  } catch {
    try {
      finishDisposals([() => backing?.release(), dropSource]);
    } catch {
      // Any unresolved release remains in the exact page retirement map.
    } finally {
      if (!backing || backing.settled || backing.retirementTracked) producer.finish();
    }
    return refused(refusalMessage);
  }
}

/** A probe is bytes-only: reserve and immediately fail, with no producer receipt or native allocation. */
export function probeAppendCopy(source: ImageLayerSource['bitmap'] | Size): RasterCommandRefusal | null {
  try {
    const { w, h } = dimensions(source);
    const bytes = rgba8Bytes(w, h);
    const ledger = getWorkspaceLedger();
    if (ledger) {
      const grant = ledger.tryReserve(bytes, bytes);
      if (!grant.ok) return { code: 'over-memory-budget', message: refusalMessage };
      grant.reservation.fail();
    }
    return null;
  } catch {
    return { code: 'over-memory-budget', message: refusalMessage };
  }
}
