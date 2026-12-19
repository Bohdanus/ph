// OPEN DEFECT (PEWORK-944, independent review, 19 Dec): saveLastSettings stores the WHOLE args object for blur and sharpen
// (settings.ts), so the first committed brush stroke would copy its `points` and `selection` into the next gesture's seed, and a
// non-empty `points` plus a finite `strength` selects the STROKE form of both tools. The sibling brush tools empty `points` and the
// fill arm drops `selection` for exactly this reason. Latent today (nothing sends the stroke form until S3/S5), and the test states the
// required behaviour, so it is `it.fails`: flip it to `it` when settings.ts is fixed.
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
    it.fails(`${toolName}: the committed path and the selection snapshot are not persisted`, () => {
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
      // The Strength, Size and Hardness are settings the user chose and may stay (S5 decides the field names).
    });
  }
});
