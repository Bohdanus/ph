import { vi } from 'vitest';

/**
 * Stands in for the browser's file chooser. Add Photo makes a new input element for every request, so a test cannot hold the
 * element before the command runs: it counts the clicks instead (the chooser being asked for), and finds the live element
 * afterwards with `screen.getByTestId('second-photo-file-input')`.
 */
export function stubChooser() {
  return vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
}
