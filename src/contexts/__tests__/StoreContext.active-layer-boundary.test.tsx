import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { LayersRecord } from '../layer-types.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

const size = { width: 100, height: 80 };
const frame = { x: 0, y: 0, ...size };

function documentLayers(tag: string): LayersRecord {
  return {
    base: createMockLayer({ id: 'base', name: `${tag} base`, isBedrock: true, locked: true }),
    [tag]: createMockLayer({ id: tag, name: tag }),
  };
}

function setup() {
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
  function replace(tag: string) {
    const layers = documentLayers(tag);
    act(() => {
      result.current[1]({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: tag,
          history: [
            {
              id: `baseline-${tag}`,
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'base',
              documentSource: { layers, size, frame },
            },
          ],
          updates: { layers, totalSize: size, documentFrame: frame },
        },
      });
    });
  }
  function focus(id: string | null) {
    act(() => result.current[1]({ type: 'SET_ACTIVE_LAYER', payload: id }));
  }
  replace('first');
  return { result, replace, focus };
}

describe('active layer reducer boundary', () => {
  it('accepts existing layers, including a locked bedrock, and null without changing document state', () => {
    const { result, focus } = setup();
    const before = result.current[0];
    focus('base');
    expect(result.current[0].activeLayerId).toBe('base');
    for (const key of [
      'layers',
      'history',
      'historyIndex',
      'documentRevision',
      'branchRevision',
      'hasUnsavedChanges',
      'durableDocument',
      'durableStatus',
      'renderSelector',
    ] as const) {
      expect(result.current[0][key]).toBe(before[key]);
    }
    const focused = result.current[0];
    focus('base');
    expect(result.current[0]).toBe(focused);
    focus('first');
    expect(result.current[0].activeLayerId).toBe('first');
    focus(null);
    expect(result.current[0].activeLayerId).toBeNull();
  });

  it('refuses missing, deleted-document and inherited property IDs without changing state', () => {
    const { result, replace, focus } = setup();
    focus('first');
    replace('second');
    focus('second');
    const before = result.current[0];
    for (const id of ['first', 'missing', '__proto__', 'constructor', 'toString', '']) {
      focus(id);
      expect(result.current[0]).toBe(before);
    }
  });

  it('refuses cast malformed payloads (number, object, undefined) without changing state', () => {
    const { result, focus } = setup();
    focus('first');
    const before = result.current[0];
    for (const payload of [0, 1, 42, {}, { id: 'first' }, ['first'], undefined]) {
      act(() => result.current[1]({ type: 'SET_ACTIVE_LAYER', payload: payload as unknown as string | null }));
      expect(result.current[0]).toBe(before);
    }
  });

  it('refuses the id of a layer that was just deleted without changing state', () => {
    const { result, replace, focus } = setup();
    focus('first');
    replace('second');
    focus('second');
    // Deleting the active layer leaves the document without its id.
    replace('third');
    expect(result.current[0].layers).not.toHaveProperty('second');
    const afterDelete = result.current[0];
    focus('second');
    expect(result.current[0]).toBe(afterDelete);
    expect(result.current[0].activeLayerId).toBe(afterDelete.activeLayerId);
  });
});
