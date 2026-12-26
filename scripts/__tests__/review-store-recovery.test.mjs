import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readJournalState, runCli } from '../lib/review-cli.mjs';
import { ReviewJournal } from '../lib/review-journal.mjs';
import { buildPacket } from '../lib/review-packet.mjs';
import { loadPacket, savePacket } from '../lib/review-store.mjs';

// The one step a case asks to fail, on the temporary file being written.
const refuse = vi.hoisted(() => ({ step: null }));
const opened = vi.hoisted(() => []);
vi.mock('node:fs', async (original) => {
  const fs = await original();
  const guard = (step) => (args) => {
    if (refuse.step === step) throw new Error(`${step} refused`);
    return fs[`${step}Sync`](...args);
  };
  return {
    ...fs,
    openSync: (...args) => {
      opened.push(args[0]);
      return fs.openSync(...args);
    },
    writeFileSync: (...args) =>
      String(args[0]).endsWith('.tmp') ? guard('writeFile')(args) : fs.writeFileSync(...args),
    fsyncSync: (...args) => guard('fsync')(args),
    renameSync: (...args) => guard('rename')(args),
  };
});

const dirs = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-store-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  refuse.step = null;
  opened.length = 0;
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

  it.each([
    ['an id that is not a sha256', { ...A, id: '../outside' }],
    ['an id that is not the hash of its key', { ...A, id: 'f'.repeat(64) }],
    ['material that does not match its digest', { ...A, chunks: B.chunks }],
  ])('writes nothing for %s', (_, packet) => {
    const dir = tmp();
    expect(() => savePacket(dir, packet)).toThrow(/packet/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['writeFile', 'fsync', 'rename'])(
    'a refused %s leaves the accepted material and no temporary file',
    (step) => {
      const dir = tmp();
      savePacket(dir, A);
      refuse.step = step;
      expect(() => savePacket(dir, B)).toThrow(`${step} refused`);
      refuse.step = null;
      expect(loadPacket(dir, A.id, A.digest)).toEqual(A);
      expect(readdirSync(join(dir, 'packets', A.id))).toEqual(['packet.json']);
    }
  );

  it('keeps damaged files that differ only in undecodable bytes apart, byte for byte', () => {
    const dir = tmp();
    const damaged = [Buffer.from([0x7b, 0xfe]), Buffer.from([0x7b, 0xff])];
    savePacket(dir, A);
    for (const bytes of damaged) {
      writeFileSync(current(dir), bytes);
      savePacket(dir, A);
    }
    const folder = join(dir, 'packets', A.id);
    const kept = readdirSync(folder)
      .filter((name) => name.startsWith('corrupt-'))
      .map((name) => [...readFileSync(join(folder, name))]);
    expect(kept.sort()).toEqual(damaged.map((bytes) => [...bytes]));
  });

  // An ordinary packet's digest covers neither its authors nor the truncation flag.
  const corrected = buildPacket({ ...spec('+material A\n'), authors: ['upstage/solar'] });

  it('reads back the latest facts of a version after a newer save was never journalled', () => {
    const dir = tmp();
    expect(corrected.digest).toBe(A.digest);
    savePacket(dir, A);
    savePacket(dir, B);
    savePacket(dir, corrected);
    savePacket(dir, B);
    expect(loadPacket(dir, A.id, A.digest).authors).toEqual(['upstage/solar']);
  });

  it('never falls back from a damaged current file to older facts of the same version', () => {
    const dir = tmp();
    savePacket(dir, A);
    savePacket(dir, B);
    savePacket(dir, corrected);
    writeFileSync(current(dir), '{"id":');
    expect(loadPacket(dir, A.id, A.digest).authors).toEqual(['upstage/solar']);
  });

  it('syncs the folders that name a new packet folder, where a folder can be opened', () => {
    const dir = tmp();
    savePacket(dir, A);
    const folders = [dir, join(dir, 'packets'), join(dir, 'packets', A.id)];
    // Windows cannot open a directory, so nothing is synced there.
    expect(folders.filter((folder) => opened.includes(folder))).toEqual(process.platform === 'win32' ? [] : folders);
  });

  it('keeps a damaged kept copy as evidence before writing the good one over it', () => {
    const dir = tmp();
    const folder = join(dir, 'packets', A.id);
    savePacket(dir, A);
    writeFileSync(join(folder, `${A.digest}.json`), 'damaged copy');
    savePacket(dir, B);
    const [evidence] = readdirSync(folder).filter((name) => name.startsWith('corrupt-'));
    expect(readFileSync(join(folder, evidence), 'utf8')).toBe('damaged copy');
    expect(loadPacket(dir, A.id, A.digest)).toEqual(A);
  });
});
