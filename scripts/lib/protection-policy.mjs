/**
 * What a failed process-group registration (or an unavailable lock) means for the guarded command.
 * A main publication (`requireProtection`) must never run without the queue: DEFER, never start it.
 * @param {{ requireProtection: boolean }} options
 * @returns {'defer' | 'unprotected'}
 */
export function protectionFailureAction({ requireProtection }) {
  return requireProtection ? 'defer' : 'unprotected';
}
