/**
 * The private History command shows what the hook's navigation shows (PEWORK-1672). The seeded sequences of
 * `useHistory.replay-differential` (3 to 15 edits, undo, redo, jumps and switched-off entries, layers, crops, Image Size, selections,
 * smudges) run in two sessions at once, edit for edit: in the first every navigation goes through the hook, as it does today; in the
 * second the same navigation is the command, issued under a held page, and the Store makes the replay itself from its accepted rows.
 * After each navigation the two documents are compared layer by layer (pixels, operations, placement, frame, selections) and with the
 * history (rows, cursor, switched-off flags). A refusal of the hook (a switch that would lose a later edit) is a refusal of the command.
 *
 * What it does not claim: the durable presentation (composition, selector, attempts) is the Store's own and is qualified in
 * `StoreContext.history-plan`; here the compositor is the real one and the drawing is accepted.
 *
 * It is cheap by default; set PIXEL_HISTORY_SEEDS (per mode) and PIXEL_HISTORY_FIRST for a longer run.
 */
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EditorAuthority } from '../editor-authority.ts';
import type { HistoryPlanOutcome, HistoryRequest } from '../StoreContext.tsx';
import * as P from './pixel-history.harness.ts';

const created = vi.hoisted(() => ({ authorities: [] as unknown[] }));
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  return {
    ...actual,
    createEditorAuthority: (...args: Parameters<typeof actual.createEditorAuthority>) => {
      const authority = actual.createEditorAuthority(...args);
      created.authorities.push(authority);
      return authority;
    },
  };
});

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const SEEDS = Number(process.env.PIXEL_HISTORY_SEEDS ?? 12);
const FIRST = Number(process.env.PIXEL_HISTORY_FIRST ?? 1);

beforeEach(() => {
  P.installCanvasGlobals();
  P.installPaintStubs();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  P.releaseAll();
  created.authorities.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Commanded = { session: P.Session; authority: EditorAuthority };

function openCommanded(documentId: string, params: P.Params): Commanded {
  const before = created.authorities.length;
  const session = P.open(documentId, params);
  return { session, authority: created.authorities[before] as EditorAuthority };
}

/** One navigation as the command: a held page, the plan made against the accepted state, the drawing accepted, the page given back. */
async function command(target: Commanded, request: HistoryRequest): Promise<HistoryPlanOutcome> {
  const { hook } = target.session;
  const held = target.authority.holdOperation('navigate');
  if (!('held' in held)) throw new Error(`the page was refused: ${held.refused}`);
  let outcome: HistoryPlanOutcome | undefined;
  await P.run(async () => {
    const store = hook.result.current.store;
    outcome = await store.publishHistoryPlan({ base: store.getCurrentState(), request }, held.held, () => true);
    held.held.release();
  });
  return outcome!;
}

/** The hook's `exec`, with the navigation made by the command; the model is kept in step exactly as there. */
async function execCommand(
  target: Commanded,
  action: P.Action
): Promise<{ done: boolean; refusal?: HistoryPlanOutcome }> {
  const { hook, model } = target.session;
  const state = () => hook.result.current.store.getCurrentState();
  const jumpTo = async (to: number) => {
    const row = state().history[to];
    if (!row) return { done: false };
    const outcome = await command(target, { kind: 'jump', historyId: row.id });
    return outcome.status === 'published' ? { done: true } : { done: false, refusal: outcome };
  };
  switch (action.a) {
    case 'do': {
      if (!(await P.perform(hook, action.spec))) return { done: false };
      model.perform(state().history.at(-1)!.id, action.spec);
      return { done: true };
    }
    case 'undo': {
      const at = state().historyIndex;
      // The hook's Undo at the opening row is nothing, and the model stays on it.
      const moved = at > 0 ? await jumpTo(at - 1) : { done: true };
      if (moved.done) model.cursor = Math.max(0, model.cursor - 1);
      return moved;
    }
    case 'redo': {
      const at = state().historyIndex;
      const moved = at < state().history.length - 1 ? await jumpTo(at + 1) : { done: true };
      if (moved.done) model.cursor = Math.min(model.entries.length, model.cursor + 1);
      return moved;
    }
    case 'jump': {
      const to = action.n % (model.entries.length + 1);
      if (to === model.cursor) return { done: false };
      const moved = await jumpTo(to);
      if (moved.done) model.cursor = to;
      return moved;
    }
    case 'toggle': {
      const choices = model.toggleable();
      if (choices.length === 0) return { done: false };
      const entry = model.entries[choices[action.n % choices.length]!]!;
      const outcome = await command(target, { kind: 'toggle', historyId: entry.id });
      if (outcome.status !== 'published') return { done: false, refusal: outcome };
      entry.disabled = !entry.disabled;
      return { done: true };
    }
  }
}

/** The sequence in both sessions; null when they agree after every action, else what differs. */
async function navigationsAgree(params: P.Params, actions: P.Action[]): Promise<string | null> {
  const old = P.open(`plan-differential-old-${params.density}-${actions.length}-${Math.random()}`, params);
  const fresh = openCommanded(`plan-differential-new-${params.density}-${actions.length}-${Math.random()}`, params);
  try {
    for (const [i, action] of actions.entries()) {
      const hookMoved = await P.exec(old, action);
      const commandMoved = await execCommand(fresh, action);
      const where = `after action ${i} ${JSON.stringify(action)}`;
      // What the hook did, the command did; what the hook left alone, the command refused or had nothing to do.
      if (hookMoved !== commandMoved.done) {
        return `${where}: the hook ${hookMoved ? 'did it' : 'did nothing'} and the command ${
          commandMoved.done ? 'did it' : `did nothing ${JSON.stringify(commandMoved.refusal)}`
        }`;
      }
      const stuck = old.model.disagreement(old.hook);
      if (stuck) return `${where}: the hook disagrees with the model: ${stuck}`;
      const bad = fresh.session.model.disagreement(fresh.session.hook);
      if (bad) return `${where}: the command disagrees with the model: ${bad}`;
      const why = P.sameDoc(P.docSnap(fresh.session.hook), P.docSnap(old.hook));
      if (why) return `${where}\n${why}`;
    }
    return null;
  } finally {
    P.release(fresh.session.hook);
    P.release(old.hook);
  }
}

describe('the command shows what the hook’s navigation shows', () => {
  it.each(['layers', 'frame'] as const)(
    'in mode %s',
    async (mode) => {
      const failures: string[] = [];
      for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
        const { params, actions } = P.generate(seed, mode);
        const why = await navigationsAgree(params, actions);
        if (why) failures.push(`seed ${seed} ${JSON.stringify(params)}\n  ${why.split('\n').join('\n  ')}`);
      }
      expect(failures).toEqual([]);
    },
    600_000
  );

  it('is not a comparison of nothing: the sequences move through history in the command session', async () => {
    let navigated = 0;
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const { params, actions } = P.generate(seed, 'layers');
      const fresh = openCommanded(`plan-differential-cover-${seed}`, params);
      try {
        for (const action of actions) {
          const result = await execCommand(fresh, action);
          if (action.a !== 'do' && result.done) navigated++;
        }
      } finally {
        P.release(fresh.session.hook);
      }
    }
    expect(navigated, 'navigations the command made').toBeGreaterThan(0);
    await act(async () => undefined);
  });
});
