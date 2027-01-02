/**
 * PEWORK-1672 (P6.5 S4c, dormant): the ports of the History command runner that carry a decision, built from explicit dependencies.
 *
 * `createHistoryCommands` asks everything of its ports and never reaches into the editor. The ports that only pass something through
 * (the page's hold, the child, the Store's publication, the canvas, the notices) are the caller's; these are the ones whose rule is
 * the wiring's, so they are written once, here, with no React and no ambient state, and tested against fake dependencies before a hook
 * uses them:
 *
 *  - `flushText(operation)`: the ONE Text flush, as the exact operation the runner hands over, through the owned leaf
 *    (`commitDirtyTool(false, undefined, { baseLayers, owned })`). A draft that cannot be committed through the Text branch (another
 *    tool is active, the layer it edits is gone or is not a Text layer) is left as it is and ends the command: navigation never
 *    clears a draft it did not commit. No draft is `true`: there is nothing to flush.
 *  - `plan(intent)`: the sealed intent resolved once against the accepted state as it is now and the live session's observation
 *    (`history-intent.ts`); the activation epoch it was made in is remembered for the plan it returns.
 *  - `stillPlanned(plan)`: the Store lifetime, the activation, the Workspace's own revision and branch and the accepted state are
 *    still the ones the plan was made against. It is the only thing besides the child that lets the old pixels be put back, so a
 *    Store that went away, a document that was replaced, another activation of the same ids (A to B to A), a Workspace that moved
 *    on (its revision or its branch) beside a Store that did not, or a state that moved on is never written over by a way back.
 *
 * Every other port is taken from the dependencies as it is.
 */
import type { SessionObservation } from '../engine/workspace/session-identity.ts';
import { isTextToolArgs } from '../util/typeGuards.ts';
import type { EditorOperation } from './editor-authority.ts';
import {
  planHistoryIntent,
  resolveHistoryIntent,
  type HistoryIntent,
  type HistoryIntentRefusal,
  type HistoryIntentView,
} from './history-intent.ts';
import type { HistoryCommandPorts, HistoryCommandRefusal } from './history-command.ts';
import type { HistoryPlan, StoreData } from './StoreContext.tsx';
import type { ToolArgs } from './tool-types.ts';

type LayersOf = StoreData['layers'];

/** What an intent that does not stand is called to the user: each reason of the intent has the one truthful notice of the command. */
const REFUSAL: Readonly<Record<HistoryIntentRefusal, HistoryCommandRefusal>> = {
  malformed: 'incoherent',
  ambiguous: 'incoherent',
  'no-document': 'stale',
  stale: 'stale',
  missing: 'missing',
  unchanged: 'unchanged',
  protected: 'protected',
};

/** The one notice of the command for a reason an intent does not stand (sealing at the event says the same as resolving after the flush). */
export const historyRefusalOf = (reason: HistoryIntentRefusal): HistoryCommandRefusal => REFUSAL[reason];

/** What the wiring reads of the accepted state: the plan's five things, and what the Text flush needs. */
export type HistoryWiringState = HistoryIntentView & Readonly<{ toolName: StoreData['toolName']; layers: LayersOf }>;

export type HistoryCommandDeps = Readonly<
  Pick<
    HistoryCommandPorts<HistoryIntent>,
    | 'hold'
    | 'owesMemory'
    | 'attach'
    | 'publish'
    | 'paint'
    | 'showWaiting'
    | 'retryDisplayBacking'
    | 'requestRedraw'
    | 'notify'
    | 'afterPublished'
    | 'waitOptions'
  > & {
    /**
     * Whether the Store of THIS runner's lifetime is mounted: a flag of the setup that built the runner, set false in that setup's
     * cleanup. It is not a ref that a later setup of the same Store sets true again, which would make a plan of the old lifetime
     * read as current once more.
     */
    isMounted: () => boolean;
    /** The accepted state as it is now (`getCurrentState()`), asked each time. */
    getCurrentState: () => HistoryWiringState;
    /** The live session at the registry's activation epoch (`workspace.observeLive()`), asked each time. */
    observeLive: () => SessionObservation | null;
    /**
     * The Text tool's draft arguments as they are now (`currentArgs.current`), asked each time. The legacy navigation read the same
     * ref; the leaf reads the committed arguments instead while a transient tool preview is active, so the reader that is passed
     * has to select as the leaf does.
     */
    currentArgs: () => ToolArgs | null | undefined;
    /** The owned Text commit: `commitDirtyTool(false, undefined, { baseLayers, owned: operation })`. Null when it refused or was blocked. */
    commitText: (operation: EditorOperation, baseLayers: LayersOf) => LayersOf | null;
  }
>;

export function createHistoryCommandPorts(deps: HistoryCommandDeps): HistoryCommandPorts<HistoryIntent> {
  // The activation each plan was made in. The plan is the key, so a plan this object did not make is judged as none.
  const activations = new WeakMap<HistoryPlan, number>();

  const flushText = (operation: EditorOperation): boolean => {
    const before = deps.getCurrentState();
    const args = deps.currentArgs();
    if (!isTextToolArgs(args) || !args.rect) return true;
    // A Text-shaped draft under another active tool is not safe to commit through the Text branch: it is left intact.
    if (before.toolName !== 'text') return false;
    if (args.editingLayerId) {
      const edited = before.layers[args.editingLayerId];
      // The stale-target fallback of the commit clears the draft: preflight against the same state and keep it.
      if (!edited || edited.source?.kind !== 'tool' || !isTextToolArgs(edited.source.args)) return false;
    }
    if (deps.commitText(operation, before.layers) === null) return false;
    // A commit path that returned without consuming the draft leaves the Text session active: navigation must not clear it.
    const remaining = deps.currentArgs();
    return !(isTextToolArgs(remaining) && remaining.rect);
  };

  // Before the flush: the intent is judged against the state as it is, and nothing is written or remembered.
  const preflight = (intent: Readonly<HistoryIntent>): HistoryCommandRefusal | null => {
    const resolved = resolveHistoryIntent(intent, deps.getCurrentState(), deps.observeLive());
    return resolved.ok ? null : REFUSAL[resolved.reason];
  };

  const plan = (intent: Readonly<HistoryIntent>): HistoryPlan | Readonly<{ refused: HistoryCommandRefusal }> => {
    const observation = deps.observeLive();
    const state = deps.getCurrentState();
    const resolved = resolveHistoryIntent(intent, state, observation);
    if (!resolved.ok) return { refused: REFUSAL[resolved.reason] };
    const made = planHistoryIntent(intent, state, observation);
    if (!made || !observation) return { refused: 'stale' };
    // The activation of the plan is the intent's own: the resolution has just judged that the live one is it, and nothing later
    // (another activation, the ambient epoch at the time of a rollback) takes its place.
    activations.set(made, observation.activationEpoch);
    return made;
  };

  const stillPlanned = (made: HistoryPlan): boolean => {
    if (!deps.isMounted()) return false;
    // A plan these ports did not make has no activation: it matches none, whatever the observation says.
    const epoch = activations.get(made);
    if (epoch === undefined) return false;
    const observation = deps.observeLive();
    if (
      !observation ||
      !observation.active ||
      observation.closed ||
      observation.sessionId !== made.base.documentId ||
      observation.activationEpoch !== epoch ||
      // The plan was made where the Workspace's revision and branch were the Store's (`planHistoryIntent` judges that), so they are
      // the plan's own: a registry that has moved on beside a Store that has not is another timeline, whatever the Store still says.
      observation.revision !== made.base.documentRevision ||
      observation.branchRevision !== made.base.branchRevision
    )
      return false;
    const now = deps.getCurrentState();
    return (
      now.documentId === made.base.documentId &&
      now.documentRevision === made.base.documentRevision &&
      now.branchRevision === made.base.branchRevision &&
      now.historyIndex === made.base.historyIndex &&
      now.history === made.base.history
    );
  };

  return {
    hold: deps.hold,
    owesMemory: deps.owesMemory,
    flushText,
    preflight,
    plan,
    stillPlanned,
    attach: deps.attach,
    publish: deps.publish,
    paint: deps.paint,
    showWaiting: deps.showWaiting,
    retryDisplayBacking: deps.retryDisplayBacking,
    requestRedraw: deps.requestRedraw,
    notify: deps.notify,
    afterPublished: deps.afterPublished,
    waitOptions: deps.waitOptions,
  };
}
