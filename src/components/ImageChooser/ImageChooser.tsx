import type { Ref } from 'react';
import AspectPreview from '../NewImageDialog/AspectPreview';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';
import { START_IMAGE_PRESETS } from './imageChooserPresets.ts';
import type { ImageChooserController } from './useImageChooser.ts';

/**
 * The options of the new-image chooser: the canvas-size presets, "Custom size…", "Open image" and the failure
 * message. Presentational: the actions come from `useImageChooser`, so the empty editor and the first-run modal
 * show one set of options and cannot drift apart.
 */
export function ImageChooserOptions({
  chooser,
  customButtonRef,
}: {
  chooser: ImageChooserController;
  /** Lets a host move focus to the primary action. */
  customButtonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <>
      <div aria-label="Canvas size presets" className="grid grid-cols-1 gap-4 sm:grid-cols-3" role="group">
        {START_IMAGE_PRESETS.map(({ id, label, width, height }) => (
          <button
            className="flex min-h-44 min-w-0 flex-col items-start rounded-lg border border-gray-300 bg-white p-4 text-left shadow-sm transition hover:border-blue-500 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-700 dark:bg-gray-800 dark:hover:border-blue-400"
            data-testid={`main-preset-${id}-button`}
            key={id}
            onClick={() => chooser.createPreset({ width, height })}
            type="button"
          >
            <span className="mb-4 block">
              <AspectPreview height={height} width={width} />
            </span>
            <span className="font-medium text-gray-900 dark:text-gray-100">{label}</span>
            <span className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {width} × {height} px
            </span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          className={PRIMARY_BUTTON}
          data-testid="main-blank-image-button"
          onClick={() => void chooser.openCustom()}
          ref={customButtonRef}
          type="button"
        >
          Custom size…
        </button>
        <button
          className={SECONDARY_BUTTON}
          data-testid="main-open-file-button"
          onClick={() => void chooser.openFile()}
          type="button"
        >
          Open image
        </button>
      </div>

      {chooser.importing && (
        <p className="text-sm text-gray-600 dark:text-gray-300" role="status">
          Opening image…
        </p>
      )}
      {chooser.error && (
        <p className="text-sm text-red-600 dark:text-red-400" role="alert">
          {chooser.error}
        </p>
      )}
    </>
  );
}
