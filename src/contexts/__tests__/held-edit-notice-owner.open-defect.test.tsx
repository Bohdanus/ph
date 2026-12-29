import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimDocumentGesture,
  isDocumentOperationHeld,
  refuseWhileDocumentGestureOpen,
  releaseDocumentOperation,
  releaseDocumentGesture,
  resetDocumentGestures,
  transferDocumentGestureToOperation,
} from '../../hooks/document-gesture.ts';
import { StoreProvider } from '../StoreContext.tsx';
import { FileProvider } from '../useFile.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

function beginPendingEdit(pointerId: number) {
  expect(claimDocumentGesture('paint-stroke', pointerId)).toBe(true);
  const abort = vi.fn();
  const ticket = transferDocumentGestureToOperation('paint-stroke', pointerId, { abort });
  if (!ticket) throw new Error('Pending edit did not acquire the gesture');
  return { abort, ticket };
}

function mountPage() {
  return render(
    <FileProvider>
      <StoreProvider>{null}</StoreProvider>
    </FileProvider>
  );
}

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.restoreAllMocks();
});

describe('the pending-edit notice belongs to the operation refused', () => {
  it('cancels the current edit when the user explicitly chooses Cancel edit', async () => {
    mountPage();
    const edit = beginPendingEdit(1);
    act(() => void refuseWhileDocumentGestureOpen());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(edit.abort).toHaveBeenCalledOnce();
    expect(isDocumentOperationHeld()).toBe(false);
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
  });

  // A and B change in one controlled turn. This test establishes the provider boundary;
  // it does not claim that a person can produce this timing through the browser UI.
  it.fails('removes A’s notice when B becomes the held operation without a new refusal', async () => {
    mountPage();
    const first = beginPendingEdit(1);
    act(() => void refuseWhileDocumentGestureOpen());
    expect(screen.getByRole('button', { name: 'Cancel edit' })).toBeTruthy();
    let second!: ReturnType<typeof beginPendingEdit>;
    await act(async () => {
      releaseDocumentOperation(first.ticket);
      second = beginPendingEdit(2);
      await Promise.resolve();
    });
    expect(first.abort).not.toHaveBeenCalled();
    expect(second.abort).not.toHaveBeenCalled();
    expect(isDocumentOperationHeld()).toBe(true);
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
  });

  it.fails('does not abort B when the visible control was issued for A', async () => {
    mountPage();
    const first = beginPendingEdit(1);
    act(() => void refuseWhileDocumentGestureOpen());
    const oldButton = screen.getByRole('button', { name: 'Cancel edit' });
    let second!: ReturnType<typeof beginPendingEdit>;
    await act(async () => {
      releaseDocumentOperation(first.ticket);
      second = beginPendingEdit(2);
      await Promise.resolve();
    });
    fireEvent.click(oldButton);
    await act(async () => {
      await Promise.resolve();
    });
    expect(first.abort).not.toHaveBeenCalled();
    expect(second.abort).not.toHaveBeenCalled();
    expect(isDocumentOperationHeld()).toBe(true);
  });

  it('lets B be cancelled after an explicit refusal while B is held', async () => {
    mountPage();
    const first = beginPendingEdit(1);
    act(() => void refuseWhileDocumentGestureOpen());
    let second!: ReturnType<typeof beginPendingEdit>;
    await act(async () => {
      releaseDocumentOperation(first.ticket);
      second = beginPendingEdit(2);
      await Promise.resolve();
    });
    act(() => void refuseWhileDocumentGestureOpen());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(first.abort).not.toHaveBeenCalled();
    expect(second.abort).toHaveBeenCalledOnce();
    expect(isDocumentOperationHeld()).toBe(false);
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
  });

  it('offers no cancellation when only a pointer gesture is active', async () => {
    mountPage();
    expect(claimDocumentGesture('paint-stroke', 3)).toBe(true);
    act(() => void refuseWhileDocumentGestureOpen());
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
    act(() => releaseDocumentGesture('paint-stroke', 3));
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('removes A’s notice before a later separately started edit and leaves B alone', async () => {
    mountPage();
    const first = beginPendingEdit(1);
    act(() => void refuseWhileDocumentGestureOpen());
    const oldButton = screen.getByRole('button', { name: 'Cancel edit' });
    await act(async () => {
      releaseDocumentOperation(first.ticket);
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
    let second!: ReturnType<typeof beginPendingEdit>;
    await act(async () => {
      second = beginPendingEdit(2);
      await Promise.resolve();
    });
    fireEvent.click(oldButton);
    expect(first.abort).not.toHaveBeenCalled();
    expect(second.abort).not.toHaveBeenCalled();
    expect(isDocumentOperationHeld()).toBe(true);
    act(() => releaseDocumentOperation(second.ticket));
  });
});
