/** Reserve the mutable append copy before allocation; bind exclusive physical custody before publication. */
import { rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import type { Size } from './general-types.ts';
import type { ImageLayerSource } from './layer-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { FreshBacking } from './physical-backing-custody.ts';
import { pageView } from './open-physical-scope.ts';

export type AppendCharge = Readonly<{
  /** Gives back an untransferred grant, including a private result that failed confirmation. */
  abandon(): void;
  /** Bind and confirm exactly once BEFORE publication. The release owns only the exact fresh copy. */
  keep(copy: ImageBitmap): (() => void) | undefined;
}>;

export type AppendAdmission =
  Readonly<{ ok: true; charge: AppendCharge }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (message: string): AppendAdmission => ({
  ok: false,
  refusal: { code: 'over-memory-budget', message },
});

export function admitAppendCopy(source: ImageLayerSource['bitmap'] | Size): AppendAdmission | null {
  const ledger = getWorkspaceLedger();
  const { naturalWidth, naturalHeight, width, height } = source as {
    naturalWidth?: number;
    naturalHeight?: number;
    width?: number;
    height?: number;
  };
  const w = naturalWidth ?? (width as number);
  const h = naturalHeight ?? (height as number);
  try {
    const bytes = rgba8Bytes(w, h);
    const backing = new FreshBacking(ledger, w, h, bytes);
    // A real source object is not a fresh result, even if the native API unexpectedly returns it.
    if ('getContext' in source || 'close' in source || 'naturalWidth' in source) pageView().noteBacking(source);
    let spent = false;
    let kept = false;
    let abandoned = false;
    return {
      ok: true,
      charge: {
        abandon() {
          if (kept || abandoned) return;
          abandoned = true;
          spent = true;
          backing.release();
        },
        keep(copy) {
          if (spent) return undefined;
          spent = true;
          backing.bind(copy);
          backing.confirm();
          kept = true;
          return backing.release;
        },
      },
    };
  } catch {
    return refused('Layer not added: the image size or available memory cannot be admitted.');
  }
}

/** A probe takes no continuing ownership. */
export function probeAppendCopy(size: Size): RasterCommandRefusal | null {
  const admission = admitAppendCopy(size);
  if (!admission) return null;
  if (!admission.ok) return admission.refusal;
  admission.charge.abandon();
  return null;
}
