/**
 * The opt-in preview of the multi-photo editor (PEWORK-2045): a development server with `VITE_MULTI_PHOTO_PREVIEW=true`.
 * Off by default, and a production build never takes it, whatever its environment says.
 *
 * It gives the multi-photo route the two things no release has: a shared memory budget, installed once at startup, and an
 * admission for static PNG files (in second-photo-open-admission.ts). Both are fixed estimates, so the policy is marked
 * `estimatedPreview` and never `qualified`. Nothing is measured and no browser or decoder is qualified: a photo that was
 * admitted can still exhaust the tab's memory, and the photo that is not on screen has no recovery copy.
 *
 * The budget also switches on the memory checks of the other operations that reserve against the shared ledger.
 */
import { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { getExportMemoryPolicy, setExportMemoryPolicy, type ExportMemoryPolicy } from './export-memory-gate.ts';

/** The largest second photo, opened or new, and the largest file, the preview takes. */
export const PREVIEW_MAX_AXIS = 8192;
export const PREVIEW_MAX_PIXELS = 25_000_000;
export const PREVIEW_MAX_ENCODED_BYTES = 64 * 1024 * 1024;

export const PREVIEW_SIZE_LIMIT = `${PREVIEW_MAX_AXIS} pixels a side and ${PREVIEW_MAX_PIXELS / 1_000_000} megapixels`;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const isSide = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= PREVIEW_MAX_AXIS;

export const isPreviewSize = (width: number, height: number) =>
  isSide(width) && isSide(height) && width * height <= PREVIEW_MAX_PIXELS;

export type PreviewBudget = Readonly<{ bytes: number } | { bytes: null; reason: string }>;

/**
 * The budget for a browser that reports `deviceMemory` gigabytes (Chrome and Edge report at most 8), or the developer's
 * own `explicitMiB`. There is none on a device that reports under 4 GB, nor on one that reports nothing unless a figure
 * is given.
 */
export function previewMemoryBudget(deviceMemory: number | undefined, explicitMiB?: string): PreviewBudget {
  if (deviceMemory !== undefined && deviceMemory < 4) {
    return { bytes: null, reason: 'this device reports less than 4 GB of memory.' };
  }
  if (explicitMiB !== undefined && explicitMiB !== '') {
    const mib = Number(explicitMiB);
    return Number.isSafeInteger(mib) && mib >= 256 && mib <= 4096
      ? { bytes: mib * MIB }
      : { bytes: null, reason: 'VITE_MULTI_PHOTO_PREVIEW_BUDGET_MB must be a whole number from 256 to 4096.' };
  }
  if (deviceMemory === undefined) {
    return {
      bytes: null,
      reason:
        'this browser does not report its memory. Restart the server with VITE_MULTI_PHOTO_PREVIEW_BUDGET_MB (256 to 4096) to set a budget.',
    };
  }
  return { bytes: deviceMemory >= 8 ? 2 * GIB : GIB };
}

let installed: ExportMemoryPolicy | null = null;
let notice: string | null = null;

/** Whether the preview's own budget is the one in force. */
export const isMultiPhotoPreview = () => installed !== null && getExportMemoryPolicy() === installed;

/** What to tell the person using a server started with the flag, or null without it. */
export const multiPhotoPreviewNotice = () => notice;

/** Call before the app is rendered. A policy already in force, a reviewed one or the preview's own, is left as it is. */
export function installMultiPhotoPreview(): void {
  if (!import.meta.env.DEV || import.meta.env.VITE_MULTI_PHOTO_PREVIEW !== 'true' || getExportMemoryPolicy()) return;
  const { deviceMemory } = navigator as Navigator & { deviceMemory?: number };
  const budget = previewMemoryBudget(deviceMemory, import.meta.env.VITE_MULTI_PHOTO_PREVIEW_BUDGET_MB);
  if (budget.bytes === null) {
    notice = `Multi-photo preview is off: ${budget.reason}`;
    return;
  }
  setExportMemoryPolicy({
    ledger: new WorkspaceMemoryLedger(budget.bytes),
    canvasCopies: 2,
    encoderCopies: 1,
    estimatedPreview: true,
  });
  installed = getExportMemoryPolicy();
  notice =
    'Multi-photo preview: its memory limits are estimates and can be exceeded, and a photo that is not on screen has no recovery copy. Save your work.';
}
