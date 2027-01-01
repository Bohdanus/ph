import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MAX_CARD_REPORT_INPUT_BYTES, reportCardSizes } from '../lib/king-card-size.mjs';
import { run } from '../king-context.mjs';

// This suite spawns the CLI and parses a representative multi-megabyte snapshot.
vi.setConfig({ testTimeout: 30_000 });

describe('read-only King card size report', () => {
  it('counts UTF-8 bytes and flags only strict threshold excess', () => {
    const rows = [
      { code: 'PEWORK-2', body: 'é'.repeat(2048), evidence: 'x'.repeat(2048) },
      { code: 'PEWORK-1', body: '😀'.repeat(1025), evidence: 'é'.repeat(1025) },
      { code: 'PEWORK-R7', body: '', evidence: null },
    ];
    const before = structuredClone(rows);
    expect(reportCardSizes(rows)).toEqual({
      total: 3,
      oversized: [{ code: 'PEWORK-1', bodyBytes: 4100, evidenceBytes: 2050, fields: ['body', 'evidence'] }],
      limitChars: 6000,
      sizeBlockedCount: 0,
      pickupSize: [
        { code: 'PEWORK-1', chars: 2050, withinLimit: true, remaining: 3950 },
        { code: 'PEWORK-2', chars: 4096, withinLimit: true, remaining: 1904 },
        { code: 'PEWORK-R7', chars: 0, withinLimit: true, remaining: 6000 },
      ],
    });
    expect(rows).toEqual(before);
  });

  it('distinguishes the combined pickup character cap from independent byte recommendations', () => {
    const rows = [
      { code: 'PEWORK-6', body: '😀'.repeat(6000), evidence: null },
      { code: 'PEWORK-1', body: 'x'.repeat(4000), evidence: 'y'.repeat(1999) },
      { code: 'PEWORK-2', body: 'x'.repeat(4000), evidence: 'y'.repeat(2000) },
      { code: 'PEWORK-3', body: 'x'.repeat(4000), evidence: 'y'.repeat(2001) },
      { code: 'PEWORK-4', body: 'x'.repeat(4096), evidence: 'y'.repeat(2048) },
      { code: 'PEWORK-5', body: 'x'.repeat(4097), evidence: 'y'.repeat(100) },
      { code: 'PEWORK-7', body: '😀'.repeat(6001) },
      { code: 'PEWORK-8', body: 'e\u0301'.repeat(3000) },
    ];
    const report = reportCardSizes(rows);
    expect(report.oversized.map((row) => row.code)).toEqual(['PEWORK-5', 'PEWORK-6', 'PEWORK-7', 'PEWORK-8']);
    expect(report.sizeBlockedCount).toBe(3);
    expect(report.pickupSize).toEqual([
      { code: 'PEWORK-1', chars: 5999, withinLimit: true, remaining: 1 },
      { code: 'PEWORK-2', chars: 6000, withinLimit: true, remaining: 0 },
      { code: 'PEWORK-3', chars: 6001, withinLimit: false, remaining: -1 },
      { code: 'PEWORK-4', chars: 6144, withinLimit: false, remaining: -144 },
      { code: 'PEWORK-5', chars: 4197, withinLimit: true, remaining: 1803 },
      { code: 'PEWORK-6', chars: 6000, withinLimit: true, remaining: 0 },
      { code: 'PEWORK-7', chars: 6001, withinLimit: false, remaining: -1 },
      { code: 'PEWORK-8', chars: 6000, withinLimit: true, remaining: 0 },
    ]);
  });

  it('rejects JSON-escaped NUL and lone surrogates in either text field', () => {
    for (const invalid of ['\u0000', '\ud800', '\udfff']) {
      for (const field of ['body', 'evidence']) {
        const card = { code: 'PEWORK-1', body: 'private', [field]: invalid };
        expect(() => reportCardSizes([card])).toThrow('Invalid PostgreSQL UTF-8 text.');
        expect(
          spawnSync(process.execPath, ['scripts/king-context.mjs', '--card-size-report', '-'], {
            input: JSON.stringify([card]),
            encoding: 'utf8',
          })
        ).toMatchObject({ status: 2, stdout: '', stderr: 'Invalid or oversized card report input.\n' });
      }
    }
  });

  it('rejects malformed, duplicate and excessive input without exposing card text', () => {
    for (const input of [
      null,
      {},
      [{ code: 'bad', body: 'private' }],
      [{ code: 'PEWORK-1', body: 3 }],
      [{ code: 'PEWORK-1', body: '', evidence: {} }],
      [
        { code: 'PEWORK-1', body: '' },
        { code: 'PEWORK-1', body: '' },
      ],
      [{ code: 'PEWORK-1', body: 'x'.repeat(8_388_609) }],
      Array(1001).fill({ code: 'PEWORK-1', body: '' }),
    ])
      expect(() => reportCardSizes(input)).toThrow();
  });

  it('enforces independent row, text and code limits and sorts codes deterministically', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ code: `PEWORK-${i + 1}`, body: '' }));
    const report = reportCardSizes(rows);
    expect(report).toMatchObject({ total: 1000, oversized: [], limitChars: 6000, sizeBlockedCount: 0 });
    expect(report.pickupSize).toHaveLength(1000);
    expect(() => reportCardSizes([...rows, { code: 'PEWORK-1001', body: '' }])).toThrow();
    expect(() => reportCardSizes([{ code: 'PEWORK-1', body: 'é'.repeat(4_194_305) }])).toThrow(RangeError);
    for (const code of ['PEWORK-0', 'PEWORK-01', 'PEWORK-R8', 'PEWORK-' + '1'.repeat(58)]) {
      expect(() => reportCardSizes([{ code, body: '' }])).toThrow();
    }
    const body = 'x'.repeat(4097);
    expect(
      reportCardSizes([
        { code: 'PEWORK-2', body },
        { code: 'PEWORK-10', body },
      ]).oversized.map((r) => r.code)
    ).toEqual(['PEWORK-10', 'PEWORK-2']);
  });

  it('accepts a full-board-sized snapshot within aggregate limits', () => {
    const rows = Array.from({ length: 399 }, (_, i) => ({
      code: `PEWORK-${i + 1}`,
      body: 'x'.repeat(5500),
      evidence: 'y'.repeat(4000),
    }));
    expect(reportCardSizes(rows)).toMatchObject({ total: 399 });
  });

  it('reads bounded stdin, including the exact serialized byte boundary', () => {
    const input = '[]'.padEnd(MAX_CARD_REPORT_INPUT_BYTES, ' ');
    const runStdin = (text, args) =>
      spawnSync(process.execPath, ['scripts/king-context.mjs', '--card-size-report', ...args], {
        input: text,
        encoding: 'utf8',
      });
    expect(runStdin(input, ['-'])).toMatchObject({
      status: 0,
      stdout: '{"total":0,"oversized":[],"limitChars":6000,"sizeBlockedCount":0,"pickupSize":[]}\n',
    });
    expect(runStdin('[]', [])).toMatchObject({ status: 0 });
    expect(runStdin(input + ' ', ['-'])).toMatchObject({ status: 2 });
  });

  it('offers a local CLI with bounded input and a nonzero invalid-input result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'king-card-size-'));
    const inputPath = join(dir, 'input.json');
    const badPath = join(dir, 'bad.json');
    const largePath = join(dir, 'large.json');
    writeFileSync(inputPath, '[{"code":"PEWORK-1","body":"ok"}]');
    writeFileSync(badPath, '{bad');
    writeFileSync(largePath, ' '.repeat(MAX_CARD_REPORT_INPUT_BYTES + 1));
    const fullPath = join(dir, 'full.json');
    writeFileSync(
      fullPath,
      JSON.stringify(
        Array.from({ length: 399 }, (_, i) => ({
          code: `PEWORK-${i + 1}`,
          body: 'x'.repeat(5500),
          evidence: 'y'.repeat(4000),
        }))
      )
    );
    const invalidPath = join(dir, 'invalid.json');
    writeFileSync(
      invalidPath,
      Buffer.concat([Buffer.from('[{"code":"PEWORK-1","body":"'), Buffer.from([0xff]), Buffer.from('"}]')])
    );
    try {
      let output = '';
      let errors = '';
      const io = {
        stdout: {
          write: (s) => {
            output += s;
          },
        },
        stderr: {
          write: (s) => {
            errors += s;
          },
        },
      };
      expect(run(['--card-size-report', inputPath], io)).toBe(0);
      expect(JSON.parse(output)).toEqual({
        total: 1,
        oversized: [],
        limitChars: 6000,
        sizeBlockedCount: 0,
        pickupSize: [{ code: 'PEWORK-1', chars: 2, withinLimit: true, remaining: 5998 }],
      });
      const fullResult = spawnSync(process.execPath, ['scripts/king-context.mjs', '--card-size-report', fullPath], {
        encoding: 'utf8',
      });
      expect(fullResult.status).toBe(0);
      expect(JSON.parse(fullResult.stdout)).toMatchObject({ total: 399 });
      expect(JSON.parse(fullResult.stdout).oversized).toHaveLength(399);
      expect(run(['--card-size-report', badPath], io)).toBe(2);
      expect(run(['--card-size-report', largePath], io)).toBe(2);
      expect(run(['--card-size-report', invalidPath], io)).toBe(2);
      expect(run(['--card-size-report', ''], io)).toBe(2);
      expect(errors).not.toContain('private');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
