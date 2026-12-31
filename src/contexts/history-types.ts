import type { ToolArgs } from './tool-types.ts';
import type { LayerId, LayerSource, LayersRecord } from './layer-types.ts';
import type { Size } from './general-types.ts';
import type { ActionType } from '../util/constants.ts';
import type { DocumentFrame } from './document-frame.ts';
import type { AffineTransform } from './affine-transform.ts';
import type { DocumentFrameCommand } from './history-model.ts';
import type { ResampleMethod } from './image-size.ts';
import type { ResolutionChange } from './document-resolution.ts';
import type { RasterFrame } from './raster-frame.ts';

export type DocumentFrameHistoryArgs = {
  previousFrame?: DocumentFrame;
  nextFrame: DocumentFrame;
  transform?: AffineTransform;
  /** The command that moved the frame, for the History panel's label. Absent means Crop. */
  command?: DocumentFrameCommand;
  /** Image Size: every layer is resampled this way, from `previousFrame` to `nextFrame`. */
  resample?: ResampleMethod;
  /** Crop only: raster layers lose the pixels outside `nextFrame`. Absent keeps them. */
  deleteCropped?: true;
  /** Image Size only: the document's resolution changed in the same step. */
  resolution?: ResolutionChange;
};

/** `SET_DOCUMENT_RESOLUTION_ACTION`: Image Size with Resample off. No frame, layer or selection changes. */
export type DocumentResolutionHistoryArgs = { resolution: ResolutionChange };

export type NewHistoryItem = {
  actionName: ActionType;

  layerId: LayerId;
  layerSource?: LayerSource;
  insertAfterLayerId?: LayerId;
  /**
   * The name the layer had when this item made it or replaced its source. Generated names count the
   * layers present, so replaying without an earlier creation would derive another one. Items without it
   * derive the name at replay.
   */
  layerName?: string;
  documentSource?: { layers: LayersRecord; size: Size; frame?: DocumentFrame };
  args?: ToolArgs | object;
  /**
   * The `replay.version` of the processor that produced a tool action, snapshotted when the item is
   * created. Absent means version 1: every item written before this field existed, and every item
   * whose processor is still at version 1, so a document saved today stays byte-identical. Replay
   * resolves the implementation from THIS, never from the current registry
   * (`src/tools/processorVersions.ts`).
   */
  processorVersion?: number;
  /**
   * The raster a tool action's coordinates were recorded in, so a replay over another raster can follow it
   * (`raster-frame.ts`). Recorded for every raster step, whether or not it names a coordinate.
   */
  rasterFrame?: RasterFrame;
};

export type HistoryItem = NewHistoryItem & {
  id: string; // uuid

  disabled?: boolean;
};
