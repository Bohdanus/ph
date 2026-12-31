/**
 * PEWORK-628 S1: the file-facing half of the open admission gate. It reads ONLY the first PNG_HEADER_BYTES of a
 * file, and reserves on the shared workspace ledger (the export policy's ledger, PEDEC-27) synchronously after that
 * read: no await sits between the header bytes arriving and the reservation, so two opens cannot both see the same
 * free budget.
 */
import type { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  admitPngOpen,
  type OpenAdmissionOptions,
  type OpenGrant,
  type OpenRefusal,
} from '../engine/memory/open-admission.ts';
import { PNG_HEADER_BYTES } from '../engine/memory/png-open-preflight.ts';
import { getExportMemoryPolicy, isExportMemoryGateActive } from './export-memory-gate.ts';

/**
 * The shared workspace ledger, or null when the memory gate is inactive (no policy, or one that is neither `qualified` nor an estimated preview;
 * the same predicate export uses). Null means: callers open ungated exactly as today; they must not refuse and must
 * not invent a budget or a ledger.
 */
export function getWorkspaceLedger(): WorkspaceMemoryLedger | null {
  const policy = getExportMemoryPolicy();
  return isExportMemoryGateActive(policy) ? policy.ledger : null;
}

/**
 * Reads only the first PNG_HEADER_BYTES of `file` and reserves synchronously after the read. A rejected slice read is
 * a promise rejection, not an OpenRefusal. No AbortSignal: a caller that cancels during the read still receives a
 * grant and must call `pending.fail()`. The reservation is the final RGBA8 raster only (plus `peakExtraBytes` and
 * `scratchBytes`). The read itself holds no charge, so the workspace ledger can be replaced during it; that rejects too,
 * because a grant from the retired ledger would add to what the new one hands out (PEWORK-1416).
 */
export async function reserveFileOpen(
  file: File,
  ledger: WorkspaceMemoryLedger,
  options?: OpenAdmissionOptions
): Promise<OpenGrant | OpenRefusal> {
  const isWorkspaceLedger = getWorkspaceLedger() === ledger;
  const header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  if (isWorkspaceLedger && getWorkspaceLedger() !== ledger) {
    throw new Error('the workspace memory ledger was replaced while the file header was read');
  }
  return admitPngOpen(header, ledger, options);
}

const formatBytes = (bytes: number): string => {
  const mib = bytes / (1024 * 1024);
  return mib >= 1 ? `${mib.toFixed(1)} MiB` : `${bytes} bytes`;
};

export function openRefusalMessage(refusal: OpenRefusal, fileName: string): string {
  const name = `"${fileName}"`;
  switch (refusal.reason) {
    case 'incomplete':
      return `Cannot open ${name}: the file is too short to be a complete PNG.`;
    case 'unsupported-format':
      return `Cannot open ${name}: it is not a PNG file.`;
    case 'invalid-header':
      return `Cannot open ${name}: its PNG header is damaged.`;
    case 'over-width':
      return `Cannot open ${name}: the image is wider than the editor supports.`;
    case 'over-height':
      return `Cannot open ${name}: the image is taller than the editor supports.`;
    case 'over-budget': {
      if (refusal.detail === 'rgba8-overflow') {
        return `Cannot open ${name}: the image is too large for the editor to hold in memory.`;
      }
      const need = refusal.needed !== undefined ? ` It needs ${formatBytes(refusal.needed)}` : ' It needs more memory';
      const have =
        refusal.available !== undefined ? ` and ${formatBytes(refusal.available)} is free.` : ' than is free.';
      return (
        `Cannot open ${name} right now: not enough memory.${need}${have} ` +
        'This may be temporary while a save or export is still holding memory; try again when it finishes.'
      );
    }
    case 'invalid-size':
      return `Cannot open ${name}: its dimensions cannot be sized.`;
    case 'size-mismatch':
      return `Cannot open ${name}: the decoded size does not match its header.`;
    default:
      return `Cannot open ${name}.`;
  }
}
