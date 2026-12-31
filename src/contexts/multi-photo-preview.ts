/**
 * The opt-in preview of the multi-photo editor (PEWORK-2045): a build or dev server with `VITE_MULTI_PHOTO_PREVIEW=true`.
 * Off by default, and without the flag nothing here runs.
 *
 * It gives the multi-photo route the two things no release has: a shared memory budget, installed at startup, and an
 * admission for static PNG files (in second-photo-open-admission.ts). Both are fixed estimates. Nothing is measured and
 * no browser or decoder is qualified, so a photo that was admitted can still exhaust the tab's memory, and the photo
 * that is not on screen has no recovery copy.
 *
 * The budget also switches on the memory checks of the other operations that reserve against the shared ledger.
 */
import { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from './export-memory-gate.ts';

/** The largest side and file a second photo may have in the preview. */
export const PREVIEW_MAX_AXIS = 8192;
export const PREVIEW_MAX_ENCODED_BYTES = 64 * 1024 * 1024;

const GIB = 1024 ** 3;

export const isMultiPhotoPreview = () => import.meta.env.VITE_MULTI_PHOTO_PREVIEW === 'true';

/** 2 GiB where the browser reports 8 GB of memory (the most it reports), otherwise 1 GiB. */
export function previewMemoryBudget(deviceMemory: number | undefined): number {
  return deviceMemory !== undefined && deviceMemory >= 8 ? 2 * GIB : GIB;
}

/** Call once, before the app is rendered: the budget cannot be replaced while anything is charged to it. */
export function installMultiPhotoPreview(): void {
  if (!isMultiPhotoPreview()) return;
  const { deviceMemory } = navigator as Navigator & { deviceMemory?: number };
  setExportMemoryPolicy({
    ledger: new WorkspaceMemoryLedger(previewMemoryBudget(deviceMemory)),
    canvasCopies: 2,
    encoderCopies: 1,
    // Switches the memory gate on. It is not a claim that these figures were measured.
    qualified: true,
  });
}
