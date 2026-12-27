import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeWorkspaceRaster, readReplacementWorkspaceRaster } from '../workspace-raster-read';

const expected = { width: 64, height: 64, dpr: 2, previousPaintCursor: '1' };

function fakeWorkspace({
  documentWidth = '64',
  documentHeight = '64',
  backingWidth = 128,
  backingHeight = 128,
  paintSource = 'legacy',
  paintCursor = '0',
  dpr = 2,
  missingCanvas = false,
} = {}) {
  vi.stubGlobal('window', { devicePixelRatio: dpr });
  const encode = vi.fn(() => 'data:image/png;base64,AAAA');
  const canvas = {
    width: backingWidth,
    height: backingHeight,
    dataset: { presentationPaintSource: paintSource, presentationPaintCursor: paintCursor },
    toDataURL: encode,
  };
  const attributes: Record<string, string> = {
    'data-fit-document-width': documentWidth,
    'data-fit-document-height': documentHeight,
  };
  const workspace = {
    querySelector: vi.fn(() => (missingCanvas ? null : canvas)),
    getAttribute: (name: string) => attributes[name] ?? null,
  };
  const evaluate = vi.fn((callback: (node: typeof workspace, target: typeof expected) => unknown, target) =>
    callback(workspace, target)
  );
  const getByTestId = vi.fn(() => ({ evaluate }));
  return { page: { getByTestId } as unknown as Page, getByTestId, evaluate, encode };
}

afterEach(() => vi.unstubAllGlobals());

describe('readReplacementWorkspaceRaster', () => {
  it.each([
    ['old fit width with new backing', { documentWidth: '800' }, 'document 800x64'],
    ['old fit height with new backing', { documentHeight: '600' }, 'document 64x600'],
    ['new fit with old backing width', { backingWidth: 1600 }, 'backing 1600x128'],
    ['new fit with old backing height', { backingHeight: 1200 }, 'backing 128x1200'],
    ['old painted cursor at the new size', { paintCursor: '1' }, 'paint legacy at cursor 1'],
    ['still painting the new document', { paintSource: 'rendering' }, 'paint rendering'],
    ['canvas still absent', { missingCanvas: true }, 'workspace canvas is missing'],
  ] as const)('reports %s as pending without encoding', async (_label, overrides, detail) => {
    const { page, encode } = fakeWorkspace(overrides);
    expect(await readReplacementWorkspaceRaster(page, expected)).toEqual({
      state: 'pending',
      detail: expect.stringContaining(detail),
    });
    expect(encode).not.toHaveBeenCalled();
  });

  it('captures only after dimensions and committed paint agree, using one evaluation', async () => {
    const { page, getByTestId, evaluate, encode } = fakeWorkspace({ paintSource: 'durable' });
    expect(await readReplacementWorkspaceRaster(page, expected)).toEqual({
      state: 'ready',
      dataUrl: 'data:image/png;base64,AAAA',
    });
    expect(getByTestId).toHaveBeenCalledExactlyOnceWith('workspace-container');
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledExactlyOnceWith('image/png');
  });

  it('surfaces a wrong DPR or failed paint immediately', async () => {
    const wrongDpr = fakeWorkspace({ dpr: 1 });
    await expect(readReplacementWorkspaceRaster(wrongDpr.page, expected)).rejects.toThrow(
      'Expected workspace DPR 2, received 1'
    );
    const failed = fakeWorkspace({ paintSource: 'failed' });
    await expect(readReplacementWorkspaceRaster(failed.page, expected)).rejects.toThrow(
      'Workspace paint failed at cursor 0'
    );
    expect(wrongDpr.encode).not.toHaveBeenCalled();
    expect(failed.encode).not.toHaveBeenCalled();
  });
});

describe('decodeWorkspaceRaster', () => {
  it('preserves the fixture dimensions and full RGBA bytes', async () => {
    const fixture = await readFile(new URL('../../fixtures/split-half-red-blue.png', import.meta.url));
    const decoded = await decodeWorkspaceRaster(`data:image/png;base64,${fixture.toString('base64')}`);
    expect(decoded).toMatchObject({ width: 64, height: 64 });
    expect(decoded.data).toHaveLength(64 * 64 * 4);
    expect([...decoded.data.slice(0, 4)]).toEqual([255, 0, 0, 255]);
    expect([...decoded.data.slice(63 * 4, 64 * 4)]).toEqual([0, 0, 255, 255]);
  });

  it('rejects malformed or unreadable PNGs instead of returning a pending sample', async () => {
    await expect(decodeWorkspaceRaster('data:,')).rejects.toThrow('Workspace canvas did not return a base64 PNG');
    await expect(decodeWorkspaceRaster('data:image/png;base64,AAAA')).rejects.toThrow();
  });
});
