/**
 * What an arrow-key nudge answers, and what it leaves for the next press (PEWORK-2219). The answer decides whether the key is
 * consumed, and a nudge taken as accepted also lets the next press from the same render continue it. `nudgeLayerByKeyboard`
 * answers `true` after dispatching whether or not the Store accepted that action, so the cases marked `it.fails` are the defect;
 * the others are the behaviour a repair has to keep. Mounted Store and `useLayer`, real page scope.
 */
import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';

// Around the Store's dispatch, and only when a case arms it: `instead` takes the place of one document edit, `afterDispatch`
// runs once it has been dispatched.
const faults = vi.hoisted(() => ({
  beforeDispatch: null as null | (() => void),
  instead: null as null | ((dispatch: (action: never) => void) => void),
  afterDispatch: null as null | (() => void),
}));
vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const faulted: typeof dispatch = (action) => {
        if (action.type !== 'COMMIT_DOCUMENT_EDIT') return dispatch(action);
        faults.beforeDispatch?.();
        const instead = faults.instead;
        faults.instead = null;
        if (instead) return instead(dispatch as (other: never) => void);
        // Whatever the Store's dispatch answers is passed on, so a repair that reads it still sees the real answer.
        const answered = dispatch(action);
        faults.afterDispatch?.();
        return answered;
      };
      return [store, faulted] as ReturnType<typeof actual.useStore>;
    },
  };
});

function Providers({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

/** A document with two Text layers, A under B, the Move tool picked and B active. */
function setup() {
  installTrackedCanvas();
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), tool: useCurrentTool() };
    },
    { wrapper: Providers }
  );
  const live = () => result.current.store.getCurrentState();

  act(() => {
    const size = { width: 96, height: 60 };
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { totalSize: size, documentFrame: documentFrameFromSize(size), hasImage: true },
    });
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  const create = (text: string): Layer => {
    act(() => {
      const args = result.current.tool.getToolArgs('text')!;
      result.current.tool.setToolArgs({
        ...args,
        kind: 'paragraph',
        text,
        rect: { x1: 4, y1: 3, x2: 54, y2: 28 },
        placeholderUntouched: false,
      } as typeof args);
    });
    let layer: Layer | null = null;
    act(() => {
      layer = result.current.layers.createLayerFromTool({ args: result.current.tool.getToolArgs('text')! });
    });
    if (!layer) throw new Error(`Layer ${text} was not accepted`);
    return layer;
  };
  const a = create('A').id;
  const b = create('B').id;
  act(() => {
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' });
    result.current.dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: b } });
  });

  const x = (id: string = b) => live().layers[id].pos.x;
  const rows = () => live().history.length;
  /** One press, from whatever was rendered when `nudge` was read. */
  const press = (nudge = result.current.layers.nudgeLayerByKeyboard) => {
    let answer: boolean | undefined;
    act(() => {
      answer = nudge({ id: b, deltaX: 1, deltaY: 0, distance: 1 });
    });
    return answer;
  };
  return { result, live, a, b, x, rows, press };
}
type Setup = ReturnType<typeof setup>;

/** The page is taken just before the Store is asked, so the Store refuses that one write; the return gives it back. */
function refuseTheNextWrite(): () => void {
  let release = () => {};
  faults.beforeDispatch = () => {
    faults.beforeDispatch = null;
    const taken = openPhysicalScope().holdOperation('undo');
    if (!('held' in taken)) throw new Error(`the page was refused: ${taken.refused}`);
    release = () => taken.held.release();
  };
  return () => release();
}

/** The nudge is not dispatched, and another edit is accepted where it would have been. */
function replaceTheNudgeWithAnotherEdit(test: Setup) {
  faults.instead = (dispatch) => {
    const state = test.live();
    const other = state.layers[test.a];
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { layers: { ...state.layers, [test.a]: { ...other, name: 'Renamed meanwhile' } } },
        historyItem: { ...state.history[state.history.length - 1], id: 'another-edit' },
      },
    } as never);
  };
}

afterEach(() => {
  faults.beforeDispatch = null;
  faults.instead = null;
  faults.afterDispatch = null;
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('what a keyboard nudge keeps', () => {
  it('moves once for each press, including a repeat that comes before the next render', () => {
    const test = setup();
    const [x, rows] = [test.x(), test.rows()];
    const sameRender = test.result.current.layers.nudgeLayerByKeyboard;

    expect(test.press(sameRender)).toBe(true);
    expect(test.press(sameRender)).toBe(true);

    expect(test.x()).toBe(x + 2);
    expect(test.rows()).toBe(rows + 2);
  });

  it('leaves the layer and History alone when the Store refuses the write, and works once the page is free', () => {
    const test = setup();
    const [x, rows] = [test.x(), test.rows()];
    const release = refuseTheNextWrite();

    test.press();
    expect(test.x()).toBe(x);
    expect(test.rows()).toBe(rows);

    act(() => release());
    expect(test.press()).toBe(true);
    expect(test.x()).toBe(x + 1);
    expect(test.rows()).toBe(rows + 1);
  });

  it('works on the next press from a fresh render after another edit took the place of a nudge', () => {
    const test = setup();
    const x = test.x();
    replaceTheNudgeWithAnotherEdit(test);
    test.press();
    expect(test.x()).toBe(x);
    expect(test.live().layers[test.a].name).toBe('Renamed meanwhile');

    expect(test.press()).toBe(true);
    expect(test.x()).toBe(x + 1);
  });

  it('keeps an accepted write, once, when dispatch throws after it', () => {
    const test = setup();
    const [x, rows] = [test.x(), test.rows()];
    faults.afterDispatch = () => {
      faults.afterDispatch = null;
      throw new Error('thrown after the Store accepted');
    };

    // Whether the fault reaches the caller is the defect pinned below; the write itself has to stand either way.
    try {
      test.press();
    } catch (error) {
      expect(error).toEqual(new Error('thrown after the Store accepted'));
    }

    expect(test.x()).toBe(x + 1);
    expect(test.rows()).toBe(rows + 1);
  });

  it('writes nothing when dispatch throws before the Store has the action', () => {
    const test = setup();
    const [x, rows] = [test.x(), test.rows()];
    faults.beforeDispatch = () => {
      throw new Error('thrown before the Store');
    };

    expect(() => test.press()).toThrow('thrown before the Store');
    expect(test.x()).toBe(x);
    expect(test.rows()).toBe(rows);

    faults.beforeDispatch = null;
    expect(test.press()).toBe(true);
    expect(test.x()).toBe(x + 1);
  });
});

describe('open defects: the answer does not depend on acceptance (PEWORK-2219)', () => {
  it.fails('answers false for a write the Store refused', () => {
    const test = setup();
    refuseTheNextWrite();

    expect(test.press()).toBe(false);
  });

  it.fails('does not let a refused nudge be continued over another edit from the same render', () => {
    const test = setup();
    const x = test.x();
    const staleRender = test.result.current.layers.nudgeLayerByKeyboard;
    replaceTheNudgeWithAnotherEdit(test);

    test.press(staleRender);
    test.press(staleRender);

    expect(test.x()).toBe(x);
  });

  it.fails('answers true, once, for an accepted write that faulted afterwards', () => {
    const test = setup();
    faults.afterDispatch = () => {
      faults.afterDispatch = null;
      throw new Error('thrown after the Store accepted');
    };

    expect(test.press()).toBe(true);
  });
});
