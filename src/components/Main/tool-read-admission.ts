// What a tool does before it stages or reads a raster of its own.
import { checkedAdd, checkedMul } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { getWorkspaceLedger } from '../../contexts/open-admission-gate.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { retireScratch } from '../../contexts/retire-scratch.ts';
import type { RasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';

export type ToolReadAdmission =
  | Readonly<{
      ok: true;
      /** Gives back a raster this read made. One that cannot be given back stays owed, and keeps the bytes reserved. */
      retire: (raster: { width: number; height: number }) => void;
      release: () => void;
    }>
  | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (code: RasterCommandRefusal['code'], message: string): ToolReadAdmission => ({
  ok: false,
  refusal: Object.freeze({ code, message }),
});

/**
 * Takes the page for one read and the edit that follows it, and reserves the working set on the shared workspace ledger
 * where one is configured. Refused during a release, an Open, a topology command, other heavy work, while earlier memory
 * is still owed, or when the ledger has no room. `release` must run once the edit is committed or given up; where a raster
 * given to `retire` is still owed then, the reservation is returned by the retirement that settles it.
 */
export function admitToolRead(tool: string, workingSetBytes: number): ToolReadAdmission {
  const releasePage = pageView().releaseExecuting() ? null : pageView().holdHeavy(`${tool} read`);
  if (!releasePage) {
    // Asking for the hold has just retried what is owed, so memory still unconfirmed will not free itself by waiting.
    return pageView().hasUnsettledMemory()
      ? refused(
          'over-memory-budget',
          `${tool} did not start: memory from an earlier operation could not be released, so editing and saving may be blocked. If you have to reload the page, unsaved changes may be lost.`
        )
      : refused(
          'over-memory-budget',
          `${tool} could not start while other work is using memory. Nothing was changed. Try again.`
        );
  }

  const ledger = getWorkspaceLedger();
  if (!ledger) return { ok: true, retire: (raster) => void retireScratch(raster), release: releasePage };

  let admitted = false;
  try {
    const granted = ledger.tryReserve(0, workingSetBytes);
    if (!granted.ok) {
      return refused(
        'over-memory-budget',
        `${tool} did not start: not enough memory. Try again when other work finishes, or close a photo.`
      );
    }
    admitted = true;
    // Returning a reservation says nothing of it exists, so it waits for every raster the read could not give back.
    const owed = new Set<object>();
    let released = false;
    const giveBytesBack = () => {
      if (released && owed.size === 0 && granted.reservation.state === 'pending') granted.reservation.fail();
    };
    return {
      ok: true,
      retire: (raster) => {
        const settled = retireScratch(raster, () => {
          owed.delete(raster);
          giveBytesBack();
        });
        if (!settled) owed.add(raster);
      },
      release: () => {
        try {
          released = true;
          giveBytesBack();
        } finally {
          releasePage();
        }
      },
    };
  } finally {
    if (!admitted) releasePage();
  }
}

/**
 * Asked between a tool's read and its edit. Null when everything the read made was given back; otherwise the edit must not
 * start another full pass while that memory is still owed.
 */
export const owedReadRefusal = (tool: string): RasterCommandRefusal | null =>
  pageView().hasUnsettledMemory()
    ? Object.freeze({
        code: 'over-memory-budget',
        message: `${tool} changed nothing: memory from reading the picture could not be released, so editing and saving may be blocked. If you have to reload the page, unsaved changes may be lost.`,
      })
    : null;

/** Bytes for `rasters` whole RGBA copies of a picture and `perPixel` bytes of working arrays. A planning estimate, not a measurement. */
export const toolWorkingSetBytes = (
  { width, height }: Readonly<{ width: number; height: number }>,
  rasters: number,
  perPixel = 0
): number => {
  const pixels = checkedMul(Math.ceil(width), Math.ceil(height));
  return checkedAdd(checkedMul(pixels, rasters * 4), checkedMul(pixels, perPixel));
};
