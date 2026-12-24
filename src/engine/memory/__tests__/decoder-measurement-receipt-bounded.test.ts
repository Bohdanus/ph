import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeSyntheticPng } from '../decoder-qualification-fixture.ts';
import {
  DEFAULT_MAX_RECEIPT_BYTES,
  MAX_RECEIPT_BYTES_CEILING,
  RECEIPT_SCHEMA,
  buildSyntheticFixtureProof,
  parseReceipt,
  parseReceiptBounded,
  serializeReceipt,
  utf8LengthUpTo,
} from '../decoder-measurement-receipt.ts';

// PEWORK-334. `parseReceipt` gave the whole text to JSON.parse before any limit applied, and strings had no length
// budget. These tests drive the real parser with real receipts (a fixture proof built from a generated PNG, and a
// measurement) and prove the early refusals by spying on JSON.parse.

const FIXTURE = makeSyntheticPng({ width: 6, height: 5, pattern: 'gradient' });
const PROVENANCE = { tool: 'harness/test', runId: 'run-1', collectedAt: '2026-12-13T09:30:00.000Z' };
const proof = () => buildSyntheticFixtureProof(FIXTURE, PROVENANCE);

const measurement = () => ({
  ...proof(),
  kind: 'browser-measurement',
  environment: {
    browser: { name: 'chromium', version: '131.0.0.0' },
    build: 'b1',
    backend: 'webgl2',
    decoderPath: 'createImageBitmap',
  },
  phases: [{ name: 'decode', startMarker: 'a', endMarker: 'b' }],
  metrics: [{ name: 'resident', scope: 'process', unit: 'bytes', source: 'perf' }],
  repetitions: 1,
  runs: [{ run: 1, observations: [{ phase: 'decode', metric: 'resident', value: 5000 }] }],
  unobserved: [{ allocation: 'GPU upload copy', reason: 'no counter' }],
});

const bytesOf = (text: string) => new TextEncoder().encode(text).length;
const codeOf = (result: ReturnType<typeof parseReceiptBounded>) => (result.ok ? 'ok' : result.errors[0]!.code);

afterEach(() => vi.restoreAllMocks());

describe('utf8LengthUpTo agrees with TextEncoder and stops early', () => {
  const samples = [
    '',
    'a',
    'é',
    '€',
    '😀',
    'a😀b€é',
    '\\u00e9\\n"',
    '\ud800', // lone high surrogate: U+FFFD, three bytes
    '\udc00',
    '\ud800a',
    'a\ud800',
    '\udc00\ud800', // reversed pair: two lone surrogates
    '\ud83d\ude00\ud83d',
    '\ud800\udfff', // the last low surrogate
    '\udbff\udc00', // the last high surrogate and the first low
    '\ud7ff\ue000', // the units just outside the surrogate range
  ];
  it.each(samples.map((s) => [JSON.stringify(s), s] as const))('%s', (_label, text) => {
    const exact = bytesOf(text);
    expect(utf8LengthUpTo(text, 1_000_000)).toBe(exact);
    expect(utf8LengthUpTo(text, exact)).toBe(exact);
    if (exact > 0) expect(utf8LengthUpTo(text, exact - 1)).toBe(exact); // limit + 1
  });

  it('matches TextEncoder on random strings with every kind of unit', () => {
    let state = 12345;
    const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0);
    const pool = [0x41, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xffff];
    for (let n = 0; n < 300; n += 1) {
      const units = Array.from({ length: next() % 40 }, () => pool[next() % pool.length]!);
      const text = String.fromCharCode(...units);
      expect(utf8LengthUpTo(text, 10_000)).toBe(bytesOf(text));
    }
  });

  it('does not read a string longer than the limit (length alone decides)', () => {
    const text = 'x'.repeat(1000);
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    expect(utf8LengthUpTo(text, 10)).toBe(11);
    expect(charCodeAt).not.toHaveBeenCalled();
  });
});

describe('a bounded text: exact cap and cap + 1', () => {
  const padded = (filler: string, count: number) => {
    const receipt = { ...proof(), provenance: { ...PROVENANCE, tool: `harness/${filler.repeat(count)}` } };
    return serializeReceipt(receipt);
  };

  it.each([
    ['ASCII', 'x'],
    ['two-byte', 'é'],
    ['three-byte', '€'],
    ['four-byte (surrogate pair)', '😀'],
  ])('%s: accepted at exactly the cap, refused at one byte fewer', (_name, filler) => {
    const text = padded(filler, 40);
    const size = bytesOf(text);
    expect(codeOf(parseReceiptBounded(text, size))).toBe('ok');
    expect(codeOf(parseReceiptBounded(text, size - 1))).toBe('too-large');
  });

  it('JSON escapes count as their escaped length, not their decoded one', () => {
    const base = JSON.stringify(proof());
    const escaped = base.replace('harness/test', '\\u0068arness/test'); // 6 bytes for one decoded character
    expect(escaped.length).toBe(base.length + 5);
    expect(codeOf(parseReceiptBounded(escaped, escaped.length))).toBe('ok');
    expect(codeOf(parseReceiptBounded(escaped, escaped.length - 1))).toBe('too-large');
    expect(codeOf(parseReceiptBounded(base, base.length))).toBe('ok');
  });

  it('a cap measured in characters would be wrong: multi-byte text is judged by bytes', () => {
    const text = padded('€', 40);
    expect(text.length).toBeLessThan(bytesOf(text));
    expect(codeOf(parseReceiptBounded(text, text.length))).toBe('too-large');
  });
});

describe('refusals happen before JSON.parse', () => {
  it('an oversized text, a non-string, a bad limit and over-deep nesting never reach the parser', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const big = `{"x":"${'a'.repeat(5_000)}"}`;
    expect(parseReceiptBounded(big, 1000)).toMatchObject({ ok: false, errors: [{ code: 'too-large' }] });
    for (const bad of [undefined, null, 5, {}, [], Buffer.from('{}'), Symbol('x'), () => 0, 10n]) {
      expect(parseReceiptBounded(bad, 1000)).toMatchObject({ ok: false, errors: [{ code: 'type' }] });
    }
    for (const limit of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_RECEIPT_BYTES_CEILING + 1,
      '10' as never,
    ]) {
      expect(parseReceiptBounded('{}', limit)).toMatchObject({ ok: false, errors: [{ code: 'bad-limit' }] });
    }
    expect(parseReceiptBounded('['.repeat(200_000), 1_000_000)).toMatchObject({
      ok: false,
      errors: [{ code: 'too-deep' }],
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it('an in-limit text DOES reach the one existing parser (the spy proves the control)', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(codeOf(parseReceiptBounded(serializeReceipt(proof()), DEFAULT_MAX_RECEIPT_BYTES))).toBe('ok');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('a multi-megabyte string value is refused on length without scanning it', () => {
    const huge = `{"tool":"${'a'.repeat(3_000_000)}"}`;
    const started = performance.now();
    expect(codeOf(parseReceiptBounded(huge, 64 * 1024))).toBe('too-large');
    expect(performance.now() - started).toBeLessThan(2500);
  });

  it('nesting inside a string, with escaped quotes, is not counted as nesting', () => {
    const tool = `${'['.repeat(50)}\\"${'{'.repeat(50)}`;
    const text = JSON.stringify({ ...proof(), provenance: { ...PROVENANCE, tool } });
    expect(codeOf(parseReceiptBounded(text, DEFAULT_MAX_RECEIPT_BYTES))).toBe('ok');
  });

  it('nesting at the limit is left to the validator, one past it is refused early', () => {
    const nest = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    const parse = vi.spyOn(JSON, 'parse');
    // MAX_DEPTH (8) + 2 = 10 levels reach the parser, which then refuses the shape with its own code.
    expect(parseReceiptBounded(nest(10), 1000)).toMatchObject({ ok: false, errors: [{ code: 'not-plain' }] });
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parseReceiptBounded(nest(11), 1000)).toMatchObject({ ok: false, errors: [{ code: 'too-deep' }] });
    expect(parse).toHaveBeenCalledTimes(1);
  });
});

describe('valid bounded receipts are unchanged', () => {
  it.each([
    ['fixture proof', proof],
    ['measurement', measurement],
  ])('%s: serialize -> bounded parse -> serialize is the identical text, and equals parseReceipt', (_n, make) => {
    const text = serializeReceipt(make());
    const bounded = parseReceiptBounded(text, bytesOf(text));
    const plain = parseReceipt(text);
    expect(bounded).toEqual(plain);
    expect(bounded.ok && serializeReceipt(bounded.receipt)).toBe(text);
  });

  it('the default limit holds the largest plausible harness receipt (200 runs x 16 phases x 8 metrics) with room to spare', () => {
    const phases = Array.from({ length: 16 }, (_x, i) => ({
      name: `p${i}`,
      startMarker: `m${i}`,
      endMarker: `m${i + 1}`,
    }));
    const metrics = Array.from({ length: 8 }, (_x, i) => ({
      name: `m${i}`,
      scope: 'process',
      unit: 'bytes',
      source: 'performance.measureUserAgentSpecificMemory',
    }));
    const runs = Array.from({ length: 200 }, (_x, r) => ({
      run: r + 1,
      observations: phases.flatMap((p) =>
        metrics.map((m) => ({ phase: p.name, metric: m.name, value: 1_000_000 + r }))
      ),
    }));
    const text = serializeReceipt({ ...measurement(), phases, metrics, repetitions: 200, runs });
    expect(bytesOf(text) * 1.5).toBeLessThan(DEFAULT_MAX_RECEIPT_BYTES);
    expect(codeOf(parseReceiptBounded(text, DEFAULT_MAX_RECEIPT_BYTES))).toBe('ok');
  });

  it('parseReceipt itself is unchanged: it still has no size limit', () => {
    const text = serializeReceipt({ ...proof(), provenance: { ...PROVENANCE, tool: 'x'.repeat(200_000) } });
    expect(parseReceipt(text).ok).toBe(true);
    expect(codeOf(parseReceiptBounded(text, 100_000))).toBe('too-large');
  });
});

describe('an oversized valid-looking receipt cannot qualify, and error text stays bounded', () => {
  it('the same receipt is accepted under a sufficient limit and refused under a smaller one, with no receipt object', () => {
    const text = serializeReceipt({ ...proof(), provenance: { ...PROVENANCE, tool: 'x'.repeat(100_000) } });
    expect(parseReceiptBounded(text, MAX_RECEIPT_BYTES_CEILING).ok).toBe(true);
    const refusedResult = parseReceiptBounded(text, 50_000);
    expect(refusedResult.ok).toBe(false);
    expect('receipt' in refusedResult).toBe(false);
  });

  it('an enormous unknown key does not make the error enormous (path and message are clipped)', () => {
    const key = 'k'.repeat(300_000);
    const text = JSON.stringify({ ...proof(), [key]: 1 });
    const result = parseReceiptBounded(text, MAX_RECEIPT_BYTES_CEILING);
    expect(result.ok).toBe(false);
    for (const error of result.ok ? [] : result.errors) {
      expect(error.path.length).toBeLessThanOrEqual(203);
      expect(error.message.length).toBeLessThanOrEqual(203);
    }
    expect(result.ok ? [] : result.errors.map((e) => e.code)).toContain('unknown-key');
    // The unbounded entry point reports the whole key: that is the gap the clip closes.
    const plain = parseReceipt(text);
    expect(plain.ok ? 0 : Math.max(...plain.errors.map((e) => e.path.length))).toBeGreaterThan(300_000);
  });

  it('object nesting counts like array nesting', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(parseReceiptBounded(`${'{"a":'.repeat(11)}1${'}'.repeat(11)}`, 1000)).toMatchObject({
      ok: false,
      errors: [{ code: 'too-deep' }],
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it('messages that embed receipt values are clipped too, and never split a surrogate pair', () => {
    // The duplicate-phase message (`phase <name> appears twice`) embeds the phase name.
    const name = `${'x'.repeat(193)}😀tail`; // after the 6-unit prefix "phase ", the pair sits at units 199-200
    const phases = [
      { name, startMarker: 'm0', endMarker: 'm1' },
      { name, startMarker: 'm1', endMarker: 'm2' },
    ];
    const text = JSON.stringify({ ...proof(), phases });
    const plain = parseReceipt(text);
    const embedded = plain.ok ? [] : plain.errors.filter((e) => e.message.includes('tail'));
    expect(embedded.length).toBeGreaterThan(0); // the control: the unbounded entry point does embed the whole name
    const result = parseReceiptBounded(text, 100_000);
    expect(result.ok).toBe(false);
    const messages = result.ok ? [] : result.errors.map((e) => e.message);
    expect(messages.some((m) => m.endsWith('...'))).toBe(true);
    for (const message of messages) {
      expect(message.length).toBeLessThanOrEqual(203);
      expect(message).not.toContain('tail');
      expect(message).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    }
  });

  it('broken JSON inside the limit is a clipped json refusal, not a throw', () => {
    const result = parseReceiptBounded(`{"a":${'x'.repeat(1000)}`, 10_000);
    expect(result).toMatchObject({ ok: false, errors: [{ code: 'json' }] });
    expect(result.ok ? 0 : result.errors[0]!.message.length).toBeLessThanOrEqual(203);
  });

  it('text is passed on exactly as given: whitespace JSON does not allow stays a json refusal, as in parseReceipt', () => {
    const text = serializeReceipt(proof());
    for (const wrapped of [`\u00a0${text}`, `${text}\u2028`, `\ufeff${text}`]) {
      expect(parseReceiptBounded(wrapped, 1_000_000)).toEqual(parseReceipt(wrapped));
      expect(codeOf(parseReceiptBounded(wrapped, 1_000_000))).toBe('json');
    }
  });

  it('a wrong-schema text inside the limit keeps the existing validator verdicts', () => {
    const wrong = JSON.stringify({ ...proof(), schema: 'nope/1' });
    expect(parseReceiptBounded(wrong, 100_000)).toEqual(parseReceipt(wrong));
    expect(RECEIPT_SCHEMA).toBe('ph.decoder-measurement-receipt/1');
  });
});
