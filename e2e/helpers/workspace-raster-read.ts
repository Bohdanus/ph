import type { Page } from '@playwright/test';
import { loadImageData, type ImageDataResult } from './canvas-helpers';

type ReplacementFrame = {
  width: number;
  height: number;
  dpr: number;
  previousPaintCursor: string;
};

type RasterSnapshot = { state: 'pending'; detail: string } | { state: 'ready'; dataUrl: string };

/** Read fit attributes, paint identity, and backing pixels in the same browser turn. */
export async function readReplacementWorkspaceRaster(page: Page, target: ReplacementFrame): Promise<RasterSnapshot> {
  return page.getByTestId('workspace-container').evaluate((workspace, expected): RasterSnapshot => {
    const dpr = window.devicePixelRatio;
    if (!Number.isInteger(dpr) || dpr < 1 || dpr !== expected.dpr) {
      throw new Error(`Expected workspace DPR ${expected.dpr}, received ${dpr}`);
    }

    const canvas = workspace.querySelector<HTMLCanvasElement>('canvas[data-testid="workspace-canvas"]');
    if (!canvas) return { state: 'pending', detail: 'workspace canvas is missing' };

    const width = workspace.getAttribute('data-fit-document-width');
    const height = workspace.getAttribute('data-fit-document-height');
    const paintSource = canvas.dataset.presentationPaintSource;
    const paintCursor = canvas.dataset.presentationPaintCursor;
    if (paintSource === 'failed') throw new Error(`Workspace paint failed at cursor ${paintCursor ?? 'missing'}`);

    if (
      width !== String(expected.width) ||
      height !== String(expected.height) ||
      canvas.width !== expected.width * dpr ||
      canvas.height !== expected.height * dpr ||
      (paintSource !== 'legacy' && paintSource !== 'durable') ||
      !paintCursor ||
      paintCursor === expected.previousPaintCursor
    ) {
      return {
        state: 'pending',
        detail: `document ${width ?? '?'}x${height ?? '?'}, backing ${canvas.width}x${canvas.height} at ${dpr}x, paint ${paintSource ?? '?'} at cursor ${paintCursor ?? '?'}`,
      };
    }

    return { state: 'ready', dataUrl: canvas.toDataURL('image/png') };
  }, target);
}

export async function decodeWorkspaceRaster(dataUrl: string): Promise<ImageDataResult> {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('Workspace canvas did not return a base64 PNG');
  return loadImageData(Buffer.from(match[1], 'base64'));
}
