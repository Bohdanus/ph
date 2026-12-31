/**
 * The commands of the History hook name a row of the accepted timeline and nothing else (PEWORK-1672, PEMSG-11116). A caller of
 * `resetHistoryTo` cannot hand the replay a timeline or a branch of its own: a forged journal and a forged branch revision are
 * ignored, and the replay is of the timeline the Store holds. `toggleDisabled`, which derives its timeline from the accepted one, is
 * the only command that replays a timeline other than the accepted one, and it takes only the id of a row.
 *
 * Real Store, History and processors over the harness's software canvas.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HistoryItem } from '../history-types.ts';
import {
  docSnap,
  installCanvasGlobals,
  mount,
  perform,
  releaseAll,
  run,
  sameDoc,
  toggle,
  type Hook,
} from './pixel-history.harness.ts';

// The harness's software canvas holds the pixels; the renderer's own draw is not what is under test.
const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

beforeEach(() => installCanvasGlobals());
afterEach(() => {
  releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function twoEdits(id: string): Promise<Hook> {
  const hook = mount(id, { x: 20, y: 10, w: 30, h: 20 });
  expect(await perform(hook, { k: 'flip' })).toBe(true);
  expect(await perform(hook, { k: 'move', x: 3, y: 2 })).toBe(true);
  return hook;
}

describe('the replay of a History row', () => {
  it('ignores a journal and a branch that the caller passes, and replays the accepted timeline', async () => {
    const hook = await twoEdits('surface-forged');
    const accepted = hook.result.current.store;
    const forged: HistoryItem[] = [accepted.history[0]!, { ...accepted.history[1]!, id: 'forged-row', disabled: true }];
    const replay = hook.result.current.history.resetHistoryTo as unknown as (...args: unknown[]) => Promise<void>;

    await run(() => replay(1, forged, -123));

    const after = hook.result.current.store;
    expect(after.history.map(({ id }) => id)).toEqual(accepted.history.map(({ id }) => id));
    expect(after.history.some(({ id }) => id === 'forged-row')).toBe(false);
    expect(after.branchRevision).toBe(accepted.branchRevision);
    expect(after.historyIndex, 'it went to the row of the accepted timeline that the position names').toBe(1);
  });

  it('refuses a row of another document or revision, and replays a row of this one by its identity', async () => {
    const hook = await twoEdits('surface-identity');
    const store = hook.result.current.store;
    const target = store.history[1]!;

    await run(() =>
      hook.result.current.history.resetHistoryTo({
        historyId: target.id,
        documentId: 'another-document',
        documentRevision: store.documentRevision,
      })
    );
    expect(hook.result.current.store.historyIndex, 'a row of another document is refused').toBe(store.historyIndex);

    await run(() =>
      hook.result.current.history.resetHistoryTo({
        historyId: target.id,
        documentId: store.documentId,
        documentRevision: store.documentRevision,
      })
    );
    expect(hook.result.current.store.historyIndex).toBe(1);
  });

  it('switches a row off and on again through its id alone, and the document comes back as it was', async () => {
    const hook = await twoEdits('surface-toggle');
    const before = docSnap(hook);
    const rowId = hook.result.current.store.history[1]!.id;

    await toggle(hook, rowId);
    expect(hook.result.current.store.history[1]?.disabled).toBe(true);
    await toggle(hook, rowId);

    expect(hook.result.current.store.history[1]?.disabled).toBeFalsy();
    expect(sameDoc(before, docSnap(hook))).toBeNull();
  });
});
