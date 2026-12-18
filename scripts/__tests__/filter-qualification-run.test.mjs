import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { computeSurfaceDigest, FILTER_GPU_SURFACE_PATTERNS } from '../lib/filter-gpu-surface.mjs';
import {
  assembleLocalReceipt,
  checkFilterQualification,
  MAX_RECEIPT_FILES,
  receiptBlobsIn,
} from '../lib/filter-qualification-run.mjs';
import {
  FILTER_QUALIFICATION_SPECS,
  FILTER_QUALIFY_PROBE_ANNOTATION,
} from '../../src/engine/verification/filter-qualification.ts';
import { serializeQualificationReceipt } from '../../src/engine/verification/gpu-qualification-receipt.ts';

const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';
const SWIFTSHADER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
const COMMIT = '1'.repeat(40);
const TREE = '2'.repeat(40);

/** A tree in which every surface pattern selects one file; `oid` changes the content of `changed`. */
function surfaceTree({ changed = null, oid = 'e'.repeat(40) } = {}) {
  return FILTER_GPU_SURFACE_PATTERNS.map((pattern) => {
    const path = pattern.endsWith('/**') ? `${pattern.slice(0, -2)}a.ts` : pattern;
    return { mode: '100644', type: 'blob', oid: path === changed ? oid : 'd'.repeat(40), path };
  });
}

const machine = {
  label: 'owner-laptop',
  os: 'darwin 25.2.0',
  arch: 'arm64',
  cpu: 'Apple M3 Pro',
  logicalCpus: 12,
  memGiB: 18,
};

function receipt(digest, overrides = {}) {
  return {
    schema: 'ph.gpu-qualification-receipt/1',
    suite: 'filters',
    surfaceDigest: digest,
    git: { commit: COMMIT, tree: TREE, clean: true },
    ranAt: '2026-12-18T12:00:00.000Z',
    machine,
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
    ...overrides,
  };
}

describe('checkFilterQualification', () => {
  const head = surfaceTree();
  const digest = computeSurfaceDigest(head).digest;
  const treeAt = vi.fn(() => null);
  /** The receipt's tree and commit are in the clone, and the tree's surface is the one it claims. */
  const provenance = {
    treeAt: (rev) => (rev === TREE ? head : null),
    treeOidAt: (commit) => (commit === COMMIT ? TREE : null),
  };

  it('is qualified by one valid hardware receipt for the current digest', () => {
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(digest)) }],
      ...provenance,
    });
    expect(result.qualified).toBe(true);
    expect(result.valid.map((v) => v.file)).toEqual([`${digest}.owner-laptop.json`]);
    expect(result.lines.some((line) => line.startsWith('QUALIFIED by qualification/filters/'))).toBe(true);
    expect(result.lines.some((line) => line.startsWith('note:'))).toBe(false);
    expect(result.unmatchedPatterns).toEqual([]);
  });

  it('qualifies after a squash: the commit is gone, the tree it tested is still here', () => {
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(digest)) }],
      treeAt: provenance.treeAt,
      treeOidAt: () => null,
    });
    expect(result.qualified).toBe(true);
    expect(result.lines).toContain(
      `note: ${digest}.owner-laptop.json: commit ${COMMIT.slice(0, 12)} is not in this clone (squashed or rebased?)`
    );
  });

  it('qualifies, with a note, when neither the tree nor the commit is in this clone (the digest equals HEAD)', () => {
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(digest)) }],
      treeAt: () => null,
      treeOidAt: () => null,
    });
    expect(result.qualified).toBe(true);
    expect(result.lines).toContain(
      `note: ${digest}.owner-laptop.json: tree ${TREE.slice(0, 12)} is not in this clone; its digest was not re-derived`
    );
  });

  it('refuses a forged receipt: a digest and file name edited to match HEAD, from an older tree', () => {
    // The run really tested TREE, whose surface was `old`; the forger rewrote surfaceDigest and the name.
    const old = surfaceTree({ changed: 'src/tools/filter.ts', oid: 'f'.repeat(40) });
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(digest)) }],
      treeAt: (rev) => (rev === TREE ? old : null),
      treeOidAt: () => null,
    });
    expect(result.qualified).toBe(false);
    expect(result.invalid[0].reasons).toEqual([
      `the surface digest of tree ${TREE.slice(0, 12)} is not the one it claims`,
    ]);
  });

  it('refuses a receipt whose commit, when present, points at another tree', () => {
    const otherTree = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(digest)) }],
      treeAt: provenance.treeAt,
      treeOidAt: () => '9'.repeat(40),
    });
    expect(otherTree.qualified).toBe(false);
    expect(otherTree.invalid[0].reasons).toEqual([
      `commit ${COMMIT.slice(0, 12)} has tree ${'9'.repeat(40)}, not ${TREE}`,
    ]);
  });

  it('says why an unreadable committed file was not read, and warns about uncommitted receipts', () => {
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.link.json`, text: null, unreadable: 'not a regular file' }],
      treeAt,
      uncommittedReceipts: ['qualification/filters/new.owner.json'],
    });
    expect(result.invalid[0].reasons).toEqual(['not a regular file']);
    expect(result.lines).toContain(
      'warning: these receipt files are not committed and were not read (only HEAD is trusted):'
    );
    expect(result.lines).toContain('  qualification/filters/new.owner.json');
  });

  it('is not qualified with no receipt, and says there is nothing to compare with', () => {
    const result = checkFilterQualification({ headEntries: head, receiptFiles: [], treeAt });
    expect(result.qualified).toBe(false);
    expect(result.lines).toContain('NOT QUALIFIED: no valid hardware receipt for this filter GPU file set.');
    expect(result.lines).toContain('there is no earlier receipt to compare with.');
  });

  it('refuses a receipt whose file name says another machine than its body', () => {
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [{ name: `${digest}.gpu-box-1.json`, text: serializeQualificationReceipt(receipt(digest)) }],
      treeAt,
    });
    expect(result.qualified).toBe(false);
    expect(result.invalid[0].reasons[0]).toMatch(/file name says gpu-box-1/);
  });

  it('refuses a software receipt, a hand-edited one and an unreadable one, with reasons', () => {
    const software = JSON.stringify(receipt(digest, { gpu: { ...receipt(digest).gpu, renderer: SWIFTSHADER } }));
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [
        { name: `${digest}.a.json`, text: software.replace('"owner-laptop"', '"a"') },
        { name: `${digest}.b.json`, text: '{not json' },
        { name: `${digest}.c.json`, text: null },
        { name: 'notes.json', text: '{}' },
        { name: 'README.md', text: 'x' },
      ],
      treeAt,
    });
    expect(result.qualified).toBe(false);
    expect(result.invalid.map((i) => i.file)).toEqual([
      `${digest}.a.json`,
      `${digest}.b.json`,
      `${digest}.c.json`,
      'notes.json',
    ]);
    expect(result.invalid[0].reasons.join('\n')).toMatch(/not-hardware/);
  });

  it('lists the surface files changed since the newest receipt of another digest', () => {
    const old = surfaceTree({ changed: 'src/tools/filter.ts', oid: 'f'.repeat(40) });
    const oldDigest = computeSurfaceDigest(old).digest;
    const older = receipt(oldDigest, {
      ranAt: '2026-01-01T00:00:00Z',
      git: { commit: '3'.repeat(40), tree: TREE, clean: true },
    });
    const newer = receipt(oldDigest, {
      ranAt: '2026-06-01T00:00:00Z',
      git: { commit: '4'.repeat(40), tree: TREE, clean: true },
    });
    const seen = [];
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [
        { name: `${oldDigest}.owner-laptop.json`, text: serializeQualificationReceipt(older) },
        { name: `${oldDigest}.owner-laptop.json`, text: serializeQualificationReceipt(newer) },
      ],
      treeAt: (commit) => (seen.push(commit), old),
    });
    expect(result.qualified).toBe(false);
    expect(seen).toEqual([TREE]); // the tree it tested, which a squash keeps
    expect(result.older).toEqual({
      commit: '4'.repeat(40),
      label: 'owner-laptop',
      changes: [{ path: 'src/tools/filter.ts', change: 'modified' }],
    });
  });

  it('says so when the newest receipt is for a commit this clone does not have', () => {
    const oldDigest = 'f'.repeat(64);
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: [
        { name: `${oldDigest}.owner-laptop.json`, text: serializeQualificationReceipt(receipt(oldDigest)) },
      ],
      treeAt: () => null,
    });
    expect(result.older).toEqual({ commit: COMMIT, label: 'owner-laptop', changes: null });
  });

  it('warns about uncommitted surface changes, and reads at most MAX_RECEIPT_FILES files', () => {
    const files = Array.from({ length: MAX_RECEIPT_FILES }, (_, i) => ({ name: `x${i}.txt`, text: '' }));
    const result = checkFilterQualification({
      headEntries: head,
      receiptFiles: files,
      receiptCount: MAX_RECEIPT_FILES + 3,
      treeAt,
      dirtySurfacePaths: ['src/tools/filter.ts'],
    });
    expect(result.dirty).toEqual(['src/tools/filter.ts']);
    expect(result.lines[0]).toMatch(/only the first 512 of 515/);
    expect(result.lines.at(-1)).toBe('  src/tools/filter.ts');
  });
});

describe('receiptBlobsIn', () => {
  it('lists the direct children of qualification/filters in the tree, by name, marking non-regular ones', () => {
    const entry = (path, mode = '100644', type = 'blob') => ({ mode, type, oid: 'a'.repeat(40), path });
    const { files } = receiptBlobsIn([
      entry('qualification/filters/b.json'),
      entry('qualification/filters/a.json', '120000'),
      entry('qualification/filters/sub/c.json'),
      entry('qualification/other.json'),
      entry('src/x.ts'),
      entry('qualification/filters/d', '160000', 'commit'),
    ]);
    expect(files.map((f) => [f.name, f.regular])).toEqual([
      ['a.json', false],
      ['b.json', true],
      ['d', false],
    ]);
  });
});

// ------------------------------------------------------------------------------------------------
// assembleLocalReceipt, from a hand-written Playwright JSON report.

const probe = (renderer = M3) =>
  JSON.stringify({
    available: true,
    unmasked: true,
    vendor: 'Google Inc. (Apple)',
    renderer,
    maxTextureSize: 16384,
    browserVersion: '158.0.8127.108',
    userAgent: 'UA',
    headless: true,
  });

function report({ renderer = M3, status = 'expected', probes = 1 } = {}) {
  const suites = FILTER_QUALIFICATION_SPECS.map((spec) => {
    const isProbe = spec.endsWith('.qualify.ts');
    const annotations = isProbe
      ? Array.from({ length: probes }, (_, i) => ({
          type: FILTER_QUALIFY_PROBE_ANNOTATION,
          description: i === 0 ? probe(renderer) : probe(`${renderer} ${i}`),
        }))
      : [];
    return {
      file: spec.slice('e2e/'.length),
      specs: [{ tests: [{ status: isProbe ? 'expected' : status, annotations, results: [] }] }],
    };
  });
  return JSON.stringify({ suites, errors: [] });
}

const state = { commit: COMMIT, tree: TREE, clean: true };
const assemble = (overrides = {}) =>
  assembleLocalReceipt({
    resultsText: report(),
    git: state,
    gitBefore: state,
    headEntries: surfaceTree(),
    ranAt: '2026-12-18T12:00:00.000Z',
    machine,
    command: 'npm run qualify:filters:local',
    runStatus: 0,
    ...overrides,
  });

describe('assembleLocalReceipt', () => {
  it('writes nothing when the e2e run did not exit 0, even with a passing report', () => {
    for (const runStatus of [1, 2, null, undefined]) {
      const result = assemble({ runStatus });
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(`the e2e run exited ${String(runStatus)}, not 0`);
    }
  });

  it('writes the receipt of a clean hardware run, named by digest and label, with the report digest', () => {
    const result = assemble();
    const digest = computeSurfaceDigest(surfaceTree()).digest;
    expect(result.ok).toBe(true);
    expect(result.fileName).toBe(`${digest}.owner-laptop.json`);
    expect(result.path).toBe(`qualification/filters/${digest}.owner-laptop.json`);
    expect(result.receipt.resultsDigest).toBe(createHash('sha256').update(report(), 'utf8').digest('hex'));
    expect(result.receipt.gpu).toMatchObject({ kind: 'hardware', angleBackend: 'metal' });
    expect(JSON.parse(result.text)).toEqual(receipt(digest, { resultsDigest: result.receipt.resultsDigest }));
  });

  it.each([
    ['a software renderer', { resultsText: report({ renderer: SWIFTSHADER }) }, /not-hardware/],
    ['a failed spec', { resultsText: report({ status: 'unexpected' }) }, /not-clean-run/],
    ['a flaky spec', { resultsText: report({ status: 'flaky' }) }, /not-clean-run/],
    ['a skipped spec', { resultsText: report({ status: 'skipped' }) }, /not-clean-run/],
    ['no report', { resultsText: null }, /no JSON report/],
    ['a report that is not JSON', { resultsText: '{' }, /not JSON/],
    ['two probe records', { resultsText: report({ probes: 2 }) }, /expected one renderer probe record, found 2/],
    ['HEAD moving during the run', { git: { ...state, commit: '9'.repeat(40) } }, /HEAD moved/],
    ['a dirty tree after the run', { git: { ...state, clean: false } }, /not clean/],
    ['a surface pattern with no file', { headEntries: surfaceTree().slice(1) }, /select no tracked file/],
    ['a bad machine label', { machine: { ...machine, label: 'Owner' } }, /machine.label/],
  ])('writes nothing for %s', (_, overrides, reason) => {
    const result = assemble(overrides);
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(reason);
  });

  it('refuses a report that is missing a required spec', () => {
    const parsed = JSON.parse(report());
    parsed.suites = parsed.suites.filter((s) => s.file !== 'filter-pixel-cap.spec.ts');
    const result = assemble({ resultsText: JSON.stringify(parsed) });
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/missing-spec: e2e\/filter-pixel-cap.spec.ts did not run/);
  });
});
