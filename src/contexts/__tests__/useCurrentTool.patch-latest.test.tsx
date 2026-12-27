// patchToolArgs merges onto the LATEST written args, whichever render made the patch function. A slider that publishes
// a frame late holds the patch function of the render it moved in; what was written since (an Alt-clicked source, an
// explicit reset, another slider) must not be put back, and what belongs to another photo must not be carried over.
// The first block checks seeded walks against a model, the second pins the cases that matter most. The real
// StoreProvider, WorkspaceProvider and CurrentToolProvider with the real settings module are used.
// PH_PATCH_SEQUENCES raises the number of walks.
import { useState, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { defaultSettings, lastSavedSettings } from '../../tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import type { ToolArgs, ToolName } from '../tool-types.ts';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const TOOLS = ['clone-stamp', 'healing-brush', 'gradient'] as const;
type Tool = (typeof TOOLS)[number];
type Rec = Record<string, unknown>;
const FIELDS: Record<Tool, string[]> = {
  'clone-stamp': ['size', 'hardness', 'alpha', 'flow', 'aligned', 'source', 'alignedOffset'],
  'healing-brush': ['size', 'hardness', 'opacity', 'aligned', 'source', 'alignedOffset'],
  gradient: ['alpha', 'colorA', 'colorB', 'type'],
};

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

const ui: { rerender: () => void } = { rerender: () => {} };
const resetSettings = () => {
  for (const tool of TOOLS) {
    for (const key of Object.keys(lastSavedSettings[tool])) delete (lastSavedSettings[tool] as Rec)[key];
    Object.assign(lastSavedSettings[tool], structuredClone(defaultSettings[tool]));
  }
};
beforeEach(resetSettings);

function mount() {
  return renderHook(
    () => {
      const [, dispatch] = useStore();
      const tool = useCurrentTool();
      const owner = useEditorWorkspace();
      const [, setCount] = useState(0);
      ui.rerender = () => setCount((count) => count + 1);
      return { dispatch, tool, owner };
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
}

describe('patchToolArgs against a model of the latest written args', () => {
  const SEQUENCES = Number(process.env.PH_PATCH_SEQUENCES ?? 150);

  function walk(seed: number, length: number): string[] {
    const random = seeded(seed);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    resetSettings();
    const { result, unmount } = mount();
    const handle = () => result.current;
    act(() => handle().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('doc-0') }));
    let selected: Tool = 'clone-stamp';
    act(() => handle().dispatch({ type: 'SET_TOOL_NAME', payload: selected as ToolName }));
    const written: Record<Tool, Rec> = {
      'clone-stamp': structuredClone(defaultSettings['clone-stamp']) as Rec,
      'healing-brush': structuredClone(defaultSettings['healing-brush']) as Rec,
      gradient: structuredClone(defaultSettings.gradient) as Rec,
    };
    const held: Array<ReturnType<typeof useCurrentTool>['patchToolArgs']> = [];
    const log: string[] = [];
    let mounted = true;
    let photos = 0;
    let point = 0;

    const randomPatch = (tool: Tool): Rec => {
      const out: Rec = {};
      for (let count = 1 + Math.floor(random() * 2); count > 0; count--) {
        const field = pick(FIELDS[tool]);
        if (field === 'source' || field === 'alignedOffset')
          out[field] = random() < 0.3 ? null : { x: ++point, y: point };
        else if (field === 'aligned') out[field] = random() < 0.5;
        else if (field === 'colorA' || field === 'colorB') out[field] = `#${(0x100000 + ++point).toString(16)}`;
        else if (field === 'type') out[field] = pick(['linear', 'radial'] as const);
        else out[field] = 5 + ++point;
      }
      return out;
    };

    const problems = (): string[] => {
      const out: string[] = [];
      for (const tool of TOOLS) {
        const saved = lastSavedSettings[tool] as Rec;
        for (const field of FIELDS[tool])
          if (JSON.stringify(saved[field]) !== JSON.stringify(written[tool][field]))
            out.push(
              `saved ${tool}.${field} is ${JSON.stringify(saved[field])}, expected ${JSON.stringify(written[tool][field])}`
            );
      }
      if (mounted) {
        const live = handle().tool.toolArgs as unknown as Rec;
        for (const field of FIELDS[selected])
          if (JSON.stringify(live[field]) !== JSON.stringify(written[selected][field]))
            out.push(
              `live ${selected}.${field} is ${JSON.stringify(live[field])}, expected ${JSON.stringify(written[selected][field])}`
            );
      }
      return out;
    };

    for (let step = 0; step < length; step++) {
      const roll = random();
      let kind =
        roll < 0.14
          ? 'capture'
          : roll < 0.34
            ? 'held'
            : roll < 0.5
              ? 'fresh'
              : roll < 0.6
                ? 'set'
                : roll < 0.66
                  ? 'removeKey'
                  : roll < 0.74
                    ? 'toolSwitch'
                    : roll < 0.82
                      ? 'photoSwitch'
                      : roll < 0.92
                        ? 'rerender'
                        : roll < 0.95
                          ? 'heldOtherTool'
                          : 'unmount';
      if (!mounted && kind !== 'held' && kind !== 'heldOtherTool') kind = 'held';
      if (kind === 'capture' && mounted) {
        held.push(handle().tool.patchToolArgs);
        log.push('capture');
      } else if ((kind === 'held' || kind === 'heldOtherTool') && held.length > 0) {
        const patcher = pick(held);
        const tool = kind === 'held' ? selected : pick(TOOLS.filter((candidate) => candidate !== selected));
        const patch = randomPatch(tool);
        log.push(`held(${tool},${JSON.stringify(patch)})`);
        act(() => patcher(tool, patch as never));
        written[tool] = { ...written[tool], ...patch };
        // A patch for a tool that is not selected leaves the selected tool's args to its saved snapshot: not the subject here.
        if (kind === 'heldOtherTool') {
          const saved = problems().filter((message) => message.startsWith('saved'));
          return saved.length ? [`seed ${seed} [${log.join(' > ')}]: ${saved.join('; ')}`] : [];
        }
      } else if (kind === 'fresh') {
        const patch = randomPatch(selected);
        log.push(`fresh(${JSON.stringify(patch)})`);
        act(() => handle().tool.patchToolArgs(selected, patch as never));
        written[selected] = { ...written[selected], ...patch };
      } else if (kind === 'set') {
        const next = { ...written[selected], ...randomPatch(selected), toolName: selected };
        log.push('set');
        act(() => handle().tool.setToolArgs(next as unknown as ToolArgs));
        written[selected] = next;
      } else if (kind === 'removeKey') {
        const key = pick(FIELDS[selected]);
        const next = { ...written[selected], toolName: selected } as Rec;
        delete next[key];
        log.push(`removeKey(${key})`);
        act(() => handle().tool.setToolArgs(next as unknown as ToolArgs));
        written[selected] = next;
      } else if (kind === 'toolSwitch') {
        const to = pick(TOOLS.filter((candidate) => candidate !== selected));
        log.push(`toolSwitch(${to})`);
        act(() => handle().dispatch({ type: 'SET_TOOL_NAME', payload: to as ToolName }));
        selected = to;
      } else if (kind === 'photoSwitch') {
        const id = `doc-${++photos}`;
        log.push(`photoSwitch(${id})`);
        act(() => handle().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(id) }));
        // The anchors belong to the photo: the new one starts without.
        for (const tool of ['clone-stamp', 'healing-brush'] as const)
          written[tool] = { ...written[tool], source: null, alignedOffset: null };
      } else if (kind === 'rerender') {
        log.push('rerender');
        act(() => ui.rerender());
      } else if (kind === 'unmount' && mounted) {
        log.push('unmount');
        unmount();
        mounted = false;
      } else continue;
      const found = problems();
      if (found.length) return [`seed ${seed} [${log.join(' > ')}]: ${found.slice(0, 3).join('; ')}`];
    }
    if (mounted) unmount();
    return [];
  }

  it(`agrees with the model over ${SEQUENCES} seeded sequences of 14 events`, () => {
    const failures: string[] = [];
    for (let sequence = 1; sequence <= SEQUENCES && failures.length === 0; sequence++)
      failures.push(...walk(sequence * 104729, 14));
    expect(failures).toEqual([]);
  });
});

describe('a patch function made before other writes', () => {
  it('does not put back a key an explicit reset removed', () => {
    const { result } = mount();
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'clone-stamp' }));
    act(() =>
      result.current.tool.patchToolArgs('clone-stamp', { source: { x: 2, y: 3 }, alignedOffset: { x: 1, y: 1 } })
    );
    const held = result.current.tool.patchToolArgs;
    act(() => {
      const { alignedOffset, ...withoutOffset } = result.current.tool.toolArgs as unknown as Rec;
      void alignedOffset;
      result.current.tool.setToolArgs(withoutOffset as unknown as ToolArgs);
    });

    act(() => held('clone-stamp', { size: 12 }));

    const args = result.current.tool.toolArgs as unknown as Rec;
    expect(args.size).toBe(12);
    expect(args.source).toEqual({ x: 2, y: 3 });
    expect('alignedOffset' in args).toBe(false);
  });

  it('lands two stale patches one after the other, each on what the other wrote', () => {
    const { result } = mount();
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'clone-stamp' }));
    const first = result.current.tool.patchToolArgs;
    act(() => result.current.tool.patchToolArgs('clone-stamp', { source: { x: 5, y: 6 } }));
    const second = result.current.tool.patchToolArgs;

    act(() => first('clone-stamp', { size: 11 }));
    act(() => second('clone-stamp', { hardness: 22 }));
    act(() => first('clone-stamp', { alpha: 0.5 }));

    expect(result.current.tool.toolArgs).toMatchObject({
      size: 11,
      hardness: 22,
      alpha: 0.5,
      source: { x: 5, y: 6 },
      toolName: 'clone-stamp',
    });
  });

  it('does not carry the photo it was made on into the photo that is open when it lands', () => {
    const { result } = mount();
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'clone-stamp' }));
    act(() => result.current.tool.patchToolArgs('clone-stamp', { source: { x: 2, y: 3 }, alignedOffset: null }));
    const held = result.current.tool.patchToolArgs;
    act(() => expect(result.current.owner.addPhoto({ label: 'b', payload: payload('b') }).ok).toBe(true));

    act(() => held('clone-stamp', { size: 12 }));

    expect(result.current.tool.toolArgs).toMatchObject({ size: 12, source: null });
    expect((lastSavedSettings['clone-stamp'] as unknown as Rec).source).toBeNull();
  });

  it('keeps the fields of a layer-backed state, which are not the saved settings', () => {
    const { result } = mount();
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'gradient' }));
    const savedColors = [
      (lastSavedSettings.gradient as unknown as Rec).colorA,
      (lastSavedSettings.gradient as unknown as Rec).colorB,
    ];
    const layerArgs = {
      ...(result.current.tool.toolArgs as unknown as Rec),
      colorA: '#123456',
      colorB: '#654321',
      type: 'radial',
    };
    act(() =>
      result.current.tool.setToolArgs(layerArgs as unknown as ToolArgs, {
        persistSettings: false,
        isDocumentBacked: true,
      })
    );
    expect(result.current.tool.isDocumentBacked).toBe(true);
    const held = result.current.tool.patchToolArgs;

    act(() => held('gradient', { alpha: 0.3 }));

    expect(result.current.tool.toolArgs).toMatchObject({
      colorA: '#123456',
      colorB: '#654321',
      type: 'radial',
      alpha: 0.3,
    });
    expect([
      (lastSavedSettings.gradient as unknown as Rec).colorA,
      (lastSavedSettings.gradient as unknown as Rec).colorB,
    ]).toEqual(savedColors);
  });

  it('writes the tool it names even after the selected tool has changed, and leaves the other tool saved args alone', () => {
    const { result } = mount();
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'clone-stamp' }));
    act(() => result.current.tool.patchToolArgs('clone-stamp', { size: 33 }));
    const held = result.current.tool.patchToolArgs;
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'gradient' }));

    act(() => held('gradient', { alpha: 0.25 }));

    expect(result.current.tool.toolArgs).toMatchObject({ toolName: 'gradient', alpha: 0.25 });
    expect((lastSavedSettings['clone-stamp'] as unknown as Rec).size).toBe(33);
    expect((lastSavedSettings.gradient as unknown as Rec).alpha).toBe(0.25);
  });
});
