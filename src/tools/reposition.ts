import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';
import type { Point, Pos } from '../contexts/general-types.ts';
import { moveSelectionPixels, readSelectionMove, type SelectionMove } from './moveSelection.ts';

type RepositionPatch =
  | { move: Point; resize?: never; selectionMove?: never }
  | { resize: Pos; move?: never; selectionMove?: never }
  // Selected pixels move instead of the layer; see `moveSelection.ts`.
  | { selectionMove: SelectionMove; move?: never; resize?: never }
  | { move?: undefined; resize?: undefined; selectionMove?: undefined };

export type RepositionToolArgs = RepositionPatch & { toolName: 'reposition' };

export const reposition =
  (params: ProcessorToolParams) =>
  (args: RepositionToolArgs): ToolResult => {
    const { bitmap } = params;
    const selectionMove = readSelectionMove(args);
    if (selectionMove) return moveSelectionPixels(params, selectionMove);

    const { move, resize } = args;
    // Reposition commits geometry structurally; this processor only passes the source
    // through with the same position patch that live preview and history replay apply.
    const positionPatch = resize ?? move;
    return positionPatch ? [bitmap, positionPatch] : [bitmap];
  };
