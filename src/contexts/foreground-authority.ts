/**
 * The Store's lower mutation gate while a foreground decode holds the editor (PEWORK-1749, PEDEC-50).
 *
 * An Open, a drop, Add Photo or a Recover that is decoding owns the page's physical custody (`open-physical-scope.ts`) until it
 * ends. While one does, a Store action that edits the document must not be admitted from anywhere but that command's own
 * publication: not from a menu, a keyboard shortcut or a stale handle, and not from a caller that skipped the disabled UI. The
 * gate lives in `dispatchAction`, the one place every action passes, so no route has to remember to ask.
 *
 * It is not a second lock and keeps no state of its own about who holds: the question "does a foreground decode hold" is the
 * page scope's `decoding` map, read when the action arrives. It is inert whenever that map is empty, so an editor with nothing
 * decoding behaves exactly as before. A hold that has not begun to decode (a command asking a question or showing a chooser) is
 * not a decode and does not gate.
 *
 * Owner-bound delegation. The command that holds the custody publishes through `runAsForegroundOwner(token, ...)`, which only its
 * own claim or custody can reach (the lane hands out `runAsOwner`, closed over its private token). The delegation is a
 * synchronous scope: it lasts while `fn` runs and never across an `await`, so a publication has to make its writes in one
 * section, as an import already does after its approval. It admits an action only while the token it names is still a
 * decoding custody of the page: a token that never was (forged) or that has ended (stale) admits nothing, and a custody that
 * ends in the middle of the section stops admitting at that moment. Nested scopes, of the same or of another command, are fine.
 */
import type { OpenPhysicalScope } from './open-physical-scope.ts';
import { openPhysicalScope } from './open-physical-scope.ts';

/** The tokens whose publication is running right now, innermost last. Only ever non-empty inside `runAsForegroundOwner`. */
const running: symbol[] = [];

/**
 * Runs `fn` as the publication of the custody `token` names. Nothing is checked here: whether the token is a live decoding
 * custody is asked when an action arrives (see `foregroundAdmits`), so a forged or ended token is not an error, it just
 * admits nothing. `fn` must be synchronous: the delegation ends when it returns, before any promise it made settles.
 */
export function runAsForegroundOwner<T>(token: symbol, fn: () => T): T {
  running.push(token);
  try {
    return fn();
  } finally {
    running.pop();
  }
}

/** Whether a foreground decode holds the page: some custody is decoding, in any lane of the page. */
export function foregroundHolds(scope: OpenPhysicalScope = openPhysicalScope()): boolean {
  return scope.decoding.size > 0;
}

/**
 * Whether an action of the class `owner` may be dispatched now: nothing holds, or the publication that is running holds the
 * custody that does. Asked for every `owner` action, at dispatch, against the scope as it is then.
 */
export function foregroundAdmits(scope: OpenPhysicalScope = openPhysicalScope()): boolean {
  if (!foregroundHolds(scope)) return true;
  return running.some((token) => scope.decoding.has(token));
}

/**
 * Says, through the lanes that show it, that a write was refused because a file is being opened: the Store calls it when it refuses
 * an `owner` action and an input route calls it when it refuses a stroke, a shortcut or a tool switch before any work. A listener that
 * throws does not stop the others or change the refusal, which has already been made.
 */
export function announceForegroundRefusal(scope: OpenPhysicalScope = openPhysicalScope()): void {
  for (const tell of [...scope.refusals.values()]) {
    try {
      tell();
    } catch (error) {
      try {
        console.error('Open: the notice that a write was refused failed', error);
      } catch {
        // The sink failed; the refusal stands.
      }
    }
  }
}
