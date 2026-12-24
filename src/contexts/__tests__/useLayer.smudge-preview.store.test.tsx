import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { SmudgePreviewSession } from '../../tools/smudge-preview-session.ts';
import { toolProcessors, type ProcessorToolParams } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

/**
 * PEWORK-1403: which Smudge renders may resume, and when the kept state is dropped. The real store and
 * `useLayers` run here; the pixel processor only records what it was given, because the bytes are
 * proven in `smudge-preview-session.test.ts`.
 */
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const releases = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../tools/smudge-preview-session.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/smudge-preview-session.ts')>();
  return {
    ...actual,
    createSmudgePreviewSession: () => {
      const session = actual.createSmudgePreviewSession();
      return {
        ...session,
        release: () => {
          releases.count += 1;
          session.release();
        },
      };
    },
  };
});

const size = { width: 40, height: 30 };
const frame = documentFrameFromSize(size);
const makeLayer = (id: string, order: number, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { ...size } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

type Probe = { dispatch: ReturnType<typeof useStore>[1]; layers: ReturnType<typeof useLayers> };
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { dispatch, layers };
  });
  return null;
};

const openDocument = (documentId: string) =>
  act(() => {
    const layers: LayersRecord = {
      base: makeLayer('base', 0, { isBedrock: true }),
      target: makeLayer('target', 1),
      other: makeLayer('other', 2),
    };
    probe.current!.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'target',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'target',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          toolName: 'smudge',
        },
      },
    });
  });

const args = (toolName: 'smudge' | 'sharpen'): ToolArgs =>
  ({ toolName, algorithm: 2, size: 5, hardness: 50, strength: 60, points: [{ x: 1, y: 1 }] }) as unknown as ToolArgs;
const preview = (toolName: 'smudge' | 'sharpen' = 'smudge') =>
  act(() => {
    expect(probe.current!.layers.tempUpdateLayer({ id: 'target', toolArgs: args(toolName) })).toBe(true);
  });

const seen: (SmudgePreviewSession | undefined)[] = [];
const originals = { smudge: toolProcessors.smudge.imageProcessor, sharpen: toolProcessors.sharpen.imageProcessor };
let view: ReturnType<typeof render>;

beforeEach(() => {
  releases.count = 0;
  seen.length = 0;
  const record = (params: unknown) => () => {
    seen.push((params as ProcessorToolParams).smudgePreview);
    return [{ ...size } as unknown as OffscreenCanvas] as [OffscreenCanvas];
  };
  toolProcessors.smudge.imageProcessor = record;
  toolProcessors.sharpen.imageProcessor = record;
  view = render(
    <StoreProvider>
      <ProbeHost />
    </StoreProvider>
  );
  openDocument('D1');
});
afterEach(() => {
  view.unmount();
  toolProcessors.smudge.imageProcessor = originals.smudge;
  toolProcessors.sharpen.imageProcessor = originals.sharpen;
});

describe('useLayers: the Smudge preview session', () => {
  it('hands the same session to every Smudge preview and to no other tool', () => {
    preview();
    preview();
    preview('sharpen');
    expect(seen[0]).toBeDefined();
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBeUndefined();
    expect(releases.count).toBe(0);
  });

  it('commits without the session, and releases it first', async () => {
    preview();
    await act(async () => {
      expect(await probe.current!.layers.updateLayerByTool({ id: 'target', toolArgs: args('smudge') })).toBe(true);
    });
    // The commit render, and the durable replay of it when that has already run: neither gets the session.
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.slice(1).every((session) => session === undefined)).toBe(true);
    expect(releases.count).toBeGreaterThan(0);
  });

  it.each<[string, () => void]>([
    ['the preview is cancelled', () => act(() => probe.current!.layers.cancelLayerPreview('target'))],
    ['another layer is selected', () => act(() => probe.current!.layers.setActiveLayer('other'))],
    ['another document opens', () => openDocument('D2')],
    ['the same document is replaced', () => openDocument('D1')],
    ['the surface unmounts', () => view.unmount()],
  ])('releases the session when %s', (_name, change) => {
    preview();
    expect(releases.count).toBe(0);
    change();
    expect(releases.count).toBeGreaterThan(0);
  });
});
