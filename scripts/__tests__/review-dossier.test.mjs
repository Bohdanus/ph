/**
 * The review dossier (PEWORK-230), against disposable repositories built with Git plumbing so that
 * every path byte and every object id is exact: the commits carry fixed identities and dates, which
 * is also what makes the pinned ids and digests below reproducible.
 *
 * The oracles are the ones King document 19 R2 section D names for the deterministic stage:
 * D01 (diverged base and a reverted change: two exact diffs, no landed claim), D02 (unusual names,
 * rename, delete, chmod, binary, shallow, missing object, replacement ref, several merge bases,
 * oversized output, timeout, injection-shaped input), D03 (same inputs, same semantic digest; a
 * changed input or an untrusted cache is rejected) and D04 (the compact view keeps every mandatory
 * risk and either reports what it omitted or is a hold).
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLASSIFIER_VERSION,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  EMPTY_CONFIG_PATH,
  DOSSIER_SCHEMA,
  SAMPLE_LIMIT,
  SCOPE_MAX_ENTRIES,
  SUMMARY_SCHEMA,
  DossierInputError,
  INFERENCE_NOTICE,
  READ_ONLY_GIT_COMMANDS,
  SUMMARY_BYTE_CAP,
  buildSummary,
  canonicalJson,
  checkCachedManifest,
  classifyPath,
  collectDossier,
  describePath,
  gitPathBytes,
  joinInventory,
  normalizeScope,
  parseNumstat,
  parseRaw,
  pathBytes,
  runGit,
  semanticDigest,
  writeDossierRun,
} from '../lib/review-dossier.mjs';
import { main as cliMain, parseArgs } from '../review-dossier.mjs';

// Every test builds a few repositories and starts dozens of git processes.
vi.setConfig({ testTimeout: 30_000 });

const IS_WINDOWS = process.platform === 'win32';
// What Git for Windows opens as an empty configuration file (os.devNull, a device path, it cannot).
const EMPTY_CONFIG = IS_WINDOWS ? 'NUL' : '/dev/null';
const SCRIPT_DIRECTORY = join(import.meta.dirname, '..', 'lib');

const directories = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

function temporaryDirectory(prefix = 'dossier-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function gitEnvironment(extra = {}) {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Dossier Test',
    GIT_AUTHOR_EMAIL: 'dossier@example.invalid',
    GIT_COMMITTER_NAME: 'Dossier Test',
    GIT_COMMITTER_EMAIL: 'dossier@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function git(repository, args, input, extraEnvironment) {
  return execFileSync('git', ['-C', repository, ...args], {
    env: gitEnvironment(extraEnvironment),
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

const trimmed = (buffer) => buffer.toString('utf8').trim();

function bareRepository(objectFormat = 'sha1') {
  const directory = temporaryDirectory();
  execFileSync('git', ['init', '--bare', '-q', `--object-format=${objectFormat}`, directory], {
    env: gitEnvironment(),
  });
  return directory;
}

function writeBlob(repository, content) {
  return trimmed(
    git(repository, ['hash-object', '-w', '--stdin'], Buffer.isBuffer(content) ? content : Buffer.from(content))
  );
}

const asBuffer = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'));

function splitOnSlash(bytes) {
  const parts = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x2f) {
      parts.push(bytes.subarray(start, index));
      start = index + 1;
    }
  }
  parts.push(bytes.subarray(start));
  return parts;
}

/** A tree from `{ path, content, mode }` records, with nested directories; paths may be raw bytes. */
function writeTree(repository, files) {
  const root = new Map();
  for (const file of files) {
    const parts = splitOnSlash(asBuffer(file.path));
    let level = root;
    for (const part of parts.slice(0, -1)) {
      const key = part.toString('latin1');
      if (!level.has(key)) level.set(key, { name: part, children: new Map() });
      level = level.get(key).children;
    }
    const name = parts.at(-1);
    level.set(name.toString('latin1'), { name, file });
  }
  const emit = (level) => {
    const records = [];
    for (const node of level.values()) {
      if (node.children) {
        records.push(Buffer.concat([Buffer.from(`040000 tree ${emit(node.children)}\t`), node.name, Buffer.from([0])]));
      } else {
        const mode = node.file.mode ?? '100644';
        const oid =
          node.file.oid ?? writeBlob(repository, node.file.content ?? `content of ${node.name.toString('latin1')}\n`);
        const type = mode === '160000' ? 'commit' : 'blob';
        records.push(Buffer.concat([Buffer.from(`${mode} ${type} ${oid}\t`), node.name, Buffer.from([0])]));
      }
    }
    return trimmed(git(repository, ['mktree', '-z', '--missing'], Buffer.concat(records)));
  };
  return emit(root);
}

function commit(repository, files, parents = [], message = 'commit') {
  const tree = writeTree(repository, files);
  return trimmed(git(repository, ['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message]));
}

const collect = (repo, base, candidate, extra = {}) =>
  collectDossier({ repo, base, candidate, now: () => '2026-01-02T03:04:05.000Z', ...extra });

const semanticOf = (result) => result.manifest.semantic;
const entriesOf = (result, delta) => semanticOf(result)[delta].entries;
const describeEntries = (entries) => entries.map((entry) => `${entry.status}:${entry.path}`);
const riskKeys = (result) => semanticOf(result).risks.map((risk) => `${risk.delta}:${risk.code}=${risk.count}`);
const holdCodes = (result) => semanticOf(result).holds.map((hold) => hold.code);
const summaryBytes = (summary) => Buffer.byteLength(JSON.stringify(summary), 'utf8');

/** A directory snapshot that sees any write: relative path, size, modification time and content hash of every file. */
function snapshot(directory) {
  const rows = [];
  const walk = (current, prefix) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stats = statSync(path, { bigint: true });
      const relative = `${prefix}${name}`;
      if (stats.isDirectory()) {
        rows.push(`d ${relative}`);
        walk(path, `${relative}/`);
      } else {
        const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
        rows.push(`f ${relative} ${stats.size} ${stats.mtimeNs} ${hash}`);
      }
    }
  };
  walk(directory, '');
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** A forks into main (M1: adds main.txt) and a feature (F1: adds feature.txt). */
function forkFixture() {
  const repo = bareRepository();
  const common = [{ path: 'common.txt', content: 'shared\n' }];
  const A = commit(repo, common, [], 'A');
  const F1 = commit(repo, [...common, { path: 'feature.txt', content: 'feature\n' }], [A], 'F1');
  const M1 = commit(repo, [...common, { path: 'main.txt', content: 'main\n' }], [A], 'M1');
  return { repo, A, F1, M1 };
}

/** B2: the feature F1 is merged into main (M2) and then main reverts it (M3). */
function revertFixture() {
  const repo = bareRepository();
  const common = [{ path: 'common.txt', content: 'shared\n' }];
  const A = commit(repo, common, [], 'A');
  const F1 = commit(repo, [...common, { path: 'x.txt', content: 'the feature\n' }], [A], 'F1');
  const M2 = commit(repo, [...common, { path: 'x.txt', content: 'the feature\n' }], [A, F1], 'M2 merges F1');
  const M3 = commit(repo, common, [M2], 'M3 reverts F1');
  return { repo, A, F1, M2, M3 };
}

const LONG_TEXT = 'a line long enough that two versions of it still look alike to rename detection\n'.repeat(8);
const OTHER_LONG_TEXT = 'a different paragraph that shares nothing with the first one but is just as long\n'.repeat(8);
const THIRD_LONG_TEXT =
  'yet another block of prose, unlike the other two and long enough for rename detection\n'.repeat(8);
const GITLINK_TARGET = 'e'.repeat(40);
const INVALID_UTF8_NAME = Buffer.from([0x62, 0x61, 0x64, 0xff, 0xfe, 0x2e, 0x74, 0x78, 0x74]);
const RAW_LOOKALIKE = `:100644 100644 ${'0'.repeat(40)} ${'1'.repeat(40)} M`;

/** Unusual names, a rename, a delete, a chmod, a binary change and a symlink change in one pair. */
function unusualFixture() {
  const repo = bareRepository();
  const shared = [
    { path: 'keep.txt', content: 'keep\n' },
    { path: 'bin.dat', content: Buffer.from([0x61, 0x00, 0x62, 0x00, 0x01]) },
    { path: 'link', mode: '120000', content: 'keep.txt' },
    { path: 'script.sh', content: '#!/bin/sh\n' },
  ];
  const base = commit(
    repo,
    [
      ...shared,
      { path: 'old name.txt', content: LONG_TEXT },
      { path: 'ol\nd.txt', content: OTHER_LONG_TEXT },
      { path: 'plain old.txt', content: THIRD_LONG_TEXT },
      { path: 'gone.txt', content: 'about to go\n' },
    ],
    [],
    'base'
  );
  const candidate = commit(
    repo,
    [
      { path: 'keep.txt', content: 'keep\n' },
      { path: 'bin.dat', content: Buffer.from([0x61, 0x00, 0x62, 0x00, 0x02, 0x00]) },
      { path: 'link', mode: '120000', content: 'elsewhere.txt' },
      { path: 'script.sh', mode: '100755', content: '#!/bin/sh\n' },
      { path: 'new\tname.txt', content: LONG_TEXT },
      { path: 'renamed from a newline.txt', content: OTHER_LONG_TEXT },
      { path: 'plain new.txt', content: THIRD_LONG_TEXT },
      { path: 'newlink', mode: '120000', content: 'keep.txt' },
      { path: 'sub', mode: '160000', oid: GITLINK_TARGET },
      { path: 'line\nbreak.txt', content: 'a newline in the path\n' },
      { path: 'ünïcode.txt', content: 'non-ascii\n' },
      { path: INVALID_UTF8_NAME, content: 'not utf-8\n' },
      { path: RAW_LOOKALIKE, content: 'a path that looks like a raw diff line\n' },
      { path: '--output=pwned', content: 'an option-shaped path\n' },
      { path: '$(touch pwned)', content: 'a command-shaped path\n' },
      { path: '; touch pwned', content: 'another one\n' },
    ],
    [base],
    'candidate'
  );
  return { repo, base, candidate };
}

/** Two criss-crossed merges: base and candidate share two merge bases, X and Y. */
function crissCrossFixture() {
  const repo = bareRepository();
  const R = commit(repo, [{ path: 'r.txt', content: 'root\n' }], [], 'R');
  const rootFiles = [{ path: 'r.txt', content: 'root\n' }];
  const X = commit(repo, [...rootFiles, { path: 'x.txt', content: 'x\n' }], [R], 'X');
  const Y = commit(repo, [...rootFiles, { path: 'y.txt', content: 'y\n' }], [R], 'Y');
  const both = [...rootFiles, { path: 'x.txt', content: 'x\n' }, { path: 'y.txt', content: 'y\n' }];
  const P = commit(repo, [...both, { path: 'p.txt', content: 'p\n' }], [X, Y], 'P');
  const Q = commit(repo, [...both, { path: 'q.txt', content: 'q\n' }], [Y, X], 'Q');
  return { repo, R, X, Y, P, Q };
}

// ---------------------------------------------------------------------------------------------
// Parsing git's NUL-delimited records
// ---------------------------------------------------------------------------------------------

describe('reading raw and numstat records by position', () => {
  const oidA = 'a'.repeat(40);
  const oidB = 'b'.repeat(40);
  const nul = (...parts) => Buffer.concat(parts.flatMap((part) => [asBuffer(part), Buffer.from([0])]));

  it('reads a path that starts with a colon, holds tabs or looks like a record as one path', () => {
    const odd = `:100644 100644 ${oidA} ${oidB} M`;
    const raw = nul(`:100644 100644 ${oidA} ${oidB} M`, odd, `:000000 100644 ${'0'.repeat(40)} ${oidB} A`, 'a\tb\nc');
    const records = parseRaw(raw);
    expect(records.map((record) => [record.status, record.pathBytes.toString()])).toEqual([
      ['M', odd],
      ['A', 'a\tb\nc'],
    ]);
  });

  it('reads a rename as two paths and keeps the score', () => {
    const records = parseRaw(nul(`:100644 100644 ${oidA} ${oidB} R087`, 'old', 'new'));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'R', score: 87 });
    expect(records[0].oldPathBytes.toString()).toBe('old');
    expect(records[0].pathBytes.toString()).toBe('new');
  });

  it('refuses a record that is not a record, or that is missing its path', () => {
    expect(() => parseRaw(nul('not a record', 'x'))).toThrow(/unexpected raw record/);
    expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} M`))).toThrow(/missing its path/);
    expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} R100`, 'only-one'))).toThrow(/missing its path/);
  });

  it('refuses a similarity score on a status that has none', () => {
    for (const status of ['M99', 'A100', 'D1', 'T50']) {
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} ${status}`, 'p')), status).toThrow(/similarity score/);
    }
  });

  it('joins raw and numstat records, and refuses them if they disagree on a path, an old path or a count of entries', () => {
    const raw = nul(`:100644 100644 ${oidA} ${oidB} R100`, 'old', 'new', `:100644 100644 ${oidA} ${oidB} M`, 'same');
    const good = nul('1\t2\t', 'old', 'new', '3\t4\tsame');
    const joined = joinInventory(raw, good);
    expect(joined.map((entry) => [entry.status, entry.path, entry.oldPath, entry.added, entry.deleted])).toEqual([
      ['R', 'new', 'old', 1, 2],
      ['M', 'same', null, 3, 4],
    ]);
    expect(() => joinInventory(raw, nul('1\t2\t', 'other-old', 'new', '3\t4\tsame'))).toThrow(/disagree on a path/);
    expect(() => joinInventory(raw, nul('1\t2\tnew', '3\t4\tsame'))).toThrow(/disagree on a path/);
    expect(() => joinInventory(raw, nul('1\t2\t', 'old', 'elsewhere', '3\t4\tsame'))).toThrow(/disagree on a path/);
    expect(() => joinInventory(raw, nul('3\t4\tsame'))).toThrow(/number of entries/);
  });

  it('splits numstat only at its first two tabs, and reads a rename and a binary file', () => {
    const rows = parseNumstat(nul('3\t4\tdir/a\tb\tc', '-\t-\tbin.dat', '5\t0\t', 'old.txt', 'new.txt'));
    expect(rows.map((row) => [row.binary, row.added, row.deleted, row.pathBytes.toString()])).toEqual([
      [false, 3, 4, 'dir/a\tb\tc'],
      [true, null, null, 'bin.dat'],
      [false, 5, 0, 'new.txt'],
    ]);
    expect(() => parseNumstat(nul('x\ty\tpath'))).toThrow(/not numbers/);
    // Each malformed record is refused for its own reason: counts that are not numbers (or not both binary)...
    for (const mixed of [
      '1\tx\tpath',
      'x\t1\tpath',
      '-\t1\tpath',
      '1\t-\tpath',
      '\t\tpath',
      '1\t\tpath',
      '\t2\tpath',
    ]) {
      expect(() => parseNumstat(nul(mixed)), JSON.stringify(mixed)).toThrow(/not numbers/);
    }
    // ...or a record that does not have two tabs at all.
    for (const short of ['path-only', '1\tpath', '\tpath', '\t', 'x']) {
      expect(() => parseNumstat(nul(short)), JSON.stringify(short)).toThrow(/unexpected numstat record/);
    }
    // A rename as the very first record has its two paths after it, and a lone old path is not enough.
    expect(parseNumstat(nul('5\t0\t', 'old', 'new', '1\t1\tx')).map((row) => row.pathBytes.toString())).toEqual([
      'new',
      'x',
    ]);
    expect(() => parseNumstat(nul('1\t2'))).toThrow(/unexpected numstat record/);
    expect(() => parseNumstat(nul('1\t2\t', 'only-old'))).toThrow(/missing a path/);
  });

  describe('PEWORK-338: a truncated or malformed stream is refused, never read as complete', () => {
    const rawRecord = `:100644 100644 ${oidA} ${oidB} M`;

    it('refuses a non-empty stream whose last token has no terminating NUL, in either stream and in both', () => {
      const truncatedRaw = Buffer.concat([nul(rawRecord), Buffer.from('src/a.ts')]);
      const truncatedNumstat = Buffer.concat([nul('1\t2\tsrc/a.ts'), Buffer.from('3\t4\tsrc/b.ts')]);
      expect(() => parseRaw(truncatedRaw)).toThrow(/NUL-terminated/);
      expect(() => parseNumstat(truncatedNumstat)).toThrow(/NUL-terminated/);
      // The same cut applied to both streams gives equal paths; it must still not join.
      const rawBoth = Buffer.concat([Buffer.from(`${rawRecord}\0src/a.ts`)]);
      const numstatBoth = Buffer.from('1\t2\tsrc/a.ts');
      expect(() => joinInventory(rawBoth, numstatBoth)).toThrow(/NUL-terminated/);
      expect(() => joinInventory(nul(rawRecord, 'src/a.ts'), numstatBoth)).toThrow(/NUL-terminated/);
      expect(() => joinInventory(rawBoth, nul('1\t2\tsrc/a.ts'))).toThrow(/NUL-terminated/);
    });

    it('still reads the empty stream as no entries, and a terminated stream as before', () => {
      expect(parseRaw(Buffer.alloc(0))).toEqual([]);
      expect(parseNumstat(Buffer.alloc(0))).toEqual([]);
      expect(joinInventory(Buffer.alloc(0), Buffer.alloc(0))).toEqual([]);
      expect(parseRaw(nul(rawRecord, 'src/a.ts'))).toHaveLength(1);
    });

    it('refuses an empty path, in a plain record and in either half of a rename', () => {
      expect(() => parseRaw(nul(rawRecord, ''))).toThrow(/empty path/);
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} R100`, '', 'new'))).toThrow(/empty path/);
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} R100`, 'old', ''))).toThrow(/empty path/);
      expect(() => parseNumstat(nul('1\t2\t', '', 'new'))).toThrow(/empty path/);
      expect(() => parseNumstat(nul('1\t2\t', 'old', ''))).toThrow(/empty path/);
    });

    it('refuses an object id that is not exactly a SHA-1 or a SHA-256 id, or whose two ids differ in length', () => {
      const sha256 = 'c'.repeat(64);
      for (const [oldOid, newOid] of [
        ['a'.repeat(41), 'b'.repeat(41)],
        ['a'.repeat(63), 'b'.repeat(63)],
        ['a'.repeat(65), 'b'.repeat(65)],
        ['a'.repeat(50), 'b'.repeat(50)],
        [oidA, sha256],
        [sha256, oidB],
      ]) {
        expect(
          () => parseRaw(nul(`:100644 100644 ${oldOid} ${newOid} M`, 'p')),
          `${oldOid.length}/${newOid.length}`
        ).toThrow(/unexpected raw record/);
      }
      expect(parseRaw(nul(`:100644 100644 ${sha256} ${sha256} M`, 'p'))).toHaveLength(1);
    });

    it('refuses a status git does not print, and a rename or copy without a score or with one above 100', () => {
      for (const status of ['Z', 'B', 'a', 'RR']) {
        expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} ${status}`, 'p'))).toThrow(/unexpected raw record/);
      }
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} R`, 'a', 'b'))).toThrow(/score/);
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} C`, 'a', 'b'))).toThrow(/score/);
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} R101`, 'a', 'b'))).toThrow(/score/);
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} C999`, 'a', 'b'))).toThrow(/score/);
      for (const status of ['A', 'C', 'D', 'M', 'R', 'T', 'U', 'X']) {
        const paired = status === 'R' || status === 'C';
        const record = paired
          ? nul(`:100644 100644 ${oidA} ${oidB} ${status}050`, 'a', 'b')
          : nul(`:100644 100644 ${oidA} ${oidB} ${status}`, 'a');
        expect(parseRaw(record), status).toHaveLength(1);
      }
    });

    it('refuses a non-octal mode, a score that is not three digits, and a count with a leading zero', () => {
      expect(() => parseRaw(nul(`:100649 100644 ${oidA} ${oidB} M`, 'p'))).toThrow(/unexpected raw record/);
      expect(() => parseRaw(nul(`:100644 999999 ${oidA} ${oidB} M`, 'p'))).toThrow(/unexpected raw record/);
      // 8 is the first digit past octal: a class that stops one digit late would still read these.
      expect(() => parseRaw(nul(`:100888 100644 ${oidA} ${oidB} M`, 'p'))).toThrow(/unexpected raw record/);
      expect(() => parseRaw(nul(`:100644 100888 ${oidA} ${oidB} M`, 'p'))).toThrow(/unexpected raw record/);
      expect(parseRaw(nul(`:177777 100777 ${oidA} ${oidB} M`, 'p'))).toHaveLength(1);
      for (const score of ['R0', 'R50', 'R0100', 'R00']) {
        expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} ${score}`, 'a', 'b')), score).toThrow(/score/);
      }
      expect(() => parseNumstat(nul('007\t1\tp'))).toThrow(/not numbers/);
      expect(() => parseNumstat(nul('1\t01\tp'))).toThrow(/not numbers/);
      expect(parseNumstat(nul('0\t0\tp'))).toHaveLength(1);
    });

    it('reads a raw record only when the whole meta token is one, with nothing before or after it', () => {
      expect(() => parseRaw(nul(`junk:100644 100644 ${oidA} ${oidB} M`, 'p'))).toThrow(
        /unexpected raw record at token 0/
      );
      expect(() => parseRaw(nul(` :100644 100644 ${oidA} ${oidB} M`, 'p'))).toThrow(/unexpected raw record at token 0/);
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} M junk`, 'p'))).toThrow(
        /unexpected raw record at token 0/
      );
      expect(() => parseRaw(nul(`:100644 100644 ${oidA} ${oidB} M\n`, 'p'))).toThrow(
        /unexpected raw record at token 0/
      );
    });

    it('refuses a count that is not a safe integer, and accepts the largest that is', () => {
      const unsafe = String(Number.MAX_SAFE_INTEGER) + '0';
      expect(() => parseNumstat(nul(`${unsafe}\t1\tp`))).toThrow(/safe integer/);
      expect(() => parseNumstat(nul(`1\t${unsafe}\tp`))).toThrow(/safe integer/);
      expect(() => parseNumstat(nul(`9007199254740992\t0\tp`))).toThrow(/safe integer/);
      expect(parseNumstat(nul(`${Number.MAX_SAFE_INTEGER}\t0\tp`))[0].added).toBe(Number.MAX_SAFE_INTEGER);
    });

    it.each(['sha1', 'sha256'])(
      'reads real git output for add, edit, delete, binary, rename and copy unchanged (%s)',
      (format) => {
        const repo = bareRepository(format);
        const text = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';
        const binary = Buffer.from([0, 1, 2, 3, 0, 255, 0]);
        const base = commit(repo, [
          { path: 'edit.txt', content: 'a\nb\n' },
          { path: 'gone.txt', content: 'bye\n' },
          { path: 'move-me.txt', content: text },
          { path: 'src.txt', content: text.replace('one', 'uno') },
          { path: 'bin.dat', content: binary },
        ]);
        const candidate = commit(
          repo,
          [
            { path: 'edit.txt', content: 'a\nb\nc\n' },
            { path: 'new.txt', content: 'hello\n' },
            { path: 'moved.txt', content: text },
            { path: 'src.txt', content: text.replace('one', 'uno') },
            { path: 'src-copy.txt', content: text.replace('one', 'uno') },
            { path: 'bin.dat', content: Buffer.from([0, 9, 9, 9, 0]) },
          ],
          [base]
        );
        const common = [
          'diff-tree',
          '--no-ext-diff',
          '--no-textconv',
          '-r',
          '-z',
          '-M50%',
          '-C50%',
          '--find-copies-harder',
        ];
        const raw = git(repo, [...common, '--no-abbrev', '--raw', base, candidate, '--']);
        const numstat = git(repo, [...common, '--numstat', base, candidate, '--']);
        const entries = joinInventory(raw, numstat);
        const byPath = Object.fromEntries(entries.map((entry) => [entry.path, entry.status]));
        expect(byPath).toMatchObject({
          'edit.txt': 'M',
          'new.txt': 'A',
          'gone.txt': 'D',
          'moved.txt': 'R',
          'src-copy.txt': 'C',
          'bin.dat': 'M',
        });
        expect(entries.find((entry) => entry.path === 'bin.dat').binary).toBe(true);
        expect(entries.find((entry) => entry.path === 'new.txt').oldOid).toBe('0'.repeat(format === 'sha1' ? 40 : 64));
        // Cutting the final NUL off both real streams must not read as a complete inventory.
        expect(() => joinInventory(raw.subarray(0, raw.length - 1), numstat.subarray(0, numstat.length - 1))).toThrow(
          /NUL-terminated/
        );
      }
    );
  });

  it('keeps UTF-8 as text and anything else as base64 that gives the same bytes back', () => {
    expect(describePath(Buffer.from('ünï\t'))).toEqual({ path: 'ünï\t', enc: 'utf8' });
    const described = describePath(INVALID_UTF8_NAME);
    expect(described.enc).toBe('b64');
    expect(pathBytes(described.path, described.enc).equals(INVALID_UTF8_NAME)).toBe(true);
    // A byte order mark is part of the name: kept in the text, not stripped, and the bytes come back exactly.
    const withMark = Buffer.from([0xef, 0xbb, 0xbf, 0x61]);
    const marked = describePath(withMark);
    expect(marked).toEqual({ path: '\ufeffa', enc: 'utf8' });
    expect(pathBytes(marked.path, marked.enc).equals(withMark)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// D01
// ---------------------------------------------------------------------------------------------

describe('D01: a diverged base and a reverted change give two exact diffs and no landed claim', () => {
  it('a base that moved on: the feature delta is the candidate edit, the tip delta also shows what the base did', () => {
    const { repo, A, F1, M1 } = forkFixture();
    const result = collect(repo, M1, F1);
    expect(result.manifest.status).toBe('complete');
    expect(semanticOf(result).graph).toEqual({
      mergeBases: [A],
      divergence: { baseOnly: 1, candidateOnly: 1, relation: 'diverged' },
    });
    expect(semanticOf(result).featureDelta.mergeBase).toBe(A);
    expect(describeEntries(entriesOf(result, 'featureDelta'))).toEqual(['A:feature.txt']);
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['A:feature.txt', 'D:main.txt']);
    // The base-side change is flagged as not the candidate's, so it cannot be read as a deletion by the candidate.
    expect(riskKeys(result)).toContain('tip:tip-only-paths=1');
    const tipOnly = semanticOf(result).risks.find((risk) => risk.code === 'tip-only-paths');
    expect(tipOnly.sample).toEqual([{ path: 'main.txt', enc: 'utf8' }]);
  });

  it('a feature merged into main and then reverted there: ancestry is reported, survival is not', () => {
    const { repo, F1, M3 } = revertFixture();
    const result = collect(repo, M3, F1);
    const semantic = semanticOf(result);
    expect(semantic.graph.divergence).toEqual({
      baseOnly: 2,
      candidateOnly: 0,
      relation: 'candidate-is-ancestor-of-base',
    });
    expect(semantic.graph.mergeBases).toEqual([F1]);
    // Nothing for the candidate to review against its own merge base...
    expect(semantic.featureDelta).toMatchObject({ status: 'complete', mergeBase: F1, entries: [] });
    expect(riskKeys(result)).toContain('feature:empty-feature-delta=1');
    // ...and the tip delta says the candidate has a file the base lacks, an addition and not a deletion.
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['A:x.txt']);
    // The record states that none of this is evidence of landing, and says it exactly once.
    expect(semantic.inference).toBe(INFERENCE_NOTICE);
    const keys = JSON.stringify(result.summary).match(/"(landed|survives|survival|merged|wired|safe)[^"]*":/g);
    expect(keys).toBeNull();
  });

  it('the reverse pair: the same files, seen from the other side, are a deletion', () => {
    const { repo, F1, M3 } = revertFixture();
    const result = collect(repo, F1, M3);
    expect(describeEntries(entriesOf(result, 'featureDelta'))).toEqual(['D:x.txt']);
    expect(semanticOf(result).graph.divergence.relation).toBe('base-is-ancestor-of-candidate');
  });

  it('is the same commit on both sides: empty inventories and a same-commit relation', () => {
    const { repo, F1 } = forkFixture();
    const result = collect(repo, F1, F1);
    expect(semanticOf(result).graph.divergence).toEqual({ baseOnly: 0, candidateOnly: 0, relation: 'same-commit' });
    expect(entriesOf(result, 'tipDelta')).toEqual([]);
    expect(result.manifest.status).toBe('complete');
  });
});

// ---------------------------------------------------------------------------------------------
// D02
// ---------------------------------------------------------------------------------------------

describe('D02: names, modes, binaries and unusual repositories give exact coverage or an explicit hold', () => {
  it('keeps every unusual path byte for byte, and tells a rename, a delete, a chmod, a binary and a symlink apart', () => {
    const { repo, base, candidate } = unusualFixture();
    const before = snapshot(repo);
    const cwd = process.cwd();
    const result = collect(repo, base, candidate);
    expect(result.manifest.status).toBe('complete');
    expect(snapshot(repo)).toEqual(before);
    expect(existsSync(join(cwd, 'pwned'))).toBe(false);

    const entries = entriesOf(result, 'tipDelta');
    const byBytes = new Map(entries.map((entry) => [pathBytes(entry.path, entry.enc).toString('latin1'), entry]));
    const named = (name) => byBytes.get(asBuffer(name).toString('latin1'));

    expect(named('new\tname.txt')).toMatchObject({ status: 'R', score: 100, oldPath: 'old name.txt', oldEnc: 'utf8' });
    expect(named('gone.txt')).toMatchObject({ status: 'D' });
    expect(named('script.sh')).toMatchObject({ status: 'M', oldMode: '100644', newMode: '100755', binary: false });
    expect(named('bin.dat')).toMatchObject({ status: 'M', binary: true, added: null, deleted: null });
    expect(named('link')).toMatchObject({ status: 'M', oldMode: '120000', newMode: '120000' });
    expect(named('line\nbreak.txt')).toMatchObject({ status: 'A', enc: 'utf8' });
    expect(named('ünïcode.txt')).toMatchObject({ status: 'A', enc: 'utf8' });
    expect(named(INVALID_UTF8_NAME)).toMatchObject({ status: 'A', enc: 'b64' });
    expect(named(RAW_LOOKALIKE)).toMatchObject({ status: 'A', enc: 'utf8' });
    expect(named('--output=pwned')).toMatchObject({ status: 'A' });
    expect(named('$(touch pwned)')).toMatchObject({ status: 'A' });
    expect(named('; touch pwned')).toMatchObject({ status: 'A' });
    // Nine additions (a symlink and a gitlink among them), 'bin.dat', 'link' and 'script.sh' modified, three renames
    // counted once each, and 'gone.txt' deleted.
    expect(entries).toHaveLength(16);
    expect(named('plain new.txt')).toMatchObject({ status: 'R', score: 100, oldPath: 'plain old.txt' });
    // The totals are what git itself adds up, with binary files counting for nothing and as one binary file.
    const totals = git(repo, ['diff-tree', '-r', '-M', '--numstat', base, candidate])
      .toString('utf8')
      .split('\n')
      .filter((line) => line.includes('\t'))
      .map((line) => line.split('\t'));
    const sum = (column) => totals.reduce((total, row) => total + (row[column] === '-' ? 0 : Number(row[column])), 0);
    const counts = semanticOf(result).tipDelta.counts;
    expect([counts.added, counts.deleted, counts.binary]).toEqual([sum(0), sum(1), 1]);
    expect(counts.added).toBeGreaterThan(0);
    expect(counts.deleted).toBeGreaterThan(0);
    expect(named('renamed from a newline.txt')).toMatchObject({ status: 'R', oldPath: 'ol\nd.txt' });
    expect(named('newlink')).toMatchObject({ status: 'A', newMode: '120000' });
    expect(named('sub')).toMatchObject({ status: 'A', newMode: '160000', newOid: GITLINK_TARGET });
    expect(new Set(entries.map((entry) => `${entry.enc}:${entry.path}`)).size).toBe(entries.length);

    const keys = riskKeys(result);
    expect(keys).toEqual(
      expect.arrayContaining([
        'tip:binary-files=1',
        'tip:mode-changes=1',
        'tip:symlinks=2',
        'tip:submodules=1',
        'tip:renames-or-copies=3',
        'tip:deleted-files=1',
        'tip:non-utf8-paths=1',
        // 'line\nbreak.txt', 'new\tname.txt', and the rename whose OLD path holds the newline.
        'tip:control-character-paths=3',
      ])
    );
  });

  it('with a single merge base the feature delta is the same inventory as the tip delta here', () => {
    const { repo, base, candidate } = unusualFixture();
    const result = collect(repo, base, candidate);
    expect(entriesOf(result, 'featureDelta')).toEqual(entriesOf(result, 'tipDelta'));
    // Nothing is in the tip delta alone, so there is no such risk, not even one with a count of zero.
    expect(semanticOf(result).risks.some((risk) => risk.code === 'tip-only-paths')).toBe(false);
  });

  it('is a hold, not a guess, in a shallow repository: the tip diff is still exact and the graph is unknown', () => {
    const { repo, F1 } = forkFixture();
    const shallow = temporaryDirectory();
    execFileSync('git', ['clone', '-q', '--depth', '1', '--no-local', pathToFileURL(repo).href, shallow], {
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    git(shallow, ['fetch', '-q', '--depth', '1', 'origin', F1]);
    const tipOfClone = trimmed(git(shallow, ['rev-parse', 'FETCH_HEAD']));
    expect(trimmed(git(shallow, ['rev-parse', '--is-shallow-repository']))).toBe('true');
    const result = collect(shallow, tipOfClone, tipOfClone);
    expect(result.manifest.status).toBe('hold');
    expect(holdCodes(result)).toContain('shallow-repository');
    expect(semanticOf(result).graph).toEqual({ mergeBases: null, divergence: null });
    expect(semanticOf(result).featureDelta.status).toBe('unknown');
    expect(semanticOf(result).tipDelta).toMatchObject({ status: 'complete', entries: [] });
    // Holds are listed in a fixed order whatever order they were found in (the shallow one is found first).
    const several = collect(shallow, 'c'.repeat(40), tipOfClone);
    expect(semanticOf(several).holds).toEqual([
      { code: 'object-missing', detail: 'base' },
      { code: 'shallow-repository', detail: null },
    ]);
  });

  it('holds on an object that is not in the repository, naming which side', () => {
    const { repo, F1 } = forkFixture();
    const absent = 'c'.repeat(40);
    const result = collect(repo, absent, F1);
    expect(result.manifest.status).toBe('hold');
    expect(semanticOf(result).holds).toContainEqual({ code: 'object-missing', detail: 'base' });
    expect(semanticOf(result).tipDelta.status).toBe('unknown');
    const both = collect(repo, absent, 'd'.repeat(40));
    expect(semanticOf(both).holds.map((hold) => hold.detail)).toEqual(['base', 'candidate']);
  });

  it('raises a risk, not a silent list, when git skips exhaustive rename detection because of its limit', () => {
    const repo = bareRepository();
    const lines = (word) => `${word} paragraph\n`.repeat(12);
    const before = ['a', 'b', 'c', 'd'].map((name) => ({ path: `${name}.txt`, content: lines(name) }));
    const after = ['a', 'b', 'c', 'd'].map((name) => ({
      path: `moved-${name}.txt`,
      content: `${lines(name)}one more line\n`,
    }));
    const A = commit(repo, before, [], 'A');
    const B = commit(repo, after, [A], 'B');
    // A limit of one makes four candidates too many: the same repository, only the configured limit differs.
    const unlimited = collect(repo, A, B);
    expect(riskKeys(unlimited).some((key) => key.includes('rename-detection-skipped'))).toBe(false);
    expect(describeEntries(entriesOf(unlimited, 'tipDelta')).every((entry) => entry.startsWith('R:'))).toBe(true);
    git(repo, ['config', 'diff.renameLimit', '1']);
    const limited = collect(repo, A, B);
    expect(riskKeys(limited)).toContain('tip:rename-detection-skipped=1');
    expect(limited.manifest.status).toBe('complete');
  });

  it('holds, naming the tree, when the tree of a commit is gone from the object store', () => {
    const { repo, F1, M1 } = forkFixture();
    const tree = trimmed(git(repo, ['rev-parse', `${F1}^{tree}`]));
    rmSync(join(repo, 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    const result = collect(repo, M1, F1);
    expect(result.manifest.status).toBe('hold');
    // One hold and nothing computed behind it: the graph is not read from a commit whose tree is unreadable.
    expect(semanticOf(result).holds).toEqual([{ code: 'object-missing', detail: 'candidate tree' }]);
    expect(semanticOf(result).graph.mergeBases).toBeNull();
    expect(semanticOf(result).tipDelta.status).toBe('unknown');
    expect(semanticOf(result).candidateTree).toBeNull();
  });

  it.skipIf(IS_WINDOWS)(
    'a merge-base that times out is a hold and not a claim that there is no common ancestor',
    () => {
      const { repo, F1, M1 } = forkFixture();
      const wrapper = join(temporaryDirectory(), 'git-slow-merge-base');
      writeFileSync(
        wrapper,
        '#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = merge-base ]; then exec sleep 20; fi\ndone\nexec git "$@"\n'
      );
      chmodSync(wrapper, 0o755);
      // Every git call shares this limit and only merge-base is slow, so the limit has to clear process start-up under a
      // loaded gate; the wrapper sleeps far longer, so the merge-base call still times out.
      const result = collect(repo, M1, F1, { gitPath: wrapper, timeoutMs: 3000 });
      expect(semanticOf(result).holds).toContainEqual({ code: 'git-timeout', detail: 'merge-base' });
      expect(riskKeys(result).some((key) => key.includes('no-merge-base'))).toBe(false);
      expect(semanticOf(result).graph.mergeBases).toBeNull();
      expect(semanticOf(result).featureDelta.status).toBe('unknown');
      expect(semanticOf(result).tipDelta.status).toBe('complete');
    }
  );

  /**
   * A `git` that runs the real one and rewrites only the output of `diff-tree --raw` (or `--numstat`), so the dossier
   * meets a cut or garbled stream exactly as it would from a git whose output was cut short.
   */
  function gitRewritingDiffTree(rewrite) {
    const directory = temporaryDirectory();
    const script = join(directory, 'rewrite.mjs');
    writeFileSync(
      script,
      [
        "import { spawnSync } from 'node:child_process';",
        'const args = process.argv.slice(2);',
        "const result = spawnSync('git', args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });",
        "const kind = args.includes('diff-tree') ? (args.includes('--raw') ? 'raw' : args.includes('--numstat') ? 'numstat' : null) : null;",
        `const rewrite = ${rewrite};`,
        'process.stdout.write(kind === null ? result.stdout : rewrite(kind, result.stdout));',
        'process.stderr.write(result.stderr);',
        'process.exit(result.status ?? 1);',
        '',
      ].join('\n')
    );
    const wrapper = join(directory, 'git-rewriting-diff-tree');
    writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    return wrapper;
  }

  describe.skipIf(IS_WINDOWS)('a diff-tree stream that is cut short or malformed', () => {
    it('a good stream through the same wrapper stays complete with no hold (the control)', () => {
      const { repo, F1, M1 } = forkFixture();
      const result = collect(repo, M1, F1, { gitPath: gitRewritingDiffTree('(kind, bytes) => bytes') });
      expect(result.manifest.status).toBe('complete');
      expect(holdCodes(result)).toEqual([]);
      expect(semanticOf(result).tipDelta.status).toBe('complete');
      expect(semanticOf(result).featureDelta.status).toBe('complete');
    });

    it('a raw stream that lost its last byte is an inventory-mismatch hold, never a complete dossier', () => {
      const { repo, F1, M1 } = forkFixture();
      const cut = gitRewritingDiffTree(
        "(kind, bytes) => (kind === 'raw' ? bytes.subarray(0, bytes.length - 1) : bytes)"
      );
      const result = collect(repo, M1, F1, { gitPath: cut });
      expect(result.manifest.status).toBe('hold');
      expect(semanticOf(result).holds).toContainEqual({
        code: 'inventory-mismatch',
        detail: 'git output is not NUL-terminated, so it was cut short',
      });
      expect(semanticOf(result).tipDelta.status).toBe('unknown');
      expect(semanticOf(result).featureDelta.status).toBe('unknown');
    });

    it('a numstat stream that is not a numstat record is an inventory-mismatch hold', () => {
      const { repo, F1, M1 } = forkFixture();
      const garbled = gitRewritingDiffTree(
        "(kind, bytes) => (kind === 'numstat' ? Buffer.from('not a record\\0') : bytes)"
      );
      const result = collect(repo, M1, F1, { gitPath: garbled });
      expect(result.manifest.status).toBe('hold');
      expect(semanticOf(result).holds).toContainEqual({
        code: 'inventory-mismatch',
        detail: 'unexpected numstat record at token 0',
      });
      expect(semanticOf(result).tipDelta.status).toBe('unknown');
      expect(semanticOf(result).featureDelta.status).toBe('unknown');
    });

    it('a stream that parses but disagrees between raw and numstat is an inventory-mismatch hold', () => {
      const { repo, F1, M1 } = forkFixture();
      const empty = gitRewritingDiffTree("(kind, bytes) => (kind === 'numstat' ? Buffer.alloc(0) : bytes)");
      const result = collect(repo, M1, F1, { gitPath: empty });
      expect(result.manifest.status).toBe('hold');
      expect(semanticOf(result).holds).toContainEqual({
        code: 'inventory-mismatch',
        detail: 'raw and numstat disagree on the number of entries',
      });
    });
  });

  it('a scope never covers a path that is not text: it is outside, by its exact bytes', () => {
    const { repo, base, candidate } = unusualFixture();
    const everythingElse = collect(repo, base, candidate)
      .manifest.semantic.tipDelta.entries.filter((entry) => entry.enc === 'utf8')
      .flatMap((entry) => [entry.path, ...(entry.oldPath === null ? [] : [entry.oldPath])])
      .filter((path) => !path.includes('\0'));
    const result = collect(repo, base, candidate, { scope: { paths: everythingElse } });
    expect(semanticOf(result).scope.outside).toEqual([{ path: INVALID_UTF8_NAME.toString('base64'), enc: 'b64' }]);
    expect(riskKeys(result)).toContain('scope:scope-mismatch=1');
  });

  it('holds on an object that is a tree, not a commit', () => {
    const { repo, F1 } = forkFixture();
    const tree = trimmed(git(repo, ['rev-parse', `${F1}^{tree}`]));
    const result = collect(repo, tree, F1);
    // Nothing else is asked once an object is known not to be a commit: one hold, no half-answers behind it.
    expect(semanticOf(result).holds).toEqual([{ code: 'not-a-commit', detail: 'base' }]);
    expect(semanticOf(result).graph.mergeBases).toBeNull();
    expect(semanticOf(result).tipDelta.status).toBe('unknown');
  });

  it('holds on an object id the repository has never heard of, and asks nothing further', () => {
    const { repo, F1 } = forkFixture();
    const result = collect(repo, 'c'.repeat(40), F1);
    expect(semanticOf(result).holds).toEqual([{ code: 'object-missing', detail: 'base' }]);
    expect(semanticOf(result).tipDelta.status).toBe('unknown');
    expect(result.manifest.diagnostics.map((entry) => entry.command)).toEqual(['cat-file']);
  });

  it('holds when a blob the diff must read is gone from the object store', () => {
    const { repo, F1, M1 } = forkFixture();
    const blob = trimmed(git(repo, ['rev-parse', `${F1}:feature.txt`]));
    rmSync(join(repo, 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    const result = collect(repo, M1, F1);
    expect(result.manifest.status).toBe('hold');
    expect(holdCodes(result)).toContain('object-missing');
    expect(semanticOf(result).tipDelta.status).toBe('unknown');
    expect(semanticOf(result).tipDelta.entries).toBeUndefined();
  });

  it('holds when the history behind a commit is missing, and says the graph is incomplete or the object missing', () => {
    const { repo, A, F1, M1 } = forkFixture();
    rmSync(join(repo, 'objects', A.slice(0, 2), A.slice(2)), { force: true });
    const result = collect(repo, M1, F1);
    expect(result.manifest.status).toBe('hold');
    // Each command that needed the missing object says so under its own name.
    expect(semanticOf(result).holds).toEqual([
      { code: 'object-missing', detail: 'merge-base' },
      { code: 'object-missing', detail: 'rev-list' },
    ]);
    expect(riskKeys(result).some((key) => key.includes('no-merge-base'))).toBe(false);
  });

  it('ignores a replacement ref, reads the real objects and reports the ref as a risk', () => {
    const { repo, F1, M1 } = forkFixture();
    const realTree = trimmed(git(repo, ['rev-parse', `${F1}^{tree}`]));
    git(repo, ['replace', F1, M1]);
    // The control: with replacement active, git itself sees M1's tree where F1 is.
    expect(trimmed(git(repo, ['rev-parse', `${F1}^{tree}`]))).not.toBe(realTree);
    const result = collect(repo, M1, F1);
    expect(semanticOf(result).candidateTree).toBe(realTree);
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['A:feature.txt', 'D:main.txt']);
    expect(riskKeys(result)).toContain('repository:replace-refs=1');
    expect(result.manifest.status).toBe('complete');
  });

  it('sees a grafts file, also in a repository whose directory name ends in a space', () => {
    const { repo, F1 } = forkFixture();
    writeFileSync(join(repo, 'info', 'grafts'), '');
    const result = collect(repo, F1, F1);
    expect(riskKeys(result)).toContain('repository:grafts-file=1');
    expect(semanticOf(result).repository.graftsFile).toBe(true);
    expect(result.manifest.status).toBe('complete');
    expect(riskKeys(collect(forkFixture().repo, F1, F1)).some((key) => key.includes('grafts'))).toBe(false);
    if (!IS_WINDOWS) {
      const spaced = join(temporaryDirectory(), 'repo ');
      execFileSync('git', ['init', '--bare', '-q', spaced], { env: gitEnvironment() });
      const A = commit(spaced, [{ path: 'a.txt', content: 'a\n' }], [], 'A');
      writeFileSync(join(spaced, 'info', 'grafts'), '');
      expect(riskKeys(collect(spaced, A, A))).toContain('repository:grafts-file=1');
    }
  });

  it('turns the output of --git-path into an absolute path of bytes without trimming or decoding it', () => {
    const relative = gitPathBytes('/r p', Buffer.from('.git/info/grafts\n'));
    expect(relative.toString()).toBe('/r p/.git/info/grafts');
    expect(gitPathBytes('/r', Buffer.from('/x/info/grafts \n')).toString()).toBe('/x/info/grafts ');
    expect(gitPathBytes('/r', Buffer.from('C:/x/info/grafts\n')).toString()).toBe('C:/x/info/grafts');
    const odd = Buffer.concat([Buffer.from('/x/'), Buffer.from([0xff, 0xfe]), Buffer.from('/g\n')]);
    expect(
      gitPathBytes('/r', odd).equals(Buffer.concat([Buffer.from('/x/'), Buffer.from([0xff, 0xfe]), Buffer.from('/g')]))
    ).toBe(true);
    expect(gitPathBytes('/r', Buffer.from(' lead')).toString()).toBe('/r/ lead');
  });

  it('does not pick a merge base when there are several: the feature delta is ambiguous and both are listed', () => {
    const { repo, X, Y, P, Q } = crissCrossFixture();
    const result = collect(repo, P, Q);
    expect(semanticOf(result).graph.mergeBases).toEqual([X, Y].sort());
    expect(semanticOf(result).featureDelta).toMatchObject({ status: 'ambiguous', mergeBases: [X, Y].sort() });
    expect(semanticOf(result).featureDelta.entries).toBeUndefined();
    expect(semanticOf(result).tipDelta.status).toBe('complete');
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['D:p.txt', 'A:q.txt']);
    expect(riskKeys(result)).toContain('graph:multiple-merge-bases=2');
  });

  it('reports commits that share no history instead of inventing a base', () => {
    const repo = bareRepository();
    const one = commit(repo, [{ path: 'a.txt', content: 'a\n' }], [], 'one');
    const two = commit(repo, [{ path: 'b.txt', content: 'b\n' }], [], 'two');
    const result = collect(repo, one, two);
    expect(semanticOf(result).graph.mergeBases).toEqual([]);
    expect(semanticOf(result).featureDelta).toMatchObject({ status: 'none', mergeBases: [] });
    expect(riskKeys(result)).toContain('graph:no-merge-base=1');
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['D:a.txt', 'A:b.txt']);
  });

  it('holds with an exact marker when the output is larger than the cap, and returns no list that looks complete', () => {
    const { repo, base, candidate } = unusualFixture();
    const result = collect(repo, base, candidate, { maxOutputBytes: 200 });
    expect(result.manifest.status).toBe('hold');
    expect(holdCodes(result)).toContain('output-cap');
    expect(semanticOf(result).tipDelta.status).toBe('unknown');
    expect(semanticOf(result).tipDelta.entries).toBeUndefined();
    expect(result.summary.entries).toEqual({ feature: [], tip: [] });
  });

  it.skipIf(IS_WINDOWS)('holds on a git that does not answer within the limit, without waiting for it', () => {
    const { repo, F1 } = forkFixture();
    const slow = join(temporaryDirectory(), 'slow-git');
    writeFileSync(slow, '#!/bin/sh\nexec sleep 20\n');
    chmodSync(slow, 0o755);
    const started = Date.now();
    const result = collect(repo, F1, F1, { gitPath: slow, timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.manifest.status).toBe('hold');
    expect(holdCodes(result)).toContain('git-timeout');
    expect(result.manifest.diagnostics.length).toBeGreaterThan(0);
  });

  it('holds when git cannot be started, and when the directory is not a repository', () => {
    const { repo, F1 } = forkFixture();
    const missingGit = collect(repo, F1, F1, { gitPath: join(temporaryDirectory(), 'no-such-git') });
    expect(holdCodes(missingGit)).toContain('git-unavailable');
    const notRepository = collect(temporaryDirectory(), F1, F1);
    expect(holdCodes(notRepository)).toContain('not-a-repository');
    // What was never read is unknown, not false or zero.
    for (const result of [missingGit, notRepository]) {
      expect(semanticOf(result).repository).toEqual({
        shallow: null,
        partialClone: null,
        replaceRefs: null,
        graftsFile: null,
      });
    }
    expect(semanticOf(collect(repo, F1, F1)).repository).toEqual({
      shallow: false,
      partialClone: false,
      replaceRefs: 0,
      graftsFile: false,
    });
  });

  it('holds when the object format of the repository is not the one of the ids', () => {
    const { repo } = forkFixture();
    const result = collect(repo, 'a'.repeat(64), 'b'.repeat(64));
    expect(holdCodes(result)).toContain('object-format-mismatch');
  });

  it('reads a SHA-256 repository with 64-digit ids, and holds when the ids and the repository disagree', () => {
    const repo = bareRepository('sha256');
    const A = commit(repo, [{ path: 'a.txt', content: 'a\n' }], [], 'A');
    const B = commit(
      repo,
      [
        { path: 'a.txt', content: 'a\n' },
        { path: 'b.txt', content: 'b\n' },
      ],
      [A],
      'B'
    );
    expect(A).toHaveLength(64);
    const result = collect(repo, A, B);
    expect(result.manifest.status).toBe('complete');
    expect(semanticOf(result).objectFormat).toBe('sha256');
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['A:b.txt']);
    expect(semanticOf(result).graph.mergeBases).toEqual([A]);
    // Ids of the other length are the repository's mismatch, not an unknown object.
    expect(holdCodes(collect(repo, 'a'.repeat(40), 'b'.repeat(40)))).toContain('object-format-mismatch');
    const sha1 = forkFixture();
    expect(holdCodes(collect(sha1.repo, A, B))).toContain('object-format-mismatch');
  });

  it.skipIf(IS_WINDOWS)('guesses the object format from the length of the ids only when git cannot say it', () => {
    const wrapper = join(temporaryDirectory(), 'git-without-object-format');
    writeFileSync(
      wrapper,
      '#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = --show-object-format ]; then echo usage >&2; exit 129; fi\ndone\nexec git "$@"\n'
    );
    chmodSync(wrapper, 0o755);
    const { repo, F1 } = forkFixture();
    const guessed = collect(repo, F1, F1, { gitPath: wrapper });
    expect(guessed.manifest.status).toBe('complete');
    expect(semanticOf(guessed).objectFormat).toBe('sha1');
    const wide = bareRepository('sha256');
    const A = commit(wide, [{ path: 'a.txt', content: 'a\n' }], [], 'A');
    const wideGuess = collect(wide, A, A, { gitPath: wrapper });
    expect(wideGuess.manifest.status).toBe('complete');
    expect(semanticOf(wideGuess).objectFormat).toBe('sha256');
    // With the format guessed from the ids, ids of the other length are simply objects this repository lacks.
    expect(holdCodes(collect(wide, F1, F1, { gitPath: wrapper }))).toEqual(['object-missing', 'object-missing']);
  });

  it('holds on a partial clone, however it is marked, because the history cannot be proved whole', () => {
    for (const [key, value] of [
      ['extensions.partialClone', 'origin'],
      ['remote.origin.promisor', 'true'],
    ]) {
      const { repo, F1, M1 } = forkFixture();
      git(repo, ['config', key, value]);
      const result = collect(repo, M1, F1);
      expect(result.manifest.status, key).toBe('hold');
      expect(semanticOf(result).holds, key).toContainEqual({ code: 'partial-clone', detail: null });
      expect(semanticOf(result).repository.partialClone, key).toBe(true);
    }
  });

  it.skipIf(IS_WINDOWS)('holds, and does not claim the repository is complete, when git config cannot be read', () => {
    const wrapper = join(temporaryDirectory(), 'git-config-fails');
    writeFileSync(
      wrapper,
      '#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = config ]; then exit 2; fi\ndone\nexec git "$@"\n'
    );
    chmodSync(wrapper, 0o755);
    const { repo, F1, M1 } = forkFixture();
    const result = collect(repo, M1, F1, { gitPath: wrapper });
    expect(result.manifest.status).toBe('hold');
    expect(semanticOf(result).holds).toContainEqual({ code: 'partial-clone-unknown', detail: null });
    expect(semanticOf(result).repository.partialClone).toBeNull();
  });

  it.skipIf(IS_WINDOWS)('treats each unreadable repository fact as unknown, with a hold of its own', () => {
    const { repo, F1, M1 } = forkFixture();
    const stub = (name, condition, body) => {
      const path = join(temporaryDirectory(), name);
      writeFileSync(
        path,
        `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = ${condition} ]; then ${body}; fi\ndone\nexec git "$@"\n`
      );
      chmodSync(path, 0o755);
      return path;
    };
    const noReplaceList = collect(repo, M1, F1, { gitPath: stub('git-no-replace', 'for-each-ref', 'exit 2') });
    expect(semanticOf(noReplaceList).holds).toEqual([{ code: 'replace-refs-unknown', detail: null }]);
    expect(semanticOf(noReplaceList).repository.replaceRefs).toBeNull();
    const noGraftsPath = collect(repo, M1, F1, { gitPath: stub('git-no-grafts', 'info/grafts', 'exit 2') });
    expect(semanticOf(noGraftsPath).holds).toEqual([{ code: 'grafts-unknown', detail: null }]);
    expect(semanticOf(noGraftsPath).repository.graftsFile).toBeNull();
    // Output from `git config` is judged by its length: nothing printed is not a partial clone, anything printed is.
    const silent = collect(repo, M1, F1, { gitPath: stub('git-silent-config', 'config', 'exit 0') });
    expect(silent.manifest.status).toBe('complete');
    expect(semanticOf(silent).repository.partialClone).toBe(false);
    const oneByte = collect(repo, M1, F1, { gitPath: stub('git-one-byte-config', 'config', 'printf x; exit 0') });
    expect(semanticOf(oneByte).holds).toEqual([{ code: 'partial-clone', detail: null }]);
  });

  it.skipIf(IS_WINDOWS)(
    'a diff that succeeds in one of its two forms and fails in the other is a hold, not a half-inventory',
    () => {
      const { repo, F1, M1 } = forkFixture();
      const wrapper = join(temporaryDirectory(), 'git-numstat-fails');
      writeFileSync(
        wrapper,
        '#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = --numstat ]; then echo broken >&2; exit 3; fi\ndone\nexec git "$@"\n'
      );
      chmodSync(wrapper, 0o755);
      const result = collect(repo, M1, F1, { gitPath: wrapper });
      expect(result.manifest.status).toBe('hold');
      expect(new Set(holdCodes(result))).toEqual(new Set(['git-failed']));
      expect(semanticOf(result).tipDelta.status).toBe('unknown');
      expect(semanticOf(result).featureDelta.status).toBe('unknown');
    }
  );

  it('gives git an empty global configuration it can open on this platform, not the operating system null device', () => {
    expect(EMPTY_CONFIG_PATH).toBe(EMPTY_CONFIG);
    // On POSIX that is the null device itself; on Windows the null device is a path Git cannot read as a file.
    expect(EMPTY_CONFIG_PATH).toBe(IS_WINDOWS ? 'NUL' : devNull);
    const { repo, F1 } = forkFixture();
    expect(collect(repo, F1, F1).manifest.status).toBe('complete');
  });

  it('has the limits the contract names: 30 s and 32 MiB per command, three sample paths, 8 KiB, 1000 scope entries', () => {
    expect([DEFAULT_TIMEOUT_MS, DEFAULT_MAX_OUTPUT_BYTES, SAMPLE_LIMIT, SUMMARY_BYTE_CAP, SCOPE_MAX_ENTRIES]).toEqual([
      30_000, 33_554_432, 3, 8192, 1000,
    ]);
    expect([DOSSIER_SCHEMA, SUMMARY_SCHEMA]).toEqual(['review-dossier-v1', 'review-dossier-summary-v1']);
    expect(normalizeScope({ paths: Array.from({ length: 1000 }, (_, index) => `p${index}`) }).paths).toHaveLength(1000);
    expect(() => normalizeScope({ paths: Array.from({ length: 1001 }, (_, index) => `p${index}`) })).toThrow(
      DossierInputError
    );
  });

  describe.skipIf(IS_WINDOWS)('runGit reports how a command ended, never a partial result as a good one', () => {
    function fakeGit(script) {
      const path = join(temporaryDirectory(), 'fake-git');
      writeFileSync(path, `#!/bin/sh\n${script}\n`);
      chmodSync(path, 0o755);
      return path;
    }

    it('takes up to 32 MiB of output by default and refuses more, as a cap and not as a short list', () => {
      const big = fakeGit('head -c 2097152 /dev/zero');
      const whole = runGit(temporaryDirectory(), ['rev-list', 'x'], { gitPath: big });
      expect([whole.ok, whole.kind, whole.stdout.length]).toEqual([true, null, 2_097_152]);
      const capped = runGit(temporaryDirectory(), ['rev-list', 'x'], { gitPath: big, maxOutputBytes: 1000 });
      expect([capped.ok, capped.kind, capped.status, capped.stdout.length]).toEqual([false, 'output-cap', null, 0]);
    });

    it('keeps the first 1000 characters of what a failing command said and its exit status', () => {
      const noisy = fakeGit('head -c 5000 /dev/zero | tr "\\0" "e" >&2; exit 7');
      const result = runGit(temporaryDirectory(), ['rev-list', 'x'], { gitPath: noisy });
      expect([result.ok, result.kind, result.status, result.stdout.length]).toEqual([false, null, 7, 0]);
      expect(result.stderr).toBe('e'.repeat(1000));
    });

    it('calls a command that was killed by a signal a timeout with no output and no status', () => {
      const killed = fakeGit('echo partial; kill -9 $$');
      const result = runGit(temporaryDirectory(), ['rev-list', 'x'], { gitPath: killed });
      expect([result.ok, result.kind, result.status, result.stdout.length]).toEqual([false, 'timeout', null, 0]);
    });

    it('says a missing program is a spawn failure, with its reason, no output and no status', () => {
      const result = runGit(temporaryDirectory(), ['rev-list', 'x'], { gitPath: join(temporaryDirectory(), 'nope') });
      expect([result.ok, result.kind, result.status, result.stdout.length]).toEqual([false, 'spawn', null, 0]);
      expect(result.stderr).toMatch(/ENOENT/);
    });

    it('records each failed command by name, status and kind for the diagnostics, and none that succeeded', () => {
      const { repo, F1 } = forkFixture();
      const result = collect(repo, 'c'.repeat(40), F1);
      expect(result.manifest.diagnostics).toEqual([
        expect.objectContaining({ command: 'cat-file', status: 128, kind: null }),
      ]);
      expect(collect(repo, F1, F1).manifest.diagnostics).toEqual([]);
      // "No common ancestor" is an answer, not a failure of the command that gave it.
      const unrelated = bareRepository();
      const left = commit(unrelated, [{ path: 'l.txt', content: 'l\n' }], [], 'L');
      const right = commit(unrelated, [{ path: 'r.txt', content: 'r\n' }], [], 'R');
      const noBase = collect(unrelated, left, right);
      expect(riskKeys(noBase)).toContain('graph:no-merge-base=1');
      expect(noBase.manifest.diagnostics).toEqual([]);
    });
  });

  it('refuses names, abbreviations, expressions and mixed lengths before any process is started', () => {
    const { repo, F1 } = forkFixture();
    const commands = [];
    const attempt = (base, candidate) =>
      collectDossier({ repo, base, candidate, onCommand: (argv) => commands.push(argv) });
    for (const bad of [
      '--upload-pack=touch pwned',
      '-p',
      'HEAD',
      'main',
      'refs/heads/main',
      F1.slice(0, 7),
      F1.toUpperCase(),
      `${F1}0`,
      `${F1}^{tree}`,
      `${F1}~1`,
      '',
      ' ',
      `${F1}\n`,
      null,
      undefined,
      42,
    ]) {
      expect(() => attempt(bad, F1)).toThrow(DossierInputError);
      expect(() => attempt(F1, bad)).toThrow(DossierInputError);
    }
    expect(() => attempt(F1, 'a'.repeat(64))).toThrow(/same object format/);
    expect(() => collectDossier({ repo: '', base: F1, candidate: F1 })).toThrow(DossierInputError);
    expect(() => collectDossier({ repo: `${repo}\0x`, base: F1, candidate: F1 })).toThrow(DossierInputError);
    expect(() => collectDossier({ repo: join(repo, 'does-not-exist'), base: F1, candidate: F1 })).toThrow(
      DossierInputError
    );
    expect(commands).toEqual([]);
  });

  it('refuses to start any git subcommand that is not a read of objects', () => {
    const repo = temporaryDirectory();
    for (const args of [
      ['checkout', 'x'],
      ['fetch'],
      ['merge-tree', 'a', 'b'],
      ['update-ref', 'refs/x', 'a'],
      ['commit-tree', 'a'],
      ['gc'],
      ['status'],
      ['diff'],
      ['config', 'user.name', 'x'],
      ['config', '--global', '--unset', 'x'],
      ['config', '--null', '--get-regexp'],
      [],
    ]) {
      expect(() => runGit(repo, args)).toThrow(/refuses to run git/);
    }
    expect(READ_ONLY_GIT_COMMANDS).toEqual([
      'cat-file',
      'config',
      'diff-tree',
      'for-each-ref',
      'ls-tree',
      'merge-base',
      'rev-list',
      'rev-parse',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// Read-only, offline, no external programs
// ---------------------------------------------------------------------------------------------

describe('it changes nothing and runs nothing but read-only git', () => {
  it('leaves a repository with a working tree, an index and local edits byte for byte unchanged', () => {
    const directory = temporaryDirectory();
    execFileSync('git', ['init', '-q', directory], { env: gitEnvironment() });
    writeFileSync(join(directory, 'a.txt'), 'one\n');
    git(directory, ['add', 'a.txt']);
    git(directory, ['commit', '-q', '-m', 'one']);
    const base = trimmed(git(directory, ['rev-parse', 'HEAD']));
    writeFileSync(join(directory, 'a.txt'), 'two\n');
    git(directory, ['commit', '-q', '-a', '-m', 'two']);
    const candidate = trimmed(git(directory, ['rev-parse', 'HEAD']));
    writeFileSync(join(directory, 'a.txt'), 'three, uncommitted\n');
    writeFileSync(join(directory, 'untracked.txt'), 'new\n');
    const before = snapshot(directory);
    const result = collect(directory, base, candidate);
    expect(result.manifest.status).toBe('complete');
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(['M:a.txt']);
    expect(snapshot(directory)).toEqual(before);
    // The uncommitted edit is not in the dossier: only committed objects are read.
    expect(JSON.stringify(result.manifest)).not.toContain('uncommitted');
  });

  it('the snapshot helper does see a write, so the equality above is not vacuous', () => {
    const { repo } = forkFixture();
    const before = snapshot(repo);
    writeFileSync(join(repo, 'stray'), 'x');
    expect(snapshot(repo)).not.toEqual(before);
  });

  it('leaves the refs and the object count of every fixture unchanged', () => {
    for (const fixture of [forkFixture(), revertFixture(), unusualFixture(), crissCrossFixture()]) {
      const { repo } = fixture;
      const pick = fixture.F1 ?? fixture.base ?? fixture.P;
      const other = fixture.M1 ?? fixture.M3 ?? fixture.candidate ?? fixture.Q;
      const state = () => [trimmed(git(repo, ['count-objects', '-v'])), trimmed(git(repo, ['for-each-ref']))];
      const before = state();
      const files = snapshot(repo);
      collect(repo, pick, other);
      expect(state()).toEqual(before);
      expect(snapshot(repo)).toEqual(files);
    }
  });

  it.skipIf(IS_WINDOWS)('never starts a program named by repository configuration or attributes', () => {
    const { repo, F1, M1 } = forkFixture();
    const marker = join(temporaryDirectory(), 'ran');
    const helper = join(temporaryDirectory(), 'helper.sh');
    writeFileSync(helper, `#!/bin/sh\necho "$0 $*" >> '${marker}'\ncat >/dev/null 2>&1\nexit 0\n`);
    chmodSync(helper, 0o755);
    for (const [key, value] of [
      ['diff.external', helper],
      ['diff.evil.textconv', helper],
      ['diff.evil.command', helper],
      ['core.fsmonitor', helper],
      ['core.pager', helper],
      ['core.sshCommand', helper],
      ['core.askPass', helper],
      ['merge.evil.driver', helper],
      ['filter.evil.smudge', helper],
    ]) {
      git(repo, ['config', key, value]);
    }
    writeFileSync(join(repo, 'info', 'attributes'), '* diff=evil merge=evil filter=evil\n');
    // The control: git's own porcelain does run the configured external diff in this repository.
    git(repo, ['diff', '--ext-diff', M1, F1]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const result = collect(repo, M1, F1);
    expect(result.manifest.status).toBe('complete');
    expect(existsSync(marker)).toBe(false);
    const plain = collect(forkFixture().repo, M1, F1);
    expect(describeEntries(entriesOf(result, 'tipDelta'))).toEqual(describeEntries(entriesOf(plain, 'tipDelta')));
  });

  it('records only allow-listed commands, each with the lock, replace and fsmonitor guards, and the diff guards on diffs', () => {
    const { repo, base, candidate } = unusualFixture();
    const commands = [];
    collect(repo, base, candidate, { onCommand: (argv) => commands.push(argv) });
    expect(commands.length).toBeGreaterThan(8);
    for (const argv of commands) {
      expect(argv.slice(0, 6)).toEqual([
        '--no-optional-locks',
        '--no-replace-objects',
        '--no-pager',
        '-c',
        'core.fsmonitor=false',
        '-C',
      ]);
      const command = argv[7];
      expect(READ_ONLY_GIT_COMMANDS).toContain(command);
      if (command === 'diff-tree') {
        expect(argv).toContain('--no-ext-diff');
        expect(argv).toContain('--no-textconv');
        expect(argv.at(-1)).toBe('--');
        expect(argv).toContain('-z');
      }
    }
    expect(new Set(commands.map((argv) => argv[7]))).toEqual(
      new Set(['rev-parse', 'config', 'for-each-ref', 'cat-file', 'merge-base', 'rev-list', 'diff-tree'])
    );
  });

  it.skipIf(IS_WINDOWS)(
    'starts git with a rebuilt environment: no inherited git, proxy or credential variables',
    () => {
      const { repo, F1 } = forkFixture();
      const dump = join(temporaryDirectory(), 'environment');
      const spy = join(temporaryDirectory(), 'spy-git');
      writeFileSync(spy, `#!/bin/sh\nenv > '${dump}'\nexit 1\n`);
      chmodSync(spy, 0o755);
      const poison = {
        GIT_EXTERNAL_DIFF: '/bin/false',
        GIT_DIR: '/nonexistent',
        GIT_WORK_TREE: '/nonexistent',
        GIT_INDEX_FILE: '/nonexistent',
        GIT_SSH_COMMAND: 'false',
        GIT_ASKPASS: '/bin/false',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.pager',
        GIT_CONFIG_VALUE_0: 'false',
        SSH_AUTH_SOCK: '/nonexistent',
        // Names are exact on this platform: other spellings of the few that are passed on are not those variables.
        path: '/nonexistent-lowercase',
        Tmp: '/nonexistent-mixed-case',
        SystemRoot: '/nonexistent-windows-name',
      };
      const saved = {};
      for (const [key, value] of Object.entries(poison)) {
        saved[key] = process.env[key];
        process.env[key] = value;
      }
      try {
        collect(repo, F1, F1, { gitPath: spy });
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      const seen = new Map(
        readFileSync(dump, 'utf8')
          .split('\n')
          .filter((line) => line.includes('='))
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );
      for (const key of Object.keys(poison)) expect(seen.has(key), key).toBe(false);
      expect(seen.get('GIT_OPTIONAL_LOCKS')).toBe('0');
      expect(seen.get('GIT_NO_REPLACE_OBJECTS')).toBe('1');
      expect(seen.get('GIT_NO_LAZY_FETCH')).toBe('1');
      expect(seen.get('GIT_TERMINAL_PROMPT')).toBe('0');
      expect(seen.get('GIT_CONFIG_NOSYSTEM')).toBe('1');
      expect(seen.get('GIT_CONFIG_GLOBAL')).toBe(EMPTY_CONFIG);
    }
  );

  it('is plain Node with git as its only child process: no network, database, model or CI client', () => {
    for (const file of ['review-dossier.mjs']) {
      const source = readFileSync(join(SCRIPT_DIRECTORY, file), 'utf8');
      const imports = [...source.matchAll(/^import [^;]*? from '([^']+)';/gms)].map((match) => match[1]);
      expect(imports.sort()).toEqual(['node:child_process', 'node:crypto', 'node:fs', 'node:path'].sort());
      expect(source).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket)\s*\(/);
      expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
      expect(source.match(/import \{([^}]*)\} from 'node:child_process';/)[1].trim()).toBe('spawnSync');
      expect([...source.matchAll(/\bspawnSync\s*\(/g)]).toHaveLength(1);
      expect(source).not.toMatch(/shell:\s*true/);
    }
    const cli = readFileSync(join(import.meta.dirname, '..', 'review-dossier.mjs'), 'utf8');
    expect([...cli.matchAll(/^import [^;]*? from '([^']+)';/gms)].map((match) => match[1]).sort()).toEqual(
      ['./lib/entrypoint.mjs', './lib/review-dossier.mjs', 'node:fs'].sort()
    );
  });
});

// ---------------------------------------------------------------------------------------------
// D03
// ---------------------------------------------------------------------------------------------

describe('D03: the same immutable inputs give the same digest; a changed input or an untrusted cache is rejected', () => {
  // Pinned: every id below is a function of the fixed identities and dates, and the digest of the canonical record.
  const PINNED = {
    base: '8aa475012fa51d81c4c108ae41f5fbff853bd009',
    candidate: '524a2ca4f2bf4290c07c46e3ed9d1cae563b3731',
    digest: '73a005e94b36bc7acbda155fc9dac7184b527a5ffda221c69f3c567832cfff84',
  };

  it('ignores the clock and the order of keys', () => {
    const { repo, F1, M1 } = forkFixture();
    const one = collect(repo, M1, F1, { now: () => '2026-01-01T00:00:00.000Z' });
    const two = collect(repo, M1, F1, { now: () => '2030-12-31T23:59:59.999Z' });
    expect(one.manifest.generatedAt).not.toBe(two.manifest.generatedAt);
    expect(one.manifest.digest).toBe(two.manifest.digest);
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}'
    );
    // What JSON cannot say is refused, not dropped: a digest over a silently changed value would mean nothing.
    for (const unencodable of [undefined, () => 1, Symbol('s'), 1n, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => canonicalJson([1, unencodable]), String(typeof unencodable)).toThrow(TypeError);
      expect(() => canonicalJson(unencodable)).toThrow(TypeError);
    }
    expect(canonicalJson([1, null, 'x', true, 0.5, -0])).toBe('[1,null,"x",true,0.5,0]');
    expect(semanticDigest(semanticOf(one))).toBe(one.manifest.digest);
    const { F1: pinnedCandidate, M1: pinnedBase } = forkFixture();
    expect({ base: pinnedBase, candidate: pinnedCandidate, digest: one.manifest.digest }).toEqual(PINNED);
  });

  it('a second repository built the same way has the same ids and the same digest', () => {
    const first = forkFixture();
    const second = forkFixture();
    expect(second.F1).toBe(first.F1);
    expect(collect(second.repo, second.M1, second.F1).manifest.digest).toBe(
      collect(first.repo, first.M1, first.F1).manifest.digest
    );
  });

  it('changes when the base changes, when a blob changes, and when the candidate changes', () => {
    const { repo, A, F1, M1 } = forkFixture();
    const reference = collect(repo, M1, F1).manifest.digest;
    expect(collect(repo, A, F1).manifest.digest).not.toBe(reference);
    expect(collect(repo, M1, A).manifest.digest).not.toBe(reference);
    const edited = commit(
      repo,
      [
        { path: 'common.txt', content: 'shared\n' },
        { path: 'feature.txt', content: 'feature, edited\n' },
      ],
      [A],
      'F1'
    );
    expect(edited).not.toBe(F1);
    expect(collect(repo, M1, edited).manifest.digest).not.toBe(reference);
    // Same tree and parent but another message: another commit id, so another digest, with identical inventories.
    const reworded = commit(
      repo,
      [
        { path: 'common.txt', content: 'shared\n' },
        { path: 'feature.txt', content: 'feature\n' },
      ],
      [A],
      'F1, reworded'
    );
    const rewordedResult = collect(repo, M1, reworded);
    expect(rewordedResult.manifest.digest).not.toBe(reference);
    expect(entriesOf(rewordedResult, 'tipDelta')).toEqual(entriesOf(collect(repo, M1, F1), 'tipDelta'));
  });

  it('changes with the scope manifest, and a scope outside the delta is a risk with exact paths', () => {
    const { repo, F1, M1 } = forkFixture();
    const plain = collect(repo, M1, F1);
    const inside = collect(repo, M1, F1, { scope: { paths: ['feature.txt'] } });
    const directory = collect(repo, M1, F1, { scope: { paths: ['feature.txt', 'docs/'] } });
    const outside = collect(repo, M1, F1, { scope: { paths: ['src/'] } });
    expect(new Set([plain, inside, directory, outside].map((result) => result.manifest.digest)).size).toBe(4);
    expect(semanticOf(inside).scope).toMatchObject({ basis: 'feature', outside: [], untouched: [] });
    expect(riskKeys(inside).some((key) => key.includes('scope-mismatch'))).toBe(false);
    expect(semanticOf(directory).scope.untouched).toEqual(['docs/']);
    expect(semanticOf(outside).scope.outside).toEqual([{ path: 'feature.txt', enc: 'utf8' }]);
    expect(semanticOf(outside).scope.untouched).toEqual(['src/']);
    expect(riskKeys(outside)).toContain('scope:scope-mismatch=1');
  });

  it('checks a scope for an old path of a rename too', () => {
    const { repo, base, candidate } = unusualFixture();
    const result = collect(repo, base, candidate, { scope: { paths: ['new\tname.txt'] } });
    expect(semanticOf(result).scope.outside).toContainEqual({ path: 'old name.txt', enc: 'utf8' });
  });

  it('rejects a malformed scope, and normalizes a good one to a sorted, deduplicated list with a digest', () => {
    for (const bad of [
      {},
      { paths: [] },
      { paths: [''] },
      { paths: ['/abs'] },
      { paths: ['a/../b'] },
      { paths: ['a\0b'] },
      { paths: [1] },
      { paths: 'x' },
    ]) {
      expect(() => normalizeScope(bad), JSON.stringify(bad)).toThrow(DossierInputError);
    }
    const scope = normalizeScope({ paths: ['b', 'a/', 'b'] });
    expect(scope.paths).toEqual(['a/', 'b']);
    expect(scope.digest).toBe(normalizeScope({ paths: ['a/', 'b'] }).digest);
    expect(normalizeScope(null)).toBeNull();
  });

  it('accepts a cached manifest only if it is its own digest and the expected inputs, and rejects the rest', () => {
    const { repo, A, F1, M1 } = forkFixture();
    const scope = { paths: ['feature.txt'] };
    const fresh = collect(repo, M1, F1, { scope });
    const scopeDigest = normalizeScope(scope).digest;
    const expected = { base: M1, candidate: F1, scopeDigest };
    const fromDisk = JSON.parse(canonicalJson(fresh.manifest));
    expect(checkCachedManifest(fromDisk, expected)).toEqual({ ok: true, reason: null });
    // Every refusal says both that it refuses and why.
    const rejection = (cached, wanted) => {
      const verdict = checkCachedManifest(cached, wanted);
      expect(verdict.ok, JSON.stringify(verdict)).toBe(false);
      return verdict;
    };

    const mutate = (change) => {
      const copy = JSON.parse(JSON.stringify(fromDisk));
      change(copy);
      return copy;
    };
    expect(
      rejection(
        mutate((m) => (m.semantic.tipDelta.entries[0].path = 'elsewhere.txt')),
        expected
      ).reason
    ).toBe('tampered');
    expect(
      rejection(
        mutate((m) => (m.semantic.risks = [])),
        expected
      ).reason
    ).toBe('tampered');
    expect(
      rejection(
        mutate((m) => (m.digest = '0'.repeat(64))),
        expected
      ).reason
    ).toBe('tampered');
    expect(
      rejection(
        mutate((m) => (m.schema = 'review-dossier-v0')),
        expected
      ).reason
    ).toBe('schema');
    expect(rejection(null, expected).reason).toBe('schema');
    expect(rejection({ schema: DOSSIER_SCHEMA }, expected).reason).toBe('schema');
    expect(rejection(fromDisk, { ...expected, base: A }).reason).toBe('stale-inputs');
    expect(rejection(fromDisk, { ...expected, candidate: A }).reason).toBe('stale-inputs');
    expect(
      rejection(fromDisk, { ...expected, scopeDigest: normalizeScope({ paths: ['other.txt'] }).digest }).reason
    ).toBe('scope-mismatch');
    expect(rejection(fromDisk, { ...expected, scopeDigest: null }).reason).toBe('scope-mismatch');
    const reclassified = mutate((m) => (m.semantic.classifierVersion = CLASSIFIER_VERSION + 1));
    expect(rejection(reclassified, expected).reason).toBe('classifier-version');
    // A manifest re-signed after an edit still passes its own digest but is stale for other inputs: the inputs are checked too.
    const resigned = mutate((m) => {
      m.semantic.base = A;
      m.digest = semanticDigest(m.semantic);
    });
    expect(rejection(resigned, expected).reason).toBe('stale-inputs');

    // A cached value that is not a manifest at all, or whose semantic part is not an object, is a schema failure.
    for (const notAManifest of [
      undefined,
      'text',
      7,
      [],
      mutate((m) => (m.semantic = null)),
      mutate((m) => (m.semantic = 'x')),
      mutate((m) => delete m.semantic),
    ]) {
      expect(rejection(notAManifest, expected)).toEqual({ ok: false, reason: 'schema' });
    }
    // A manifest of a run without a scope matches an expectation of none, and only that.
    const plain = JSON.parse(canonicalJson(collect(repo, M1, F1).manifest));
    expect(checkCachedManifest(plain, { base: M1, candidate: F1 })).toEqual({ ok: true, reason: null });
    expect(checkCachedManifest(plain, { base: M1, candidate: F1, scopeDigest: null })).toEqual({
      ok: true,
      reason: null,
    });
    expect(rejection(plain, expected)).toEqual({ ok: false, reason: 'scope-mismatch' });
    // A cached value whose digest cannot even be recomputed (a hole, a function, a non-finite number) is tampered.
    for (const unencodable of [[undefined], [() => 1], [Number.NaN]]) {
      const broken = mutate(() => {});
      broken.semantic.risks = unencodable;
      expect(rejection(broken, expected)).toEqual({ ok: false, reason: 'tampered' });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// D04
// ---------------------------------------------------------------------------------------------

describe('D04: the compact view keeps every mandatory risk, and reports what it omits or is a hold', () => {
  function manyFilesFixture(count) {
    const repo = bareRepository();
    const keep = [{ path: 'keep.txt', content: 'keep\n' }];
    const base = commit(repo, keep, [], 'base');
    const oid = writeBlob(repo, 'same content for every generated file\n');
    const added = Array.from({ length: count }, (_, index) => ({
      path: `generated/dir-${String(index % 7)}/file-${String(index).padStart(4, '0')}.txt`,
      oid,
    }));
    const candidate = commit(repo, [...keep, ...added], [base], 'candidate');
    return { repo, base, candidate };
  }

  it('a small change is shown whole, within the cap, with nothing omitted', () => {
    const { repo, F1, M1 } = forkFixture();
    const { summary } = collect(repo, M1, F1);
    expect(summaryBytes(summary)).toBeLessThanOrEqual(SUMMARY_BYTE_CAP);
    expect(summary.omitted).toEqual({ feature: 0, tip: 0 });
    expect(summary.entries.feature).toEqual([{ s: 'A', p: 'feature.txt' }]);
    expect(summary.entries.tip).toEqual([
      { s: 'A', p: 'feature.txt' },
      { s: 'D', p: 'main.txt' },
    ]);
    expect(summary.status).toBe('complete');
    expect(summary.inference).toBe(INFERENCE_NOTICE);
  });

  it('writes each entry in its short form: status and score, path, old path, encodings, modes, binary', () => {
    const repo = bareRepository();
    const oldRaw = Buffer.from([0x6f, 0x6c, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]);
    const newRaw = Buffer.from([0x6e, 0x65, 0x77, 0xfe, 0x2e, 0x74, 0x78, 0x74]);
    const base = commit(
      repo,
      [
        { path: oldRaw, content: LONG_TEXT },
        { path: 'old plain.txt', content: THIRD_LONG_TEXT },
        { path: 'blob.bin', content: Buffer.from([0x00, 0x01, 0x02]) },
        { path: 'tool.sh', mode: '100755', content: '#!/bin/sh\n' },
        { path: 'plain.txt', content: 'plain\n' },
      ],
      [],
      'base'
    );
    const candidate = commit(
      repo,
      [
        { path: 'ascii-now.txt', content: LONG_TEXT },
        { path: 'new plain.txt', content: THIRD_LONG_TEXT },
        { path: newRaw, content: 'a new file with a name that is not text\n' },
        { path: 'blob.bin', content: Buffer.from([0x00, 0x01, 0x03, 0x00]) },
        {
          path: 'exe.sh',
          mode: '100755',
          content: '#!/bin/sh\n# something else entirely, nothing like the deleted script\nexit 0\n'.repeat(3),
        },
        { path: 'plain.txt', content: 'plain\n' },
      ],
      [base],
      'candidate'
    );
    const { summary } = collect(repo, base, candidate);
    const byPath = new Map(summary.entries.tip.map((entry) => [entry.p, entry]));
    expect(summary.entries.tip).toHaveLength(6);
    expect(byPath.get('ascii-now.txt')).toEqual({
      s: 'R100',
      p: 'ascii-now.txt',
      o: oldRaw.toString('base64'),
      oe: 'b64',
    });
    expect(byPath.get('new plain.txt')).toEqual({ s: 'R100', p: 'new plain.txt', o: 'old plain.txt' });
    expect(byPath.get(newRaw.toString('base64'))).toEqual({ s: 'A', p: newRaw.toString('base64'), e: 'b64' });
    expect(byPath.get('blob.bin')).toEqual({ s: 'M', p: 'blob.bin', b: 1 });
    expect(byPath.get('tool.sh')).toEqual({ s: 'D', p: 'tool.sh', m: '100755' });
    expect(byPath.get('exe.sh')).toEqual({ s: 'A', p: 'exe.sh', m: '100755' });
  });

  it('shows at most three paths of what lies outside or untouched in the scope, and counts all of them', () => {
    const { repo, base, candidate } = unusualFixture();
    const result = collect(repo, base, candidate, {
      scope: { paths: ['keep.txt', 'gone-a.txt', 'gone-b.txt', 'gone-c.txt', 'gone-d.txt'] },
    });
    const scope = result.summary.scope;
    const full = semanticOf(result).scope;
    expect(full.outside.length).toBeGreaterThan(SAMPLE_LIMIT);
    expect([scope.outsideCount, scope.outsideSample]).toEqual([full.outside.length, full.outside.slice(0, 3)]);
    expect(full.untouched).toEqual(['gone-a.txt', 'gone-b.txt', 'gone-c.txt', 'gone-d.txt', 'keep.txt']);
    expect([scope.untouchedCount, scope.untouchedSample]).toEqual([5, ['gone-a.txt', 'gone-b.txt', 'gone-c.txt']]);
  });

  it('a large change is cut at the cap, counts what it omits, keeps every risk and points at the manifest', () => {
    const { repo, base, candidate } = manyFilesFixture(600);
    const run = temporaryDirectory();
    const out = join(run, 'out');
    const { summary, manifest } = writeDossierRun(out, { repo, base, candidate });
    expect(summaryBytes(summary)).toBeLessThanOrEqual(SUMMARY_BYTE_CAP);
    expect(summary.feature.entries).toBe(600);
    expect(summary.feature.byStatus).toEqual({ A: 600 });
    expect(summary.omitted.feature).toBeGreaterThan(0);
    expect(summary.entries.feature.length + summary.omitted.feature).toBe(600);
    expect(summary.entries.tip.length + summary.omitted.tip).toBe(600);
    // Entries are shown in the manifest's order, from the start, not sampled.
    expect(summary.entries.feature.map((entry) => entry.p)).toEqual(
      manifest.semantic.featureDelta.entries.slice(0, summary.entries.feature.length).map((entry) => entry.path)
    );
    expect(summary.risks).toEqual(manifest.semantic.risks);
    // The pointer is true: the file exists, has that many bytes and that hash, and holds all 600 entries.
    const manifestText = readFileSync(join(out, summary.expand.file), 'utf8');
    expect(Buffer.byteLength(manifestText)).toBe(summary.expand.bytes);
    expect(createHash('sha256').update(manifestText).digest('hex')).toBe(summary.expand.sha256);
    expect(JSON.parse(manifestText).semantic.featureDelta.entries).toHaveLength(600);
    expect(summary.expand.digest).toBe(manifest.digest);
    expect(JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'))).toEqual(summary);
  });

  it('the mandatory risks of the unusual fixture are all present in the summary, with exact samples', () => {
    const { repo, base, candidate } = unusualFixture();
    const result = collect(repo, base, candidate);
    expect(result.summary.risks).toEqual(semanticOf(result).risks);
    const control = result.summary.risks.find(
      (risk) => risk.code === 'control-character-paths' && risk.delta === 'tip'
    );
    expect(control.sample.map((entry) => entry.path).sort()).toEqual([
      'line\nbreak.txt',
      'new\tname.txt',
      'renamed from a newline.txt',
    ]);
    const undecodable = result.summary.risks.find((risk) => risk.code === 'non-utf8-paths' && risk.delta === 'tip');
    expect(undecodable.sample).toEqual([{ path: INVALID_UTF8_NAME.toString('base64'), enc: 'b64' }]);
  });

  it('a mandatory part that cannot fit is a hold that still names every risk code and the way to the facts', () => {
    const repo = bareRepository();
    const longName = (letter) => `dir/${letter.repeat(2900)}`;
    const base = commit(
      repo,
      ['a', 'b', 'c'].map((letter) => ({ path: longName(letter), content: `${letter}\n` })),
      [],
      'base'
    );
    const candidate = commit(repo, [{ path: 'keep.txt', content: 'k\n' }], [base], 'candidate');
    const run = join(temporaryDirectory(), 'out');
    const { summary, manifest } = writeDossierRun(run, { repo, base, candidate });
    expect(summary.status).toBe('hold');
    expect(summary.reason).toBe('mandatory-facts-exceed-the-summary-cap');
    expect(summaryBytes(summary)).toBeLessThanOrEqual(SUMMARY_BYTE_CAP);
    expect(summary.riskCodes).toEqual(expect.arrayContaining(['feature:deleted-files', 'tip:deleted-files']));
    expect(summary.riskCount).toBe(manifest.semantic.risks.length);
    expect(summary.expand.digest).toBe(manifest.digest);
    expect(summary.entries).toEqual({ feature: 4, tip: 4 });
    // Nothing was dropped: the exact paths are in the manifest.
    expect(manifest.semantic.featureDelta.entries.map((entry) => entry.path).sort()).toEqual(
      ['a', 'b', 'c'].map(longName).concat('keep.txt').sort()
    );
  });

  it('an explicit small cap turns the same facts into a hold, and a large one keeps the full summary', () => {
    const { repo, F1, M1 } = forkFixture();
    const { manifest } = collect(repo, M1, F1);
    expect(buildSummary(manifest, null, 300).status).toBe('hold');
    expect(buildSummary(manifest, null, 300).reason).toBe('mandatory-facts-exceed-the-summary-cap');
    expect(buildSummary(manifest, null, 1_000_000).status).toBe('complete');
  });

  it('a hold keeps the entry counts, never an empty page that reads as clean', () => {
    const { repo, F1 } = forkFixture();
    const shallow = temporaryDirectory();
    execFileSync('git', ['clone', '-q', '--depth', '1', '--no-local', pathToFileURL(repo).href, shallow], {
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    git(shallow, ['fetch', '-q', '--depth', '1', 'origin', F1]);
    const tip = trimmed(git(shallow, ['rev-parse', 'FETCH_HEAD']));
    const { summary } = collect(shallow, tip, tip);
    expect(summary.status).toBe('hold');
    expect(summary.holds).toContainEqual({ code: 'shallow-repository', detail: null });
  });
});

describe('path categories are hints and say so', () => {
  it('classifies by the first rule that matches, and marks paths that are not text as undecodable', () => {
    const cases = {
      'package.json': 'dependency',
      'sub/package-lock.json': 'dependency',
      '.github/workflows/ci.yml': 'workflow',
      '.husky/pre-commit': 'hook',
      'vitest.config.ts': 'config',
      'tsconfig.app.json': 'config',
      'src/util/__tests__/a.test.ts': 'test',
      'e2e/a.spec.ts': 'test',
      'scripts/__tests__/x.test.mjs': 'test',
      'docs/ARCHITECTURE.md': 'docs',
      'README.md': 'docs',
      'src/engine/a.ts': 'source',
      'scripts/lib/a.mjs': 'script',
      'public/logo.svg': 'other',
    };
    for (const [path, category] of Object.entries(cases)) expect(classifyPath(path), path).toBe(category);
    expect(classifyPath(null)).toBe('undecodable');
  });

  it('flags a changed gate, config or dependency file and a deleted test, from the path alone', () => {
    const repo = bareRepository();
    const base = commit(
      repo,
      [
        { path: 'package.json', content: '{}\n' },
        { path: '.github/workflows/ci.yml', content: 'a\n' },
        { path: 'src/a.test.ts', content: 'test\n' },
      ],
      [],
      'base'
    );
    const candidate = commit(
      repo,
      [
        { path: 'package.json', content: '{"x":1}\n' },
        { path: '.github/workflows/ci.yml', content: 'b\n' },
      ],
      [base],
      'candidate'
    );
    const result = collect(repo, base, candidate);
    expect(riskKeys(result)).toEqual(
      expect.arrayContaining([
        'feature:touches-dependencies=1',
        'feature:touches-gate-or-config=1',
        'feature:deleted-tests=1',
        'feature:deleted-files=1',
      ])
    );
    expect(semanticOf(result).featureDelta.counts.byCategory).toEqual({ dependency: 1, workflow: 1, test: 1 });
  });
});

// ---------------------------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------------------------

describe('the command line', () => {
  const io = () => {
    const out = [];
    const err = [];
    return { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) }, out, err };
  };

  it('writes the manifest and the summary into a new directory and prints the summary', () => {
    const { repo, F1, M1 } = forkFixture();
    const out = join(temporaryDirectory(), 'run');
    const streams = io();
    expect(cliMain(['--repo', repo, '--base', M1, '--candidate', F1, '--out', out], streams)).toBe(0);
    expect(readdirSync(out).sort()).toEqual(['manifest.json', 'summary.json']);
    const printed = JSON.parse(streams.out.join(''));
    expect(printed).toEqual(JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')));
    expect(printed.expand.sha256).toBe(
      createHash('sha256')
        .update(readFileSync(join(out, 'manifest.json')))
        .digest('hex')
    );
    expect(streams.err).toEqual([]);
  });

  it('writes into a new or an empty directory, and refuses anything that holds something already', () => {
    const { repo, F1, M1 } = forkFixture();
    const parent = temporaryDirectory();
    const call = (directory) => writeDossierRun(directory, { repo, base: M1, candidate: F1 });
    // New: created. Empty: used. Both end with exactly the two files.
    const created = call(join(parent, 'new-run'));
    expect(readdirSync(created.directory).sort()).toEqual(['manifest.json', 'summary.json']);
    const empty = mkdtempSync(join(parent, 'empty-run-'));
    expect(readdirSync(call(empty).directory).sort()).toEqual(['manifest.json', 'summary.json']);
    // Used: refused, and what is there stays as it was.
    const before = readFileSync(join(empty, 'manifest.json'), 'utf8');
    expect(() => call(empty)).toThrow(DossierInputError);
    expect(readFileSync(join(empty, 'manifest.json'), 'utf8')).toBe(before);
    // One stray file is already too much; a regular file in place of a directory is refused too.
    const oneFile = mkdtempSync(join(parent, 'one-file-'));
    writeFileSync(join(oneFile, 'note.txt'), 'mine\n');
    expect(() => call(oneFile)).toThrow(/must not exist or must be empty/);
    expect(readdirSync(oneFile)).toEqual(['note.txt']);
    const aFile = join(parent, 'a-file');
    writeFileSync(aFile, 'x');
    expect(() => call(aFile)).toThrow(/must not exist or must be empty/);
    expect(readFileSync(aFile, 'utf8')).toBe('x');
  });

  it('exits 3 on a hold and 2 on a mistake in the call, and never reuses an output directory', () => {
    const { repo, F1, M1 } = forkFixture();
    const streams = io();
    const holdRun = join(temporaryDirectory(), 'hold');
    expect(cliMain(['--repo', repo, '--base', 'a'.repeat(40), '--candidate', F1, '--out', holdRun], streams)).toBe(3);

    const run = join(temporaryDirectory(), 'run');
    expect(cliMain(['--repo', repo, '--base', M1, '--candidate', F1, '--out', run], io())).toBe(0);
    const before = snapshot(run);
    const reuse = io();
    expect(cliMain(['--repo', repo, '--base', M1, '--candidate', F1, '--out', run], reuse)).toBe(2);
    expect(reuse.err.join('')).toMatch(/must not exist or must be empty/);
    expect(snapshot(run)).toEqual(before);

    for (const argv of [
      [],
      ['--repo', repo],
      ['--repo', repo, '--base', 'HEAD', '--candidate', F1, '--out', join(temporaryDirectory(), 'x')],
      ['--repo', repo, '--base', M1, '--candidate', F1, '--out', join(temporaryDirectory(), 'x'), '--surprise', '1'],
      ['--repo', repo, '--base', M1, '--candidate', F1, '--out', join(temporaryDirectory(), 'x'), '--timeout-ms', '0'],
      ['--repo', repo, '--repo', repo, '--base', M1, '--candidate', F1, '--out', join(temporaryDirectory(), 'x')],
      ['--repo'],
    ]) {
      const failing = io();
      expect(cliMain(argv, failing), JSON.stringify(argv)).toBe(2);
      expect(failing.err.join('')).toMatch(/^review-dossier: /);
    }
  });

  it('reads a scope file and passes the limits through', () => {
    const { repo, F1, M1 } = forkFixture();
    const scopeFile = join(temporaryDirectory(), 'scope.json');
    writeFileSync(scopeFile, JSON.stringify({ paths: ['src/'] }));
    const options = parseArgs([
      '--repo',
      repo,
      '--base',
      M1,
      '--candidate',
      F1,
      '--out',
      'x',
      '--scope',
      scopeFile,
      '--timeout-ms',
      '500',
      '--max-output-bytes',
      '4096',
    ]);
    expect(options).toMatchObject({ scope: { paths: ['src/'] }, timeoutMs: 500, maxOutputBytes: 4096 });
    const out = join(temporaryDirectory(), 'run');
    const streams = io();
    expect(
      cliMain(['--repo', repo, '--base', M1, '--candidate', F1, '--out', out, '--scope', scopeFile], streams)
    ).toBe(0);
    expect(JSON.parse(streams.out.join('')).scope).toMatchObject({ outsideCount: 1 });
    const unreadable = io();
    expect(
      cliMain(
        [
          '--repo',
          repo,
          '--base',
          M1,
          '--candidate',
          F1,
          '--out',
          join(temporaryDirectory(), 'y'),
          '--scope',
          join(scopeFile, 'nope'),
        ],
        unreadable
      )
    ).toBe(2);
  });

  it('runs as a script and prints the summary', () => {
    const { repo, F1, M1 } = forkFixture();
    const out = join(temporaryDirectory(), 'run');
    const script = join(import.meta.dirname, '..', 'review-dossier.mjs');
    const printed = execFileSync(
      process.execPath,
      [script, '--repo', repo, '--base', M1, '--candidate', F1, '--out', out],
      {
        encoding: 'utf8',
        env: gitEnvironment(),
      }
    );
    expect(JSON.parse(printed).status).toBe('complete');
    expect(existsSync(join(out, 'manifest.json'))).toBe(true);
  });
});
