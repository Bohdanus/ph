// A model of who owns the parked Clone Stamp and Healing Brush anchors, checked against the real StoreProvider,
// WorkspaceProvider and CurrentToolProvider. The parked map is observed where the provider hands it over. After every
// step of a seeded walk (sample, clear, New or Open, reload under the same id, add a photo, switch, close a parked
// photo, close the active one with or without a neighbour, bring one back from the shell) the map must hold an entry
// for exactly the photos that are parked and carry an anchor, the live anchors must be the active photo's own, and the
// map must stay within twice the number of parked photos. PH_ANCHOR_SEQUENCES raises the number of sequences.
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { defaultSettings, lastSavedSettings } from '../../tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { ParkedSamplingAnchors } from '../sampling-anchors.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

const seen = vi.hoisted(() => ({ parked: null as ParkedSamplingAnchors | null }));
vi.mock('../sampling-anchors.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sampling-anchors.ts')>();
  return {
    ...actual,
    moveSamplingAnchors: (parked: ParkedSamplingAnchors, outgoing: string, incoming: string) => {
      seen.parked = parked;
      actual.moveSamplingAnchors(parked, outgoing, incoming);
    },
  };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const make = (): Record<string, Layer> => ({
    base: createMockLayer({
      id: 'base',
      name: id,
      isBedrock: true,
      pos: { x: 0, y: 0, ...size },
      source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
    }),
  });
  return {
    documentId: id,
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers: make(), size, frame },
      },
    ],
    updates: {
      layers: make(),
      totalSize: size,
      documentFrame: frame,
      fileName: id,
      hasImage: true,
      activeLayerId: 'base',
    },
  };
}

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOOLS = ['clone-stamp', 'healing-brush'] as const;
type Tool = (typeof TOOLS)[number];
type Point = { x: number; y: number } | null;
type Anchor = { source: Point; alignedOffset: Point };
type Photo = { id: string; anchors: Record<Tool, Anchor | null> };

const noAnchors = (): Record<Tool, Anchor | null> => ({ 'clone-stamp': null, 'healing-brush': null });
const resetSettings = () => {
  for (const tool of TOOLS)
    Object.assign(lastSavedSettings[tool], defaultSettings[tool], { source: null, alignedOffset: null });
};
/** The map the provider last handed over; TypeScript cannot see the mock assign it. */
const parkedNow = () => seen.parked as ParkedSamplingAnchors | null;

beforeEach(() => {
  seen.parked = null;
  resetSettings();
});

type Walk = { failures: string[]; steps: number; largest: number; parkedSeen: number };

async function walk(seed: number, length: number, run: Walk): Promise<void> {
  const random = seeded(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  seen.parked = null;
  resetSettings();

  const { result, unmount } = renderHook(
    () => {
      const [, dispatch] = useStore();
      return { dispatch, owner: useEditorWorkspace() };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreProvider>
          <WorkspaceProvider>
            <CurrentToolProvider>{children}</CurrentToolProvider>
          </WorkspaceProvider>
        </StoreProvider>
      ),
    }
  );
  const handle = () => result.current;
  const sessions = () => handle().owner.workspace.getSnapshot().sessions;
  const sessionOf = (id: string) => sessions().find((session) => session.data.documentId === id)?.id as string;

  let counter = 0;
  const newId = () => `p${seed}-${++counter}`;
  const photos = new Map<string, Photo>();
  let active: string | null = null;
  const log: string[] = [];
  let point = 0;
  const nextPoint = () => ({ x: ++point, y: point + 0.5 });
  const adopt = (id: string) => {
    photos.set(id, { id, anchors: noAnchors() });
    active = id;
  };
  const activePhoto = () => (active ? photos.get(active)! : null);

  const first = newId();
  act(() => handle().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(first) }));
  adopt(first);

  const problems = (): string[] => {
    const out: string[] = [];
    const parked = seen.parked ?? new Map();
    const expected: string[] = [];
    for (const photo of photos.values()) {
      if (photo.id === active) continue;
      for (const tool of TOOLS) if (photo.anchors[tool]) expected.push(`${photo.id}|${tool}`);
    }
    const actual = [...parked.keys()].sort();
    expected.sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      out.push(`parked ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
    for (const key of expected) {
      const id = key.slice(0, key.lastIndexOf('|'));
      const tool = key.slice(key.lastIndexOf('|') + 1) as Tool;
      const held = parked.get(key as never);
      if (held && JSON.stringify(held) !== JSON.stringify(photos.get(id)!.anchors[tool]))
        out.push(`${key} holds another photo's anchor`);
    }
    for (const tool of TOOLS) {
      const live = lastSavedSettings[tool] as unknown as Anchor;
      const want = activePhoto()?.anchors[tool] ?? { source: null, alignedOffset: null };
      if (JSON.stringify({ source: live.source, alignedOffset: live.alignedOffset }) !== JSON.stringify(want))
        out.push(`live ${tool} anchors are not the active photo's`);
    }
    const held = sessions()
      .map((session) => session.data.documentId)
      .sort();
    if (JSON.stringify(held) !== JSON.stringify([...photos.keys()].sort()))
      out.push(`workspace holds ${held}, model ${[...photos.keys()]}`);
    if ((seen.parked?.size ?? 0) > 2 * (photos.size - (active ? 1 : 0)))
      out.push('more entries than parked photos allow');
    return out;
  };

  for (let step = 0; step < length; step++) {
    const roll = random();
    const parkedIds = [...photos.keys()].filter((id) => id !== active);
    const kind =
      photos.size === 0
        ? 'openFromEmpty'
        : roll < 0.26
          ? 'sample'
          : roll < 0.31
            ? 'clear'
            : roll < 0.39
              ? 'replace'
              : roll < 0.42
                ? 'reload'
                : roll < 0.57
                  ? 'add'
                  : roll < 0.77
                    ? 'switch'
                    : roll < 0.83
                      ? 'closeParked'
                      : roll < 0.88
                        ? 'closeActive'
                        : roll < 0.9
                          ? 'closeAlone'
                          : 'fromShell';
    const photo = activePhoto();
    if (kind === 'sample' && photo) {
      const tool = pick(TOOLS);
      const variant = pick(['both', 'source', 'offset'] as const);
      const anchor: Anchor = {
        source: variant === 'offset' ? null : nextPoint(),
        alignedOffset: variant === 'source' ? null : nextPoint(),
      };
      Object.assign(lastSavedSettings[tool], anchor);
      photo.anchors[tool] = anchor;
      log.push(`sample(${photo.id},${tool},${variant})`);
    } else if (kind === 'clear' && photo) {
      const tool = pick(TOOLS);
      Object.assign(lastSavedSettings[tool], { source: null, alignedOffset: null });
      photo.anchors[tool] = null;
      log.push(`clear(${photo.id},${tool})`);
    } else if (kind === 'openFromEmpty') {
      const id = newId();
      log.push(`openFromEmpty(${id})`);
      await act(async () => handle().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(id) }));
      adopt(id);
    } else if (kind === 'replace' && photo) {
      const id = newId();
      log.push(`replace(${photo.id}->${id})`);
      await act(async () => handle().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(id) }));
      photos.delete(photo.id);
      adopt(id);
    } else if (kind === 'reload' && photo) {
      log.push(`reload(${photo.id})`);
      await act(async () => handle().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(photo.id) }));
      photo.anchors = noAnchors();
    } else if (kind === 'add' && photo) {
      const id = newId();
      let ok = false;
      await act(async () => {
        ok = handle().owner.addPhoto({ label: id, payload: payload(id) }).ok;
      });
      log.push(`add(${id})=${ok}`);
      if (ok) adopt(id);
    } else if (kind === 'switch' && photo && parkedIds.length > 0) {
      const target = pick(parkedIds);
      let ok = false;
      await act(async () => {
        ok = (await handle().owner.workspace.switchTo(sessionOf(target))).ok;
      });
      log.push(`switch(${photo.id}->${target})=${ok}`);
      if (ok) active = target;
    } else if (kind === 'closeParked' && parkedIds.length > 0) {
      const target = pick(parkedIds);
      let ok = false;
      await act(async () => {
        ok = (await handle().owner.closePhoto(sessionOf(target), async () => 'discard')).ok;
      });
      log.push(`closeParked(${target})=${ok}`);
      if (ok) photos.delete(target);
    } else if (kind === 'closeActive' && photo) {
      let ok = false;
      await act(async () => {
        ok = (await handle().owner.closePhoto(sessionOf(photo.id), async () => 'discard')).ok;
      });
      log.push(`closeActive(${photo.id})=${ok}`);
      if (ok) {
        photos.delete(photo.id);
        const snapshot = handle().owner.workspace.getSnapshot();
        active =
          snapshot.activeId === null
            ? null
            : (sessions().find((session) => session.id === snapshot.activeId)?.data.documentId ?? null);
      }
    } else if (kind === 'closeAlone' && photo) {
      let ok = false;
      await act(async () => {
        ok = handle().owner.closeActiveWithoutNeighbor(sessionOf(photo.id)).ok;
      });
      log.push(`closeAlone(${photo.id})=${ok}`);
      if (ok) {
        photos.delete(photo.id);
        active = null;
      }
    } else if (kind === 'fromShell' && !photo && parkedIds.length > 0) {
      const target = pick(parkedIds);
      let ok = false;
      await act(async () => {
        ok = (await handle().owner.activateFromShell(sessionOf(target))).ok;
      });
      log.push(`fromShell(${target})=${ok}`);
      if (ok) active = target;
    } else continue;

    run.steps += 1;
    const held = parkedNow()?.size ?? 0;
    run.largest = Math.max(run.largest, held);
    run.parkedSeen += held;
    const found = problems();
    if (found.length) {
      run.failures.push(`seed ${seed} [${log.join(' > ')}]: ${found.join('; ')}`);
      break;
    }
  }
  unmount();
}

const SEQUENCES = Number(process.env.PH_ANCHOR_SEQUENCES ?? 40);

describe('parked sampling anchors follow the photos the workspace holds', () => {
  it(`agree with the model over ${SEQUENCES} seeded sequences of 30 steps`, async () => {
    const run: Walk = { failures: [], steps: 0, largest: 0, parkedSeen: 0 };
    for (let sequence = 1; sequence <= SEQUENCES && run.failures.length === 0; sequence++)
      await walk(sequence * 7919, 30, run);
    expect(run.failures).toEqual([]);
    // The walks must park something, or an always-empty map would pass.
    expect(run.largest).toBeGreaterThanOrEqual(2);
    expect(run.parkedSeen).toBeGreaterThan(run.steps / 4);
  });

  it('stays bounded over 600 transitions of one provider', async () => {
    const run: Walk = { failures: [], steps: 0, largest: 0, parkedSeen: 0 };
    await walk(104729, 600, run);
    expect(run.failures).toEqual([]);
    expect(run.steps).toBeGreaterThan(300);
  });
});
