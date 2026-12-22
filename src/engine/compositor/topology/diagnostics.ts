/** Format thrown values without allowing a hostile conversion to escape a refusal boundary. */
export function describeTopologyError(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'unprintable thrown value';
  }
}
