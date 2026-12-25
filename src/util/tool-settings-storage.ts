import { cloneDeep } from 'lodash-es';

import { savedDrawPerPen, defaultSettings, lastSavedSettings } from '../tools/settings.ts';
import { isPaintBlendMode } from '../tools/brush.ts';
import { COLOR_REPLACEMENT_MODES } from '../tools/colorReplacement.ts';
import { CROP_OVERLAYS, GRID_DIVISIONS_MAX, GRID_DIVISIONS_MIN } from '../tools/crop.ts';
import { isMarqueeStyle, isValidMarqueeRatio, isValidMarqueeSize } from '../tools/ellipticalSelection.ts';
import { TRANSFORM_REFERENCE_POINTS } from '../contexts/affine-transform.ts';
import { CLONE_STAMP_SAMPLES } from '../tools/cloneStamp.ts';
import {
  FONT_FAMILIES,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  LEADING_MAX,
  LEADING_MIN,
  MAX_LINE_HEIGHT,
  MIN_LINE_HEIGHT,
  TRACKING_MAX,
  TRACKING_MIN,
} from '../tools/text.ts';
import type { PenType } from '../tools/draw.ts';
import type { ToolName } from '../contexts/tool-types.ts';
import { BRIGHTNESS_SLIDER_RANGE, CONTRAST_SLIDER_RANGE } from '../tools/functions.ts';

export const TOOL_SETTINGS_STORAGE_KEY = 'lightshopy:tool-settings';
export const TOOL_SETTINGS_SCHEMA_VERSION = 1;
export const TOOL_SETTINGS_DEBOUNCE_MS = 500;

const MAX_STORED_SETTINGS_CHARS = 32_768;
const EMPTY_PAYLOAD = { version: TOOL_SETTINGS_SCHEMA_VERSION, tools: {}, drawPresets: {} } as const;
type Validator = (value: unknown) => boolean;
type FieldValidators = Record<string, Validator>;

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const numberBetween =
  (min: number, max: number, integer = false): Validator =>
  (value) =>
    isFiniteNumber(value) && value >= min && value <= max && (!integer || Number.isInteger(value));

const oneOf =
  (...values: readonly unknown[]): Validator =>
  (value) =>
    values.includes(value);

const isBoolean: Validator = (value) => typeof value === 'boolean';

const isHexColor: Validator = (value) => typeof value === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value);

const isLineDashPattern = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && numberBetween(1, 100)(value[0]) && numberBetween(1, 100)(value[1]);

const isLineDash: Validator = (value) => value === null || isLineDashPattern(value);

const isCropAspectRatio: Validator = oneOf(null, 1, 3 / 4, 4 / 3, 16 / 9, 9 / 16);

const isTextFontFamily: Validator = (value) => FONT_FAMILIES.includes(value as (typeof FONT_FAMILIES)[number]);

const isCropOverlayOrientation: Validator = numberBetween(0, 7, true);

const isPaintBlendModeValue: Validator = (value) => isPaintBlendMode(value);

const TOOL_FIELDS: Partial<Record<ToolName, FieldValidators>> = {
  reposition: { autoSelect: isBoolean },
  // Centre is the default and is stored as no field at all.
  transform: { referencePoint: oneOf(...TRANSFORM_REFERENCE_POINTS.filter((point) => point !== 'center')) },
  // The legacy Draw bar and the pen presets are separate in-memory stores. `color` is
  // the live foreground swatch; points, point times, and processor flags are gesture state.
  // Per-pen settings live in drawPresets. Persist only which pen is active here so a
  // delayed write from another tab cannot combine one pen's size with another pen's type.
  draw: {
    penType: oneOf('pen', 'pen-dashed', 'spray'),
  },
  // Brush and Pencil own independent options-bar settings.
  brush: {
    lineWidth: numberBetween(1, 500),
    alpha: numberBetween(0, 1),
    smoothing: numberBetween(0, 100),
    blendMode: isPaintBlendModeValue,
  },
  pencil: {
    lineWidth: numberBetween(1, 500),
    alpha: numberBetween(0, 1),
    smoothing: numberBetween(0, 100),
    blendMode: isPaintBlendModeValue,
  },
  eraser: {
    mode: oneOf('brush', 'pencil', 'block'),
    lineWidth: numberBetween(1, 500),
    alpha: numberBetween(0, 1),
    hardness: numberBetween(0, 100),
    spacing: numberBetween(1, 100),
    flow: numberBetween(1, 100),
  },
  shape: {
    alpha: numberBetween(0, 1),
    hasFill: isBoolean,
    figure: oneOf('line', 'rectangle', 'oval', 'triangle', 'polygon', 'star'),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDash,
    lineCap: oneOf('butt', 'round', 'square'),
    cornerRadius: numberBetween(0, 250),
    sides: numberBetween(3, 100, true),
    starRatio: numberBetween(1, 99, true),
    toolMode: oneOf('shape', 'path', 'pixels'),
  },
  rectangle: {
    alpha: numberBetween(0, 1),
    hasFill: isBoolean,
    figure: oneOf('rectangle'),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDash,
    lineCap: oneOf('butt', 'round', 'square'),
    cornerRadius: numberBetween(0, 250),
    toolMode: oneOf('shape', 'path', 'pixels'),
  },
  ellipse: {
    alpha: numberBetween(0, 1),
    hasFill: isBoolean,
    figure: oneOf('oval'),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDash,
    lineCap: oneOf('butt', 'round', 'square'),
    cornerRadius: numberBetween(0, 250),
    toolMode: oneOf('shape', 'path', 'pixels'),
  },
  triangle: {
    alpha: numberBetween(0, 1),
    hasFill: isBoolean,
    figure: oneOf('triangle'),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDash,
    lineCap: oneOf('butt', 'round', 'square'),
    sides: numberBetween(3, 100, true),
    starRatio: numberBetween(1, 99, true),
    toolMode: oneOf('shape', 'path', 'pixels'),
  },
  polygon: {
    alpha: numberBetween(0, 1),
    hasFill: isBoolean,
    figure: oneOf('polygon'),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDash,
    lineCap: oneOf('butt', 'round', 'square'),
    sides: numberBetween(3, 100, true),
    starRatio: numberBetween(1, 99, true),
    toolMode: oneOf('shape', 'path', 'pixels'),
  },
  line: {
    alpha: numberBetween(0, 1),
    hasFill: isBoolean,
    figure: oneOf('line'),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDash,
    lineCap: oneOf('butt', 'round', 'square'),
    toolMode: oneOf('shape', 'path', 'pixels'),
  },
  text: {
    align: oneOf('left', 'center', 'right'),
    bold: isBoolean,
    color: isHexColor,
    fontFamily: isTextFontFamily,
    fontSize: numberBetween(FONT_SIZE_MIN, FONT_SIZE_MAX),
    italic: isBoolean,
    lineHeight: numberBetween(MIN_LINE_HEIGHT, MAX_LINE_HEIGHT),
    leading: numberBetween(LEADING_MIN, LEADING_MAX),
    allCaps: isBoolean,
    smallCaps: isBoolean,
    strikethrough: isBoolean,
    tracking: numberBetween(TRACKING_MIN, TRACKING_MAX),
    underline: isBoolean,
  },
  crop: {
    aspectRatio: isCropAspectRatio,
    useOriginalAspectRatio: isBoolean,
    overlayType: oneOf(...CROP_OVERLAYS),
    overlayOrientation: isCropOverlayOrientation,
    overlayVisibility: oneOf('always', 'auto', 'never'),
    gridDivisions: numberBetween(GRID_DIVISIONS_MIN, GRID_DIVISIONS_MAX, true),
  },
  'rectangular-selection': {
    style: (value) => typeof value === 'string' && isMarqueeStyle(value),
    fixedRatio: isValidMarqueeRatio,
    fixedWidth: isValidMarqueeSize,
    fixedHeight: isValidMarqueeSize,
  },
  'elliptical-selection': {
    style: (value) => typeof value === 'string' && isMarqueeStyle(value),
    fixedRatio: isValidMarqueeRatio,
    fixedWidth: isValidMarqueeSize,
    fixedHeight: isValidMarqueeSize,
  },
  'polygonal-lasso': {
    lineWidth: numberBetween(1, 100),
    alpha: numberBetween(0, 1),
    featherRadius: numberBetween(0, 250),
    antiAlias: isBoolean,
    fill: isBoolean,
  },
  'freehand-lasso': {
    lineWidth: numberBetween(1, 100),
    alpha: numberBetween(0, 1),
    featherRadius: numberBetween(0, 250),
    antiAlias: isBoolean,
    fill: isBoolean,
  },
  'feather-magnetic-lasso': {
    featherRadius: numberBetween(0, 100),
    magneticWidth: numberBetween(1, 64),
    edgeContrast: numberBetween(1, 100),
    frequency: numberBetween(0, 100),
    snapStrength: numberBetween(0, 1),
    smoothing: numberBetween(0, 10),
    antiAlias: isBoolean,
    previewFeather: isBoolean,
  },
  'magic-wand': {
    tolerance: numberBetween(0, 100, true),
    smoothing: (value) => numberBetween(0, 8)(value) && (value as number) % 0.5 === 0,
    contiguous: isBoolean,
  },
  'quick-selection': {
    size: numberBetween(1, 500, true),
    tolerance: numberBetween(0, 100, true),
    mode: oneOf('add', 'subtract'),
  },
  gradient: {
    type: oneOf('linear', 'radial', 'angle', 'reflected', 'diamond'),
    alpha: numberBetween(0, 1),
    colorA: isHexColor,
    colorB: isHexColor,
    reverse: oneOf(true),
  },
  blur: { radius: numberBetween(0, 100) },
  color: {
    grayscale: numberBetween(0, 100),
    sepia: numberBetween(0, 100),
    saturation: numberBetween(-100, 100),
  },
  levels: {
    brightness: numberBetween(BRIGHTNESS_SLIDER_RANGE.min, BRIGHTNESS_SLIDER_RANGE.max),
    contrast: numberBetween(CONTRAST_SLIDER_RANGE.min, CONTRAST_SLIDER_RANGE.max),
  },
  sharpen: {
    amount: numberBetween(0, 500),
    radius: numberBetween(0, 100),
  },
  smudge: {
    size: numberBetween(1, 500),
    hardness: numberBetween(0, 100),
    strength: numberBetween(0, 100),
    mode: oneOf('normal', 'darken', 'lighten', 'hue', 'saturation', 'color', 'luminosity'),
    fingerPainting: isBoolean,
    sampleAllLayers: isBoolean,
  },
  dodge: {
    size: numberBetween(1, 500),
    hardness: numberBetween(0, 100),
    exposure: numberBetween(0, 100),
    range: oneOf('shadows', 'midtones', 'highlights'),
    protectTones: isBoolean,
  },
  burn: {
    size: numberBetween(1, 500),
    hardness: numberBetween(0, 100),
    exposure: numberBetween(0, 100),
    range: oneOf('shadows', 'midtones', 'highlights'),
    protectTones: isBoolean,
  },
  sponge: {
    size: numberBetween(1, 500),
    hardness: numberBetween(0, 100),
    flow: numberBetween(1, 100),
    mode: oneOf('saturate', 'desaturate'),
    sceneLinear: isBoolean,
    protectSkin: isBoolean,
    vibrance: isBoolean,
  },
  'clone-stamp': {
    size: numberBetween(1, 500, true),
    hardness: numberBetween(0, 100),
    alpha: numberBetween(0, 1),
    flow: numberBetween(1, 100),
    aligned: isBoolean,
    sample: oneOf(...CLONE_STAMP_SAMPLES.map(({ value }) => value)),
  },
  'red-eye': {
    pupilSize: numberBetween(0, 100),
    darkenAmount: numberBetween(0, 100),
  },
  'spot-healing': {
    size: numberBetween(1, 500),
    hardness: numberBetween(0, 100),
    opacity: numberBetween(0, 1),
  },
  'healing-brush': {
    size: numberBetween(1, 500),
    hardness: numberBetween(0, 100),
    opacity: numberBetween(0, 1),
    aligned: isBoolean,
  },
  patch: { diffusion: numberBetween(1, 7, true) },
  'color-replacement': {
    lineWidth: numberBetween(1, 200),
    alpha: numberBetween(0, 1),
    tolerance: numberBetween(0, 100),
    smoothness: numberBetween(0, 50),
    limits: oneOf('contiguous', 'discontinuous'),
    mode: oneOf(...COLOR_REPLACEMENT_MODES),
  },
  'magic-eraser': {
    tolerance: numberBetween(0, 255, true),
    alpha: numberBetween(0, 1),
    contiguous: isBoolean,
  },
  'paint-bucket': {
    tolerance: numberBetween(0, 255, true),
    alpha: numberBetween(0, 1),
    contiguous: isBoolean,
    sampleAllLayers: isBoolean,
  },
  eyedropper: { sampleSize: oneOf(1, 3, 5, 11, 31, 51, 101) },
  'color-sampler': { sampleSize: oneOf(1, 3, 5, 11, 31, 51, 101) },
};

export function getPersistedToolSettingFields(toolName: ToolName): readonly string[] {
  return Object.keys(TOOL_FIELDS[toolName] ?? {});
}

const DRAW_PRESET_FIELDS: Record<PenType, FieldValidators> = {
  pen: { alpha: numberBetween(0, 1), lineWidth: numberBetween(0.5, 500), lineDash: oneOf(null) },
  'pen-dashed': {
    alpha: numberBetween(0, 1),
    lineWidth: numberBetween(0.5, 500),
    lineDash: isLineDashPattern,
  },
  spray: {
    alpha: numberBetween(0, 1),
    lineWidth: numberBetween(0.5, 500),
    lineDash: oneOf(null),
    flow: numberBetween(1, 100),
  },
};

const DEFAULT_DRAW_PRESETS = cloneDeep(savedDrawPerPen);

type UnknownRecord = Record<string, unknown>;
type StoredPayload = { version: number; tools: UnknownRecord; drawPresets: UnknownRecord };
export type LineDashComponentDelta = { dash: boolean; gap: boolean; replaceAll?: boolean };
type StoredFieldChange =
  { present: true; value: unknown; lineDashComponents?: LineDashComponentDelta } | { present: false };
type FieldChanges = Map<string, StoredFieldChange>;

export type ToolSettingsChange = {
  toolName: ToolName;
  previous: unknown;
  current: unknown;
  lineDashComponents?: LineDashComponentDelta;
};
export type DrawPresetSettingsChange = { penType: PenType; previous: unknown; current: unknown };

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pickValidFields(source: unknown, validators: FieldValidators): UnknownRecord {
  if (!isRecord(source)) return {};
  const picked: UnknownRecord = {};

  for (const [field, validate] of Object.entries(validators)) {
    if (!Object.hasOwn(source, field)) continue;
    const value = source[field];
    if (!validate(value)) continue;
    // Copy the only compound preference value so the persisted projection never aliases
    // mutable toolbar state. No other accepted value is an object or array.
    picked[field] = field === 'lineDash' && Array.isArray(value) ? [...value] : value;
  }

  return picked;
}

function pickToolFields(toolName: ToolName, source: unknown): UnknownRecord {
  const validators = TOOL_FIELDS[toolName];
  if (!validators) return {};
  const picked = pickValidFields(source, validators);

  if (toolName === 'crop') {
    // Original Ratio is recalculated from the active document frame. Keeping the last
    // document's numeric ratio would silently pin another document to the wrong dimensions.
    if (picked.useOriginalAspectRatio === true) delete picked.aspectRatio;

    const overlayType = picked.overlayType;
    const orientation = picked.overlayOrientation;
    if (typeof orientation === 'number') {
      const maxExclusive = overlayType === 'triangle' ? 4 : overlayType === 'goldenSpiral' ? 8 : 1;
      if (orientation >= maxExclusive) delete picked.overlayOrientation;
    }
  }

  return picked;
}

const LEGACY_DRAW_TOOL_FIELDS: FieldValidators = {
  penType: oneOf('pen', 'pen-dashed', 'spray'),
  alpha: numberBetween(0, 1),
  lineWidth: numberBetween(0.5, 500),
  lineDash: isLineDash,
  flow: numberBetween(1, 100),
};

function sanitizePayload(value: unknown): StoredPayload | null {
  if (!isRecord(value) || value.version !== TOOL_SETTINGS_SCHEMA_VERSION) return null;

  const tools: UnknownRecord = {};
  const legacyDraw = isRecord(value.tools) ? pickValidFields(value.tools.draw, LEGACY_DRAW_TOOL_FIELDS) : {};
  if (isRecord(value.tools)) {
    for (const toolName of Object.keys(TOOL_FIELDS) as ToolName[]) {
      if (!Object.hasOwn(value.tools, toolName)) continue;
      const fields = pickToolFields(toolName, value.tools[toolName]);
      if (Object.keys(fields).length > 0) tools[toolName] = fields;
    }
  }

  const drawPresets: UnknownRecord = {};
  if (isRecord(value.drawPresets)) {
    for (const [penType, validators] of Object.entries(DRAW_PRESET_FIELDS) as [PenType, FieldValidators][]) {
      if (!Object.hasOwn(value.drawPresets, penType)) continue;
      const fields = pickValidFields(value.drawPresets[penType], validators);
      if (Object.keys(fields).length > 0) drawPresets[penType] = fields;
    }
  }

  // Schema 1 shipped during development with a second copy of the active pen settings
  // under tools.draw. Fill missing fields in that pen's preset from the legacy copy;
  // already saved per-pen values remain authoritative. Older snapshots omitted penType,
  // so their Draw options belong to the default active pen.
  const legacyPenType = legacyDraw.penType ?? defaultSettings.draw.penType;
  if (legacyPenType === 'pen' || legacyPenType === 'pen-dashed' || legacyPenType === 'spray') {
    const legacyPreset = pickValidFields(legacyDraw, DRAW_PRESET_FIELDS[legacyPenType]);
    if (Object.keys(legacyPreset).length > 0) {
      const existing = isRecord(drawPresets[legacyPenType]) ? drawPresets[legacyPenType] : {};
      drawPresets[legacyPenType] = { ...legacyPreset, ...existing };
    }
  }

  return { version: TOOL_SETTINGS_SCHEMA_VERSION, tools, drawPresets };
}

type StorageAccess = { status: 'available'; storage: Storage } | { status: 'unavailable'; retryable: boolean };

function getStorage(): StorageAccess {
  if (typeof window === 'undefined') return { status: 'unavailable', retryable: false };
  try {
    return { status: 'available', storage: window.localStorage };
  } catch {
    // Preserve pending deltas when storage access can be retried after a transient failure.
    return { status: 'unavailable', retryable: true };
  }
}

function resetSettingsToDefaults(): void {
  Object.assign(lastSavedSettings, cloneDeep(defaultSettings));

  for (const key of Object.keys(savedDrawPerPen)) {
    if (!Object.hasOwn(DEFAULT_DRAW_PRESETS, key)) delete (savedDrawPerPen as Record<string, unknown>)[key];
  }
  Object.assign(savedDrawPerPen, cloneDeep(DEFAULT_DRAW_PRESETS));
}

function applyStoredPayload(payload: StoredPayload): void {
  for (const [toolName, fields] of Object.entries(payload.tools) as [ToolName, UnknownRecord][]) {
    Object.assign(lastSavedSettings[toolName] as unknown as UnknownRecord, fields);
  }

  for (const [penType, fields] of Object.entries(payload.drawPresets) as [PenType, UnknownRecord][]) {
    Object.assign(savedDrawPerPen[penType] as unknown as UnknownRecord, fields);
  }

  // The draw tool requires a complete active preset on its first render. Resolve it
  // only after both the selected pen and all per-pen settings have been hydrated.
  const activeDraw = lastSavedSettings.draw;
  Object.assign(activeDraw, cloneDeep(savedDrawPerPen[activeDraw.penType]));
}

let hydrationAttempted = false;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
const pendingToolChanges = new Map<ToolName, FieldChanges>();
const pendingDrawPresetChanges = new Map<PenType, FieldChanges>();
let flushListenersInstalled = false;

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, i) => value === right[i])
  );
}

function recordFieldChanges(
  changes: FieldChanges,
  previous: unknown,
  current: unknown,
  validators: FieldValidators
): void {
  const before = pickValidFields(previous, validators);
  const after = pickValidFields(current, validators);

  recordPickedFieldChanges(changes, before, after, validators, invalidProvidedFields(current, validators));
}

function didRecordFieldChanges(before: FieldChanges, after: FieldChanges): boolean {
  if (before.size !== after.size) return true;
  for (const [field, change] of after) {
    // Recording replaces a delta object; comparing references distinguishes a real update
    // from a toolbar publication whose changed args contain no persisted fields.
    if (before.get(field) !== change) return true;
  }
  return false;
}

function invalidProvidedFields(source: unknown, validators: FieldValidators): Set<string> {
  if (!isRecord(source)) return new Set();
  return new Set(
    Object.keys(validators).filter(
      (field) => Object.hasOwn(source, field) && source[field] !== undefined && !validators[field](source[field])
    )
  );
}

function recordPickedFieldChanges(
  changes: FieldChanges,
  before: UnknownRecord,
  after: UnknownRecord,
  validators: FieldValidators,
  invalidFields: ReadonlySet<string> = new Set()
): void {
  for (const field of Object.keys(validators)) {
    // An explicitly supplied but invalid value is not a request to delete a previously
    // valid preference. Leave any earlier valid pending delta intact and ignore this field.
    if (invalidFields.has(field)) continue;
    const hadBefore = Object.hasOwn(before, field);
    const hasAfter = Object.hasOwn(after, field);
    if (hadBefore === hasAfter && (!hadBefore || valuesEqual(before[field], after[field]))) continue;
    if (!hasAfter) {
      changes.set(field, { present: false });
      continue;
    }

    let lineDashComponents: LineDashComponentDelta | undefined;
    const pending = changes.get(field);
    if (field === 'lineDash') {
      const priorDelta = pending?.present === true ? pending.lineDashComponents : undefined;
      const beforeValue = before[field];
      const afterValue = after[field];
      const beforePattern = hadBefore && isLineDashPattern(beforeValue) ? beforeValue : undefined;
      const afterPattern = isLineDashPattern(afterValue) ? afterValue : undefined;
      if (priorDelta?.replaceAll || !beforePattern || !afterPattern) {
        lineDashComponents = { dash: true, gap: true, replaceAll: true };
      } else {
        lineDashComponents = {
          dash: (priorDelta?.dash ?? false) || beforePattern[0] !== afterPattern[0],
          gap: (priorDelta?.gap ?? false) || beforePattern[1] !== afterPattern[1],
        };
      }
    }

    changes.set(field, {
      present: true,
      value: after[field],
      ...(lineDashComponents ? { lineDashComponents } : {}),
    });
  }
}

function recordToolFieldChanges(changes: FieldChanges, change: ToolSettingsChange): void {
  const validators = TOOL_FIELDS[change.toolName];
  if (!validators) return;
  const before = pickToolFields(change.toolName, change.previous);
  const after = pickToolFields(change.toolName, change.current);
  const previousDashChange = changes.get('lineDash');
  const invalidFields = invalidProvidedFields(change.current, validators);
  // Original Ratio deliberately stores no fixed numeric ratio. The live document ratio can
  // be any finite dimensions ratio, so this value is semantically ignored rather than invalid.
  if (change.toolName === 'crop' && isRecord(change.current) && change.current.useOriginalAspectRatio === true) {
    invalidFields.delete('aspectRatio');
  }
  // Overlay orientation has a narrower range that depends on its type. Treat an
  // explicitly incompatible orientation as a malformed pair only when the type did not
  // change; a valid type switch intentionally drops an orientation the new type cannot use.
  if (
    change.toolName === 'crop' &&
    isRecord(change.previous) &&
    isRecord(change.current) &&
    Object.hasOwn(change.current, 'overlayOrientation') &&
    change.current.overlayOrientation !== undefined &&
    !Object.hasOwn(after, 'overlayOrientation') &&
    change.previous.overlayType === change.current.overlayType
  ) {
    invalidFields.add('overlayOrientation');
  }
  const coupledGroups =
    change.toolName === 'crop'
      ? [
          ['aspectRatio', 'useOriginalAspectRatio'],
          ['overlayType', 'overlayOrientation'],
        ]
      : [];
  const ignoredFields = new Set(invalidFields);
  for (const group of coupledGroups) {
    if (group.some((field) => invalidFields.has(field))) {
      for (const field of group) ignoredFields.add(field);
    }
  }
  recordPickedFieldChanges(changes, before, after, validators, ignoredFields);

  // A document-backed Draw/Shape layer can have different Dash/Gap values from the
  // global preset. Carry the toolbar's actual component edit even when the saved
  // singleton was solid or already equals that component.
  if (change.lineDashComponents && Object.hasOwn(after, 'lineDash')) {
    const prior = previousDashChange?.present === true ? previousDashChange.lineDashComponents : undefined;
    const lineDashComponents = prior?.replaceAll
      ? prior
      : {
          dash: (prior?.dash ?? false) || change.lineDashComponents.dash,
          gap: (prior?.gap ?? false) || change.lineDashComponents.gap,
        };
    changes.set('lineDash', {
      present: true,
      value: after.lineDash,
      lineDashComponents,
    });
  }

  if (change.toolName === 'crop') {
    // These options are semantically paired. A stale tab changing only one field must
    // also write the companion value or a newer tab can leave an impossible combination.
    for (const group of coupledGroups) {
      if (group.some((field) => invalidFields.has(field))) continue;
      const groupChanged = group.some((field) => {
        const hadBefore = Object.hasOwn(before, field);
        const hasAfter = Object.hasOwn(after, field);
        return hadBefore !== hasAfter || (hadBefore && !valuesEqual(before[field], after[field]));
      });
      if (!groupChanged) continue;
      for (const field of group) {
        if (Object.hasOwn(after, field)) changes.set(field, { present: true, value: after[field] });
        else changes.set(field, { present: false });
      }
    }
  }
}

function hasPendingChanges(): boolean {
  return [...pendingToolChanges.values(), ...pendingDrawPresetChanges.values()].some((changes) => changes.size > 0);
}

function parseCurrentStorage(raw: string | null): StoredPayload | null {
  if (raw === null) return { ...EMPTY_PAYLOAD, tools: {}, drawPresets: {} };
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value)) return { ...EMPTY_PAYLOAD, tools: {}, drawPresets: {} };
    // An older tab must never downgrade a newer schema written by another open tab.
    if (typeof value.version === 'number' && value.version > TOOL_SETTINGS_SCHEMA_VERSION) return null;
    // Recover from malformed, oversized, or obsolete data by retaining only allowlisted
    // current settings. The hydration path still avoids parsing oversized startup data.
    return sanitizePayload(value) ?? { ...EMPTY_PAYLOAD, tools: {}, drawPresets: {} };
  } catch {
    // A corrupt value has no usable settings; allow the next validated delta to replace it.
    return { ...EMPTY_PAYLOAD, tools: {}, drawPresets: {} };
  }
}

function applyChanges(target: UnknownRecord, changes: FieldChanges): void {
  for (const [field, change] of changes) {
    if (!change.present) {
      delete target[field];
      continue;
    }

    const remoteValue = target[field];
    if (field === 'lineDash' && change.lineDashComponents?.replaceAll) {
      target[field] = change.value;
    } else if (
      field === 'lineDash' &&
      change.lineDashComponents &&
      Array.isArray(remoteValue) &&
      remoteValue.length === 2 &&
      Array.isArray(change.value) &&
      change.value.length === 2
    ) {
      target[field] = [
        change.lineDashComponents.dash ? change.value[0] : remoteValue[0],
        change.lineDashComponents.gap ? change.value[1] : remoteValue[1],
      ];
    } else {
      target[field] = change.value;
    }
  }
}

function mergePendingChanges(remotePayload: StoredPayload): StoredPayload {
  const tools = cloneDeep(remotePayload.tools);
  const drawPresets = cloneDeep(remotePayload.drawPresets);

  for (const [toolName, changes] of pendingToolChanges) {
    const fields = isRecord(tools[toolName]) ? tools[toolName] : {};
    applyChanges(fields, changes);
    if (Object.keys(fields).length > 0) tools[toolName] = fields;
    else delete tools[toolName];
  }

  for (const [penType, changes] of pendingDrawPresetChanges) {
    const fields = isRecord(drawPresets[penType]) ? drawPresets[penType] : {};
    applyChanges(fields, changes);
    if (Object.keys(fields).length > 0) drawPresets[penType] = fields;
    else delete drawPresets[penType];
  }

  return { version: TOOL_SETTINGS_SCHEMA_VERSION, tools, drawPresets };
}

function clearPendingChanges(): void {
  pendingToolChanges.clear();
  pendingDrawPresetChanges.clear();
}

const LOCK_REQUEST_RETRY_BASE_MS = 1_000;
const LOCK_REQUEST_RETRY_MAX_MS = 30_000;
let lockRequestRetryDelayMs = LOCK_REQUEST_RETRY_BASE_MS;
let persistenceGeneration = 0;
let pendingFlushRequest: Promise<void> | null = null;
let flushRequestedWhileLocked = false;

type FlushResult = 'saved' | 'retry' | 'blocked';

function flushPendingSettingsSynchronously(): FlushResult {
  if (!hasPendingChanges()) return 'saved';

  const storageAccess = getStorage();
  if (storageAccess.status !== 'available') return storageAccess.retryable ? 'retry' : 'blocked';
  const { storage } = storageAccess;
  try {
    const raw = storage.getItem(TOOL_SETTINGS_STORAGE_KEY);
    const current = parseCurrentStorage(raw);
    if (!current) return 'blocked';

    const merged = mergePendingChanges(current);
    const serialized = JSON.stringify(merged);
    if (serialized.length > MAX_STORED_SETTINGS_CHARS) return 'blocked';
    if (serialized !== raw) storage.setItem(TOOL_SETTINGS_STORAGE_KEY, serialized);
    clearPendingChanges();
    return 'saved';
  } catch {
    // Storage can be blocked or out of quota. Keep the pending delta for a later event.
    return 'retry';
  }
}

function schedulePersistenceRetry(): void {
  if (pendingTimer !== null || !hasPendingChanges()) return;
  const delay = lockRequestRetryDelayMs;
  lockRequestRetryDelayMs = Math.min(delay * 2, LOCK_REQUEST_RETRY_MAX_MS);
  pendingTimer = setTimeout(flushPendingSettings, delay);
}

function flushPendingSettings(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  if (!hasPendingChanges()) return;

  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (locks) {
    if (pendingFlushRequest) {
      // A timer can expire after the lock callback returns but before Web Locks
      // settles the request promise. Retry that due delta after the request clears.
      flushRequestedWhileLocked = true;
      return;
    }
    flushRequestedWhileLocked = false;
    const requestGeneration = persistenceGeneration;
    pendingFlushRequest = Promise.resolve()
      .then(() => {
        if (requestGeneration !== persistenceGeneration) return;
        return locks.request(TOOL_SETTINGS_STORAGE_KEY, async () => {
          if (requestGeneration !== persistenceGeneration) return;
          // A newer edit reset the debounce while this request waited for the other tab.
          // Leave the timer armed so the latest value is not committed too early.
          if (pendingTimer !== null) return;
          const result = flushPendingSettingsSynchronously();
          if (result === 'saved') lockRequestRetryDelayMs = LOCK_REQUEST_RETRY_BASE_MS;
          else if (result === 'retry') schedulePersistenceRetry();
        });
      })
      .catch(() => {
        // Never bypass an available lock after rejection: an unlocked aggregate write can
        // overwrite another tab's merge. Retain the delta and retry with bounded backoff.
        if (requestGeneration === persistenceGeneration) schedulePersistenceRetry();
      })
      .finally(() => {
        if (requestGeneration !== persistenceGeneration) return;
        pendingFlushRequest = null;
        const shouldRetry = flushRequestedWhileLocked;
        flushRequestedWhileLocked = false;
        if (shouldRetry && pendingTimer === null && hasPendingChanges()) flushPendingSettings();
      });
    return;
  }

  // When Web Locks are unavailable, preserve the synchronous single-key fallback.
  // With Web Locks present, even pagehide must stay on the exclusive path; its final
  // asynchronous write is best-effort, while the normal debounce remains the primary path.
  const result = flushPendingSettingsSynchronously();
  if (result === 'saved') lockRequestRetryDelayMs = LOCK_REQUEST_RETRY_BASE_MS;
  else if (result === 'retry') schedulePersistenceRetry();
}

function handlePageHide(): void {
  flushPendingSettings();
}

function installFlushListeners(): void {
  if (flushListenersInstalled || typeof window === 'undefined') return;
  try {
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    flushListenersInstalled = true;
  } catch {
    // Event delivery is best-effort; the debounce timer remains the primary write path.
  }
}

function handleVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushPendingSettings();
}

/**
 * Loads validated preferences before `CurrentToolProvider` reads its first tool args.
 * It is idempotent across StrictMode renders and multiple StoreProvider mounts in one tab.
 */
export function hydrateToolSettingsFromStorage(): void {
  if (hydrationAttempted) return;
  hydrationAttempted = true;
  resetSettingsToDefaults();
  installFlushListeners();

  const storageAccess = getStorage();
  if (storageAccess.status !== 'available') {
    return;
  }
  const { storage } = storageAccess;

  let raw: string | null;
  try {
    raw = storage.getItem(TOOL_SETTINGS_STORAGE_KEY);
  } catch {
    return;
  }

  if (raw === null || raw.length > MAX_STORED_SETTINGS_CHARS) {
    return;
  }

  try {
    const payload = sanitizePayload(JSON.parse(raw) as unknown);
    if (payload) applyStoredPayload(payload);
  } catch {
    // Malformed or unsupported storage is ignored. Defaults remain usable.
  }
}

/** Records an allowlisted delta and restarts the shared 500 ms write debounce. */
function armPendingFlush(): void {
  if (!hasPendingChanges()) return;
  if (pendingTimer !== null) clearTimeout(pendingTimer);
  lockRequestRetryDelayMs = LOCK_REQUEST_RETRY_BASE_MS;
  pendingTimer = setTimeout(flushPendingSettings, TOOL_SETTINGS_DEBOUNCE_MS);
}

export function scheduleToolSettingsStorageWrite(change?: ToolSettingsChange | DrawPresetSettingsChange): void {
  if (!hydrationAttempted) return;
  let shouldArmFlush = change === undefined;

  if (change && 'toolName' in change) {
    let fields = pendingToolChanges.get(change.toolName);
    if (!fields) pendingToolChanges.set(change.toolName, (fields = new Map()));
    const previousFields = new Map(fields);
    recordToolFieldChanges(fields, change);
    shouldArmFlush = didRecordFieldChanges(previousFields, fields);
  } else if (change) {
    const validators = DRAW_PRESET_FIELDS[change.penType];
    let fields = pendingDrawPresetChanges.get(change.penType);
    if (!fields) pendingDrawPresetChanges.set(change.penType, (fields = new Map()));
    const previousFields = new Map(fields);
    recordFieldChanges(fields, change.previous, change.current, validators);
    shouldArmFlush = didRecordFieldChanges(previousFields, fields);
  }

  if (shouldArmFlush) armPendingFlush();
}

/** Records an explicitly edited allowlisted field even if the singleton already has that value. */
function recordExplicitFieldChanges(
  changes: FieldChanges,
  values: UnknownRecord,
  validators: FieldValidators,
  options?: { lineDashComponents?: LineDashComponentDelta }
): void {
  const picked = pickValidFields(values, validators);
  for (const field of Object.keys(validators)) {
    if (!Object.hasOwn(values, field)) continue;
    const value = values[field];
    if (value === undefined) {
      changes.set(field, { present: false });
      continue;
    }
    if (!Object.hasOwn(picked, field)) continue;

    let lineDashComponents: LineDashComponentDelta | undefined;
    if (field === 'lineDash') {
      const prior = changes.get(field);
      const priorDelta = prior?.present === true ? prior.lineDashComponents : undefined;
      const requested = options?.lineDashComponents;
      if (requested?.replaceAll || !requested) {
        lineDashComponents = { dash: true, gap: true, replaceAll: true };
      } else if (priorDelta?.replaceAll) {
        lineDashComponents = priorDelta;
      } else {
        lineDashComponents = {
          dash: (priorDelta?.dash ?? false) || requested.dash,
          gap: (priorDelta?.gap ?? false) || requested.gap,
        };
      }
    }
    changes.set(field, {
      present: true,
      value: picked[field],
      ...(lineDashComponents ? { lineDashComponents } : {}),
    });
  }
}

export function scheduleExplicitToolSettingsStorageWrite(
  toolName: ToolName,
  values: unknown,
  options?: { lineDashComponents?: LineDashComponentDelta }
): void {
  if (!hydrationAttempted || !isRecord(values)) return;
  const validators = TOOL_FIELDS[toolName];
  if (!validators) return;

  let fields = pendingToolChanges.get(toolName);
  if (!fields) pendingToolChanges.set(toolName, (fields = new Map()));
  const previousFields = new Map(fields);
  recordExplicitFieldChanges(fields, values, validators, options);
  if (didRecordFieldChanges(previousFields, fields)) armPendingFlush();
}

/** Records a user-edited Draw preset even when it matches this tab's stale cached value. */
export function scheduleExplicitDrawPresetSettingsStorageWrite(
  penType: PenType,
  values: unknown,
  options?: { lineDashComponents?: LineDashComponentDelta }
): void {
  if (!hydrationAttempted || !isRecord(values)) return;
  const validators = DRAW_PRESET_FIELDS[penType];

  let fields = pendingDrawPresetChanges.get(penType);
  if (!fields) pendingDrawPresetChanges.set(penType, (fields = new Map()));
  const previousFields = new Map(fields);
  recordExplicitFieldChanges(fields, values, validators, options);
  if (didRecordFieldChanges(previousFields, fields)) armPendingFlush();
}

/** Test-only reset for the module singleton and its debounce lifecycle. */
export function __resetToolSettingsPersistenceForTests(): void {
  if (pendingTimer !== null) clearTimeout(pendingTimer);
  pendingTimer = null;
  persistenceGeneration += 1;
  pendingFlushRequest = null;
  lockRequestRetryDelayMs = LOCK_REQUEST_RETRY_BASE_MS;
  flushRequestedWhileLocked = false;
  clearPendingChanges();
  hydrationAttempted = false;

  if (flushListenersInstalled && typeof window !== 'undefined') {
    try {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    } catch {
      // The helper is test-only; an already detached window needs no further cleanup.
    }
  }
  flushListenersInstalled = false;
  resetSettingsToDefaults();
}
