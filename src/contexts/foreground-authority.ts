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
 * Owner-bound delegation. The command that holds the custody publishes through `runAsForegroundOwner(permission, ...)`, which only
 * its own claim or custody can reach (the lane hands out `runAsOwner`, closed over its private token and its own liveness). The
 * delegation is a synchronous scope: it lasts while `fn` runs and never across an `await`, so a publication has to make its writes
 * in one section, as an import already does after its approval. It admits an action only while the token it names is still a
 * decoding custody of the page AND the command still holds the logical permission to publish: a token that never was (forged) or
 * that has ended (stale) admits nothing, a custody that ends in the middle of the section stops admitting at that moment, and so
 * does a command whose provider was torn down in the middle (its decode keeps the page held until it has really ended, but it may
 * no longer write). Nested scopes, of the same or of another command, are fine.
 *
 * This is the synchronous delivery of the permission, not its end state: the permission is asked at dispatch and is typed, but a
 * publication still reaches the Store through an enclosing scope rather than by passing the permission to each write. Replacing
 * that delivery is the migration of the commands (PEDEC-50 phase 4); until then the Store refuses whatever is not inside it.
 */
import type { OpenPhysicalScope } from './open-physical-scope.ts';
import { openPhysicalScope } from './open-physical-scope.ts';

/**
 * What a command that holds a custody may do with it: the custody's token, and whether the command is still allowed to publish
 * under it. The second is the command's LOGICAL permission and the first its PHYSICAL custody, and they end apart: a provider torn
 * down in the middle of a publication revokes the permission at once, while the custody stays until the decode has really ended
 * (PEWORK-1752). Both are asked when an action arrives, never when the scope is entered.
 */
export interface OwnerPermission {
  readonly token: symbol;
  readonly permitted: () => boolean;
}

/** The permissions whose publication is running right now, innermost last. Only ever non-empty inside `runAsForegroundOwner`. */
const running: OwnerPermission[] = [];

/**
 * Runs `fn` as the publication of the custody `permission` names. Nothing is checked here: whether the token is a live decoding
 * custody, and whether the permission still holds, is asked when an action arrives (see `foregroundAdmits`), so a forged or ended
 * token, or a revoked permission, is not an error: it just admits nothing. `fn` must be synchronous: the delegation ends when it
 * returns, before any promise it made settles.
 */
export function runAsForegroundOwner<T>(permission: OwnerPermission, fn: () => T): T {
  running.push(permission);
  try {
    return fn();
  } finally {
    running.pop();
  }
}

/** A permission whose question fails is a permission that does not hold. */
function permissionHolds(permission: OwnerPermission): boolean {
  try {
    return permission.permitted();
  } catch {
    return false;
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
  return running.some((permission) => scope.decoding.has(permission.token) && permissionHolds(permission));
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
