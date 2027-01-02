/**
 * PEWORK-1672 (P6.5 S4d, dormant): the one History command runner of a mounted Store, and the facade a caller presses.
 *
 * The runner (`history-command.ts`) is persistent: it keeps the command that runs, the recovery that is owed and the lifetime it ends
 * with, so there is ONE per mounted Store authority, never one per caller and never one per render. It is built in the SETUP of a
 * layout effect and disposed in that effect's cleanup, so a remount (StrictMode's second setup, a changed authority) builds a fresh
 * runner for a fresh lifetime, and the old one, disposed for good, can neither start nor write anything any more.
 *
 * The authority's hold is taken here and nowhere else: the consumer gets `press`, `recovering` and `recover`, never the operation,
 * the same rule as `WorkspaceProvider` (the wrapper that hands this provider the authority is `HistoryCommandsProvider` in
 * `StoreContext.tsx`). The caller's ports (the notices, the redraw mark) are the UI's and are read when they are asked, from the
 * latest commit, so the runner that persists never runs a closure of an old render.
 *
 * `press` seals the ask in the tick of the event (`history-intent.ts`): against the accepted state and the live session as the
 * caller saw them, so a handler of another photo, another revision or an earlier activation is refused here, with one notice,
 * before the page is taken and before a Text draft is looked at. What is sealed is what the runner is given.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { currentDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { isTextToolArgs } from '../util/typeGuards.ts';
import { retryDisplayBacking } from './display-backing.ts';
import type { EditorAuthority } from './editor-authority.ts';
import {
  createHistoryCommands,
  type HistoryCommandEnd,
  type HistoryCommandPorts,
  type HistoryCommandRun,
  type HistoryCommands,
} from './history-command.ts';
import { createHistoryCommandPorts, historyRefusalOf } from './history-command-ports.ts';
import type { HistoryPaintEnd } from './history-paint-host.ts';
import { liveSession, sealHistoryIntent, type HistoryAsk, type HistoryIntent } from './history-intent.ts';
import { beginHeavyResource, pageView } from './open-physical-scope.ts';
import { useStore } from './StoreContext.tsx';
import { useLayers } from './useLayer.ts';
import { useEditorWorkspace } from './WorkspaceContext.tsx';

/** What the runner says and asks of the UI: each is read when it is asked, so it is the latest commit's, never an old render's. */
export type HistoryCommandUi = Readonly<
  Pick<HistoryCommandPorts<HistoryIntent>, 'notify' | 'requestRedraw'> &
    Partial<Pick<HistoryCommandPorts<HistoryIntent>, 'showWaiting' | 'afterPublished'>>
>;

/** What a caller has of the runner. */
export type HistoryCommandsFacade = Readonly<{
  /**
   * One History command, asked in the tick of the event: the ask is sealed against the accepted state and the live session as they
   * are now (a refusal there is one notice and ends here), then the page is taken and the runner goes on.
   */
  press: (label: string, ask: HistoryAsk) => HistoryCommandRun;
  /** Whether the last command could not put the canvas back and still keeps the page draining for it. */
  recovering: () => boolean;
  /** One explicit attempt to put the canvas back; null when there is none to make (or the lifetime is over). */
  recover: () => HistoryPaintEnd | null;
}>;

const HistoryCommandsContext = createContext<HistoryCommandsFacade | null>(null);

const nothingPainted = { state: 'nothing-painted' } as const;
const refused = (reason: Extract<HistoryCommandEnd, { status: 'refused' }>['reason']): HistoryCommandRun => ({
  done: Promise.resolve({ status: 'refused', reason, paint: nothingPainted }),
  cancel: () => undefined,
});

/** The one runner of the Store of this `authority`; only `HistoryCommandsProvider` in `StoreContext.tsx` makes one. */
export function HistoryCommandsProviderWithAuthority({
  authority,
  ui,
  children,
}: {
  authority: EditorAuthority;
  ui: HistoryCommandUi;
  children: ReactNode;
}) {
  const [store] = useStore();
  const workspace = useEditorWorkspace();
  const { commitDirtyTool } = useLayers();

  // What the persistent runner reads when it is asked: the latest commit's, updated before the runner's own effect can be asked.
  const latest = useRef({ store, workspace, commitDirtyTool, ui });
  useLayoutEffect(() => {
    latest.current = { store, workspace, commitDirtyTool, ui };
  });
  // The runner of the current setup, or none before the first setup and after the cleanup.
  const current = useRef<HistoryCommands<HistoryIntent> | null>(null);

  useLayoutEffect(() => {
    // A flag of THIS setup: a later setup of the same Store makes another one, so a plan of this lifetime is never current again.
    let mounted = true;
    // The Store lifetime of the runner, for the stamp of what its paints were meant to show.
    const lifetime = Object.freeze({});
    const read = () => latest.current;
    const ports = createHistoryCommandPorts({
      isMounted: () => mounted,
      getCurrentState: () => read().store.getCurrentState(),
      observeLive: () => read().workspace.observeLive(),
      // Selected as the leaf selects (`commitDirtyTool`): while a transient tool preview is active the leaf commits the committed Text
      // arguments, so the draft that is judged before the flush is the draft that would be committed.
      currentArgs: () => {
        const { store: rendered } = read();
        const committed = rendered.currentArgsForCommit?.current;
        return rendered.transientToolPreview?.current && isTextToolArgs(committed)
          ? committed
          : rendered.currentArgs?.current;
      },
      commitText: (operation, baseLayers) => read().commitDirtyTool(false, undefined, { baseLayers, owned: operation }),
      hold: (label) => authority.holdOperation(label),
      owesMemory: () => pageView().hasUnsettledMemory(),
      attach: (operation) => beginHeavyResource(operation.owner),
      publish: (plan, operation, paint) => read().store.publishHistoryPlan(plan, operation, paint),
      paint: {
        canvas: () => read().store.canvasRef.current,
        // Read where the paint is made, never the value of a render.
        devicePixelRatio: () => currentDevicePixelRatio(),
        // The Store lifetime, the activation and the accepted state the paint was made against; it throws without a live session,
        // which refuses the paint before anything is written.
        stamp: () => {
          // The same "live" as the intent and the plan: an active session that is not closed, never a parked or a closed one.
          const observation = liveSession(read().workspace.observeLive());
          if (!observation) throw new Error('No live session to stamp a presentation for');
          const state = read().store.getCurrentState();
          return Object.freeze({
            lifetime,
            sessionId: observation.sessionId,
            activationEpoch: observation.activationEpoch,
            documentRevision: state.documentRevision,
            branchRevision: state.branchRevision,
          });
        },
      },
      showWaiting: (cancel) => read().ui.showWaiting?.(cancel) ?? (() => undefined),
      retryDisplayBacking: () => retryDisplayBacking(),
      requestRedraw: () => read().ui.requestRedraw(),
      notify: (refusal) => read().ui.notify(refusal),
      afterPublished: () => read().ui.afterPublished?.(),
    });
    const commands = createHistoryCommands(ports);
    current.current = commands;
    return () => {
      mounted = false;
      if (current.current === commands) current.current = null;
      commands.dispose();
    };
  }, [authority]);

  const [facade] = useState<HistoryCommandsFacade>(() => ({
    press(label, ask) {
      const runner = current.current;
      if (!runner) return refused('unmounted');
      const seen = latest.current;
      const sealed = sealHistoryIntent(ask, seen.store.getCurrentState(), seen.workspace.observeLive());
      if (!sealed.ok) {
        const reason = historyRefusalOf(sealed.reason);
        try {
          seen.ui.notify(reason);
        } catch (error) {
          // The notice follows a decision already made; its failure is reported and changes nothing.
          console.error('The notice of a refused History command failed', error);
        }
        return refused(reason);
      }
      return runner.run(label, sealed.intent);
    },
    recovering: () => current.current?.recovering() ?? false,
    recover: () => current.current?.recover() ?? null,
  }));

  return <HistoryCommandsContext.Provider value={facade}>{children}</HistoryCommandsContext.Provider>;
}

/** The History commands of the enclosing `HistoryCommandsProvider`; a caller outside one has none. */
export function useHistoryCommands(): HistoryCommandsFacade {
  const facade = useContext(HistoryCommandsContext);
  if (!facade) throw new Error('useHistoryCommands must be used within HistoryCommandsProvider');
  return facade;
}
