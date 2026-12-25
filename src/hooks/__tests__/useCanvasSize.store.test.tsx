// Goes to: src/hooks/__tests__/useCanvasSize.store.test.tsx (a new file under src/, no registration needed).
//
// `useCanvasSize` read from the real store, with nothing mocked: the document id it reports is the one the
// header closes the dialog on, so it has to be the store's own.
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { CurrentToolProvider } from '../../contexts/useCurrentTool.tsx';
import { useCanvasSize } from '../useCanvasSize.ts';
import { useImageSize } from '../useImageSize.ts';

const useBoth = () => {
  const [store, dispatch] = useStore();
  return { store, dispatch, canvas: useCanvasSize(), image: useImageSize() };
};

describe('the size hooks over the real store', () => {
  it('report the store document id and size, and keep them in step when the document changes', () => {
    const { result } = renderHook(useBoth, {
      wrapper: ({ children }) => (
        <StoreProvider>
          <CurrentToolProvider>{children}</CurrentToolProvider>
        </StoreProvider>
      ),
    });
    const { documentId } = result.current.store;
    expect(documentId).not.toBe('');
    expect(result.current.canvas.documentId).toBe(documentId);
    expect(result.current.image.documentId).toBe(documentId);
    expect(result.current.canvas.currentSize).toEqual(result.current.store.totalSize);
    act(() => {
      result.current.dispatch({ type: 'SET_SIZE', payload: { width: 9, height: 4 } });
    });
    expect(result.current.canvas.currentSize).toEqual({ width: 9, height: 4 });
    expect(result.current.image.currentSize).toEqual({ width: 9, height: 4 });
  });
});
