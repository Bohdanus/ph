// REVIEW (PEWORK-1029): proposed test, NEW FILE.
// Paste location: scripts/__tests__/filter-qualification-run.cap.review.test.mjs
// Kills Z10 (`receiptFiles.slice(0, MAX_RECEIPT_FILES)` replaced by `receiptFiles`): the existing test
// "reads at most MAX_RECEIPT_FILES files" passes exactly MAX_RECEIPT_FILES files, so the cap never trims anything.
// Also kills F03 (byte order sort replaced by UTF-16 order), F05 (diffSurface ignores a mode change) and
// F07 (a 64-hex SHA-256 object id refused) in scripts/lib/filter-gpu-surface.mjs.
import { describe, expect, it } from 'vitest';

import {
  computeSurfaceDigest,
  diffSurface,
  FILTER_GPU_SURFACE_PATTERNS,
  parseLsTree,
  selectSurface,
} from '../lib/filter-gpu-surface.mjs';
import { checkFilterQualification, MAX_RECEIPT_FILES } from '../lib/filter-qualification-run.mjs';
import { FILTER_QUALIFICATION_SPECS } from '../../src/engine/verification/filter-qualification.ts';
import { serializeQualificationReceipt } from '../../src/engine/verification/gpu-qualification-receipt.ts';

const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';
const COMMIT = '1'.repeat(40);
const TREE = '2'.repeat(40);

function surfaceTree() {
  return FILTER_GPU_SURFACE_PATTERNS.map((pattern) => {
    const path = pattern.endsWith('/**') ? `${pattern.slice(0, -2)}a.ts` : pattern;
    return { mode: '100644', type: 'blob', oid: 'd'.repeat(40), path };
  });
}

function receipt(digest) {
  return {
    schema: 'ph.gpu-qualification-receipt/1',
    suite: 'filters',
    surfaceDigest: digest,
    git: { commit: COMMIT, tree: TREE, clean: true },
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
    browser: { product: 'chrome', version: '158.0.8127.108', userAgent: 'UA', headless: true },
    command: 'npm run qualify:filters:local',
    specs: FILTER_QUALIFICATION_SPECS.map((file) => ({ file, passed: 1, failed: 0, skipped: 0, flaky: 0 })),
    totals: { passed: FILTER_QUALIFICATION_SPECS.length, failed: 0, skipped: 0, flaky: 0 },
    runErrors: 0,
    resultsDigest: 'c'.repeat(64),
  };
}

describe('checkFilterQualification: the file cap trims what it is given', () => {
  it('does not read the file after the first MAX_RECEIPT_FILES, even a valid one', () => {
    const head = surfaceTree();
    const digest = computeSurfaceDigest(head).digest;
    const filler = Array.from({ length: MAX_RECEIPT_FILES }, (_, i) => ({
      name: `${String(i).padStart(4, '0')}.txt`,
      text: '',
    }));
    const valid = { name: `${digest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(digest)) };
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [...filler, valid], // the valid receipt is file number MAX_RECEIPT_FILES + 1
      treeAt: (rev) => (rev === TREE ? head : null),
      treeOidAt: (commit) => (commit === COMMIT ? TREE : null),
    });
    expect(result.qualified).toBe(false);
    expect(result.valid).toEqual([]);
    expect(result.lines).toContain(
      `note: only the first ${MAX_RECEIPT_FILES} of ${MAX_RECEIPT_FILES + 1} receipt files were read`
    );
  });
});

describe('surface digest details', () => {
  const entry = (path, oid = 'a'.repeat(40), mode = '100644') => ({ mode, type: 'blob', oid, path });

  it('orders paths by UTF-8 bytes, not UTF-16 units (U+FFFF sorts before U+10000 in bytes, after it in units)', () => {
    const high = entry('x/￿.ts');
    const astral = entry('x/\u{10000}.ts');
    const picked = selectSurface([astral, high], ['x/**']).entries.map((e) => e.path);
    expect(picked).toEqual(['x/￿.ts', 'x/\u{10000}.ts']);
    expect(diffSurface([], [astral, high]).map((c) => c.path)).toEqual(['x/￿.ts', 'x/\u{10000}.ts']);
  });

  it('lists a file whose only change is its mode (the executable bit) as modified', () => {
    const before = [entry('src/filters/a.ts', 'a'.repeat(40), '100644')];
    const after = [entry('src/filters/a.ts', 'a'.repeat(40), '100755')];
    expect(diffSurface(before, after)).toEqual([{ path: 'src/filters/a.ts', change: 'modified' }]);
  });

  it('reads a ls-tree line with a 64-hex (SHA-256 repository) object id', () => {
    const oid = 'b'.repeat(64);
    expect(parseLsTree(`100644 blob ${oid}\tsrc/filters/a.ts\0`)).toEqual([
      { mode: '100644', type: 'blob', oid, path: 'src/filters/a.ts' },
    ]);
  });
});
