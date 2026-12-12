/**
 * One place that answers "which implementation of this tool did this history record use?".
 *
 * WHY. A processor's `replay.version` used to be compared against the CURRENT registry wherever a
 * recorded edit was replayed. The day one tool's algorithm changes, every document saved before the
 * change would then either be relabelled with the new version (the adapter wrote the latest version
 * into old records) or refused. Neither is acceptable: a recorded stroke must keep rendering as it
 * did, and the registry must be free to move on.
 *
 * THE RULE.
 * - A record that carries no version is version 1, for ever. Every record written before this module
 *   existed is versionless, and every processor was at version 1 when it was written.
 * - A new record snapshots the version of the processor that produced it, at commit time, and
 *   nothing derives it from the registry afterwards.
 * - Replay resolves `(tool, version)` to the implementation that was current at that version: the
 *   registry's own entry when the version is the current one, otherwise a RETIRED implementation.
 * - A malformed version (0, negative, fractional, NaN, a string) or one nobody implements is an
 *   error, never a silent substitution of the newest algorithm.
 *
 * RETIRING A VERSION. To change a tool's algorithm: copy its current definition into
 * `RETIRED_TOOL_PROCESSORS` under its present version number, THEN raise `replay.version` on the
 * registry entry. Copy before changing: the old implementation must stay byte-for-byte what it was.
 * (`smudge` predates this and versions inside its own arguments, `args.algorithm`; both mechanisms
 * coexist, and neither relabels the other.)
 */

import type { ToolName } from '../contexts/tool-types.ts';
import { findToolProcessor, type ToolProcessorDefinition } from './toolProcessors.ts';

/** The version of every record that carries none. */
export const UNVERSIONED_PROCESSOR_VERSION = 1;

export type ProcessorVersionFailure = 'invalid-version' | 'unknown-processor' | 'unsupported-version';

/** A version that cannot be honoured. `code` is stable; `message` names the tool and version. */
export class ProcessorVersionError extends Error {
  readonly code: ProcessorVersionFailure;
  readonly toolName: string;
  readonly version: unknown;

  constructor(code: ProcessorVersionFailure, toolName: string, version: unknown, message: string) {
    super(message);
    this.name = 'ProcessorVersionError';
    this.code = code;
    this.toolName = toolName;
    this.version = version;
  }
}

type ProcessorTable = Readonly<Partial<Record<string, ToolProcessorDefinition>>>;
type RetiredTable = Readonly<Partial<Record<string, Readonly<Record<number, ToolProcessorDefinition>>>>>;

/**
 * Retired implementations by tool name, then version. Empty today: every processor is still at
 * version 1. Entries are added here, never edited, so an old record keeps its old pixels.
 */
export const RETIRED_TOOL_PROCESSORS: RetiredTable = Object.freeze({});

let testRegistry: { current?: ProcessorTable; retired?: RetiredTable } | null = null;

/**
 * Replace the current and/or retired tables for the duration of `run`. This is the only way a test
 * can stand up a tool at version 2 without shipping one, so that routing is proved with
 * deliberately different v1 and v2 outputs rather than with a production algorithm change.
 */
export const withProcessorRegistryForTesting = <T>(
  registry: { current?: ProcessorTable; retired?: RetiredTable },
  run: () => T
): T => {
  const previous = testRegistry;
  testRegistry = registry;
  let pending = false;
  try {
    const result = run();
    // An async body keeps the override until it settles, not until it returns its promise.
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      pending = true;
      return (result as unknown as Promise<unknown>).finally(() => {
        testRegistry = previous;
      }) as T;
    }
    return result;
  } finally {
    if (!pending) testRegistry = previous;
  }
};

/** The registry's own entry for `toolName`: what a NEW action would use. */
export const currentToolProcessor = (toolName: string): ToolProcessorDefinition | undefined =>
  testRegistry?.current?.[toolName] ?? findToolProcessor(toolName as ToolName);

/** The version a new action of `toolName` records, or `undefined` for a tool with no processor. */
export const currentProcessorVersion = (toolName: string): number | undefined =>
  currentToolProcessor(toolName)?.replay.version;

/**
 * A record's version: absent is {@link UNVERSIONED_PROCESSOR_VERSION}; anything else must be a
 * positive safe integer. `null` is not absent: it is a malformed record.
 */
export const readProcessorVersion = (value: unknown, toolName = 'a tool'): number => {
  if (value === undefined) return UNVERSIONED_PROCESSOR_VERSION;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  throw new ProcessorVersionError(
    'invalid-version',
    toolName,
    value,
    `${toolName} carries the processor version ${describeVersion(value)}, which is not a positive integer`
  );
};

function describeVersion(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  return Object.prototype.toString.call(value);
}

/**
 * The implementation that `toolName` had at `version`, or a {@link ProcessorVersionError}. The
 * registry entry wins when the version is the current one, so the common case is the same object
 * `findToolProcessor` returns.
 */
export const resolveToolProcessorVersion = (toolName: string, version: unknown): ToolProcessorDefinition => {
  const resolved = readProcessorVersion(version, toolName);
  const current = currentToolProcessor(toolName);
  const retiredTable = testRegistry?.retired ?? RETIRED_TOOL_PROCESSORS;
  const retired = retiredTable[toolName]?.[resolved];
  if (current && current.replay.version === resolved) return current;
  if (retired) return retired;
  if (!current && Object.keys(retiredTable[toolName] ?? {}).length === 0) {
    throw new ProcessorVersionError(
      'unknown-processor',
      toolName,
      resolved,
      `No processor is registered for ${toolName} (version ${resolved})`
    );
  }
  throw new ProcessorVersionError(
    'unsupported-version',
    toolName,
    resolved,
    `No implementation of ${toolName} exists for version ${resolved}` +
      (current ? ` (the registry is at version ${current.replay.version})` : '')
  );
};

/** Like {@link resolveToolProcessorVersion}, but returns the failure instead of throwing it. */
export const tryResolveToolProcessorVersion = (
  toolName: string,
  version: unknown
): { processor: ToolProcessorDefinition } | { error: ProcessorVersionError } => {
  try {
    return { processor: resolveToolProcessorVersion(toolName, version) };
  } catch (error) {
    if (error instanceof ProcessorVersionError) return { error };
    throw error;
  }
};

/**
 * The implementation a legacy history ITEM was recorded with. The version is read from the item's
 * own `processorVersion` data property (a getter or inherited value cannot answer differently on a
 * second read) and absent is version 1.
 */
export const resolveItemToolProcessor = (
  item: object,
  toolName: string
): { version: number; processor: ToolProcessorDefinition } => {
  const descriptor = Object.getOwnPropertyDescriptor(item, 'processorVersion');
  if (descriptor && (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))) {
    throw new ProcessorVersionError(
      'invalid-version',
      toolName,
      undefined,
      `${toolName} carries a processor version that is not a plain data property`
    );
  }
  const version = readProcessorVersion(descriptor?.value, toolName);
  return { version, processor: resolveToolProcessorVersion(toolName, version) };
};
