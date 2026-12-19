// REVIEW (PEWORK-1029): proposed test, NEW FILE.
// Paste location: src/engine/verification/__tests__/gpu-qualification-receipt.boundaries.review.test.ts
// Passes at HEAD 08f7ca484-era main (007517dae). Each test names the mutant of gpu-qualification-receipt.ts it kills:
//   V02 `value.length > MAX_TEXT`          -> `>=`
//   V04 `count()` `value > max`            -> `>=`
//   V05 `r.git.clean !== true`             -> `r.git.clean === false`
//   V22 parse `text.length > maxBytes`     -> `>=`
//   V25 snapshot `depth > limits.maxDepth` -> `>=`
//   V26 file name label `{0,39}`           -> `{0,40}`
//   V30 snapshot `!descriptor.enumerable`  -> removed
import { describe, expect, it } from 'vitest';

import { FILTER_QUALIFICATION_SPECS } from '../filter-qualification.ts';
import {
  parseQualificationReceipt,
  parseQualificationReceiptFileName,
  readPlainData,
  serializeQualificationReceipt,
  validateQualificationReceipt,
} from '../gpu-qualification-receipt.ts';

const DIGEST = 'a'.repeat(64);
const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';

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
    totals: { passed: 2 * FILTER_QUALIFICATION_SPECS.length, failed: 0, skipped: 0, flaky: 0 },
    runErrors: 0,
    resultsDigest: 'c'.repeat(64),
  };
}

const codes = (value: unknown): string[] => {
  const result = validateQualificationReceipt(value);
  return result.ok ? [] : result.errors.map((e) => `${e.path}:${e.code}`);
};

describe('receipt validator: exact boundaries', () => {
  it('accepts a 512-character text and refuses 513 (MAX_TEXT)', () => {
    const at = goodReceipt();
    at.browser.userAgent = 'u'.repeat(512);
    expect(codes(at)).toEqual([]);
    const over = goodReceipt();
    over.browser.userAgent = 'u'.repeat(513);
    expect(codes(over)).toEqual(['$.browser.userAgent:type']);
  });

  it('accepts a texture size of 65536 and refuses 65537 (count max)', () => {
    const at = goodReceipt();
    at.gpu.maxTextureSize = 65_536;
    expect(codes(at)).toEqual([]);
    const over = goodReceipt();
    over.gpu.maxTextureSize = 65_537;
    expect(codes(over)).toEqual(['$.gpu.maxTextureSize:range']);
  });

  it('accepts only the boolean true for git.clean', () => {
    for (const clean of [1, 'true', 'yes', null, {}, [], 0, 'false']) {
      const r = goodReceipt();
      r.git.clean = clean;
      expect(codes(r), `clean = ${JSON.stringify(clean)}`).toEqual(['$.git.clean:dirty-tree']);
    }
    const r = goodReceipt();
    r.git.clean = false;
    expect(codes(r)).toEqual(['$.git.clean:dirty-tree']);
  });
});

describe('parseQualificationReceipt: the byte bound is inclusive', () => {
  it('reads text of exactly maxBytes and refuses one byte more', () => {
    const text = serializeQualificationReceipt(goodReceipt());
    const bytes = new TextEncoder().encode(text).length;
    expect(bytes).toBe(text.length); // ASCII only, so units equal bytes
    expect(parseQualificationReceipt(text, bytes).ok).toBe(true);
    const refused = parseQualificationReceipt(text, bytes - 1);
    expect(refused.ok).toBe(false);
    expect(refused.ok ? [] : refused.errors.map((e) => e.code)).toEqual(['too-large']);
  });
});

describe('readPlainData: depth bound and non-enumerable properties', () => {
  const limits = { maxDepth: 2, maxNodes: 100, maxArray: 10 };
  it('accepts a leaf at depth maxDepth and refuses one level deeper', () => {
    expect(readPlainData({ a: { b: 1 } }, limits).ok).toBe(true);
    const deeper = readPlainData({ a: { b: { c: 1 } } }, limits);
    expect(deeper).toMatchObject({ ok: false, path: '$.a.b.c', message: 'nested too deeply' });
  });

  it('refuses a non-enumerable own data property instead of copying it as an enumerable one', () => {
    const hidden = { visible: 1 };
    Object.defineProperty(hidden, 'hidden', { value: 2, enumerable: false });
    expect(readPlainData(hidden, limits)).toMatchObject({
      ok: false,
      path: '$.hidden',
      message: 'a non-enumerable property',
    });
  });
});

describe('parseQualificationReceiptFileName: the label is at most 40 characters', () => {
  it('reads a 40-character label and refuses 41', () => {
    expect(parseQualificationReceiptFileName(`${DIGEST}.${'a'.repeat(40)}.json`)).toEqual({
      surfaceDigest: DIGEST,
      label: 'a'.repeat(40),
    });
    expect(parseQualificationReceiptFileName(`${DIGEST}.${'a'.repeat(41)}.json`)).toBeNull();
  });
});
