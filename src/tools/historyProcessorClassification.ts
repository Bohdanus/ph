import type { ToolName } from '../contexts/tool-types.ts';
import {
  ProcessorVersionError,
  readProcessorVersion,
  resolveItemToolProcessor,
  UNVERSIONED_PROCESSOR_VERSION,
} from './processorVersions.ts';
import { PIXEL_FREE_TOOLS, type ToolProcessorDefinition } from './toolProcessors.ts';

export type HistoryProcessorClassification =
  | { kind: 'processor' | 'unimplemented'; version: number; processor: ToolProcessorDefinition }
  | { kind: 'pixel-free'; version: number };

/**
 * Classify a recorded tool without changing the history or selecting a newer implementation.
 * The resolver validates the recorded version and checks retired implementations first. Only a
 * known pixel-free tool at its original version can be treated as metadata without a processor.
 */
export function classifyHistoryProcessor(item: object, toolName: string): HistoryProcessorClassification {
  // The current resolver indexes ordinary objects. Prototype keys cannot be tool IDs and must
  // never be mistaken for registered or retired implementations.
  if (Object.hasOwn(Object.prototype, toolName)) {
    const descriptor = Object.getOwnPropertyDescriptor(item, 'processorVersion');
    if (descriptor && (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))) {
      throw new ProcessorVersionError('invalid-version', toolName, undefined, `${toolName} carries an invalid version`);
    }
    const version = readProcessorVersion(descriptor?.value, toolName);
    throw new ProcessorVersionError(
      'unknown-processor',
      toolName,
      version,
      `No processor is registered for ${toolName}`
    );
  }
  try {
    const { version, processor } = resolveItemToolProcessor(item, toolName);
    return {
      kind: processor.replay.kind === 'unimplemented' ? 'unimplemented' : 'processor',
      version,
      processor,
    };
  } catch (error) {
    if (
      !(error instanceof ProcessorVersionError) ||
      error.code !== 'unknown-processor' ||
      !(PIXEL_FREE_TOOLS as readonly ToolName[]).includes(toolName as ToolName)
    ) {
      throw error;
    }
    if (error.version !== UNVERSIONED_PROCESSOR_VERSION) {
      throw new ProcessorVersionError(
        'unsupported-version',
        toolName,
        error.version,
        `No implementation of ${toolName} exists for version ${String(error.version)}`
      );
    }
    return { kind: 'pixel-free', version: UNVERSIONED_PROCESSOR_VERSION };
  }
}
