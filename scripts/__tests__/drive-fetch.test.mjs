import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  copyFromDrive,
  createDriveClient,
  DriveError,
  main,
  parseArgs,
  parseDriveRef,
  planDownload,
  safeName,
} from '../drive-fetch.mjs';

// copyFromDrive resolves its output directory with node:path, so on Windows `/out` becomes
// `D:\\out` with backslashes. Expected paths are built the same way, not written as POSIX strings.
const at = (...parts) => join(resolve('/out'), ...parts);

const FOLDER = 'application/vnd.google-apps.folder';
const DOC = 'application/vnd.google-apps.document';
const SHEET = 'application/vnd.google-apps.spreadsheet';

const fakeDrive = (tree) => ({
  async metadata(id) {
    if (!tree[id]) throw new DriveError(`metadata for ${id}: not found`);
    const { children, content, ...meta } = tree[id];
    return { id, ...meta };
  },
  async children(id) {
    return (tree[id].children ?? []).map((child) => ({ id: child, ...tree[child] }));
  },
  async bytes(id) {
    return new TextEncoder().encode(tree[id].content ?? '');
  },
});

const memoryIo = (existing = []) => {
  const files = new Map(existing.map((path) => [path, 'old']));
  return {
    files,
    exists: (path) => files.has(path),
    mkdir: async () => {},
    write: async (path, bytes) => void files.set(path, new TextDecoder().decode(bytes)),
  };
};

describe('parseDriveRef', () => {
  it.each([
    ['https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing', '1AbCdEfGhIjK'],
    ['https://docs.google.com/document/d/1AbCdEfGhIjK/edit', '1AbCdEfGhIjK'],
    ['https://docs.google.com/spreadsheets/d/1AbCdEfGhIjK/edit#gid=0', '1AbCdEfGhIjK'],
    ['https://drive.google.com/drive/folders/1AbCdEfGhIjK?usp=sharing', '1AbCdEfGhIjK'],
    ['https://drive.google.com/open?id=1AbCdEfGhIjK', '1AbCdEfGhIjK'],
    ['1AbCdEfGhIjK', '1AbCdEfGhIjK'],
  ])('reads %s', (input, id) => expect(parseDriveRef(input)).toBe(id));

  it('rejects other hosts, junk and empty input', () => {
    expect(parseDriveRef('https://evil.example/file/d/1AbCdEfGhIjK')).toBeNull();
    expect(parseDriveRef('https://notgoogle.com/file/d/1AbCdEfGhIjK')).toBeNull();
    expect(parseDriveRef('not a link')).toBeNull();
    expect(parseDriveRef('')).toBeNull();
    expect(parseDriveRef(undefined)).toBeNull();
  });
});

describe('safeName', () => {
  it('cannot escape the destination or name a reserved device', () => {
    expect(safeName('../../etc/passwd')).not.toMatch(/[\\/]/);
    expect(safeName('..')).toBe('_');
    expect(safeName('a/b\\c')).toBe('a_b_c');
    expect(safeName('CON.txt')).toBe('_CON.txt');
    expect(safeName('')).toBe('file');
    expect(safeName('x'.repeat(500)).length).toBe(200);
    expect(safeName(`${'x'.repeat(199)}. tail`)).toBe('x'.repeat(199));
    expect(safeName(`${'x'.repeat(199)}\u{1f600}`)).toBe(`${'x'.repeat(199)}\ufffd`);
  });
});

describe('planDownload', () => {
  it('exports Google-native files as Office formats, or PDF on request', () => {
    expect(planDownload({ id: 'a', name: 'Spec', mimeType: DOC })).toMatchObject({
      kind: 'export',
      fileName: 'Spec.docx',
    });
    expect(planDownload({ id: 'a', name: 'Plan.xlsx', mimeType: SHEET })).toMatchObject({ fileName: 'Plan.xlsx' });
    expect(planDownload({ id: 'a', name: 'Spec', mimeType: DOC }, { pdf: true })).toMatchObject({
      mimeType: 'application/pdf',
      fileName: 'Spec.pdf',
    });
  });
  it('downloads plain files, walks folders, and skips native types with no export', () => {
    expect(planDownload({ id: 'a', name: 'x.patch', mimeType: 'text/plain' })).toEqual({
      kind: 'download',
      fileName: 'x.patch',
    });
    expect(planDownload({ id: 'a', name: 'd', mimeType: FOLDER })).toEqual({ kind: 'folder' });
    expect(planDownload({ id: 'a', name: 'f', mimeType: 'application/vnd.google-apps.form' }).kind).toBe('unsupported');
  });
});

describe('copyFromDrive', () => {
  const tree = {
    root: { name: 'Handoff', mimeType: FOLDER, children: ['f1', 'f2', 'sub'] },
    f1: { name: 'a.patch', mimeType: 'text/plain', content: 'diff --git' },
    f2: { name: '../escape.txt', mimeType: 'text/plain', content: 'x' },
    sub: { name: 'Notes', mimeType: FOLDER, children: ['d1'] },
    d1: { name: 'Spec', mimeType: DOC, content: 'doc-bytes' },
  };

  it('copies a folder recursively, sanitises names, and reports size and sha256', async () => {
    const io = memoryIo();
    const manifest = await copyFromDrive('root', '/out', {}, { client: fakeDrive(tree), io });
    expect(manifest.map((entry) => entry.path).sort()).toEqual([
      at('Handoff', 'Notes', 'Spec.docx'),
      at('Handoff', '__escape.txt'),
      at('Handoff', 'a.patch'),
    ]);
    const patch = manifest.find((entry) => entry.path.endsWith('a.patch'));
    expect(patch.bytes).toBe(10);
    expect(patch.sha256).toBe(createHash('sha256').update('diff --git').digest('hex'));
    expect(io.files.get(at('Handoff', 'a.patch'))).toBe('diff --git');
  });

  it('refuses to overwrite unless forced', async () => {
    const io = memoryIo([at('a.patch')]);
    const single = { x: { name: 'a.patch', mimeType: 'text/plain', content: 'new' } };
    await expect(copyFromDrive('x', '/out', {}, { client: fakeDrive(single), io })).rejects.toThrow(/already exists/);
    expect(io.files.get(at('a.patch'))).toBe('old');
    await copyFromDrive('x', '/out', { force: true }, { client: fakeDrive(single), io });
    expect(io.files.get(at('a.patch'))).toBe('new');
  });

  it('enforces --max-files and --max-bytes', async () => {
    await expect(
      copyFromDrive('root', '/out', { maxFiles: 1 }, { client: fakeDrive(tree), io: memoryIo() })
    ).rejects.toThrow(/max-files/);
    const big = { x: { name: 'big.bin', mimeType: 'application/octet-stream', size: '999' } };
    await expect(
      copyFromDrive('x', '/out', { maxBytes: 10 }, { client: fakeDrive(big), io: memoryIo() })
    ).rejects.toThrow(/max-bytes/);
  });

  it('records, rather than fails on, a Google-native type it cannot export', async () => {
    const form = { x: { name: 'Form', mimeType: 'application/vnd.google-apps.form' } };
    const manifest = await copyFromDrive('x', '/out', {}, { client: fakeDrive(form), io: memoryIo() });
    expect(manifest).toEqual([{ id: 'x', status: 'skipped', reason: expect.stringContaining('no export') }]);
  });
});

describe('name collisions within one run', () => {
  const text = (name, content) => ({ name, mimeType: 'text/plain', content });
  const folder = (name, ...children) => ({ name, mimeType: FOLDER, children });
  const copy = async (tree, options = {}, io = memoryIo()) => {
    const manifest = await copyFromDrive('root', '/out', options, { client: fakeDrive(tree), io });
    return { io, manifest, paths: Object.fromEntries(manifest.map((entry) => [entry.id, entry.path])) };
  };

  it.each([
    ['same name', 'a.txt', 'a.txt', 'a-id2.txt'],
    ['case only', 'A.txt', 'a.TXT', 'a-id2.TXT'],
    ['Unicode normalization only', 'caf\u00e9.txt', 'cafe\u0301.txt', 'cafe\u0301-id2.txt'],
    ['full case folding', 'stra\u00dfe', 'STRASSE', 'STRASSE-id2'],
    ['capital sharp S', 'stra\u00dfe', 'STRA\u1e9eE', 'STRA\u1e9eE-id2'],
    ['names that sanitise alike', 'a:b', 'a?b', 'a_b-id2'],
    ['no extension', 'README', 'README', 'README-id2'],
  ])('keeps both files: %s', async (_label, first, second, renamed) => {
    for (const force of [false, true]) {
      const tree = { root: folder('F', 'id1', 'id2'), id1: text(first, 'one'), id2: text(second, 'two') };
      const { io, manifest, paths } = await copy(tree, { force });
      expect(paths.id2).toBe(at('F', renamed));
      expect(io.files.get(paths.id1)).toBe('one');
      expect(io.files.get(paths.id2)).toBe('two');
      expect(manifest.map((entry) => entry.sha256)).toEqual(
        ['one', 'two'].map((body) => createHash('sha256').update(body).digest('hex'))
      );
    }
  });

  it('gives the same names whatever order Drive lists the files in', async () => {
    const files = { id1: text('a.txt', '1'), id2: text('a.txt', '2'), id3: text('a.txt', '3') };
    const forward = await copy({ root: folder('F', 'id1', 'id2', 'id3'), ...files });
    const backward = await copy({ root: folder('F', 'id3', 'id2', 'id1'), ...files });
    expect(backward.paths).toEqual(forward.paths);
    expect(new Set(Object.values(forward.paths)).size).toBe(3);
  });

  it('keeps an export and a plain file that end up with the same extension', async () => {
    const tree = {
      root: folder('F', 'id1', 'id2'),
      id1: { name: 'Spec', mimeType: DOC, content: 'exported' },
      id2: text('Spec.docx', 'uploaded'),
    };
    const { io } = await copy(tree, { force: true });
    expect([...io.files.values()].sort()).toEqual(['exported', 'uploaded']);
  });

  it('does not reuse a generated name that another file really has', async () => {
    for (const ids of [
      ['id1', 'id2', 'id3'],
      ['id1', 'id3', 'id2'],
    ]) {
      const [plain, duplicate, literal] = ids;
      const tree = {
        root: folder('F', ...ids),
        [plain]: text('a.txt', '1'),
        [duplicate]: text('a.txt', '2'),
        [literal]: text(`a-${duplicate}.txt`, '3'),
      };
      const { io } = await copy(tree, { force: true });
      expect([...io.files.values()].sort()).toEqual(['1', '2', '3']);
    }
  });

  it('separates IDs that differ only by case', async () => {
    const tree = {
      root: folder('F', 'A0', 'ID', 'id'),
      A0: text('a.txt', '1'),
      ID: text('a.txt', '2'),
      id: text('a.txt', '3'),
    };
    const { io, paths } = await copy(tree, { force: true });
    expect([...io.files.values()].sort()).toEqual(['1', '2', '3']);
    expect(paths.id).toBe(at('F', 'a-id-2.txt'));
  });

  it('keeps same-named folders, and a folder and file with one name, apart', async () => {
    const tree = {
      root: folder('F', 'id1', 'id2', 'id3'),
      id1: folder('Notes', 'x1'),
      id2: folder('notes', 'x2'),
      id3: text('Notes', 'file'),
      x1: text('a.txt', '1'),
      x2: text('a.txt', '2'),
    };
    const { paths } = await copy(tree);
    expect(paths).toEqual({
      x1: at('F', 'Notes', 'a.txt'),
      x2: at('F', 'notes-id2', 'a.txt'),
      id3: at('F', 'Notes-id3'),
    });
  });

  it('copies an item once when a listing repeats it', async () => {
    const { manifest } = await copy({ root: folder('F', 'id1', 'id1'), id1: text('a.txt', '1') });
    expect(manifest).toHaveLength(1);
  });

  it('keeps long names bounded and hostile IDs inside the output directory', async () => {
    const long = `${'x'.repeat(196)}.txt`;
    const tree = { root: folder('F', '0', '../../../up'), 0: text(long, '1'), '../../../up': text(long, '2') };
    const { manifest } = await copy(tree);
    expect(new Set(manifest.map((entry) => entry.path)).size).toBe(2);
    for (const { path } of manifest) {
      expect(relative(at('F'), path)).not.toMatch(/[\\/]/);
      expect(relative(at('F'), path).length).toBeLessThanOrEqual(200);
      expect(path).toMatch(/\.txt$/);
    }
  });

  it('still refuses a file that was there before the run, including under a generated name', async () => {
    const tree = { root: folder('F', 'id1', 'id2'), id1: text('a.txt', '1'), id2: text('a.txt', '2') };
    const io = memoryIo([at('F', 'a-id2.txt')]);
    await expect(copy(tree, {}, io)).rejects.toThrow(/already exists/);
    expect(io.files.get(at('F', 'a-id2.txt'))).toBe('old');
    await copy(tree, { force: true }, io);
    expect(io.files.get(at('F', 'a-id2.txt'))).toBe('2');
  });
});

describe('main, on a real scratch directory', () => {
  let out;
  let printed;
  const tree = {
    file000001: { name: 'Work', mimeType: 'text/plain', content: 'one' },
    file000002: { name: 'Work', mimeType: 'text/plain', content: 'two' },
    folder0001: { name: 'Work', mimeType: FOLDER, children: ['file000003'] },
    file000003: { name: '../a.txt', mimeType: 'text/plain', content: 'three' },
  };
  const run = (...args) =>
    main(
      [...args, '--out', out],
      {},
      { client: fakeDrive(tree), log: () => {}, print: (chunk) => void (printed += chunk) }
    );

  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), 'drive-fetch-'));
    printed = '';
  });
  afterEach(() => rmSync(out, { recursive: true, force: true }));

  it.each([[[]], [['--force']]])('keeps every colliding top-level file and folder %j', async (flags) => {
    const manifest = await run('file000001', 'file000002', 'folder0001', 'file000001', '--json', ...flags);
    expect(JSON.parse(printed)).toEqual(manifest);
    expect(manifest.map((entry) => relative(out, entry.path))).toEqual([
      'Work',
      'Work-file000002',
      join('Work-folder0001', '__a.txt'),
    ]);
    expect(readdirSync(out).sort()).toEqual(['Work', 'Work-file000002', 'Work-folder0001']);
    for (const entry of manifest) {
      const bytes = readFileSync(entry.path);
      expect(bytes.length).toBe(entry.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.sha256);
    }
  });

  it('reports the files already written when a later one fails, and still fails', async () => {
    await expect(run('file000001', 'missing0001', '--json')).rejects.toThrow(/not found/);
    expect(JSON.parse(printed)).toMatchObject([{ id: 'file000001', path: join(out, 'Work') }]);
  });

  it('reports files written before a failure inside the same folder', async () => {
    tree.folder0002 = { name: 'Part', mimeType: FOLDER, children: ['file000001', 'file000002'] };
    writeFileSync(join(out, 'keep.txt'), 'mine');
    await expect(run('folder0002', '--max-files', '1')).rejects.toThrow(/max-files/);
    expect(printed).toContain(join(out, 'Part', 'Work'));
    expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it('counts --max-files for each link separately', async () => {
    await expect(run('file000001', 'file000002', '--max-files', '1')).resolves.toHaveLength(2);
  });
});

describe('createDriveClient', () => {
  it('sends the token only as an Authorization header, never in the URL', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return {
        ok: true,
        json: async () => ({ id: 'x', name: 'n', mimeType: 'text/plain' }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const client = createDriveClient({ token: 'secret-token', fetchImpl });
    await client.metadata('x');
    await client.bytes('x', { kind: 'download' });
    await client.bytes('x', { kind: 'export', mimeType: 'application/pdf' });
    for (const { url, init } of seen) {
      expect(url).not.toContain('secret-token');
      expect(init.headers.Authorization).toBe('Bearer secret-token');
    }
    expect(seen[2].url).toContain('/export?mimeType=application%2Fpdf');
  });

  it('without a token uses the public download URL and explains an unreadable file without leaking anything', async () => {
    const seen = [];
    const client = createDriveClient({
      fetchImpl: async (url) => {
        seen.push(url);
        return { ok: false, status: 404 };
      },
    });
    await expect(client.bytes('x', { kind: 'download' })).rejects.toThrow(/not public; set GOOGLE_DRIVE_ACCESS_TOKEN/);
    expect(seen[0]).toContain('drive.usercontent.google.com/download?id=x');
  });

  it('refuses to save a sign-in page as a file when no token is set', async () => {
    const html = {
      ok: true,
      url: 'https://accounts.google.com/v3/signin/identifier',
      headers: { get: () => 'text/html; charset=utf-8' },
      arrayBuffer: async () => new TextEncoder().encode('<html>sign in</html>').buffer,
    };
    const client = createDriveClient({ fetchImpl: async () => html });
    await expect(client.bytes('x', { kind: 'download', fileName: 'a.patch' })).rejects.toThrow(
      /sign-in or confirmation page/
    );
    // An HTML file that really is HTML is still allowed.
    await expect(client.bytes('x', { kind: 'download', fileName: 'page.html' })).resolves.toBeInstanceOf(Uint8Array);
  });

  it('still returns bytes for a normal public download', async () => {
    const ok = {
      ok: true,
      url: 'https://drive.usercontent.google.com/download?id=x',
      headers: { get: () => 'application/octet-stream' },
      arrayBuffer: async () => new TextEncoder().encode('payload').buffer,
    };
    const client = createDriveClient({ fetchImpl: async () => ok });
    expect(new TextDecoder().decode(await client.bytes('x', { kind: 'download', fileName: 'a.patch' }))).toBe(
      'payload'
    );
  });

  it('describes an expired token', async () => {
    const client = createDriveClient({ token: 't', fetchImpl: async () => ({ ok: false, status: 401 }) });
    await expect(client.metadata('x')).rejects.toThrow(/rejected or has expired/);
  });
});

describe('parseArgs', () => {
  it('reads options and links', () => {
    const o = parseArgs(['a', 'b', '--out', 'dir', '--pdf', '--force', '--max-files', '5']);
    expect(o).toMatchObject({ refs: ['a', 'b'], out: 'dir', pdf: true, force: true, maxFiles: 5 });
  });
  it('rejects missing links, unknown options and bad numbers', () => {
    expect(() => parseArgs([])).toThrow(/at least one/);
    expect(() => parseArgs(['a', '--nope'])).toThrow(/unknown option/);
    expect(() => parseArgs(['a', '--max-files', '0'])).toThrow(/positive integer/);
    expect(() => parseArgs(['a', '--out'])).toThrow(/--out needs/);
    expect(() => parseArgs(['a', '--out', ''])).toThrow(/--out needs/);
    expect(() => parseArgs(['a', '--out', '--pdf'])).toThrow(/--out needs/);
  });
});
