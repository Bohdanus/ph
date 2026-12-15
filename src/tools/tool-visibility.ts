import type { ToolName } from '../contexts/tool-types.ts';
import { findToolProcessor } from './toolProcessors.ts';

export interface ToolVisibilityFlags {
  experimentalTools: boolean;
  toolsMenu: boolean;
}

// These options-bar filters currently stand in for Photoshop brush tools. Keep their
// processors and history support available while the gestures are hardened.
const experimentalTools: ReadonlySet<ToolName> = new Set(['blur', 'sharpen']);

// Build-time opt-ins. Unset values keep the ordinary editor free of unfinished tools.
export const toolVisibilityFlags: Readonly<ToolVisibilityFlags> = Object.freeze({
  experimentalTools: import.meta.env.VITE_EXPERIMENTAL_TOOLS === 'true',
  toolsMenu: import.meta.env.VITE_TOOLS_MENU === 'true',
});

export const isToolVisible = (
  toolName: ToolName,
  flags: Readonly<ToolVisibilityFlags> = toolVisibilityFlags
): boolean =>
  flags.experimentalTools ||
  (!experimentalTools.has(toolName) && findToolProcessor(toolName)?.commit !== 'unimplemented');
