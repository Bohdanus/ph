import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ModelConsentDialog from '../ModelConsentDialog.tsx';
import { planFirstUse } from '../../../engine/ai-models/plan.ts';
import { fixture, type FixtureAssetSpec } from '../../../engine/ai-models/__tests__/fixtures.ts';

const setup = (specs: readonly FixtureAssetSpec[]) => {
  const { set } = fixture(specs);
  const plan = planFirstUse(set, new Map());
  const onDownload = vi.fn();
  const onCancel = vi.fn();
  const view = render(<ModelConsentDialog set={set} plan={plan} onDownload={onDownload} onCancel={onCancel} />);
  return { set, plan, onDownload, onCancel, ...view };
};

afterEach(() => vi.restoreAllMocks());

describe('ModelConsentDialog', () => {
  it('discloses name, purpose, each file, the total with exact bytes, provider and privacy', () => {
    setup([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName('Download Synthetic Test Model?');
    expect(dialog).toHaveAccessibleDescription('Finds nothing; a synthetic file for tests.');
    // Exact per-file bytes are visible text, not only a tooltip.
    expect(screen.getByTestId('model-consent-asset-w')).toHaveTextContent('Model300 kB (300,000 bytes)');
    expect(screen.getByTestId('model-consent-asset-r')).toHaveTextContent('Runtime file300 kB (300,000 bytes)');
    expect(within(screen.getByTestId('model-consent-asset-w')).getByText('(300,000 bytes)')).toBeVisible();
    // ONE total for the whole set, not two small downloads.
    expect(screen.getByTestId('model-consent-total')).toHaveTextContent('Total download: 600 kB (600,000 bytes)');
    expect(screen.getByTestId('model-consent-provider')).toHaveTextContent(
      'Provided by Test Provider, downloaded from models.example.test'
    );
    expect(screen.getByTestId('model-consent-privacy')).toHaveTextContent('Photo stays on this device.');
    expect(screen.getByTestId('model-consent-download-button')).toBeEnabled();
    expect(screen.queryByTestId('model-consent-disabled')).toBeNull();
  });

  it('shows the owner’s figure for a 3,758,596-byte model', () => {
    setup([{ id: 'w', bytes: 3_758_596 }]);
    expect(screen.getByTestId('model-consent-total')).toHaveTextContent('Total download: 3.76 MB (3,758,596 bytes)');
  });

  it('never shows a threshold-crossing size as the threshold or less', () => {
    setup([{ id: 'w', bytes: 500_001 }]);
    expect(screen.getByTestId('model-consent-total')).toHaveTextContent('Total download: 501 kB (500,001 bytes)');
  });

  it('starts on Cancel, and routes Download, Cancel, Escape and the backdrop to the two callbacks', () => {
    const { onDownload, onCancel } = setup([{ id: 'w', bytes: 600_000 }]);
    expect(document.activeElement).toBe(screen.getByTestId('model-consent-cancel-button'));
    fireEvent.click(screen.getByTestId('model-consent-download-button'));
    expect(onDownload).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('model-consent-cancel-button'));
    fireEvent.keyDown(screen.getByTestId('model-consent-dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByTestId('model-consent-dialog').firstElementChild as Element);
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('traps Tab between its two buttons', () => {
    setup([{ id: 'w', bytes: 600_000 }]);
    const dialog = screen.getByTestId('model-consent-dialog');
    const cancel = screen.getByTestId('model-consent-cancel-button');
    const download = screen.getByTestId('model-consent-download-button');
    download.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(download);
  });

  it('gives focus back to the opener when it closes', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    try {
      const { unmount } = setup([{ id: 'w', bytes: 600_000 }]);
      expect(document.activeElement).not.toBe(opener);
      unmount();
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('disables Download for an unknown size and says why; the button cannot be activated', () => {
    const { onDownload } = setup([
      { id: 'w', bytes: 600_000 },
      { id: 'r', bytes: 10, unknownSize: true },
    ]);
    const download = screen.getByTestId('model-consent-download-button');
    expect(download).toBeDisabled();
    fireEvent.click(download);
    expect(onDownload).not.toHaveBeenCalled();
    expect(screen.getByTestId('model-consent-asset-r')).toHaveTextContent('Unknown size');
    expect(screen.getByTestId('model-consent-total')).toHaveTextContent('Total download: unknown size');
    expect(screen.getByTestId('model-consent-disabled')).toHaveTextContent('The download size is not known.');
    expect(download).toHaveAccessibleDescription('The download size is not known.');
  });

  it('names only the hosts of the files still to be fetched', () => {
    const { set } = fixture([
      { id: 'w', bytes: 600_000 },
      { id: 'r', bytes: 10, host: 'cdn.example.test' },
    ]);
    const plan = planFirstUse(set, new Map([['r', 'ready' as const]]));
    render(<ModelConsentDialog set={set} plan={plan} onDownload={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId('model-consent-provider')).toHaveTextContent(
      'Provided by Test Provider, downloaded from models.example.test'
    );
    expect(screen.getByTestId('model-consent-provider')).not.toHaveTextContent('cdn.example.test');
    expect(screen.getByTestId('model-consent-download-button')).not.toHaveAttribute('aria-describedby');
  });

  it('disables Download for a source of record that is not fetchable', () => {
    const { set } = fixture([{ id: 'w', bytes: 600_000, fetchable: false }]);
    const plan = planFirstUse(set, new Map());
    render(<ModelConsentDialog set={set} plan={plan} onDownload={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId('model-consent-download-button')).toBeDisabled();
    expect(screen.getByTestId('model-consent-disabled')).toHaveTextContent('The download source is not available.');
  });

  it('makes no request when it mounts, renders or closes', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const openSpy = vi.spyOn(XMLHttpRequest.prototype, 'open');
    const { unmount, container } = setup([{ id: 'w', bytes: 600_000 }]);
    fireEvent.mouseOver(screen.getByTestId('model-consent-download-button'));
    fireEvent.keyDown(screen.getByTestId('model-consent-dialog'), { key: 'Escape' });
    unmount();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(container.querySelector('img, link, script, iframe, object, source')).toBeNull();
  });
});
