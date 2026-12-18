import { describe, expect, it } from 'vitest';

import { FILTER_QUALIFICATION_SPECS } from '../filter-qualification.ts';
import {
  buildQualificationReceipt,
  MAX_QUALIFICATION_RECEIPT_BYTES,
  parseProbeAnnotation,
  parseQualificationReceipt,
  parseQualificationReceiptFileName,
  qualificationReceiptFileName,
  QUALIFICATION_RECEIPT_SCHEMA,
  readPlainData,
  serializeQualificationReceipt,
  validateQualificationReceipt,
  verifyQualificationReceipt,
  type ProbeRecord,
} from '../gpu-qualification-receipt.ts';

const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';
const SWIFTSHADER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

/** A receipt written out by hand: every value literal, nothing computed by the module under test. */
function goodReceipt(): Record<string, any> {
  return {
    schema: 'ph.gpu-qualification-receipt/1',
    suite: 'filters',
    surfaceDigest: DIGEST,
    git: { commit: '1'.repeat(40), tree: '2'.repeat(40), clean: true },
    ranAt: '2026-12-18T12:00:00.000Z',
    machine: {
      label: 'owner-laptop',
      os: 'darwin 25.2.0',
      arch: 'arm64',
      cpu: 'Apple M3 Pro',
      logicalCpus: 12,
      memGiB: 18,
    },
    gpu: {
      kind: 'hardware',
      vendor: 'Google Inc. (Apple)',
      renderer: M3,
      unmasked: true,
      angleBackend: 'metal',
      driver: 'Unspecified Version',
      maxTextureSize: 16384,
    },
    browser: { product: 'chrome', version: '158.0.8127.108', userAgent: 'Mozilla/5.0 Chrome/158', headless: true },
    command: 'npm run qualify:filters:local',
    specs: FILTER_QUALIFICATION_SPECS.map((file) => ({ file, passed: 2, failed: 0, skipped: 0, flaky: 0 })),
    // Two tests per spec, as `specs` above says.
    totals: { passed: 2 * FILTER_QUALIFICATION_SPECS.length, failed: 0, skipped: 0, flaky: 0 },
    runErrors: 0,
    resultsDigest: 'c'.repeat(64),
  };
}

const codes = (value: unknown) => {
  const result = validateQualificationReceipt(value);
  return result.ok ? [] : result.errors.map((e) => `${e.path} ${e.code}`);
};
const expected = { surfaceDigest: DIGEST, requiredSpecs: FILTER_QUALIFICATION_SPECS };

describe('validateQualificationReceipt: a good receipt', () => {
  it('passes, and comes back deep-frozen and detached from the input', () => {
    const input = goodReceipt();
    const result = validateQualificationReceipt(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.receipt.schema).toBe(QUALIFICATION_RECEIPT_SCHEMA);
    expect(Object.isFrozen(result.receipt)).toBe(true);
    expect(Object.isFrozen(result.receipt.gpu)).toBe(true);
    expect(Object.isFrozen(result.receipt.specs[0])).toBe(true);
    input.gpu.renderer = SWIFTSHADER;
    expect(result.receipt.gpu.renderer).toBe(M3);
  });

  it('verifies against the current digest and the full spec list', () => {
    expect(verifyQualificationReceipt(goodReceipt(), expected).ok).toBe(true);
  });
});

describe('validateQualificationReceipt: each rule refuses on its own', () => {
  const cases: Array<[string, (r: Record<string, any>) => void, string]> = [
    [
      'a software renderer',
      (r) => ((r.gpu.renderer = SWIFTSHADER), (r.gpu.angleBackend = 'vulkan'), (r.gpu.driver = 'SwiftShader driver')),
      '$.gpu not-hardware',
    ],
    [
      'a stored hardware kind beside a software string',
      (r) => (r.gpu.renderer = 'Google SwiftShader'),
      '$.gpu not-hardware',
    ],
    ['a masked renderer', (r) => (r.gpu.unmasked = false), '$.gpu not-hardware'],
    [
      'a virtual GPU',
      (r) => (r.gpu.renderer = 'ANGLE (Apple, ANGLE Metal Renderer: Apple Paravirtual device, Unspecified Version)'),
      '$.gpu not-hardware',
    ],
    ['a stored kind that is not hardware', (r) => (r.gpu.kind = 'software'), '$.gpu.kind inconsistent'],
    [
      'a backend that the renderer does not name',
      (r) => (r.gpu.angleBackend = 'd3d11'),
      '$.gpu.angleBackend inconsistent',
    ],
    ['a driver that the renderer does not name', (r) => (r.gpu.driver = 'v1'), '$.gpu.driver inconsistent'],
    ['a failed test', (r) => ((r.specs[0].failed = 1), (r.totals.failed = 1)), '$.specs[0] not-clean-run'],
    ['a flaky test', (r) => ((r.specs[1].flaky = 1), (r.totals.flaky = 1)), '$.specs[1] not-clean-run'],
    ['a skipped test', (r) => ((r.specs[2].skipped = 1), (r.totals.skipped = 1)), '$.specs[2] not-clean-run'],
    ['a skipped total alone', (r) => (r.totals.skipped = 1), '$.totals not-clean-run'],
    ['a spec that ran nothing', (r) => ((r.specs[0].passed = 0), (r.totals.passed = 14)), '$.specs[0] not-clean-run'],
    ['a total that is not the sum', (r) => (r.totals.passed = 15), '$.totals.passed inconsistent'],
    ['a top-level run error', (r) => (r.runErrors = 1), '$.runErrors not-clean-run'],
    ['a dirty tree', (r) => (r.git.clean = false), '$.git.clean dirty-tree'],
    ['a wrong schema', (r) => (r.schema = 'ph.gpu-qualification-receipt/2'), '$.schema schema'],
    ['a wrong suite', (r) => (r.suite = 'export'), '$.suite schema'],
    ['an unknown top-level key', (r) => (r.note = 'trust me'), '$.note unknown-key'],
    ['a missing key', (r) => delete r.resultsDigest, '$.resultsDigest missing'],
    ['an upper-case digest', (r) => (r.surfaceDigest = 'A'.repeat(64)), '$.surfaceDigest format'],
    ['a short commit', (r) => (r.git.commit = '1'.repeat(12)), '$.git.commit format'],
    ['a local time', (r) => (r.ranAt = '2026-12-18T12:00:00+01:00'), '$.ranAt format'],
    ['an impossible time', (r) => (r.ranAt = '2026-13-45T99:00:00Z'), '$.ranAt format'],
    ['a bad label', (r) => (r.machine.label = 'Owner Laptop'), '$.machine.label format'],
    ['a fractional count', (r) => (r.specs[0].passed = 1.5), '$.specs[0].passed type'],
    ['a negative count', (r) => (r.specs[0].passed = -1), '$.specs[0].passed range'],
    ['a spec outside e2e/', (r) => (r.specs[0].file = 'src/x.spec.ts'), '$.specs[0].file format'],
    ['a traversal spec path', (r) => (r.specs[0].file = 'e2e/../x.spec.ts'), '$.specs[0].file format'],
    ['unsorted specs', (r) => r.specs.reverse(), '$.specs[1].file order'],
    ['a duplicate spec', (r) => (r.specs[1].file = r.specs[0].file), '$.specs[1].file order'],
    ['no specs', (r) => ((r.specs = []), (r.totals.passed = 0)), '$.specs range'],
    ['a padded string', (r) => (r.machine.cpu = ' Apple M3 Pro'), '$.machine.cpu type'],
    ['a non-numeric browser version', (r) => (r.browser.version = 'latest'), '$.browser.version format'],
    ['zero memory', (r) => (r.machine.memGiB = 0), '$.machine.memGiB range'],
    ['an absurd texture size', (r) => (r.gpu.maxTextureSize = 1 << 20), '$.gpu.maxTextureSize range'],
  ];
  for (const [name, mutate, code] of cases) {
    it(`refuses ${name}`, () => {
      const receipt = goodReceipt();
      mutate(receipt);
      expect(codes(receipt)).toContain(code);
    });
  }
});

describe('verifyQualificationReceipt', () => {
  it('refuses a receipt for another file set: staleness is by digest, not age', () => {
    const result = verifyQualificationReceipt(goodReceipt(), { ...expected, surfaceDigest: OTHER_DIGEST });
    expect(result).toMatchObject({ ok: false, errors: [{ code: 'stale-digest' }] });
  });

  it('accepts an old receipt for the same file set: there is no age limit', () => {
    const old = { ...goodReceipt(), ranAt: '2020-01-01T00:00:00Z' };
    expect(verifyQualificationReceipt(old, expected).ok).toBe(true);
  });

  it('refuses a receipt that did not run a required spec', () => {
    const receipt = goodReceipt();
    receipt.specs = receipt.specs.filter((s: { file: string }) => s.file !== 'e2e/filter-pixel-cap.spec.ts');
    receipt.totals.passed -= 2;
    const result = verifyQualificationReceipt(receipt, expected);
    expect(result).toMatchObject({
      ok: false,
      errors: [{ code: 'missing-spec', message: 'e2e/filter-pixel-cap.spec.ts did not run' }],
    });
  });

  it('says an invalid receipt is also stale when its digest differs', () => {
    const receipt = { ...goodReceipt(), surfaceDigest: OTHER_DIGEST, runErrors: 1 };
    const result = verifyQualificationReceipt(receipt, expected);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toEqual(['not-clean-run', 'stale-digest']);
  });

  it('refuses a missing expectation instead of passing', () => {
    expect(verifyQualificationReceipt(goodReceipt(), { surfaceDigest: 'x', requiredSpecs: ['e2e/a'] })).toMatchObject({
      ok: false,
      errors: [{ code: 'bad-expectation' }],
    });
    expect(verifyQualificationReceipt(goodReceipt(), { surfaceDigest: DIGEST, requiredSpecs: [] })).toMatchObject({
      ok: false,
    });
    expect(verifyQualificationReceipt(goodReceipt(), null as never)).toMatchObject({ ok: false });
  });

  it('never throws on a throwing Proxy', () => {
    const proxy = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('boom');
        },
        getOwnPropertyDescriptor: () => {
          throw new Error('boom');
        },
      }
    );
    expect(() => verifyQualificationReceipt(proxy, expected)).not.toThrow();
    expect(verifyQualificationReceipt(proxy, expected).ok).toBe(false);
  });
});

describe('hostile input', () => {
  it('reads a getter once at most, and refuses it as not plain', () => {
    let reads = 0;
    const receipt = goodReceipt();
    Object.defineProperty(receipt, 'surfaceDigest', {
      enumerable: true,
      get: () => {
        reads += 1;
        return DIGEST;
      },
    });
    expect(codes(receipt)).toEqual(['$.surfaceDigest not-plain']);
    expect(reads).toBe(0);
  });

  it.each([
    ['a class instance', () => new (class Receipt {})()],
    ['a Date', () => new Date()],
    ['a symbol key', () => ({ ...goodReceipt(), [Symbol('x')]: 1 })],
    // eslint-disable-next-line no-sparse-arrays -- a hole is the hostile input under test
    ['a hole', () => ({ ...goodReceipt(), specs: [, ...goodReceipt().specs] })],
    ['a function', () => ({ ...goodReceipt(), command: () => 'x' })],
    ['a bigint', () => ({ ...goodReceipt(), runErrors: 0n })],
    ['undefined', () => ({ ...goodReceipt(), runErrors: undefined })],
    ['a long array', () => ({ ...goodReceipt(), specs: new Array(65).fill(goodReceipt().specs[0]) })],
  ])('refuses %s', (_, make) => {
    expect(codes(make())[0]).toMatch(/not-plain|not-object/);
  });

  it('refuses a nesting bomb without recursing far', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 10_000; i += 1) deep = [deep];
    expect(codes({ ...goodReceipt(), command: deep })[0]).toMatch(/not-plain/);
  });

  it('treats __proto__ as an ordinary unknown key', () => {
    const receipt = JSON.parse(JSON.stringify(goodReceipt()).replace('{', '{"__proto__":{"x":1},'));
    expect(codes(receipt)).toContain('$.__proto__ unknown-key');
  });

  it('clips enormous paths and messages', () => {
    const receipt = { ...goodReceipt(), ['k'.repeat(10_000)]: 1 };
    const result = validateQualificationReceipt(receipt);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    for (const e of result.errors) {
      expect(e.path.length).toBeLessThanOrEqual(203);
      expect(e.message.length).toBeLessThanOrEqual(203);
    }
  });

  it('readPlainData refuses negative zero, non-finite numbers and (when bounded) long strings', () => {
    const limits = { maxDepth: 4, maxNodes: 10, maxArray: 10 };
    expect(readPlainData({ a: -0 }, limits)).toEqual({ ok: false, path: '$.a', message: 'negative zero' });
    expect(readPlainData([Number.NaN], limits)).toEqual({ ok: false, path: '$[0]', message: 'a non-finite number' });
    expect(readPlainData({ a: -Infinity }, limits).ok).toBe(false);
    expect(readPlainData({ a: 0, b: 'x'.repeat(9) }, { ...limits, maxString: 9 }).ok).toBe(true);
    expect(readPlainData({ b: 'x'.repeat(10) }, { ...limits, maxString: 9 })).toEqual({
      ok: false,
      path: '$.b',
      message: 'a string longer than 9',
    });
    expect(
      verifyQualificationReceipt(JSON.parse(JSON.stringify(goodReceipt()).replace('"runErrors":0', '"runErrors":-0')), {
        surfaceDigest: goodReceipt().surfaceDigest,
        requiredSpecs: [],
      }).ok
    ).toBe(false);
  });

  it('readPlainData never throws', () => {
    const proxy = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('boom');
        },
      }
    );
    expect(readPlainData(proxy, { maxDepth: 4, maxNodes: 10, maxArray: 10 })).toEqual({
      ok: false,
      path: '$',
      message: 'the value could not be read safely',
    });
  });
});

describe('text in and out', () => {
  it('round-trips canonically: sorted keys, two spaces, a trailing newline, stable', () => {
    const text = serializeQualificationReceipt(goodReceipt());
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.indexOf('"browser"')).toBeLessThan(text.indexOf('"command"'));
    expect(text.indexOf('"command"')).toBeLessThan(text.indexOf('"git"'));
    const again = parseQualificationReceipt(text);
    expect(again.ok).toBe(true);
    expect(serializeQualificationReceipt(again.ok ? again.receipt : null)).toBe(text);
  });

  it('refuses to serialize an invalid receipt', () => {
    expect(() => serializeQualificationReceipt({ ...goodReceipt(), runErrors: 1 })).toThrow(/runErrors not-clean-run/);
  });

  it('bounds the text before parsing it', () => {
    expect(parseQualificationReceipt(7 as never)).toMatchObject({ ok: false, errors: [{ code: 'type' }] });
    expect(parseQualificationReceipt('{', 10)).toMatchObject({ ok: false, errors: [{ code: 'json' }] });
    expect(parseQualificationReceipt('x'.repeat(11), 10)).toMatchObject({ ok: false, errors: [{ code: 'too-large' }] });
    // Ten characters, but more than ten UTF-8 bytes.
    expect(parseQualificationReceipt('"éééééééé"', 10)).toMatchObject({ ok: false, errors: [{ code: 'too-large' }] });
    for (const bad of [0, -1, 1.5, MAX_QUALIFICATION_RECEIPT_BYTES + 1])
      expect(parseQualificationReceipt('{}', bad)).toMatchObject({ ok: false, errors: [{ code: 'bad-limit' }] });
  });
});

describe('file names', () => {
  it('is <digest>.<label>.json, and only that parses back', () => {
    expect(qualificationReceiptFileName(DIGEST, 'gpu-box-1')).toBe(`${DIGEST}.gpu-box-1.json`);
    expect(parseQualificationReceiptFileName(`${DIGEST}.gpu-box-1.json`)).toEqual({
      surfaceDigest: DIGEST,
      label: 'gpu-box-1',
    });
    expect(qualificationReceiptFileName('x', 'gpu-box-1')).toBeNull();
    expect(qualificationReceiptFileName(DIGEST, 'GPU')).toBeNull();
    for (const bad of [
      `${DIGEST}.json`,
      `${DIGEST}.a.b.json`,
      `${DIGEST}.-a.json`,
      `../${DIGEST}.a.json`,
      'waivers.log',
      7,
    ])
      expect(parseQualificationReceiptFileName(bad)).toBeNull();
  });
});

describe('buildQualificationReceipt and parseProbeAnnotation', () => {
  const probe: ProbeRecord = {
    available: true,
    unmasked: true,
    vendor: 'Google Inc. (Apple)',
    renderer: M3,
    maxTextureSize: 16384,
    browserVersion: '158.0.8127.108',
    userAgent: 'Mozilla/5.0 Chrome/158',
    headless: true,
  };
  const parts = () => {
    const r = goodReceipt();
    return {
      surfaceDigest: r.surfaceDigest,
      git: r.git,
      ranAt: r.ranAt,
      machine: r.machine,
      probe,
      command: r.command,
      specs: r.specs,
      totals: r.totals,
      runErrors: 0,
      resultsDigest: r.resultsDigest,
    };
  };

  it('builds the hand-written receipt exactly from the parts and a hardware probe', () => {
    const built = buildQualificationReceipt(parts());
    expect(built.ok).toBe(true);
    expect(JSON.parse(JSON.stringify(built.ok ? built.receipt : null))).toEqual(goodReceipt());
  });

  it('refuses to build on a software probe', () => {
    const built = buildQualificationReceipt({ ...parts(), probe: { ...probe, renderer: SWIFTSHADER } });
    expect(built).toMatchObject({ ok: false });
    expect(built.ok ? [] : built.errors.map((e) => e.code)).toContain('not-hardware');
  });

  it('refuses to build with no context', () => {
    const built = buildQualificationReceipt({ ...parts(), probe: { ...probe, available: false } });
    expect(built.ok ? [] : built.errors.map((e) => e.code)).toContain('not-hardware');
  });

  it('parses the probe text strictly', () => {
    expect(parseProbeAnnotation(JSON.stringify(probe))).toEqual({ ok: true, probe });
    expect(parseProbeAnnotation('nope')).toEqual({ ok: false, reason: 'the probe text is not JSON' });
    expect(parseProbeAnnotation('[]')).toEqual({ ok: false, reason: 'the probe text is not an object' });
    expect(parseProbeAnnotation(JSON.stringify({ ...probe, headless: 'yes' }))).toEqual({
      ok: false,
      reason: 'probe headless is not a boolean',
    });
    expect(parseProbeAnnotation(JSON.stringify({ ...probe, maxTextureSize: '16384' }))).toMatchObject({ ok: false });
    expect(parseProbeAnnotation(JSON.stringify({ ...probe, renderer: 1 }))).toMatchObject({ ok: false });
    expect(parseProbeAnnotation(' '.repeat(16 * 1024 + 1))).toEqual({ ok: false, reason: 'no bounded probe text' });
  });
});
