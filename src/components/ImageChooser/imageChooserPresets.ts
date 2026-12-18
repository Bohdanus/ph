/** The canvas sizes the empty editor offers as one-click starts. Shared by every surface that shows the chooser. */
export const START_IMAGE_PRESETS = [
  { id: 'landscape', label: 'Landscape', width: 1920, height: 1080 },
  { id: 'square', label: 'Square', width: 1080, height: 1080 },
  { id: 'portrait', label: 'Portrait', width: 1080, height: 1350 },
] as const;

export type StartImagePreset = (typeof START_IMAGE_PRESETS)[number];

/** The sentence under the chooser's heading, wherever the heading is. */
export const IMAGE_CHOOSER_DESCRIPTION =
  'Choose a canvas size to start with, set your own dimensions, or open an image from your device.';
