import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readJournalState, runCli } from '../lib/review-cli.mjs';
import { ReviewJournal } from '../lib/review-journal.mjs';
import { buildPacket } from '../lib/review-packet.mjs';
import { loadPacket, savePacket } from '../lib/review-store.mjs';

const dirs = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-store-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const spec = (material) => ({
  code: 'PEWORK-1',
  attempt: 1,
  candidate: '1'.padStart(40, '0'),
  authors: ['human:tester'],
  material,
});
const A = buildPacket(spec('+material A\n'));
const B = buildPacket(spec('+material B\n'));
const current = (dir) => join(dir, 'packets', A.id, 'packet.json');

const enqueue = async (dir, material) => {
  const file = join(dir, 'spec.json');
  writeFileSync(file, JSON.stringify(spec(material)));
  await runCli(['enqueue', '--dir', dir, '--spec', file], { out: () => {} });
};
const recorded = (dir) => readJournalState(dir).packets.get(A.id).digest;

describe('packet material survives an interrupted re-enqueue', () => {
  it('a crash between saving B and journalling it leaves A readable; the retry moves to B and keeps A', async () => {
    const dir = tmp();
    await enqueue(dir, '+material A\n');
    const spy = vi.spyOn(ReviewJournal.prototype, 'enqueue').mockImplementation(() => {
      throw new Error('crash before append');
    });
    await expect(enqueue(dir, '+material B\n')).rejects.toThrow('crash before append');
    spy.mockRestore();

    expect(recorded(dir)).toBe(A.digest);
    expect(loadPacket(dir, A.id, recorded(dir))).toEqual(A);

    await enqueue(dir, '+material B\n');
    expect(recorded(dir)).toBe(B.digest);
    expect(loadPacket(dir, A.id, recorded(dir))).toEqual(B);
    expect(loadPacket(dir, A.id, A.digest)).toEqual(A);
  });

  it('a failed preservation write leaves the accepted material in place', () => {
    const dir = tmp();
    savePacket(dir, A);
    mkdirSync(join(dir, 'packets', A.id, `${A.digest}.json`)); // the rename onto it must fail
    expect(() => savePacket(dir, B)).toThrow();
    expect(loadPacket(dir, A.id, A.digest)).toEqual(A);
    expect(readdirSync(join(dir, 'packets', A.id)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a truncated current file falls back only to the exact preserved digest', () => {
    const dir = tmp();
    savePacket(dir, A);
    savePacket(dir, B);
    writeFileSync(current(dir), '{"id":');
    expect(loadPacket(dir, A.id, A.digest)).toEqual(A);
    expect(() => loadPacket(dir, A.id, B.digest)).toThrow();
    expect(() => loadPacket(dir, A.id)).toThrow();
  });

  it('a preserved file with the wrong bytes is refused', () => {
    const dir = tmp();
    savePacket(dir, A);
    savePacket(dir, B);
    writeFileSync(join(dir, 'packets', A.id, `${A.digest}.json`), JSON.stringify(B));
    expect(() => loadPacket(dir, A.id, A.digest)).toThrow(/digest mismatch/);
  });

  it('a corrupt current file is kept as evidence before it is replaced', () => {
    const dir = tmp();
    savePacket(dir, A);
    writeFileSync(current(dir), 'garbage');
    savePacket(dir, B);
    const folder = join(dir, 'packets', A.id);
    const [kept] = readdirSync(folder).filter((f) => f.startsWith('corrupt-'));
    expect(readFileSync(join(folder, kept), 'utf8')).toBe('garbage');
    expect(loadPacket(dir, A.id, B.digest)).toEqual(B);
  });

  it('saving the identical packet twice creates no extra copy', () => {
    const dir = tmp();
    savePacket(dir, A);
    savePacket(dir, A);
    expect(readdirSync(join(dir, 'packets', A.id))).toEqual(['packet.json']);
    expect(existsSync(current(dir))).toBe(true);
  });
});
