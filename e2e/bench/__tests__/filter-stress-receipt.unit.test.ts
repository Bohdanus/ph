import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  DIAGNOSTICS_KEY,
  FINGERPRINT_KEYS,
  MAX_DIAGNOSTICS_BYTES,
  fingerprintFromObservation,
  fingerprintKey,
  MIN_REPETITIONS,
  passingCasesAreEvidence,
  readFingerprint,
  receiptOutcome,
  serializeStressReceipt,
  STRESS_CASE_KEYS,
  STRESS_PHASES,
  STRESS_RECEIPT_KEYS,
  STRESS_RECEIPT_OUTCOMES,
  STRESS_RECEIPT_SCHEMA,
  validateStressReceipt,
  withoutDiagnostics,
  type FilterHardwareFingerprint,
} from '../filter-stress-receipt';

const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';

const fingerprint: FilterHardwareFingerprint = {
  renderer: M3,
  gpuVendor: 'Google Inc. (Apple)',
  driver: 'metal Unspecified Version',
  browserBuild: 'Chrome 158.0.8127.108',
  deviceMemory: 8,
  hardwareConcurrency: 12,
  os: 'macOS 26.2.0',
};

const passCase = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'blur.gaussian',
  version: 2,
  params: { radius: 16 },
  width: 5000,
  height: 5000,
  hasSelection: false,
  stackLength: 1,
  phase: 'apply',
  outcome: 'pass',
  repetitions: 3,
  processorMs: 412.5,
  plannedGpuBytes: 500_000_000,
  plannedCpuBytes: 200_000_000,
  ...overrides,
});

const receipt = (overrides: Record<string, unknown> = {}) => ({
  schema: 'ph.filter-stress-receipt/1',
  runId: 'laptop-2026-12-18',
  gitSha: '1'.repeat(40),
  fingerprint,
  cases: [passCase('a'), passCase('b', { outcome: 'crash', processorMs: null, width: 8000, height: 8000 })],
  ...overrides,
});

const reason = (value: unknown) => {
  const result = validateStressReceipt(value);
  return result.ok ? null : result.reason;
};

describe('the mirrored PEWORK-1028 schema (pinned field names, so a later slice can unify the two)', () => {
  it('has the schema id and top-level keys of 1028 readFilterStressReceipt', () => {
    expect(STRESS_RECEIPT_SCHEMA).toBe('ph.filter-stress-receipt/1');
    expect([...STRESS_RECEIPT_KEYS]).toEqual(['schema', 'runId', 'gitSha', 'fingerprint', 'cases']);
  });

  it('has the 14 case fields of 1028 CASE_KEYS, in its order', () => {
    expect([...STRESS_CASE_KEYS]).toEqual([
      'id',
      'type',
      'version',
      'params',
      'width',
      'height',
      'hasSelection',
      'stackLength',
      'phase',
      'outcome',
      'repetitions',
      'processorMs',
      'plannedGpuBytes',
      'plannedCpuBytes',
    ]);
  });

  it('has the 7 fingerprint fields, phases, outcomes and minimum repetitions of 1028', () => {
    expect([...FINGERPRINT_KEYS]).toEqual([
      'renderer',
      'gpuVendor',
      'driver',
      'browserBuild',
      'os',
      'deviceMemory',
      'hardwareConcurrency',
    ]);
    expect([...STRESS_PHASES]).toEqual(['preview', 'apply', 'undo', 'redo']);
    expect([...STRESS_RECEIPT_OUTCOMES]).toEqual([
      'pass',
      'crash',
      'context-lost',
      'out-of-memory',
      'timeout',
      'refused',
    ]);
    expect(MIN_REPETITIONS).toBe(3);
  });

  it('allows only `diagnostics` beyond the required keys, at the receipt level and per case', () => {
    expect(DIAGNOSTICS_KEY).toBe('diagnostics');
    expect(MAX_DIAGNOSTICS_BYTES).toBe(65_536);
  });
});

describe('validateStressReceipt', () => {
  it('accepts a receipt of exactly the mirrored shape, frozen', () => {
    const result = validateStressReceipt(receipt());
    expect(result.ok).toBe(true);
    expect(result.ok && Object.isFrozen(result.receipt.cases[0]!.params)).toBe(true);
    expect(JSON.parse(serializeStressReceipt(receipt()))).toEqual(receipt());
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['an extra top-level key (the qualifier refuses it)', { series: [] }, 'unknown key series'],
    ['a missing top-level key', { runId: undefined }, 'not plain data'],
    ['another schema', { schema: 'ph.filter-stress-ladder/1' }, 'schema must be ph.filter-stress-receipt/1'],
    ['a short sha', { gitSha: 'abc' }, 'gitSha must be 40 lowercase hex digits'],
    ['a 64-digit sha (1028 takes 40 only)', { gitSha: '1'.repeat(64) }, 'gitSha must be 40 lowercase hex digits'],
    ['no cases', { cases: [] }, 'cases must list at least one case'],
    ['a repeated case id', { cases: [passCase('a'), passCase('a')] }, 'cases[1].id repeats a'],
    ['an extra case key', { cases: [{ ...passCase('a'), wallMs: 1 }] }, 'cases[0]: unknown key wallMs'],
    [
      'a missing case key',
      { cases: [(({ plannedCpuBytes: _, ...rest }) => rest)(passCase('a'))] },
      'cases[0]: missing plannedCpuBytes',
    ],
    [
      'a pass with no time',
      { cases: [passCase('a', { processorMs: null })] },
      'cases[0] passed but has no processor time',
    ],
    ['a kernel phase', { cases: [passCase('a', { phase: 'kernel' })] }, 'cases[0].phase is not a known phase'],
    [
      'a ladder outcome',
      { cases: [passCase('a', { outcome: 'completed' })] },
      'cases[0].outcome is not a known outcome',
    ],
    ['version 3', { cases: [passCase('a', { version: 3 })] }, 'cases[0].version must be 1 or 2'],
    [
      'zero repetitions',
      { cases: [passCase('a', { repetitions: 0 })] },
      'cases[0].repetitions must be a positive safe integer',
    ],
    [
      'fractional bytes',
      { cases: [passCase('a', { plannedGpuBytes: 1.5 })] },
      'cases[0].plannedGpuBytes and plannedCpuBytes must be non-negative safe integers',
    ],
    [
      'a non-numeric param',
      { cases: [passCase('a', { params: { radius: '16' } })] },
      'cases[0].params.radius must be a finite number',
    ],
    ['a malformed type', { cases: [passCase('a', { type: 'Gaussian Blur' })] }, 'cases[0].type is not a filter type'],
    [
      'a software renderer',
      { fingerprint: { ...fingerprint, renderer: 'Google SwiftShader' } },
      'fingerprint.renderer classifies as software (software-name), not hardware',
    ],
    [
      'a virtual renderer',
      {
        fingerprint: {
          ...fingerprint,
          renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple Paravirtual device, Unspecified Version)',
        },
      },
      'fingerprint.renderer classifies as virtual (virtual-name), not hardware',
    ],
    [
      'a placeholder field',
      { fingerprint: { ...fingerprint, os: 'unknown' } },
      'fingerprint.os is a placeholder, not identified hardware',
    ],
    [
      'no deviceMemory',
      { fingerprint: { ...fingerprint, deviceMemory: 0 } },
      'fingerprint.deviceMemory must be a positive number of GiB',
    ],
    ['an extra fingerprint field', { fingerprint: { ...fingerprint, cpu: 'M3' } }, 'fingerprint: unknown key cpu'],
  ])('refuses %s', (_, overrides, message) => {
    expect(reason(receipt(overrides))).toContain(message);
  });

  it('accepts diagnostics at the receipt level and per case, and strips them for the pre-amendment reader', () => {
    const value = receipt({
      diagnostics: { gpuProcessRssMiB: [512, 640], longTasks: 3 },
      cases: [passCase('a', { diagnostics: { wallMs: 900, rendererRssPeakMiB: 1400 } })],
    });
    const result = validateStressReceipt(value);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const stripped = withoutDiagnostics(result.receipt);
    expect('diagnostics' in stripped).toBe(false);
    expect('diagnostics' in stripped.cases[0]!).toBe(false);
    expect(Object.keys(stripped.cases[0]!)).toEqual([...STRESS_CASE_KEYS]);
    expect(validateStressReceipt(stripped).ok).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['receipt diagnostics that are an array', { diagnostics: [1] }, 'receipt.diagnostics must be an object'],
    [
      'case diagnostics that are a number',
      { cases: [passCase('a', { diagnostics: 3 })] },
      'cases[0].diagnostics must be an object',
    ],
    [
      'oversized diagnostics',
      { diagnostics: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'x'.repeat(400)])) },
      'receipt.diagnostics is over 65536 bytes',
    ],
  ])('refuses %s', (_, overrides, message) => {
    expect(reason(receipt(overrides))).toContain(message);
  });

  it('records a studio-filter failure without attributing it to GPU memory', () => {
    const studio = (outcome: string) =>
      passCase('median', {
        type: 'noise.median',
        params: { radius: 100 },
        outcome,
        processorMs: null,
        plannedGpuBytes: 0,
      });
    for (const outcome of ['crash', 'timeout', 'out-of-memory', 'refused'])
      expect(reason(receipt({ cases: [studio(outcome)] }))).toBeNull();
    expect(reason(receipt({ cases: [studio('context-lost')] }))).toBe(
      'cases[0] has no GPU form (plannedGpuBytes 0) and cannot lose a GPU context'
    );
  });

  it('refuses what 1028 plainCopy refuses: a string over 512, a non-finite number, negative zero', () => {
    expect(reason(receipt({ runId: 'r'.repeat(512) }))).toBeNull();
    expect(reason(receipt({ runId: 'r'.repeat(513) }))).toMatch(/\$\.runId: a string longer than 512/);
    expect(reason(receipt({ diagnostics: { note: 'n'.repeat(513) } }))).toMatch(/a string longer than 512/);
    expect(reason(receipt({ cases: [passCase('a', { processorMs: Number.POSITIVE_INFINITY })] }))).toMatch(
      /a non-finite number/
    );
    expect(reason(receipt({ cases: [passCase('a', { params: { radius: -0 } })] }))).toMatch(/negative zero/);
    expect(reason(receipt({ diagnostics: { depth: { a: { b: { c: { d: 1 } } } } } }))).toBeNull();
  });

  it('never throws on hostile input', () => {
    expect(reason(null)).toBe('the receipt must be an object');
    expect(reason(Object.defineProperty(receipt(), 'runId', { enumerable: true, get: () => 'x' }))).toMatch(/accessor/);
    expect(
      reason(
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error('x');
            },
          }
        )
      )
    ).toMatch(/could not be read/);
  });

  it('passing cases are evidence only with at least 3 repetitions each', () => {
    const ok = validateStressReceipt(receipt());
    const thin = validateStressReceipt(receipt({ cases: [passCase('a', { repetitions: 2 })] }));
    const none = validateStressReceipt(receipt({ cases: [passCase('a', { outcome: 'crash', processorMs: null })] }));
    expect(ok.ok && passingCasesAreEvidence(ok.receipt)).toBe(true);
    expect(thin.ok && passingCasesAreEvidence(thin.receipt)).toBe(false);
    expect(none.ok && passingCasesAreEvidence(none.receipt)).toBe(false);
  });
});

describe('fingerprintFromObservation', () => {
  const seen = {
    gpuVendor: 'Google Inc. (Apple)',
    renderer: M3,
    unmasked: true,
    browserFullVersion: '158.0.8127.108',
    platform: 'macOS',
    platformVersion: '26.2.0',
    deviceMemory: 8,
    hardwareConcurrency: 12,
  };

  it('formats the agreed text fields', () => {
    expect(fingerprintFromObservation(seen)).toEqual(fingerprint);
  });

  it('names a non-ANGLE driver "native"', () => {
    expect(fingerprintFromObservation({ ...seen, renderer: 'Apple M3 Pro' })).toMatchObject({ driver: 'native' });
  });

  it.each([
    ['a masked renderer', { unmasked: false }, /unknown \(masked\)/],
    ['a software renderer', { renderer: 'llvmpipe (LLVM 15)' }, /software/],
    ['no full version', { browserFullVersion: undefined }, /full version/],
    ['a junk version', { browserFullVersion: 'latest' }, /full version/],
    ['no platform version', { platformVersion: '' }, /platformVersion/],
    ['no deviceMemory', { deviceMemory: undefined }, /deviceMemory/],
  ])('refuses %s', (_, change, message) => {
    expect(fingerprintFromObservation({ ...seen, ...change })).toMatch(message);
  });

  it('never throws on a non-object', () => {
    expect(typeof fingerprintFromObservation(null as never)).toBe('string');
  });
});

describe('fingerprintKey and readFingerprint', () => {
  it('is the SHA-256 of the fields in their fixed order, whatever the key order', () => {
    const text = JSON.stringify(FINGERPRINT_KEYS.map((key) => [key, fingerprint[key]]));
    expect(fingerprintKey(fingerprint)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
    const reordered = Object.fromEntries(Object.entries(fingerprint).reverse()) as FilterHardwareFingerprint;
    expect(fingerprintKey(reordered)).toBe(fingerprintKey(fingerprint));
    expect(fingerprintKey({ ...fingerprint, browserBuild: 'Chrome 159.0.1.1' })).not.toBe(fingerprintKey(fingerprint));
  });

  it('reads a hardware fingerprint', () => {
    expect(readFingerprint(fingerprint)).toBe(fingerprint);
    expect(readFingerprint(7)).toBe('fingerprint must be an object');
  });
});

describe('receiptOutcome', () => {
  it.each([
    ['completed', null, 'pass'],
    ['crashed', 'page crashed', 'crash'],
    ['context-lost', 'context lost', 'context-lost'],
    ['timeout', 'timeout after 1 ms', 'timeout'],
    ['over-ceiling', 'peak RSS', 'out-of-memory'],
    ['refused', 'FilterGpuUnavailableError[out-of-memory]: The GPU ran out of memory during the run', 'out-of-memory'],
    ['refused', 'FilterShaderError: WebGL error 0x505 while filtering', 'out-of-memory'],
    ['refused', 'FilterShaderError: Framebuffer incomplete (0x8cd6)', 'refused'],
    ['refused', 'over MAX_TEXTURE_SIZE', 'refused'],
    ['error', 'TypeError', null],
  ] as const)('%s (%s) -> %s', (outcome, error, expected) => {
    expect(receiptOutcome(outcome, error)).toBe(expected);
  });
});
