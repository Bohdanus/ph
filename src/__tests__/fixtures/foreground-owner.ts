import { runAsForegroundOwner } from '../../contexts/foreground-authority.ts';
import { openPhysicalScope } from '../../contexts/open-physical-scope.ts';

/**
 * Runs `fn` as an admitted write of the custody that is decoding on the page right now (PEWORK-1749).
 *
 * While a foreground decode holds the page the Store refuses every write that is not the decoding command's own publication, so a
 * test that needs a change to LAND during a decode (to check that the import still protects itself: it asks the discard question
 * again, refuses a parked photo, ...) makes it as that custody. This is a test's way of forcing a write the gate would otherwise
 * stop; production code reaches the delegation only through a claim's or a custody's `runAsOwner`. With nothing decoding there is
 * nothing to delegate to and `fn` simply runs.
 */
export function asDecodingOwner<T>(fn: () => T): T {
  const [token] = openPhysicalScope().decoding.keys();
  return token ? runAsForegroundOwner({ token, permitted: () => true }, fn) : fn();
}
