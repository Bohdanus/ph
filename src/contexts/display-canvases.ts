/**
 * The store refs of the canvases a live photo is shown on: the document canvas, the tool and rectangle overlays, and the
 * marching ants. Their backing stores belong to the workspace and take the size of whichever photo is on screen. The
 * memory census, the second-photo stage floor and the activation estimate all count them from this one list.
 */
export const DISPLAY_CANVAS_REFS = [
  'canvasRef',
  'toolOverlayRef',
  'rectOverlayRef',
  'selectionAntsOverlayRef',
] as const;

export const DISPLAY_CANVAS_COUNT = DISPLAY_CANVAS_REFS.length;
