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
    });
    expect(rows).toEqual(before);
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
    expect(reportCardSizes(rows)).toEqual({ total: 1000, oversized: [] });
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
    expect(runStdin(input, ['-'])).toMatchObject({ status: 0, stdout: '{"total":0,"oversized":[]}\n' });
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
      expect(JSON.parse(output)).toEqual({ total: 1, oversized: [] });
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
