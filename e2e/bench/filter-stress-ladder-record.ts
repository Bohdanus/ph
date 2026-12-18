/**
 * PEWORK-1029 (audit A10): the kernel-ladder RECORD of one stress run, `ph.filter-stress-ladder/1`, and its
 * strict validator. Written by `filter-stress.bench.ts` to `test-results/filter-stress/<ts>.ladder.json` (not
 * committed).
 *
 * SEPARATE FROM THE RECEIPT. The PEWORK-1028 budget-profile qualifier reads `ph.filter-stress-receipt/1`
 * (`filter-stress-receipt.ts`) and refuses unknown keys, so nothing it does not read goes there. This document
 * holds what the kernel ladder measures and the qualifier does not: per size, the runner outcome (completed,
 * refused, crashed, context-lost, timeout, over-ceiling, error), wall time, browser RSS peak, the
 * `MAX_TEXTURE_SIZE +- 1` strips and their expectation, and the per-series bisection summary. A later slice
 * may turn processor-phase cases into receipt cases; kernel cases never are (they do not call the processor,
 * and they have no `planFilterPeak` bytes).
 *
 * FINGERPRINT. The SAME `FilterHardwareFingerprint` as the receipt (validated by its `readFingerprint`, which
 * requires a hardware renderer), so ladder records and receipts of one machine group together and those of
 * two machines never mix (`groupByFingerprint`). `gpu` adds `maxTextureSize` and the classifier's
 * `angleBackend` and `driver`, recomputed from the fingerprint's renderer.
 *
 * CONSISTENCY. `series` (one per filter and radius) is recomputed from `cases`: the largest completed square,
 * the smallest failed square, the smallest refused square, and how many strip cases missed their expectation.
 * A record whose summary disagrees with its own cases is refused. Never throws; output deep-frozen.
 */
import { classifyWebGLRenderer, type WebGLRendererKind } from '../../src/engine/verification/webgl-renderer-record';
import { deepFreeze, readPlainData } from '../../src/engine/verification/gpu-qualification-receipt';
import {
  isFailure,
  judgeStripCase,
  STRESS_OUTCOMES,
  type StressCase,
  type StressOutcome,
} from './filter-stress-ladder';
import { readFingerprint, type FilterHardwareFingerprint } from './filter-stress-receipt';

export const STRESS_LADDER_SCHEMA = 'ph.filter-stress-ladder/1';

export type StressCaseRecord = Readonly<{
  filter: string;
  radius: number;
  label: string;
  shape: StressCase['shape'];
  width: number;
  height: number;
  expect: StressCase['expect'];
  outcome: StressOutcome;
  wallMs: number | null;
  peakRssMiB: number | null;
  error: string | null;
  /**
   * The renderer class and string read IN THIS CASE'S fresh context, before it ran (null: not read, the
   * context died first). Chrome can fall back to SwiftShader after repeated GPU-process crashes; a case on a
   * renderer other than the fingerprint's ends the run (`complete: false`, `abortReason`).
   */
  gpuKind: WebGLRendererKind | null;
  gpuRenderer: string | null;
}>;

export type StressSeries = Readonly<{
  filter: string;
  radius: number;
  largestCompletedPixels: number | null;
  firstFailedPixels: number | null;
  firstRefusedPixels: number | null;
  stripsMissed: number;
}>;

export type StressLadderRecord = Readonly<{
  schema: typeof STRESS_LADDER_SCHEMA;
  ranAt: string;
  gitSha: string;
  dirty: boolean;
  fingerprint: FilterHardwareFingerprint;
  gpu: Readonly<{ maxTextureSize: number; angleBackend: string | null; driver: string | null }>;
  /** False while the run is still going (the record is rewritten after every case) and when it was aborted. */
  complete: boolean;
  abortReason: string | null;
  cases: readonly StressCaseRecord[];
  series: readonly StressSeries[];
}>;

export type StressLadderValidation =
  Readonly<{ ok: true; record: StressLadderRecord }> | Readonly<{ ok: false; errors: readonly string[] }>;

export const MAX_STRESS_CASES = 2_000;
const MAX_TEXT = 512;
const MAX_ERROR_TEXT = 1_000;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const FILTER_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max = MAX_TEXT): v is string =>
  typeof v === 'string' && v.trim() !== '' && v === v.trim() && v.length <= max;
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const isMeasure = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

/** The series summary of a list of cases, computed from them alone. Series are sorted by filter, then radius. */
export function summarizeSeries(cases: readonly StressCaseRecord[]): StressSeries[] {
  const groups = new Map<string, { filter: string; radius: number; cases: StressCaseRecord[] }>();
  for (const c of cases) {
    const key = `${c.filter}\u0000${c.radius}`;
    const group = groups.get(key) ?? { filter: c.filter, radius: c.radius, cases: [] };
    group.cases.push(c);
    groups.set(key, group);
  }
  const min = (values: number[]) => (values.length ? Math.min(...values) : null);
  const max = (values: number[]) => (values.length ? Math.max(...values) : null);
  return [...groups.values()]
    .sort((a, b) => (a.filter < b.filter ? -1 : a.filter > b.filter ? 1 : a.radius - b.radius))
    .map(({ filter, radius, cases: group }) => {
      const squares = group.filter((c) => c.shape === 'square');
      const px = (c: StressCaseRecord) => c.width * c.height;
      return {
        filter,
        radius,
        largestCompletedPixels: max(squares.filter((c) => c.outcome === 'completed').map(px)),
        firstFailedPixels: min(squares.filter((c) => isFailure(c.outcome)).map(px)),
        firstRefusedPixels: min(squares.filter((c) => c.outcome === 'refused').map(px)),
        stripsMissed: group.filter(
          (c) =>
            c.shape !== 'square' &&
            judgeStripCase(
              {
                label: c.label,
                width: c.width,
                height: c.height,
                pixels: px(c),
                shape: c.shape,
                expect: c.expect,
              },
              c.outcome
            ) === 'missed'
        ).length,
      };
    });
}

/** Validate an untrusted value as a ladder record. Never throws. */
export function validateStressLadderRecord(input: unknown): StressLadderValidation {
  const read = readPlainData(input, {
    maxDepth: 6,
    maxNodes: 50_000,
    maxArray: MAX_STRESS_CASES,
    maxString: MAX_ERROR_TEXT,
  });
  if (!read.ok) return { ok: false, errors: [`${read.path}: ${read.message}`] };
  const errors: string[] = [];
  const err = (message: string) => {
    if (errors.length < 50) errors.push(message);
  };
  const r = read.value;
  if (!isRecord(r)) return { ok: false, errors: ['$: not an object'] };
  const top = [
    'schema',
    'ranAt',
    'gitSha',
    'dirty',
    'fingerprint',
    'gpu',
    'complete',
    'abortReason',
    'cases',
    'series',
  ];
  for (const key of top) if (!(key in r)) err(`$.${key}: required`);
  if (typeof r.complete !== 'boolean') err('$.complete: expected a boolean');
  if (r.abortReason !== null && !isText(r.abortReason, MAX_ERROR_TEXT)) err('$.abortReason: expected null or text');
  if (r.complete === true && r.abortReason !== null) err('$.abortReason: a complete run was not aborted');
  for (const key of Object.keys(r)) if (!top.includes(key)) err(`$.${key}: unknown key`);
  if (r.schema !== STRESS_LADDER_SCHEMA) err(`$.schema: expected ${STRESS_LADDER_SCHEMA}`);
  if (!isText(r.ranAt) || !ISO_UTC.test(r.ranAt) || !Number.isFinite(Date.parse(r.ranAt)))
    err('$.ranAt: expected an ISO 8601 UTC time');
  if (!isText(r.gitSha) || !GIT_OID.test(r.gitSha)) err('$.gitSha: expected a full git object id');
  if (typeof r.dirty !== 'boolean') err('$.dirty: expected a boolean');

  const fingerprint = readFingerprint(r.fingerprint, '$.fingerprint');
  if (typeof fingerprint === 'string') err(fingerprint);
  const g = r.gpu;
  if (!isRecord(g) || Object.keys(g).sort().join() !== 'angleBackend,driver,maxTextureSize')
    err('$.gpu: expected exactly maxTextureSize, angleBackend, driver');
  else {
    if (!isInt(g.maxTextureSize, 1, 65_536)) err('$.gpu.maxTextureSize: expected an integer in [1, 65536]');
    if (typeof fingerprint !== 'string') {
      const record = classifyWebGLRenderer({
        available: true,
        unmasked: true,
        vendor: fingerprint.gpuVendor,
        renderer: fingerprint.renderer,
      });
      if (g.angleBackend !== record.angleBackend) err('$.gpu.angleBackend: does not match the renderer');
      if (g.driver !== record.driver) err('$.gpu.driver: does not match the renderer');
    }
  }

  let casesOk = Array.isArray(r.cases) && r.cases.length > 0;
  if (!casesOk) err('$.cases: expected a non-empty array');
  else {
    (r.cases as unknown[]).forEach((c, i) => {
      if (!validCase(c, `$.cases[${i}]`, err)) casesOk = false;
    });
  }
  if (casesOk && typeof fingerprint !== 'string') {
    // Every case ran on the fingerprint's hardware renderer, except that the LAST case of an ABORTED run may
    // show the change that aborted it.
    const cases = r.cases as StressCaseRecord[];
    cases.forEach((c, i) => {
      if (c.gpuKind === null) return;
      if (c.gpuKind === 'hardware' && c.gpuRenderer === fingerprint.renderer) return;
      if (i === cases.length - 1 && r.complete === false && r.abortReason !== null) return;
      err(`$.cases[${i}].gpuRenderer: ran on ${c.gpuKind} ${String(c.gpuRenderer)}, not the fingerprint's renderer`);
    });
  }
  if (!Array.isArray(r.series)) err('$.series: expected an array');
  else if (casesOk) {
    // Compared field by field in a fixed order, so key order in the file does not matter but every value does.
    const expected = JSON.stringify(summarizeSeries(r.cases as StressCaseRecord[]).map(seriesFields));
    const stated = JSON.stringify((r.series as unknown[]).map((s) => (isRecord(s) ? seriesFields(s) : null)));
    if (expected !== stated) err('$.series: does not match the cases');
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, record: deepFreeze(r) as unknown as StressLadderRecord };
}

const SERIES_KEYS = [
  'filter',
  'radius',
  'largestCompletedPixels',
  'firstFailedPixels',
  'firstRefusedPixels',
  'stripsMissed',
];

/** A series as an ordered list of [key, value]; an unknown or missing key makes it differ from any computed one. */
function seriesFields(s: Readonly<Record<string, unknown>>): unknown {
  const extra = Object.keys(s).filter((key) => !SERIES_KEYS.includes(key));
  return [SERIES_KEYS.map((key) => [key, key in s ? s[key] : '<missing>']), extra];
}

const CASE_KEYS = [
  'filter',
  'radius',
  'label',
  'shape',
  'width',
  'height',
  'expect',
  'outcome',
  'wallMs',
  'peakRssMiB',
  'error',
  'gpuKind',
  'gpuRenderer',
];
const GPU_KINDS = ['hardware', 'software', 'virtual', 'unknown', 'none'];

function validCase(c: unknown, path: string, err: (m: string) => void): boolean {
  if (!isRecord(c)) {
    err(`${path}: not an object`);
    return false;
  }
  let ok = true;
  const bad = (m: string) => {
    err(`${path}.${m}`);
    ok = false;
  };
  for (const key of Object.keys(c)) if (!CASE_KEYS.includes(key)) bad(`${key}: unknown key`);
  for (const key of CASE_KEYS) if (!(key in c)) bad(`${key}: required`);
  if (!isText(c.filter) || !FILTER_ID.test(c.filter)) bad('filter: expected a filter id');
  if (!isInt(c.radius, 0, 10_000)) bad('radius: expected an integer in [0, 10000]');
  if (!isText(c.label, 64)) bad('label: expected a short label');
  if (c.shape !== 'square' && c.shape !== 'wide' && c.shape !== 'tall') bad('shape: expected square, wide or tall');
  if (!isInt(c.width, 1, 1_000_000) || !isInt(c.height, 1, 1_000_000)) bad('width/height: expected positive integers');
  if (c.shape === 'square' ? c.expect !== null : c.expect !== 'complete' && c.expect !== 'refuse')
    bad('expect: a square has none, a strip has complete or refuse');
  if (typeof c.outcome !== 'string' || !(STRESS_OUTCOMES as readonly string[]).includes(c.outcome))
    bad('outcome: unknown');
  if (!isMeasure(c.wallMs)) bad('wallMs: expected null or a non-negative number');
  if (!isMeasure(c.peakRssMiB)) bad('peakRssMiB: expected null or a non-negative number');
  if (c.error !== null && !(typeof c.error === 'string' && c.error.length <= MAX_ERROR_TEXT))
    bad(`error: expected null or text of at most ${MAX_ERROR_TEXT} characters`);
  if (c.outcome === 'completed' && c.error !== null) bad('error: a completed case has none');
  if (c.gpuKind !== null && !GPU_KINDS.includes(c.gpuKind as string)) bad('gpuKind: unknown');
  if (c.gpuKind === null ? c.gpuRenderer !== null : !(c.gpuRenderer === '' || isText(c.gpuRenderer)))
    bad('gpuRenderer: the renderer string read with gpuKind (null with null)');
  if (c.outcome === 'completed' && c.gpuKind === null) bad('gpuKind: a completed case read its renderer');
  return ok;
}

/** Serialize a record after validating it (two-space JSON, trailing newline). Throws when invalid. */
export function serializeStressLadderRecord(record: unknown): string {
  const checked = validateStressLadderRecord(record);
  if (!checked.ok) throw new Error(`invalid stress ladder record: ${checked.errors.join('; ')}`);
  return `${JSON.stringify(checked.record, null, 2)}\n`;
}
