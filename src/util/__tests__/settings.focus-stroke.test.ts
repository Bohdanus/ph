// PEWORK-944 / PEWORK-1839: in their stroke form Blur and Sharpen carry the committed path and the document's selection.
// Persisting those would seed the next gesture with them, and a non-empty `points` plus a finite `strength` selects the
// stroke form.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cloneDeep } from 'lodash-es';

import { saveLastSettings } from '../settings.ts';
import { defaultSettings, lastSavedSettings } from '../../tools/settings.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

const reset = () => {
  for (const key of Object.keys(lastSavedSettings)) {
    if (!Object.hasOwn(defaultSettings, key)) delete (lastSavedSettings as Record<string, unknown>)[key];
  }
  Object.assign(lastSavedSettings, cloneDeep(defaultSettings));
};

beforeEach(reset);
afterEach(reset);

const selection = {
  points: [
    [
      { x: 0, y: 0 },
      { x: 9, y: 0 },
      { x: 9, y: 9 },
    ],
  ],
  featherRadius: 0,
  antiAlias: true,
};

describe('saveLastSettings does not keep one brush stroke for the next gesture', () => {
  for (const toolName of ['blur', 'sharpen'] as const) {
    it(`${toolName}: the committed path and the selection snapshot are not persisted`, () => {
      saveLastSettings({
        toolName,
        radius: 3,
        amount: 100,
        points: [
          { x: 4, y: 4 },
          { x: 20, y: 9 },
        ],
        size: 18,
        hardness: 40,
        strength: 70,
        selection,
      } as unknown as ToolArgs);

      const saved = (lastSavedSettings as Record<string, Record<string, unknown>>)[toolName]!;
      const points = saved.points as unknown[] | undefined;
      expect(points === undefined || points.length === 0, 'points must not survive').toBe(true);
      expect(saved.selection, 'selection must not survive').toBeUndefined();
      // The choices the user made are settings and stay.
      expect(saved).toMatchObject({ toolName, radius: 3, amount: 100, size: 18, hardness: 40, strength: 70 });
    });

    it(`${toolName}: leaves the caller's own args untouched`, () => {
      const args = { toolName, radius: 3, amount: 100, points: [{ x: 4, y: 4 }], selection };

      saveLastSettings(args as unknown as ToolArgs);

      expect(args.points).toEqual([{ x: 4, y: 4 }]);
      expect(args.selection).toBe(selection);
    });
  }
});
