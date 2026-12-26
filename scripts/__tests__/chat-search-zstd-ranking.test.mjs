import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ZSTD_MAX_OUTPUT_BYTES,
  defaultSpawnZstd,
  parseRanking,
  readRolloutFile,
  validatePath,
} from '../lib/chat-search.mjs';

// PEWORK-343 items 10/11. The zstd reader collected execFile's string chunks with Buffer.concat, which throws inside
// the child's `close` listener (an uncaught exception), and execFile capped the output at 1 MiB. These tests run a REAL
// child process (this Node, standing in for the zstd binary) through the real reader.

const node = process.execPath;
const script = (source) => ({ command: node, args: ['-e', source] });

describe('defaultSpawnZstd reads a real child process', () => {
  it('returns the child output as text, including multi-byte characters split across chunks', async () => {
    const text = 'héllo — 😀 end\n'.repeat(5000);
    // The child builds the text itself: 5000 copies in the argument list is about 90 KB, past the Windows command-line limit (ENAMETOOLONG).
    const result = await defaultSpawnZstd(
      '/ignored',
      undefined,
      script(`process.stdout.write(Buffer.from('héllo — 😀 end\\n'.repeat(5000), 'utf8'))`)
    );
    expect(result).toEqual({ text });
  });

  it('reads more than 1 MiB (the old execFile cap)', async () => {
    const size = 3 * 1024 * 1024;
    const result = await defaultSpawnZstd('/ignored', undefined, script(`process.stdout.write('a'.repeat(${size}))`));
    expect(result.text.length).toBe(size);
  });

  it('a multi-byte character cut at a chunk boundary is not corrupted', async () => {
    const result = await defaultSpawnZstd(
      '/ignored',
      undefined,
      script(
        `const b = Buffer.from('€', 'utf8'); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 30)`
      )
    );
    expect(result.text).toBe('€');
  });

  it('a missing binary is the zstd-not-installed result, not a throw', async () => {
    const result = await defaultSpawnZstd('/ignored', undefined, { command: '/nonexistent/zstd-binary', args: [] });
    expect(result).toEqual({ error: 'zstd-not-installed' });
  });

  it('a non-zero exit is a rejection naming the code', async () => {
    await expect(defaultSpawnZstd('/ignored', undefined, script('process.exit(7)'))).rejects.toThrow(
      'zstd exited with code 7'
    );
  });

  it.skipIf(process.platform === 'win32')('a child killed by a signal is a rejection naming the signal', async () => {
    await expect(
      defaultSpawnZstd('/ignored', undefined, script("process.kill(process.pid, 'SIGTERM')"))
    ).rejects.toThrow('zstd exited with signal SIGTERM');
  });

  it.skipIf(process.platform === 'win32')(
    'a timeout is reported at once even when a grandchild keeps the pipe open',
    async () => {
      const started = Date.now();
      await expect(
        defaultSpawnZstd('/ignored', undefined, {
          command: '/bin/sh',
          args: ['-c', 'sleep 4 & wait'],
          timeoutMs: 150,
        })
      ).rejects.toThrow('zstd timed out after 150 ms');
      expect(Date.now() - started).toBeLessThan(25_000);
    }
  );

  it('a child that outruns the timeout is killed and reported as a timeout', async () => {
    const started = Date.now();
    await expect(
      defaultSpawnZstd('/ignored', undefined, { ...script('setInterval(() => {}, 1000)'), timeoutMs: 200 })
    ).rejects.toThrow('zstd timed out after 200 ms');
    expect(Date.now() - started).toBeLessThan(50_000);
  });

  it('output past maxBytes kills the child and is refused with a size message', async () => {
    await expect(
      defaultSpawnZstd('/ignored', undefined, {
        ...script(
          "const chunk = 'x'.repeat(65536); const t = setInterval(() => process.stdout.write(chunk), 1); setTimeout(() => clearInterval(t), 4000)"
        ),
        maxBytes: 200_000,
      })
    ).rejects.toThrow('zstd output exceeded 200000 bytes');
  });

  it('exactly maxBytes is accepted and one byte more is refused', async () => {
    const options = (n) => ({ ...script(`process.stdout.write('a'.repeat(${n}))`), maxBytes: 1000 });
    expect((await defaultSpawnZstd('/ignored', undefined, options(1000))).text.length).toBe(1000);
    await expect(defaultSpawnZstd('/ignored', undefined, options(1001))).rejects.toThrow('exceeded 1000 bytes');
  });

  it('leaves no timer armed once the read has settled, whichever way it settled', async () => {
    // A timer left armed after a successful read keeps a CLI alive until it fires (15 s for the real reader).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await defaultSpawnZstd('/ignored', undefined, script("process.stdout.write('ok')"));
      expect(vi.getTimerCount(), 'after a successful read').toBe(0);
      await expect(defaultSpawnZstd('/ignored', undefined, script('process.exit(3)'))).rejects.toThrow('code 3');
      expect(vi.getTimerCount(), 'after a non-zero exit').toBe(0);
      await defaultSpawnZstd('/ignored', undefined, { command: '/nonexistent/zstd-binary', args: [] });
      expect(vi.getTimerCount(), 'after a missing binary').toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains stderr, so a child that writes a lot there does not block on a full pipe', async () => {
    const started = Date.now();
    const result = await defaultSpawnZstd('/ignored', undefined, {
      ...script("process.stderr.write('e'.repeat(2 * 1024 * 1024)); process.stdout.write('ok')"),
      timeoutMs: 4000,
    });
    expect(result).toEqual({ text: 'ok' });
    expect(Date.now() - started).toBeLessThan(35_000);
  });

  it('refuses a path outside the Codex home before starting any process', async () => {
    await expect(
      defaultSpawnZstd('/etc/passwd.jsonl.zst', '/definitely/not/home', { command: '/nonexistent/never-run', args: [] })
    ).rejects.toThrow('ROLLOUT_PATH_OUTSIDE_CODEX_HOME');
  });

  it('the output ceiling is a finite, documented number', () => {
    expect(Number.isSafeInteger(ZSTD_MAX_OUTPUT_BYTES)).toBe(true);
    expect(ZSTD_MAX_OUTPUT_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
  });
});

// The production invocation is `zstd -dc -q <file>`, found on PATH. No zstd is needed: a stand-in executable named
// `zstd` is put first on PATH, so the real default command and arguments run (POSIX only: it is a shell script).
describe.skipIf(process.platform === 'win32')('defaultSpawnZstd with its default command and arguments', () => {
  const directories = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
  });
  const pathWith = (name, body, mode = 0o755) => {
    const dir = mkdtempSync(join(tmpdir(), 'zstd-path-'));
    directories.push(dir);
    if (name) {
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), mode);
    }
    vi.stubEnv('PATH', dir);
    return dir;
  };

  it('runs `zstd -dc -q <file>`: decompress to stdout, quiet, the file last', async () => {
    pathWith('zstd', '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    await expect(defaultSpawnZstd('/data/rollout 1.jsonl.zst')).resolves.toEqual({
      text: '-dc\n-q\n/data/rollout 1.jsonl.zst\n',
    });
  });

  it('is zstd-not-installed when there is no zstd on PATH', async () => {
    pathWith(null);
    await expect(defaultSpawnZstd('/data/rollout.jsonl.zst')).resolves.toEqual({ error: 'zstd-not-installed' });
  });

  it('only a missing binary is "not installed": any other spawn error is a rejection that keeps its code', async () => {
    // A file that exists but is not executable fails with EACCES, which is not the same as zstd being absent.
    const dir = pathWith('zstd', '#!/bin/sh\nexit 0\n', 0o644);
    await expect(
      defaultSpawnZstd('/data/rollout.jsonl.zst', undefined, { command: join(dir, 'zstd'), args: [] })
    ).rejects.toMatchObject({ code: 'EACCES' });
  });
});

// The reader only opens paths under the working directory, HOME, /tmp or the OS temp directory, so these use the latter (POSIX only).
describe.skipIf(process.platform === 'win32')('readRolloutFile with a compressed rollout', () => {
  let rollout = '';
  beforeAll(() => {
    rollout = join(mkdtempSync(join(tmpdir(), 'rollout-zst-')), 'rollout-1.jsonl.zst');
    writeFileSync(rollout, 'compressed-placeholder');
  });
  afterAll(() => {
    if (rollout) rmSync(dirname(rollout), { recursive: true, force: true });
  });

  it('returns the decompressed text from the injected reader', async () => {
    const spawnImpl = async (path) => ({ text: `decoded ${path === rollout}` });
    await expect(readRolloutFile(rollout, { spawnImpl })).resolves.toBe('decoded true');
  });

  it('a missing zstd binary is the ROLLOUT_COMPRESSED error', async () => {
    const spawnImpl = async () => ({ error: 'zstd-not-installed' });
    await expect(readRolloutFile(rollout, { spawnImpl })).rejects.toThrow(`ROLLOUT_COMPRESSED:${rollout}`);
  });
});

describe('parseRanking only trusts entries that name an excerpt that exists', () => {
  const ranking = (entries) => parseRanking(JSON.stringify(entries), 3);

  it('control: a well-formed ranking is sorted by relevance, highest first', () => {
    expect(
      ranking([
        { index: 0, relevance: 2 },
        { index: 2, relevance: 9 },
        { index: 1, relevance: 5 },
      ])
    ).toEqual([
      { index: 2, relevance: 9 },
      { index: 1, relevance: 5 },
      { index: 0, relevance: 2 },
    ]);
  });

  it('an entry with no index does not overwrite excerpt 0', () => {
    expect(ranking([{ index: 0, relevance: 8 }, { relevance: 1 }])).toEqual([{ index: 0, relevance: 8 }]);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['a blank string', '  '],
    ['text', 'one'],
    ['a fraction', 1.5],
    ['negative', -1],
    ['past the end', 3],
    ['NaN', Number.NaN],
    ['an object', {}],
  ])('an index that is %s is dropped, and an all-invalid ranking falls back to equal scores', (_name, index) => {
    expect(ranking([{ index, relevance: 9 }])).toEqual([
      { index: 0, relevance: 5 },
      { index: 1, relevance: 5 },
      { index: 2, relevance: 5 },
    ]);
  });

  it('a plain digit-string index is still accepted (as before)', () => {
    expect(ranking([{ index: '2', relevance: 7 }])).toEqual([{ index: 2, relevance: 7 }]);
  });

  it.each([true, false, [], [2], ' 2 ', '0x2', '1e0', '+1', '-0', '2.0'])(
    'index %j is not coerced into an excerpt number',
    (index) => {
      expect(
        ranking([
          { index: 0, relevance: 8 },
          { index, relevance: 1 },
        ])
      ).toEqual([{ index: 0, relevance: 8 }]);
    }
  );

  it('a missing or non-numeric relevance is 0, as before', () => {
    expect(ranking([{ index: 1 }, { index: 2, relevance: 'high' }])).toEqual([
      { index: 1, relevance: 0 },
      { index: 2, relevance: 0 },
    ]);
  });

  it('a relevance that is not a finite number is 0 and ranks last, never first', () => {
    // JSON.parse turns 1e999 into Infinity. Before PEWORK-343 that ranked first; an unbounded score is not a ranking.
    expect(parseRanking('[{"index":0,"relevance":1e999},{"index":1,"relevance":3}]', 3)).toEqual([
      { index: 1, relevance: 3 },
      { index: 0, relevance: 0 },
    ]);
    expect(parseRanking('[{"index":0,"relevance":-1e999},{"index":1,"relevance":-2}]', 3)).toEqual([
      { index: 0, relevance: 0 },
      { index: 1, relevance: -2 },
    ]);
  });

  it('when one excerpt is ranked twice the higher relevance wins', () => {
    expect(
      ranking([
        { index: 1, relevance: 3 },
        { index: 1, relevance: 8 },
        { index: 1, relevance: 1 },
      ])
    ).toEqual([{ index: 1, relevance: 8 }]);
  });

  it.each(['not json', '{"index":0}', '[]', '', '   '])('unparseable or empty ranking %j falls back', (text) => {
    expect(parseRanking(text, 2)).toEqual([
      { index: 0, relevance: 5 },
      { index: 1, relevance: 5 },
    ]);
  });

  it('count 0 with entries falls back to an empty list', () => {
    expect(parseRanking(JSON.stringify([{ index: 0, relevance: 9 }]), 0)).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('the default prompt-file allowlist and the OS temp directory', () => {
  it('accepts a file under os.tmpdir()', () => {
    expect(validatePath(join(tmpdir(), 'rollout-1.jsonl'))).toBe(true);
  });

  it('still refuses a path outside every allowed root', () => {
    expect(validatePath('/etc/hosts')).toBe(false);
  });
});
