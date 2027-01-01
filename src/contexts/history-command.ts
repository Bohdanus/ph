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
  /** H4: the plan, made from the accepted state as it is now, for the intent this command was asked; null when there is none. */
  plan: (intent: Readonly<Intent>) => HistoryPlan | null;
  /** Whether the accepted state is still the one the plan was made against: asked before every native start of the paint, beside the page. */
  stillPlanned: (plan: HistoryPlan) => boolean;
  /** H5: the Store's publication. */
  publish: (plan: HistoryPlan, operation: EditorOperation, paint: HistoryPaint['paint']) => Promise<HistoryPlanOutcome>;
  /** The canvas half: which canvas, at what ratio, and what the page admits of the paint's own native backing. */
  paint: Omit<HistoryPaintPorts, 'holdsTarget'>;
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
  /** Whether the last command could not put the canvas back and still holds the page for it. */
  recovering: () => boolean;
  /** One explicit attempt to put the canvas back; releases the page once it has been. */
  recover: () => HistoryPaintEnd | null;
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
 * no queue. When the canvas cannot be put back the command keeps the page and the copy (`recovering()`), ends with
 * `recovery-required`, and `recover()` tries once more on explicit request.
 */
export function createHistoryCommands<Intent = undefined>(ports: HistoryCommandPorts<Intent>): HistoryCommands<Intent> {
  let running = false;
  let recovery: { host: HistoryPaint; operation: EditorOperation } | null = null;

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

  const say = (reason: HistoryCommandRefusal) => afterwards('say why it ended', () => ports.notify(reason));

  const finish = (reason: HistoryCommandRefusal, paint?: HistoryPaintEnd): HistoryCommandEnd => {
    say(reason);
    return ended(reason, paint);
  };

  const run = (label: string, intent: Readonly<Intent>): HistoryCommandRun => {
    if (recovery) return { done: Promise.resolve(finish('recovery-required')), cancel: () => undefined };
    if (running) return { done: Promise.resolve(finish('busy')), cancel: () => undefined };
    // Nothing is awaited before this line: the page is asked in the tick of the click or the shortcut.
    const result = ports.hold(label);
    if (!('held' in result)) return { done: Promise.resolve(finish(result.refused)), cancel: () => undefined };
    running = true;
    const operation = result.held;
    let wait: OperationWait | null = null;
    const cancel = () => wait?.cancel();

    const done = (async (): Promise<HistoryCommandEnd> => {
      // Set once the canvas could not be put back: the page, and the copy that is the way back, are then kept.
      let keptForRecovery = false;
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
        if (waited !== 'ready') return finish(waited);
        // Ready is a judgement of the page at that moment, not a grant, and it was made before this continuation: the owner is
        // asked again, then debt, before anything is written. A release or a Store that went away in between ends the intent here.
        if (!operation.admits()) return finish('operation');
        if (ports.owesMemory()) return finish('debt');
        // H3
        if (!(await ports.flushText(operation))) return finish('text');
        if (!operation.admits()) return finish('operation');
        if (ports.owesMemory()) return finish('debt');
        // H4
        const plan = ports.plan(intent);
        if (!plan) return finish('stale');
        // H5: one publication attempt, whatever it answers.
        const host = createHistoryPaint({
          ...ports.paint,
          holdsTarget: () => operation.admits() && ports.stillPlanned(plan),
        });
        const keepForRecovery = () => {
          keptForRecovery = true;
          recovery = { host, operation };
        };
        let answer: HistoryPlanOutcome;
        try {
          answer = await ports.publish(plan, operation, host.paint);
        } catch (error) {
          // The Store reports rather than throws, so this is a defect; the canvas is still put back before the page is released,
          // and what the accepted state is now is drawn once more, because nobody knows which state the throw left.
          if (host.settle(false).state === 'kept') keepForRecovery();
          afterwards('mark the accepted state to be drawn again', ports.requestRedraw);
          throw error;
        }
        const published = answer.status === 'published';
        // H6: the canvas first, as the same owner and while the page is still held.
        const paint = host.settle(published);
        if (paint.state === 'kept') {
          keepForRecovery();
          return finish('recovery-required', paint);
        }
        if (paint.state === 'left') afterwards('mark the accepted state to be drawn again', ports.requestRedraw);
        if (answer.status === 'published') {
          afterwards('finish what belongs to the published state', ports.afterPublished);
          return { status: 'published', presentation: answer.presentation, paint };
        }
        say(answer.reason);
        return answer.reason === 'replay'
          ? { status: 'refused', reason: answer.reason, paint, failure: answer.failure }
          : ended(answer.reason, paint);
      } finally {
        try {
          if (!keptForRecovery) {
            // The page lets go, and then the page does what it could not while it was held.
            operation.release();
            afterwards('retry the display backing', ports.retryDisplayBacking);
          }
        } finally {
          // Whatever the page's retry did, the next command is judged by the page, not by a flag that never came back.
          running = false;
        }
      }
    })();
    return { done, cancel };
  };

  return {
    run,
    recovering: () => recovery !== null,
    recover() {
      if (!recovery) return null;
      const { host, operation } = recovery;
      // A recovery exists only after a putting back that was kept, which is the one state `retry` acts in.
      const paint = host.retry() ?? ({ state: 'kept' } as const);
      if (paint.state === 'kept') return paint;
      recovery = null;
      if (paint.state === 'left') afterwards('mark the accepted state to be drawn again', ports.requestRedraw);
      operation.release();
      afterwards('retry the display backing', ports.retryDisplayBacking);
      return paint;
    },
  };
}
