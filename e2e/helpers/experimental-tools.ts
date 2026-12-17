import { test } from '../fixtures/extended-test';
import type { ToolbarTool } from '../../toolbar-mapping';

const hiddenTools = new Set([
  'pen',
  'freeform-pen',
  'curvature-pen',
  'add-anchor-point',
  'delete-anchor-point',
  'convert-point',
  'custom-shape',
  'blur',
  'sharpen',
]);

export const isVisibleTool = (tool: ToolbarTool) =>
  process.env.VITE_EXPERIMENTAL_TOOLS === 'true' || !hiddenTools.has(tool.name);

// Retain scenarios for the experimental build while skipping them in the default build.
export const experimentalToolTest = process.env.VITE_EXPERIMENTAL_TOOLS === 'true' ? test : test.skip;
