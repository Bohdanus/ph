import type { EditorOperation, EditorOperationResult } from './editor-authority.ts';
import {
  createHistoryPaint,
  type HistoryPaint,
  type HistoryPaintEnd,
  type HistoryPaintPorts,
} from './history-paint-host.ts';
import {
  waitForOperation,
  type OperationWait,
  type OperationWaitEnd,
  type OperationWaitOptions,
} from './operation-wait.ts';
import type { HeavyResource } from './open-physical-scope.ts';
import type { HistoryPlan, HistoryPlanOutcome } from './StoreContext.tsx';

/** Why a History command ended without publishing: the page's own answers, the wait's, and the Store's, each said as it is. */
export type HistoryCommandRefusal =
  | 'busy'
  | 'recovery-required'
  | 'unmounted'
  | 'topology'
  | 'custody'
  | 'operation'
  | 'heavy'
  | 'debt'
  | 'ended'
  | 'cancelled'
  | 'deadline'
  | 'text'
  | 'stale'
  /** The intent's row is gone from the accepted timeline (pruned by the Text flush), or is a no-op or protected there. */
  | 'missing'
  | 'unchanged'
  | 'protected'
  | Extract<HistoryPlanOutcome, { status: 'refused' }>['reason'];

export type HistoryCommandEnd =
  | Readonly<{ status: 'published'; presentation: 'durable' | 'legacy'; paint: HistoryPaintEnd }>
  | Readonly<{ status: 'refused'; reason: HistoryCommandRefusal; paint: HistoryPaintEnd; failure?: unknown }>;

/**
 * What one command asks of the page and the editor, each asked where it is needed and never cached. `Intent` is what the caller
 * captured in the tick of the click: the row to go to and the lifetime it was asked in. It reaches `plan` as it was captured,
 * through the argument of `run`, and is never read from anything shared that a second click could rewrite.
 */
export type HistoryCommandPorts<Intent = undefined> = Readonly<{
  /** The page held for this command, or why it could not be: `authority.holdOperation`, taken synchronously in the user's tick. */
  hold: (label: string) => EditorOperationResult;
  /** Whether native memory is owed now, asked without retrying anything. */
  owesMemory: () => boolean;
  /**
   * H3: the one Text flush, through the two owned leaves, as the exact operation that is asked: the owner is handed over, never
   * taken from something ambient. False ends the command before anything is planned.
   */
  flushText: (operation: EditorOperation) => boolean | Promise<boolean>;
  /**
   * H3a, after the wait and BEFORE the Text flush: whether the intent still stands in the accepted state as it is now. A refusal ends
   * the command with that reason and no Text effect: a row that is gone, changed or already the cursor is never a reason to commit
   * a draft. Asked without writing anything; the same judgement is made again after the flush by `plan`.
   */
  preflight?: (intent: Readonly<Intent>) => HistoryCommandRefusal | null;
  /**
   * H4: the plan, made from the accepted state as it is now (after the flush), for the intent this command was asked; or the reason
   * there is none. Null is `stale`. A refusal after an accepted flush leaves the flush accepted: only the navigation is refused.
   */
  plan: (intent: Readonly<Intent>) => HistoryPlan | Readonly<{ refused: HistoryCommandRefusal }> | null;
  /**
   * Whether the Store lifetime, the document activation and the accepted state are still the ones the plan was made against: asked
   * before every native start of the paint, beside the page, AND before the old pixels are put back (the rollback authority is this
   * and the child's, never the operation's), so a Store that went away, a document that was replaced or a state that moved on is
   * never written over by a way back.
   */
  stillPlanned: (plan: HistoryPlan) => boolean;
  /**
   * A private child of the command's operation: what keeps the page draining after the command's own authority has ended, so that
   * a putting back that could not be confirmed can be tried again without a second owner. Null when the page admits none.
   */
  attach: (operation: EditorOperation) => HeavyResource | null;
  /** H5: the Store's publication. */
  publish: (plan: HistoryPlan, operation: EditorOperation, paint: HistoryPaint['paint']) => Promise<HistoryPlanOutcome>;
  /** The canvas half: which canvas, at what ratio, and what the page admits of the paint's own native backing. */
  paint: Omit<HistoryPaintPorts, 'holdsTarget' | 'holdsRollback'>;
  /**
   * Shows "finishing the earlier work" with a Cancel while the command waits for an earlier holder; returns what hides it. Neither
   * may change how the wait ended: a notice that cannot be shown or hidden is reported and nothing more.
   */
  showWaiting?: (cancel: () => void) => () => void;
  /**
   * What the page could not do while the command held it: the display backing grows only once nothing holds the page. It runs
   * after the command's result is settled and the page is released, so a failure of it is reported and never replaces the result.
   */
  retryDisplayBacking: () => void;
  /** The canvas no longer belonged to the command: one coalesced mark that the accepted state is to be drawn again. */
  requestRedraw: () => void;
  /** The one truthful message of a command that did not publish. Said once, by reason; a message that cannot be said changes nothing. */
  notify: (refusal: HistoryCommandRefusal) => void;
  /** After a published command: what belongs to the published state (preview layers, diagnostics). Reports its own failures. */
  afterPublished?: () => void;
  waitOptions?: OperationWaitOptions;
}>;

export type HistoryCommandRun = Readonly<{
  /** Settles once with how the command ended. */
  done: Promise<HistoryCommandEnd>;
  /** Cancels the wait for an earlier holder; after the command has begun it does nothing. */
  cancel: () => void;
}>;

export type HistoryCommands<Intent = undefined> = Readonly<{
  /**
   * One command: one hold, one publication attempt, one end, for the intent it was given. A refusal ends the intent; the next
   * command is a fresh one, with its own.
   */
  run: (label: string, intent: Readonly<Intent>) => HistoryCommandRun;
  /** Whether the last command could not put the canvas back and still keeps the page draining for it. */
  recovering: () => boolean;
  /** One explicit attempt to put the canvas back; lets the page go once it has been. One at a time: asked inside itself, it says kept. */
  recover: () => HistoryPaintEnd | null;
  /**
   * The end of this runner's lifetime (its Store unmounts), for good: the copy of a putting back that was kept is given up, never put
   * back and never drawn to a canvas that may be detached or a successor's (it stays owed to the page when it will not empty), and
   * the page is let go. Nothing is started, kept, said, redrawn or retried for this runner any more: `run` is refused without a
   * notice, a command that is still running ends by itself and gives up a putting back it could not make, and a runner is never
   * reused after it (a remount makes a fresh one). Idempotent. Asked inside an attempt, the attempt's end gives up what it left.
   */
  dispose: () => void;
}>;

const none = { state: 'nothing-painted' } as const;

function ended(reason: HistoryCommandRefusal, paint: HistoryPaintEnd = none): HistoryCommandEnd {
  return { status: 'refused', reason, paint };
}

/**
 * The History command of the host (dormant): admit synchronously, wait for an earlier holder, flush Text once, plan from the
 * accepted state, publish once through the Store with the host's paint, and settle. Whatever happened, in this order: the canvas
 * is put back while the page is still held (when the Store did not publish), the page is released, and what the page could not do
 * while it was held is retried.
 *
 * Its rules are the owner's and the architect's: the ready notice is not a grant, and a refusal, a debt seen at any point, or a
 * cancelled wait ends THIS intent with a truthful refusal: nothing is retried or resumed under the old owner, and the next user
 * command obtains a fresh owner that retries the debt once. Debt is looked at before the Text flush and before the plan and the
 * publication, so no owned write or native start follows one. A second command while one runs is dropped with one notice; there is
 * no queue.
 *
 * Between the plan and the publication the command attaches one private child to its operation (the page then drains until the
 * child finishes) and starts it. The forward authority of the paint is the operation, the child's `current()` and the plan; the
 * authority to put back is the child and the plan only, so it outlives the operation. When the canvas cannot be put back, the
 * command keeps the copy and the child (`recovering()`), ENDS its own operation (nothing it composed can write or publish again,
 * and the page stays held by the child alone), ends with `recovery-required`, and `recover()` tries once more on explicit request,
 * by the rollback authority alone and with nothing new allocated. A putting back that was made, or that found the canvas no longer
 * the command's, lets the page go.
 *
 * The runner has one lifetime, the Store's: `dispose()` ends it for good (a remount builds a fresh runner in the effect's setup, never
 * in render or a memo that its cleanup has disposed). It revokes the operation of the command that runs, and every stage asks again
 * whether the lifetime is there (after the wait, the flush, the plan, the attachment and the start), so nothing that was not started
 * is started whether or not the Store has revoked the operation by then; the host's forward authority closes with it, its way back
 * does not (a paint already made is put back while the canvas is the Store's). After it the runner says nothing (no notice, redraw
 * mark, display retry or published-state cleanup), refuses new commands as `unmounted`, and gives up, without writing, the copy of a
 * putting back it could not confirm: the ports below are qualified by it.
 */
export function createHistoryCommands<Intent = undefined>(ports: HistoryCommandPorts<Intent>): HistoryCommands<Intent> {
  let running = false;
  let retrying = false;
  // The owner of this runner is gone (its Store lifetime ended): for good. Nothing is started, kept, said or retried for it any more.
  let lifetimeOver = false;
  // The operation of the command that is running: the lifetime's end revokes it (the release is idempotent), so no stage of an old
  // command depends on somebody else having revoked it, and the Store refuses whatever it composed when it gets to it.
  let active: EditorOperation | null = null;
  let recovery: { host: HistoryPaint; child: HeavyResource } | null = null;

  // What follows a decision that was already made (a mark, the published state's own cleanup) reports its failure and changes nothing.
  const afterwards = (what: string, step: (() => void) | undefined) => {
    try {
      step?.();
    } catch (error) {
      try {
        console.error(`A History command could not ${what}`, error);
      } catch {
        // Nothing is left to say it to.
      }
    }
  };

  // What follows on an old lifetime is stale: the notice, the redraw mark, the display retry and the published state's cleanup belong to
  // the editor that is gone, and a successor has its own.
  const say = (reason: HistoryCommandRefusal) => {
    if (!lifetimeOver) afterwards('say why it ended', () => ports.notify(reason));
  };
  const redraw = () => {
    if (!lifetimeOver) afterwards('mark the accepted state to be drawn again', ports.requestRedraw);
  };
  const retryDisplay = () => {
    if (!lifetimeOver) afterwards('retry the display backing', ports.retryDisplayBacking);
  };
  // The one way a kept putting back leaves when nobody can ask for it again: the exact copy is given up (never put back, and never
  // drawn to a canvas that may be detached or a successor's), and the page is let go once that is done. Idempotent.
  const abandonRecovery = () => {
    if (!recovery) return;
    const { host, child } = recovery;
    recovery = null;
    afterwards('give up the copy of the canvas', () => void host.giveUp());
    afterwards('let the page go', () => child.finish());
  };

  const finish = (reason: HistoryCommandRefusal, paint?: HistoryPaintEnd): HistoryCommandEnd => {
    say(reason);
    return ended(reason, paint);
  };

  const run = (label: string, intent: Readonly<Intent>): HistoryCommandRun => {
    // A runner whose lifetime is over is never used again (a remount makes a fresh one), and says nothing.
    if (lifetimeOver) return { done: Promise.resolve(ended('unmounted')), cancel: () => undefined };
    if (recovery) return { done: Promise.resolve(finish('recovery-required')), cancel: () => undefined };
    if (running) return { done: Promise.resolve(finish('busy')), cancel: () => undefined };
    // Nothing is awaited before this line: the page is asked in the tick of the click or the shortcut.
    const result = ports.hold(label);
    if (!('held' in result)) return { done: Promise.resolve(finish(result.refused)), cancel: () => undefined };
    const operation = result.held;
    // The lifetime ended inside the hold (a port asked for it): the handle that was returned is let go of without beginning anything.
    if (lifetimeOver) {
      afterwards('let go of the page held for a lifetime that is over', () => operation.release());
      return { done: Promise.resolve(ended('unmounted')), cancel: () => undefined };
    }
    running = true;
    active = operation;
    let wait: OperationWait | null = null;
    const cancel = () => wait?.cancel();

    const done = (async (): Promise<HistoryCommandEnd> => {
      // Set once the canvas could not be put back: the copy that is the way back and the child that keeps the page are then kept.
      let keptForRecovery = false;
      // The child that keeps the page draining: let go of once the command has released, unless it is kept for a recovery.
      let draining: HeavyResource | null = null;
      try {
        // H2: wait for the earlier holder, only for as long as the operation is pending.
        wait = waitForOperation(operation, ports.waitOptions);
        const waiting: { hide?: () => void } = {};
        if (operation.pending()) {
          afterwards('show the waiting notice', () => {
            waiting.hide = ports.showWaiting?.(cancel);
          });
        }
        let waited: OperationWaitEnd;
        try {
          waited = await wait.end;
        } finally {
          afterwards('hide the waiting notice', waiting.hide);
        }
        // Every stage asks again whether the lifetime is still there: a dispose is terminal whether or not the Store has revoked the
        // operation yet, and nothing that is not started is started for it.
        if (lifetimeOver) return finish('unmounted');
        if (waited !== 'ready') return finish(waited);
        // Ready is a judgement of the page at that moment, not a grant, and it was made before this continuation: the owner is
        // asked again, then debt, before anything is written. A release or a Store that went away in between ends the intent here.
        if (!operation.admits()) return finish('operation');
        if (ports.owesMemory()) return finish('debt');
        // H3a: the intent is judged again before a draft is touched.
        const standing = ports.preflight?.(intent);
        if (lifetimeOver) return finish('unmounted');
        if (standing) return finish(standing);
        // H3
        const flushed = await ports.flushText(operation);
        // A flush that was started is accepted or refused by the Store as it was; what comes after it is not started for a lifetime
        // that is over.
        if (lifetimeOver) return finish('unmounted');
        if (!flushed) return finish('text');
        if (!operation.admits()) return finish('operation');
        if (ports.owesMemory()) return finish('debt');
        // H4
        const planned = ports.plan(intent);
        if (lifetimeOver) return finish('unmounted');
        if (!planned) return finish('stale');
        if ('refused' in planned) return finish(planned.refused);
        const plan: HistoryPlan = planned;
        // H4b: the child that keeps the page while a putting back is owed. Started here, under the checks of a ready operation; a page
        // that admits none (owed memory, a topology command, a reservation) ends the command before anything is written.
        const child = ports.attach(operation);
        if (!child) return finish(ports.owesMemory() ? 'debt' : 'heavy');
        draining = child;
        if (lifetimeOver) return finish('unmounted');
        try {
          child.start();
        } catch {
          return finish(ports.owesMemory() ? 'debt' : 'heavy');
        }
        // The last look before anything is painted or offered: a lifetime that ended since ends the command here.
        if (lifetimeOver) return finish('unmounted');
        // H5: one publication attempt, whatever it answers.
        const host = createHistoryPaint({
          ...ports.paint,
          // The forward authority closes with the lifetime. The way back is not the forward: a paint that was made is still put back
          // while the canvas is the Store's (`stillPlanned`), so the lifetime's end never leaves pixels that were not accepted.
          holdsTarget: () => !lifetimeOver && operation.admits() && child.current() && ports.stillPlanned(plan),
          holdsRollback: () => child.settlementCurrent() && ports.stillPlanned(plan),
        });
        // A putting back that could not be confirmed is kept for a retry, unless nobody can ask for one any more: a command that
        // outlived its lifetime gives the copy up at once (the normal ending then releases the page) and ends `unmounted`. The
        // answer of the giving up is the one that is returned then; kept for a retry, nothing is returned.
        const keepForRecovery = (): HistoryPaintEnd | null => {
          if (lifetimeOver) {
            let gone: HistoryPaintEnd | null = null;
            afterwards('give up the copy of the canvas', () => {
              gone = host.giveUp();
            });
            return gone;
          }
          keptForRecovery = true;
          recovery = { host, child };
          // The logical owner ends here: nothing it composed can write or publish again. The page stays held by the child alone.
          afterwards('end the command that could not put the canvas back', () => operation.release());
          return null;
        };
        let answer: HistoryPlanOutcome;
        try {
          answer = await ports.publish(plan, operation, host.paint);
        } catch (error) {
          // The Store reports rather than throws, so this is a defect; the canvas is still put back before the page is released,
          // and what the accepted state is now is drawn once more, because nobody knows which state the throw left.
          if (host.settle(false).state === 'kept') keepForRecovery();
          redraw();
          throw error;
        }
        const published = answer.status === 'published';
        // H6: the canvas first, as the same owner and while the page is still held.
        const paint = host.settle(published);
        if (paint.state === 'kept') {
          const gone = keepForRecovery();
          // A lifetime that ended inside the ending of the command (its release asked for it) has already given the copy up.
          return finish(lifetimeOver ? 'unmounted' : 'recovery-required', gone ?? paint);
        }
        if (paint.state === 'left') redraw();
        if (answer.status === 'published') {
          if (!lifetimeOver) afterwards('finish what belongs to the published state', ports.afterPublished);
          return { status: 'published', presentation: answer.presentation, paint };
        }
        say(answer.reason);
        return answer.reason === 'replay'
          ? { status: 'refused', reason: answer.reason, paint, failure: answer.failure }
          : ended(answer.reason, paint);
      } finally {
        try {
          if (!keptForRecovery) {
            // The page lets go, and then the page does what it could not while it was held. A release that fails is reported and
            // does not keep the child, which is what would keep the page.
            afterwards('release the page', () => operation.release());
            const child = draining;
            if (child) afterwards('let the page go', () => child.finish());
            retryDisplay();
          }
        } finally {
          // Whatever the page's retry did, the next command is judged by the page, not by a flag that never came back.
          running = false;
          if (active === operation) active = null;
        }
      }
    })();
    return { done, cancel };
  };

  function dispose(): void {
    // For good, and at once: nothing new starts, nothing is kept, said or retried for this owner any more. A command that is
    // running ends by itself (its owner is revoked with the Store) and gives up a putting back that it could not make.
    lifetimeOver = true;
    // The command that runs is ended as its owner: its operation is released (idempotent; the physical children keep the page
    // draining until what they started has settled), so nothing it composed can be accepted and a wait that is pending ends by its
    // own path, never by taking the earlier holder's place.
    const ending = active;
    if (ending) afterwards('end the command of the lifetime that is over', () => ending.release());
    // Inside an attempt to put the canvas back (a report or a port it calls asked): the attempt's end gives up what it left.
    if (!retrying) abandonRecovery();
  }

  return {
    run,
    recovering: () => recovery !== null,
    recover() {
      if (!recovery) return null;
      // A report or a notice made during the attempt may ask again: one attempt at a time.
      if (retrying) return { state: 'kept' };
      retrying = true;
      try {
        const { host, child } = recovery;
        // A recovery exists only after a putting back that was kept, which is the one state `retry` acts in.
        const paint = host.retry() ?? ({ state: 'kept' } as const);
        if (paint.state === 'kept') return paint;
        recovery = null;
        if (paint.state === 'left') redraw();
        afterwards('let the page go', () => child.finish());
        retryDisplay();
        return paint;
      } finally {
        retrying = false;
        // The lifetime ended inside the attempt: what it left (a copy that was kept again) is given up now. There is no request to
        // carry and none to forget: the lifetime is over for good, and an attempt that put the canvas back left nothing to give up.
        if (lifetimeOver) abandonRecovery();
      }
    },
    dispose,
  };
}
