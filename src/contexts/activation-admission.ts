/**
 * PEWORK-581: may a parked photo be put on screen? Asked before anything is allocated, on the shared workspace ledger.
 * The bytes are a planning estimate over RGBA8 surfaces in device pixels, not a promise about what a browser holds.
 * `e2e/activation-memory.spec.ts` holds it against what the page really allocates.
 */
import {
  LedgerError,
  checkedAdd,
  checkedMul,
  rgba8Bytes,
  type WorkspaceMemoryLedger,
} from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { currentDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { resizeHeightFirst } from './backing-resize.ts';
import { chargedDisplayBytes, keptDisplayScale, retryDisplayBacking } from './display-backing.ts';
import { DISPLAY_CANVAS_COUNT } from './display-canvases.ts';
import type { DocumentSlice } from './document-slice.ts';
import { documentFrameSize } from './document-frame.ts';
import type { Size } from './general-types.ts';
import { isToolSourceRematerializedAtBounds } from './layer-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

export type PhotoDisplaySize = Pick<DocumentSlice, 'totalSize' | 'documentFrame'>;
/** A photo to put on screen: its size, and the layers that are drawn. */
export type PhotoToShow = PhotoDisplaySize & Pick<DocumentSlice, 'layers'>;

/**
 * The backing size of a photo's display canvases. The document canvas follows the frame and the overlays follow the size; they
 * normally agree, and the larger side counts when they do not.
 */
function displaySize(photo: PhotoDisplaySize, ratio: number): Size {
  const frame = documentFrameSize(photo.documentFrame);
  const side = (size: number, framed: number) => Math.max(1, Math.round(Math.max(size, framed) * ratio));
  return {
    width: side(photo.totalSize.width, frame.width),
    height: side(photo.totalSize.height, frame.height),
  };
}

/**
 * Text and shapes are drawn again from their source, each on a surface of its own that only garbage collection may free: once
 * for the photo if the layer is visible, and once, never above 1x, for its row in the layer list even if it is hidden. A shape
 * with a bitmap is also compared with it, which draws it at the size of the bitmap and reads both back.
 */
function redrawnLayerBytes(layers: PhotoToShow['layers'], ratio: number): number {
  let bytes = 0;
  const add = (width: number, height: number, surfaces = 1) => {
    if (width > 0 && height > 0)
      bytes = checkedAdd(bytes, checkedMul(rgba8Bytes(Math.ceil(width), Math.ceil(height)), surfaces));
  };
  for (const { visible, source, pos, bitmap } of Object.values(layers)) {
    if (source?.kind !== 'tool' || !isToolSourceRematerializedAtBounds(source.args.toolName)) continue;
    if (visible) add(pos.width * ratio, pos.height * ratio);
    add(pos.width, pos.height);
    if (bitmap && source.args.toolName !== 'text') add(bitmap.width, bitmap.height, 3);
  }
  return bytes;
}

/**
 * With nothing on screen: the four display canvases, then the compositor's staging canvas and its copy of the canvas it
 * replaces, which by then already has the new size.
 */
export function shellActivationBytes(target: PhotoToShow, ratio: number): number {
  const { width, height } = displaySize(target, ratio);
  return checkedAdd(
    checkedMul(rgba8Bytes(width, height), DISPLAY_CANVAS_COUNT + 2),
    redrawnLayerBytes(target.layers, ratio)
  );
}

/**
 * With `outgoing` on screen: its four display canvases, the compositor's staging canvas at the new size and its copy of the
 * document canvas at the old one. Canvases of another size are resized in place, which makes a new backing for each; what
 * they replace is not deducted. When both sides differ, one of them passes through a backing with the new size on one side and
 * the old on the other, in the order `resizeHeightFirst` gives.
 * `overlayRatio` is the scale the three overlays really have, which a refused growth leaves behind `ratio`.
 */
export function neighborActivationBytes(
  outgoing: PhotoDisplaySize,
  target: PhotoToShow,
  ratio: number,
  overlayRatio = ratio
): number {
  const from = displaySize(outgoing, ratio);
  const fromOverlay = displaySize(outgoing, overlayRatio);
  const to = displaySize(target, ratio);
  const oldBytes = rgba8Bytes(from.width, from.height);
  const newBytes = rgba8Bytes(to.width, to.height);
  let resizedCanvases = 0;
  let passing = newBytes;
  for (const [size, canvases] of [
    [from, 1],
    [fromOverlay, DISPLAY_CANVAS_COUNT - 1],
  ] as const) {
    if (size.width === to.width && size.height === to.height) continue;
    resizedCanvases += canvases;
    // One changed side is one write, straight to the new size.
    if (size.width === to.width || size.height === to.height) continue;
    const between = resizeHeightFirst(size, to) ? rgba8Bytes(size.width, to.height) : rgba8Bytes(to.width, size.height);
    passing = Math.max(passing, between);
  }
  const resized = resizedCanvases ? checkedAdd(checkedMul(newBytes, resizedCanvases - 1), passing) : 0;
  return [
    checkedMul(oldBytes, 2),
    checkedMul(rgba8Bytes(fromOverlay.width, fromOverlay.height), DISPLAY_CANVAS_COUNT - 1),
    newBytes,
    resized,
    redrawnLayerBytes(target.layers, ratio),
  ].reduce(checkedAdd);
}

/** `release` returns the memory; calling it again does nothing. */
export type ActivationAdmission = Readonly<{ ok: true; release: () => void }> | Readonly<{ ok: false }>;

const UNGATED: ActivationAdmission = Object.freeze({ ok: true, release: () => undefined });

function admit(estimate: (ratio: number) => number): ActivationAdmission {
  const ledger: WorkspaceMemoryLedger | null = getWorkspaceLedger();
  if (!ledger) return UNGATED;
  let bytes: number;
  try {
    bytes = estimate(currentDevicePixelRatio());
  } catch (error) {
    // A size that cannot be counted cannot be admitted.
    if (error instanceof LedgerError) return { ok: false };
    throw error;
  }
  const granted = ledger.tryReserve(0, bytes);
  if (!granted.ok) return { ok: false };
  let held = true;
  return {
    ok: true,
    release: () => {
      if (!held) return;
      held = false;
      granted.reservation.fail();
      retryDisplayBacking();
    },
  };
}

/** For a photo made active while none is. */
export const admitShellActivation = (target: PhotoToShow) => admit((ratio) => shellActivationBytes(target, ratio));

/** For a photo that replaces the one on screen: a switch, or the neighbour shown before a close. */
export const admitNeighborActivation = (outgoing: PhotoDisplaySize, target: PhotoToShow) =>
  // What the overlays are charged already is part of the estimate, and is not asked for twice.
  admit((ratio) =>
    Math.max(0, neighborActivationBytes(outgoing, target, ratio, keptDisplayScale() ?? ratio) - chargedDisplayBytes())
  );
