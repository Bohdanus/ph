import type { BitmapSource, Point, Pos, Size } from '../contexts/general-types.ts';
import type { ToolArgs, ToolArgsByName, ToolName } from '../contexts/tool-types.ts';
import type { DocumentSample, DocumentSampleReadback } from './documentSample.ts';
import { blur, isBlurStrokeArgs } from './blur.ts';
import { cloneStamp } from './cloneStamp.ts';
import { redEye } from './redEye.ts';
import { spotHealing } from './spotHealing.ts';
import { healingBrush } from './healingBrush.ts';
import { patch } from './patch.ts';
import { colors } from './colors.ts';
import {
  colorReplacement,
  COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
  validateColorReplacementArgs,
} from './colorReplacement.ts';
import { crop } from './crop.ts';
import { burn, dodge } from './dodgeBurn.ts';
import { draw, drawPaintWithSelection, type DrawToolArgs, type PaintToolArgs } from './draw.ts';
import { ellipticalSelection } from './ellipticalSelection.ts';
import { eraser } from './eraser.ts';
import { featherMagneticLasso } from './featherMagneticLasso.ts';
import { gradient } from './gradient.ts';
import { invert } from './invert.ts';
import { curves } from './curves.ts';
import { filter, validateFilterToolArgs } from './filter.ts';
import { levels } from './levels.ts';
import { magicEraser, paintBucket } from './fill.ts';
import { magicWand } from './magicWand.ts';
import { quickSelection } from './quickSelection.ts';
import { rectangularSelection } from './rectangularSelection.ts';
import {
  MAX_SELECTION_MOVE_PIXELS,
  readSelectionMove,
  validateSelectionMoveArgs,
  type LiftOnce,
} from './moveSelection.ts';
import { reposition } from './reposition.ts';
import { selection } from './selection.ts';
import { shape } from './shape.ts';
import { sharpen } from './sharpen.ts';
import { smudgeTool } from './smudgeV2.ts';
import type { SmudgePreviewSession } from './smudge-preview-session.ts';
import { sponge } from './sponge.ts';
import { text } from './text.ts';
import { transform } from './transform.ts';
import { MAX_RASTER_FILTER_PIXELS } from '../util/raster-filter-limit.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';

export type ProcessorToolParams = {
  size: Size;
  bitmap: BitmapSource;
  backingScale?: number;
  /**
   * The layer's own finer raster, when `bitmap` is a logical-size copy of it. Only a selection move reads it, and
   * returns a raster at the same scale; every other processor edits `bitmap` and `restoreToolRasterBacking` merges.
   */
  backing?: BitmapSource;
  /**
   * The visible document composite at stroke start, supplied only for a stroke that
   * `requiresDocumentSample` (Sample All Layers). See `src/tools/documentSample.ts`.
   */
  documentSample?: DocumentSample;
  /** A live stroke only: `documentSample`'s pixels, kept between its renders. Never supplied to a replay. */
  documentReadback?: DocumentSampleReadback;
  /** Live Smudge preview only: state kept between pointer moves. Never supplied to a commit or a replay. */
  smudgePreview?: SmudgePreviewSession;
  /** Live preview of a selection move only: one cut reused for the whole drag. Never supplied to a commit or a replay. */
  liftOnce?: LiftOnce;
  /**
   * Where the staged raster sits in the document right now: at a commit, the layer's presented position; in a replay,
   * where THAT replay has put the layer. Only a selection move reads it: it grows the layer from here, because the
   * position it recorded at press is stale once an earlier entry that moved the layer is switched off (PEWORK-1450).
   */
  layerOrigin?: Point;
  /**
   * The document-space size of that staged raster, supplied wherever `layerOrigin` is: what the raster occupies, not
   * its pixel grid. `size` is the grid, which can differ from it (fractional logical bounds round up to the grid, and
   * an oversampled source keeps its finer pixels in `backing`), so never derive one from the other. A Smudge stroke
   * recorded before an earlier entry that grew or cut the layer was switched off carries a stale size (PEWORK-1575).
   */
  layerExtent?: Size;
};

export type CreatorToolParams = {
  size: Size;
  backingScale?: number;
};

export type ToolResult = [BitmapSource, Partial<Pos>?];

export type ToolReplayKind =
  | 'source'
  | 'layer-operation'
  | 'affine-operation'
  | 'geometry'
  | 'raster-processor'
  | 'document-operation'
  | 'selection'
  | 'unimplemented';

export type ToolCommitKind =
  | 'source'
  | 'layer-operation'
  | 'affine-operation'
  | 'geometry'
  | 'raster'
  | 'document-operation'
  | 'selection'
  | 'unimplemented';

export type ToolProcessorDefinition = {
  creator?: boolean;
  /** Maximum staged raster size for processors whose pixel algorithms have an explicit cap. */
  maxStagingPixelCount?: number;
  /**
   * Whether the processor reads the existing layer bitmap before producing its
   * raster result. Omitted means true; draw-backed paint processors are the
   * explicit exceptions because they create a fresh canvas from their stroke.
   */
  compositesOntoInput?: boolean;
  /**
   * The tool's pixels or its retained presentation depend on `CanvasRenderingContext2D.filter`,
   * which is not Baseline: caniuse records Safari 3.1 - 17.6 as unsupported (WebKit bug 198416,
   * since resolved) and MDN states the feature is not Baseline. Set this on every such tool so the
   * refusal in `src/util/canvas-filter.ts` has one place to read the answer from.
   */
  requiresCanvasFilter?: boolean;
  commit: ToolCommitKind;
  /**
   * Strict check of stored args, without producing pixels. The durable history converter runs it,
   * so args the processor would refuse are reported against their own history entry when a
   * timeline is converted, rather than only when replay reaches them.
   */
  validateStoredArgs?: (args: ToolArgs) => void;
  replay: Readonly<{
    kind: ToolReplayKind;
    deterministic: boolean;
    version: number;
    requiresRaster: boolean;
  }>;
  imageProcessor: (param: ProcessorToolParams | CreatorToolParams) => (args: ToolArgs) => ToolResult;
};

/**
 * Tools that rasterize nothing, commit no pixels and record no history state.
 *
 * The eyedropper belongs here and not under `commit: 'unimplemented'`: it is a working tool, not a
 * dead button. Adobe's rule is that a history state comes from a change to pixels, and sampling
 * changes only the app's foreground colour, so it has no `commit` kind, no `replay()` descriptor,
 * no `HistoryItem` and no durable operation. `unimplemented` cannot express that — it means "this
 * tool does not work yet", and it is read as exactly that by `src/components/Main/Main.tsx`'s tool
 * dispatch. Naming the set is also what lets a consumer of `toolProcessors` distinguish "this tool
 * has no processor" from "this tool name does not exist".
 *
 * The Ruler is the second member, and it earns the set by the same rule rather than by affinity
 * with the Eyedropper. Adobe describes the measuring line as a **nonprinting** line and gives its
 * removal as dragging it out of the image or clicking Clear — not as undoing an edit — so a
 * measurement changes no pixel and there is nothing for a history state to restore. `HANDOFF.md`
 * §74 groups it as the measurement band "because these are `PIXEL_FREE_TOOLS` like the Eyedropper,
 * committing no pixels and needing no durable operation", and that decision is the app-side answer
 * to a question Adobe never states outright.
 *
 * The Color Sampler is the third, on Adobe's own one-line description: "Color Sampler tool |
 * Displays color values for up to four areas." It displays rather than edits, so the pixels under a
 * sampler are unchanged by its existence and a sample is not a document fact. It reads a pixel the
 * way the Eyedropper does and writes it to a module store rather than to the foreground swatch, and
 * neither difference gives it a `commit` kind.
 * <https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/fill-objects-selections-layers/painting-tools-overview.html>
 */
export const PIXEL_FREE_TOOLS = [
  'eyedropper',
  'ruler',
  'color-sampler',
  'hand',
  'zoom',
  'rotate-view',
] as const satisfies readonly ToolName[];

/** The tools that do have a processor, which is the registry's key set. */
export type PixelToolName = Exclude<ToolName, (typeof PIXEL_FREE_TOOLS)[number]>;

/**
 * The one place a `ToolName` is looked up by name, because the registry is keyed by
 * `PixelToolName` and a name from outside the registry is a real possibility: a history item or a
 * layer source can name any tool, and a pixel-free tool resolves to nothing. Every caller that
 * indexes `toolProcessors` with a dynamic name goes through here rather than casting at the
 * call site, so the one cast in the codebase for this is visible.
 */
export const findToolProcessor = (toolName: ToolName): ToolProcessorDefinition | undefined =>
  (toolProcessors as Partial<Record<ToolName, ToolProcessorDefinition>>)[toolName];

/**
 * The commit kind of ONE edit: the processor's registered `commit`, except that a Blur BRUSH STROKE
 * is a `raster` commit.
 *
 * Blur is registered as the `layer-operation` filter, and that is right for every entry recorded
 * before the brush form existed: those replay as a retained `apply-filter` operation forever. A stroke
 * (`isBlurStrokeArgs`: non-empty `points` and a numeric `strength`) bakes its pixels into the layer
 * and replays through the processor, which is what a `raster` commit means. The registry cannot say
 * both, and a processor version bump cannot say it either: `history-append` grades a plan against the
 * CURRENT entry while the adapter reads the version-resolved one, and they would disagree about every
 * recorded v1 Blur. So the one tool whose commit depends on its args answers here, from the args
 * alone, and every site that branches on a processor's commit asks this and not `processor.commit`.
 *
 * It is a pure function of `processor.commit` and `args`, so the durable converter, the append
 * boundary, the legacy replay and the live layer writers cannot reach different answers for the same
 * recorded entry. Two shapes are reclassified: Blur's own stroke, and the Move tool's selection move
 * (`readSelectionMove`), which rewrites pixels where every other `reposition` only moves the layer.
 * `null`, `undefined` and any other args answer the registered commit.
 */
export const commitKindForArgs = (processor: Pick<ToolProcessorDefinition, 'commit'>, args: unknown): ToolCommitKind =>
  (processor.commit === 'layer-operation' && isBlurStrokeArgs(args)) ||
  (processor.commit === 'geometry' && readSelectionMove(args))
    ? 'raster'
    : processor.commit;

const buildDrawArgs = (args: ToolArgs, penType: 'pen' | 'spray', lineWidth?: number): DrawToolArgs =>
  ({
    ...(args as Partial<DrawToolArgs>),
    toolName: 'draw',
    penType,
    ...(lineWidth !== undefined ? { lineWidth } : {}),
  }) as DrawToolArgs;

const replay = (kind: ToolReplayKind, requiresRaster: boolean, deterministic = true) =>
  Object.freeze({ kind, deterministic, version: 1, requiresRaster });

/** The width `defaultSettings.pencil.lineWidth` seeds the pencil with. */
const DEFAULT_PENCIL_LINE_WIDTH = 3;

const unimplemented = () => () => [null as never] as ToolResult;

/**
 * A registry entry typed by its own tool name: the processor takes the params its `creator` flag
 * promises and the args of exactly this tool, so a drifted signature is a compile error that
 * names the property, instead of one more `@ts-expect-error`.
 */
type TypedToolProcessorDefinition<TName extends PixelToolName> = Omit<
  ToolProcessorDefinition,
  'creator' | 'imageProcessor'
> &
  (
    | { creator?: false; imageProcessor: (param: ProcessorToolParams) => (args: ToolArgsByName[TName]) => ToolResult }
    | { creator: true; imageProcessor: (param: CreatorToolParams) => (args: ToolArgsByName[TName]) => ToolResult }
  );

/**
 * The one place a per-tool entry is widened to the registry's declared type. The cast is sound
 * because `Main` and the layer code pick the params by `creator` and the args by tool name.
 */
const typedProcessor = <TName extends PixelToolName>(
  entry: TypedToolProcessorDefinition<TName>
): ToolProcessorDefinition => entry as unknown as ToolProcessorDefinition;

export const toolProcessors: Record<PixelToolName, ToolProcessorDefinition> = {
  reposition: {
    // Both apply to a selection move only: a whole-layer move stages no raster.
    maxStagingPixelCount: MAX_SELECTION_MOVE_PIXELS,
    validateStoredArgs: validateSelectionMoveArgs,
    commit: 'geometry',
    replay: replay('geometry', false),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: reposition,
  },
  blur: typedProcessor<'blur'>({
    requiresCanvasFilter: true,
    commit: 'layer-operation',
    replay: replay('layer-operation', false),
    imageProcessor: blur,
  }),
  color: {
    requiresCanvasFilter: true,
    commit: 'layer-operation',
    replay: replay('layer-operation', false),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: colors,
  },
  levels: typedProcessor<'levels'>({
    requiresCanvasFilter: true,
    commit: 'layer-operation',
    replay: replay('layer-operation', false),
    imageProcessor: levels,
  }),
  transform: {
    // Non-trapezoid transforms are retained as affine operations. The
    // trapezoid value is explicitly handled as a raster boundary by the
    // layer preview/commit and replay paths.
    commit: 'affine-operation',
    replay: replay('affine-operation', false),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: transform,
  },
  crop: typedProcessor<'crop'>({
    commit: 'document-operation',
    replay: replay('document-operation', false),
    imageProcessor: crop,
  }),
  draw: {
    commit: 'source',
    creator: true,
    replay: replay('source', false),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: draw,
  },
  shape: { creator: true, commit: 'source', replay: replay('source', false), imageProcessor: shape },
  text: {
    commit: 'source',
    creator: true,
    replay: replay('source', false),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: text,
  },
  'polygonal-lasso': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: selection,
  },
  'freehand-lasso': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: selection,
  },
  'feather-magnetic-lasso': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: featherMagneticLasso,
  },
  'magic-wand': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: magicWand,
  },
  'rectangular-selection': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: rectangularSelection,
  },
  // The Photoshop focus family below, plus the tonal tools, are all `commit: 'raster'`
  // and therefore all get durable shadow support with no durable code of their own:
  // `history-adapter` converts ANY `commit: 'raster'` tool into an
  // `apply-raster-processor` operation keyed on `args.toolName`, with no allowlist to
  // extend. A new raster tool is replayable in the shadow document the day it is
  // registered here.
  'elliptical-selection': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: ellipticalSelection,
  },
  // The 1-pixel marquees are the Rectangular Marquee's processor verbatim: it is a
  // pass-through that returns the document bitmap untouched, because a selection is
  // geometry in the store and no pixels at all (`rectangularSelection()`).
  // Two separate `replay(...)` calls rather than one shared result, because
  // `tool-processors.test.ts` requires a distinct frozen descriptor per tool.
  'single-row-marquee': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: rectangularSelection,
  },
  'single-column-marquee': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: rectangularSelection,
  },
  'quick-selection': {
    commit: 'selection',
    replay: replay('selection', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: quickSelection,
  },
  gradient: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: gradient,
  },
  invert: {
    maxStagingPixelCount: MAX_RASTER_FILTER_PIXELS,
    commit: 'raster',
    replay: replay('raster-processor', true),
    imageProcessor: invert,
  },
  curves: {
    maxStagingPixelCount: MAX_RASTER_FILTER_PIXELS,
    commit: 'raster',
    replay: replay('raster-processor', true),
    imageProcessor: curves,
  },
  // Deterministic: the WebGL2 path and the CPU reference produce identical bytes (see
  // `src/filters/webgl2-filter-runner.ts`), so replay on any device restores the committed pixels.
  filter: {
    maxStagingPixelCount: MAX_RASTER_FILTER_PIXELS,
    commit: 'raster',
    validateStoredArgs: validateFilterToolArgs,
    replay: replay('raster-processor', true),
    imageProcessor: filter,
  },
  sharpen: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: sharpen,
  },
  smudge: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: smudgeTool,
  },
  dodge: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: dodge,
  },
  burn: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: burn,
  },
  // The Sponge rides the same generic durable arm as the Dodge and the Burn:
  // `src/contexts/history-adapter.ts` maps any `commit: 'raster'` processor to an
  // `apply-raster-processor` operation with `processorId: args.toolName` and no allowlist,
  // so registering the tool here is the whole of what undoability costs. Its own function
  // reference is required, not optional — the identity test in
  // `src/tools/__tests__/tool-processors.test.ts` allows a shared processor only where two
  // names are one operation (`selection`, `shape`).
  sponge: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: sponge,
  },
  'clone-stamp': {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: cloneStamp,
  },
  'red-eye': {
    maxStagingPixelCount: MAX_RASTER_SELECTION_PIXELS,
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: redEye,
  },
  'spot-healing': {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: spotHealing,
  },
  'healing-brush': {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: healingBrush,
  },
  patch: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // @ts-expect-error Each processor narrows ToolArgs to its own registered name.
    imageProcessor: patch,
  },
  brush: {
    commit: 'raster',
    creator: true,
    replay: replay('raster-processor', true),
    imageProcessor: (params) => (args) => {
      return drawPaintWithSelection(params, buildDrawArgs(args, 'pen'), (args as Partial<PaintToolArgs>).selection);
    },
  },
  pencil: {
    commit: 'raster',
    creator: true,
    replay: replay('raster-processor', true),
    imageProcessor: (params) => (args) => {
      // `??` guards only `undefined` and `null`, so a non-numeric string reaches
      // `Number` as NaN — and `Math.max(1, NaN)` is NaN, which the canvas ignores
      // in favour of a width it picks itself. Only a finite width may reach the clamp.
      const width = Number((args as Partial<DrawToolArgs>).lineWidth ?? DEFAULT_PENCIL_LINE_WIDTH);
      const lineWidth = Number.isFinite(width) ? Math.max(1, width) : DEFAULT_PENCIL_LINE_WIDTH;
      return drawPaintWithSelection(
        params,
        buildDrawArgs(args, 'pen', lineWidth),
        (args as Partial<PaintToolArgs>).selection
      );
    },
  },
  'color-replacement': {
    maxStagingPixelCount: COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
    commit: 'raster',
    replay: replay('raster-processor', true),
    // No `@ts-expect-error` here, unlike the entries above it: `colorReplacement` narrows its
    // params to the registry's own union and its args to the registry's own `ToolArgs`, so the
    // signature already matches without a cast. That is what a real processor looks like.
    imageProcessor: colorReplacement,
    validateStoredArgs: validateColorReplacementArgs,
  },
  eraser: {
    commit: 'raster',
    replay: replay('raster-processor', true),
    // Preserve identity so backing restoration can retire the Eraser's private coverage output.
    imageProcessor: eraser,
  },
  'magic-eraser': {
    maxStagingPixelCount: MAX_RASTER_SELECTION_PIXELS,
    commit: 'raster',
    replay: replay('raster-processor', true),
    imageProcessor: (params) => (args) => magicEraser(params)(args),
  },
  'paint-bucket': {
    maxStagingPixelCount: MAX_RASTER_SELECTION_PIXELS,
    commit: 'raster',
    replay: replay('raster-processor', true),
    imageProcessor: (params) => (args) => paintBucket(params)(args),
  },
  pen: { commit: 'unimplemented', replay: replay('unimplemented', false, false), imageProcessor: unimplemented },
  'freeform-pen': {
    commit: 'unimplemented',
    replay: replay('unimplemented', false, false),
    imageProcessor: unimplemented,
  },
  'curvature-pen': {
    commit: 'unimplemented',
    replay: replay('unimplemented', false, false),
    imageProcessor: unimplemented,
  },
  'add-anchor-point': {
    commit: 'unimplemented',
    replay: replay('unimplemented', false, false),
    imageProcessor: unimplemented,
  },
  'delete-anchor-point': {
    commit: 'unimplemented',
    replay: replay('unimplemented', false, false),
    imageProcessor: unimplemented,
  },
  'convert-point': {
    commit: 'unimplemented',
    replay: replay('unimplemented', false, false),
    imageProcessor: unimplemented,
  },
  rectangle: { creator: true, commit: 'source', replay: replay('source', false), imageProcessor: shape },
  ellipse: { creator: true, commit: 'source', replay: replay('source', false), imageProcessor: shape },
  triangle: { creator: true, commit: 'source', replay: replay('source', false), imageProcessor: shape },
  polygon: { creator: true, commit: 'source', replay: replay('source', false), imageProcessor: shape },
  line: { creator: true, commit: 'source', replay: replay('source', false), imageProcessor: shape },
  'custom-shape': {
    commit: 'unimplemented',
    replay: replay('unimplemented', false, false),
    imageProcessor: unimplemented,
  },
};

const builtinImageProcessors = new WeakSet<object>(
  Object.values(toolProcessors).map((definition) => definition.imageProcessor)
);

/**
 * Whether this is a processor as this registry was built. Each of them returns a canvas made for that call, or the input it
 * was given, so the caller owns an output that is not its input (a cache's canvas is marked: `keepForCache`). A processor
 * from anywhere else may keep what it returns.
 */
export const isBuiltinImageProcessor = (imageProcessor: object | undefined): boolean =>
  Boolean(imageProcessor && builtinImageProcessors.has(imageProcessor));
