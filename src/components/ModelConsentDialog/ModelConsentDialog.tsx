import type { RefObject } from 'react';
import { PRIMARY_BUTTON, DIALOG_SECONDARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';
import { formatDownloadSize, formatExactBytes } from '../../engine/ai-models/format-size.ts';
import type { DisabledCode, FirstUsePlan, ModelSet } from '../../engine/ai-models/types.ts';

export interface ModelConsentDialogProps {
  set: ModelSet;
  /** The plan to disclose: `needs-consent` enables Download; anything else (`blocked`) shows it disabled. */
  plan: FirstUsePlan;
  onDownload: () => void;
  onCancel: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const ROLE_LABEL = { weights: 'Model', runtime: 'Runtime file' } as const;

const DISABLED_TEXT: Readonly<Record<DisabledCode, string>> = {
  'not-admitted': 'This model has not been approved for download.',
  'test-fixture-outside-tests': 'This model has not been approved for download.',
  'unknown-size': 'The download size is not known.',
  'unknown-digest': 'The file cannot be checked after download.',
  'unknown-provenance': 'Where this model comes from is not known.',
  'host-not-allowlisted': 'The download source is not allowed.',
  'not-fetchable': 'The download source is not available.',
};

/**
 * PEWORK-1025 (ADR 0008): the disclosure shown before a model download of 500,000 bytes or more. It states what the
 * model is for, each file to be fetched with its size, the total in disclosed units with the exact byte count beside
 * it, who provides it, and that the photo stays on this device; Download and Cancel are the only answers. Cancel is
 * first and takes the initial focus, Escape and the backdrop are Cancel, and focus returns to the opener on close
 * (`useDialogFocusContainment`). It renders text only and starts no request: the caller's consent session decides
 * what happens on Download.
 */
const ModelConsentDialog = ({ set, plan, onDownload, onCancel, returnFocusRef }: ModelConsentDialogProps) => {
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: onCancel, returnFocusRef });
  const canDownload = plan.kind === 'needs-consent' && plan.totalMissingBytes !== null;
  const reasons = [...new Set(plan.reasons.map((r) => DISABLED_TEXT[r.code]))];
  const total = plan.totalMissingBytes;
  // Only the hosts the missing files come from: a stored file causes no request.
  const missingIds = new Set(plan.missing.map((m) => m.id));
  const hosts = [...new Set(set.assets.filter((a) => missingIds.has(a.id)).map((a) => new URL(a.url).hostname))].sort();

  return (
    <div
      ref={panelRef}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-[1050] flex items-center justify-center overflow-y-auto overflow-x-hidden outline-none focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-consent-title"
      aria-describedby="model-consent-purpose"
      data-testid="model-consent-dialog"
    >
      <div className="fixed inset-0 bg-black bg-opacity-25 transition-opacity" onClick={onCancel} />
      <div className="relative mx-auto my-6 w-full max-w-lg px-4">
        <div className="relative flex w-full flex-col rounded-lg border-0 bg-white shadow-lg outline-none focus:outline-none dark:bg-gray-800 dark:text-gray-100">
          <div className="rounded-t border-b border-solid border-gray-200 p-4 dark:border-gray-700">
            <h2 id="model-consent-title" className="m-0 text-xl font-semibold">
              Download {set.displayName}?
            </h2>
          </div>
          <div className="relative flex-auto space-y-3 p-6 text-sm text-gray-700 dark:text-gray-300">
            <p id="model-consent-purpose" data-testid="model-consent-purpose" className="m-0">
              {set.purpose}
            </p>
            <ul className="m-0 list-none p-0" data-testid="model-consent-assets">
              {plan.missing.map((asset) => (
                <li key={asset.id} className="flex justify-between" data-testid={`model-consent-asset-${asset.id}`}>
                  <span>{ROLE_LABEL[asset.role]}</span>
                  <span>
                    {asset.bytes === null ? (
                      'Unknown size'
                    ) : (
                      <>
                        {formatDownloadSize(asset.bytes)}{' '}
                        <span className="text-xs text-gray-500 dark:text-gray-400">
                          ({formatExactBytes(asset.bytes)} bytes)
                        </span>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
            <p className="m-0 font-semibold" data-testid="model-consent-total">
              {total === null ? (
                'Total download: unknown size'
              ) : (
                <>
                  Total download: {formatDownloadSize(total)}{' '}
                  <span className="font-normal" data-testid="model-consent-exact">
                    ({formatExactBytes(total)} bytes)
                  </span>
                </>
              )}
            </p>
            <p className="m-0" data-testid="model-consent-provider">
              Provided by {set.provider}, downloaded from {hosts.join(', ')}
            </p>
            <p className="m-0" data-testid="model-consent-privacy">
              Photo stays on this device.
            </p>
            {!canDownload && (
              <ul
                id="model-consent-disabled"
                className="m-0 list-none p-0 text-red-700 dark:text-red-400"
                data-testid="model-consent-disabled"
              >
                {(reasons.length > 0 ? reasons : ['This download is not available.']).map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex items-center justify-end rounded-b border-t border-solid border-gray-200 p-4 dark:border-gray-700">
            <button
              className={DIALOG_SECONDARY_BUTTON}
              type="button"
              onClick={onCancel}
              data-testid="model-consent-cancel-button"
            >
              Cancel
            </button>
            <button
              className={`${PRIMARY_BUTTON} ml-3 px-10`}
              type="button"
              onClick={canDownload ? onDownload : undefined}
              disabled={!canDownload}
              aria-describedby={canDownload ? undefined : 'model-consent-disabled'}
              data-testid="model-consent-download-button"
            >
              Download
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ModelConsentDialog;
