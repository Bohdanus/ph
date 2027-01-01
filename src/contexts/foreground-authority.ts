/**
 * The Store's lower mutation gate while a foreground decode holds the editor (PEWORK-1749, PEDEC-50).
 *
 * An Open, a drop, Add Photo or a Recover that is decoding owns the page's physical custody (`open-physical-scope.ts`) until it
 * ends. While one does, a Store action that edits the document must not be admitted from anywhere but that command's own
 * publication: not from a menu, a keyboard shortcut or a stale handle, and not from a caller that skipped the disabled UI. The
 * gate lives in `dispatchAction`, the one place every action passes, so no route has to remember to ask.
 *
 * It is not a second lock and keeps no state of its own about who holds: the question "does a foreground decode hold" is put to the
 * page scope when the action arrives. It is inert whenever nothing decodes, so an editor with nothing decoding behaves exactly as
 * before. A hold that has not begun to decode (a command asking a question or showing a chooser) is
 * not a decode and does not gate.
 *
 * Owner-bound delegation. The command that holds the custody publishes through the scope's `delegate(token, permitted, ...)`, which
 * only its own claim or custody can reach (the lane hands out `runAsOwner`, closed over its private token and its own liveness; the
 * token never leaves the lane and the scope shows no key of its own). The delegation is a synchronous scope: it lasts while `fn` runs and never across an `await`, so a publication has to make its writes
 * in one section, as an import already does after its approval. It admits an action only while the token it names is still a
 * decoding custody of the page AND the command still holds the logical permission to publish: a token that never was (forged) or
 * that has ended (stale) admits nothing, a custody that ends in the middle of the section stops admitting at that moment, and so
 * does a command whose provider was torn down in the middle (its decode keeps the page held until it has really ended, but it may
 * no longer write). Nested scopes, of the same or of another command, are fine.
 *
 * A command that is no longer the holder does not publish at all: its `runAsOwner` refuses with a `StaleOwnerError` and does not run
 * the function, so a claim that ended, was replaced or was torn down cannot make a write as anyone would when nothing decodes
 * (PEMSG-7819). Giving a custody back is cleanup, not publication, and is never refused.
 *
 * This is the synchronous delivery of the permission, not its end state: the permission is asked at dispatch and is typed, but a
 * publication still reaches the Store through an enclosing scope rather than by passing the permission to each write. Replacing
 * that delivery is the migration of the commands (PEDEC-50 phase 4); until then the Store refuses whatever is not inside it.
 */
import { pageView, type PageView, type HeavyRelease } from './open-physical-scope.ts';

/**
 * Thrown by a command's `runAsOwner` when the command no longer holds the custody it was given, before it runs the function. A
 * publication that gets it published nothing, and decides what that means for its own work: close what it made, say so, stop.
 */
export class StaleOwnerError extends Error {
  constructor() {
    super('This command no longer holds the page, so its publication was not made.');
    this.name = 'StaleOwnerError';
  }
}

/** Whether a foreground decode holds the page: some custody is decoding, in any lane of the page. */
export function foregroundHolds(scope: PageView = pageView()): boolean {
  return scope.holdsPage();
}

/**
 * Whether an action of the class `owner` may be dispatched now: nothing holds, or the publication that is running holds the
 * custody that does. Asked for every `owner` action, at dispatch, against the scope as it is then.
 */
export function foregroundAdmits(scope: PageView = pageView()): boolean {
  return scope.admitsWrites();
}

/** The result receipt of the Open publication that is running, or null: the Store accepts its replacement only with this one. */
export function foregroundRunningResult(scope: PageView = pageView()): object | null {
  return scope.runningResult();
}

/** Whether a topology command (Add, Switch, Close, Park) holds the page, in any Store of it. An input route asks before it starts. */
export function foregroundTopologyHeld(scope: PageView = pageView()): boolean {
  return scope.topologyHeld();
}

/**
 * Whether a semantic command (the page's operation: a History command) holds the page, waiting for an earlier holder or not, in any
 * Store of it. Not the gesture module's "held operation" (a pending asynchronous document edit, PH-03), which is another thing.
 */
export function foregroundPageOperationHeld(scope: PageView = pageView()): boolean {
  return scope.operationHeld();
}

/**
 * The question an input route asks before it commits or discards anything for a write: refused, and said, while a semantic command
 * holds the page. The Store would refuse the write anyway; asked here, the draft, the preview and the tool the route was about to
 * touch are left as they are, and the user is told.
 */
export function refuseWhilePageOperationHeld(scope: PageView = pageView()): boolean {
  if (!scope.operationHeld()) return false;
  scope.announceRefusal();
  return true;
}

/**
 * The same question of the foreground lanes, asked by a route that goes on to act on what it wrote: refused, and said, exactly
 * while the Store would refuse an `owner` action.
 */
export function refuseWhileForegroundHeld(scope: PageView = pageView()): boolean {
  if (scope.admitsWrites()) return false;
  scope.announceRefusal();
  return true;
}

/**
 * Keeps the page's producers out while heavy work of the Store owns memory the page cannot see yet (a durable composition's pending
 * bitmap): until the returned release is called, every producer the lanes admit asks and is refused, as for memory an earlier
 * command left unconfirmed. Releasing twice, or after the page was reset, is harmless.
 */
export function holdForegroundMemory(label: string, scope: PageView = pageView()): HeavyRelease | null {
  return scope.holdHeavy(label);
}

/**
 * Says, through the lanes that show it, that a write was refused because a file is being opened: the Store calls it when it refuses
 * an `owner` action and an input route calls it when it refuses a stroke, a shortcut or a tool switch before any work. A listener that
 * throws does not stop the others or change the refusal, which has already been made.
 */
export function announceForegroundRefusal(scope: PageView = pageView()): void {
  scope.announceRefusal();
}
