/**
 * The largest layer, in pixels, that Invert, Curves and the Filter Gallery take whole, inclusive:
 * a 6016 x 4016 camera photo (24.2 million) fits, a 25,000,001 pixel layer is refused before any
 * buffer is allocated.
 *
 * This is the staging budget `toolProcessors.ts` registers for those three commands. It is a
 * separate number from `MAX_RASTER_SELECTION_PIXELS` (16,777,216, `selection-mask.ts`) on purpose:
 * that one bounds the selection mask, a byte per pixel built next to the raster and persisted in
 * history, and it still applies to a command that runs inside a selection. Raising this one does not
 * raise that one. Above this value the work needs tiling, which is a separate piece of work: the
 * WebGL2 runner's texture side limit (16,384 on the measured GPU) is per side, not per pixel, and a
 * layer with a side over it is refused with `needs-gpu` (`texture-limit`; ADR 0011 D3), not filtered on
 * the CPU: the runner has no CPU fallback and no tiling.
 * `docs/adr/0005-filter-execution-model.md` ("Pixel cap") has the measurements.
 */
export const MAX_RASTER_FILTER_PIXELS = 25_000_000;
