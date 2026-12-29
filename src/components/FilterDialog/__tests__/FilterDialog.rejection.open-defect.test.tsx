// PEWORK-1836, recovered from the PEWORK-1240 worktree (base a5ff5de2a): the dialog's side of a commit that rejects.
// An uncertain commit must not be repeated, and Cancel must stay usable. `it.fails` pins that this is not so yet.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import FilterDialog from '../FilterDialog.tsx';

const session = vi.hoisted(() => ({ ok: vi.fn(), cancel: vi.fn() }));

vi.mock('../../../hooks/useFilterDialog.ts', () => ({
  useFilterDialog: () => ({
    definition: { label: 'Gaussian Blur', params: [] },
    params: {},
    setParam: vi.fn(),
    preview: true,
    setPreview: vi.fn(),
    ok: session.ok,
    cancel: session.cancel,
    status: null,
    sliced: false,
    progress: null,
    pixelCount: 0,
    estimateMs: null,
  }),
}));

// Holding a listener keeps the runner from failing the whole run on the rejection the dialog leaves unhandled.
const ignore = () => {};
beforeEach(() => {
  session.ok.mockReset().mockResolvedValue({ ok: true });
  session.cancel.mockReset();
  process.on('unhandledRejection', ignore);
});
afterEach(() => {
  process.off('unhandledRejection', ignore);
});

async function pressOk() {
  render(<FilterDialog type="blur.gaussian" onClose={vi.fn()} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
}

describe('FilterDialog rejected Apply', () => {
  it('asks the session once when OK is pressed', async () => {
    await pressOk();

    expect(session.ok).toHaveBeenCalledTimes(1);
  });

  it.fails('settles an unexpected rejection without allowing an uncertain commit to be repeated', async () => {
    session.ok.mockRejectedValueOnce(new Error('commit failed'));

    await pressOk();

    expect(screen.getByRole('status')).toHaveTextContent(/check.*document/i);
    expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(session.cancel).toHaveBeenCalledTimes(1);
    expect(session.ok).toHaveBeenCalledTimes(1);
  });
});
