/**
 * A diagnostic that cannot be made changes nothing: a logger that throws is not a reason to refuse what the Store accepted, to
 * publish what it refused, to lose the only copy a canvas can be put back from, or to skip a cleanup that was going to run. Used
 * wherever a report sits between a decision and what has to follow it.
 */
export function reportQuietly(message: string, ...details: unknown[]): void {
  try {
    console.error(message, ...details);
  } catch {
    // Nothing is left to say it to.
  }
}
