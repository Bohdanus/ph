import { cloneDeep } from 'lodash-es';
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultSettings, lastSavedSettings } from '../../tools/settings.ts';
import { moveSamplingAnchors, pruneSamplingAnchors, type ParkedSamplingAnchors } from '../sampling-anchors.ts';

const TOOLS = ['clone-stamp', 'healing-brush'] as const;
const anchor = (tool: (typeof TOOLS)[number]) => {
  const { source, alignedOffset } = lastSavedSettings[tool] as { source: unknown; alignedOffset: unknown };
  return { source, alignedOffset };
};
const EMPTY = { source: null, alignedOffset: null };
const HELD = { source: { x: 3, y: 4 }, alignedOffset: { x: 5, y: 6 } };

describe('moveSamplingAnchors', () => {
  beforeEach(() => {
    for (const tool of TOOLS) {
      (lastSavedSettings as Record<string, unknown>)[tool] = { ...cloneDeep(defaultSettings[tool]), ...HELD };
    }
  });

  it('parks a document anchors, restores them on the way back, and keeps other settings', () => {
    const parked: ParkedSamplingAnchors = new Map();
    moveSamplingAnchors(parked, 'a', 'b');
    for (const tool of TOOLS) {
      expect(anchor(tool)).toEqual(EMPTY);
      expect(lastSavedSettings[tool]).toMatchObject({ toolName: tool, size: defaultSettings[tool].size });
    }
    moveSamplingAnchors(parked, 'b', 'a');
    for (const tool of TOOLS) expect(anchor(tool)).toEqual(HELD);
  });

  it('drops them when a replacement keeps the document id', () => {
    const parked: ParkedSamplingAnchors = new Map();
    moveSamplingAnchors(parked, 'a', 'a');
    for (const tool of TOOLS) expect(anchor(tool)).toEqual(EMPTY);
  });

  it('keeps one copy per parked document: none for the live one, none for a document without anchors', () => {
    const parked: ParkedSamplingAnchors = new Map();
    moveSamplingAnchors(parked, 'a', 'b');
    expect([...parked.keys()].sort()).toEqual(['a|clone-stamp', 'a|healing-brush']);
    // b never had a source, so leaving it parks nothing; a's is back in the settings and no longer parked.
    moveSamplingAnchors(parked, 'b', 'a');
    expect([...parked.keys()]).toEqual([]);
  });

  it('forgets what was parked for a document id that is replaced under the same id', () => {
    const parked: ParkedSamplingAnchors = new Map([['a|clone-stamp', HELD]]);
    moveSamplingAnchors(parked, 'a', 'a');
    expect(parked.size).toBe(0);
  });

  it('prunes documents that are no longer open and keeps the open ones, whatever their ids contain', () => {
    const parked: ParkedSamplingAnchors = new Map([
      ['a|clone-stamp', HELD],
      ['b|1|clone-stamp', HELD],
      ['b|1|healing-brush', HELD],
      ['c|healing-brush', HELD],
    ]);
    pruneSamplingAnchors(parked, new Set(['b|1']));
    expect([...parked.keys()]).toEqual(['b|1|clone-stamp', 'b|1|healing-brush']);
  });
});
