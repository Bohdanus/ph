import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inspectNamedPaths } from '../lib/named-path-receipt.mjs';
import { runGit } from '../lib/review-dossier.mjs';

// Each receipt invokes Git against a disposable repository; allow for process contention in the full gate.
vi.setConfig({ testTimeout: 30_000 });

let temp;
let repo;
let env;
let baseSha;
let headSha;
let firstBlob;
let secondBlob;

function git(args, input) {
  return execFileSync('git', ['-C', repo, ...args], { env, input, encoding: 'utf8', windowsHide: true }).trim();
}

function blob(text) {
  return git(['hash-object', '-w', '--stdin'], text);
}

function tree(entries) {
  const input = entries.map(([mode, type, oid, path]) => `${mode} ${type} ${oid}	${path}\0`).join('');
  return git(['mktree', '-z', '--missing'], input);
}

function commit(treeId, parent) {
  return git(['commit-tree', treeId, ...(parent ? ['-p', parent] : []), '-m', 'fixture']);
}

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'named-path-receipt-'));
  repo = join(temp, 'repo');
  const config = join(temp, 'empty-config');
  writeFileSync(config, '');
  env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  execFileSync('git', ['init', '--quiet', '--object-format=sha1', repo], { env, windowsHide: true });
  firstBlob = blob('first');
  secondBlob = blob('second');
  const nested = tree([['100644', 'blob', firstBlob, 'inside.txt']]);
  const manyBefore = Array.from({ length: 305 }, (_, i) => ['100644', 'blob', firstBlob, `file-${i}`]);
  const manyAfter = Array.from({ length: 305 }, (_, i) => ['100644', 'blob', secondBlob, `file-${i}`]);
  baseSha = commit(
    tree([
      ...manyBefore,
      ['100644', 'blob', firstBlob, 'unchanged'],
      ['100644', 'blob', firstBlob, 'old-name'],
      ['100644', 'blob', firstBlob, 'executable'],
      ['100644', 'blob', firstBlob, 'literal[1]*'],
      ['100644', 'blob', firstBlob, '-dash'],
      ['100644', 'blob', firstBlob, ' spaced '],
      ['100644', 'blob', firstBlob, 'Case'],
      ['100644', 'blob', firstBlob, 'case'],
      ['120000', 'blob', firstBlob, 'link'],
      ['040000', 'tree', nested, 'directory'],
      ['100644', 'blob', 'f'.repeat(40), 'missing-object'],
    ])
  );
  headSha = commit(
    tree([
      ...manyAfter,
      ['100644', 'blob', firstBlob, 'unchanged'],
      ['100644', 'blob', firstBlob, 'new-name'],
      ['100755', 'blob', firstBlob, 'executable'],
      ['100644', 'blob', secondBlob, 'literal[1]*'],
      ['100644', 'blob', firstBlob, '-dash'],
      ['100644', 'blob', firstBlob, ' spaced '],
      ['100644', 'blob', secondBlob, 'Case'],
      ['100644', 'blob', firstBlob, 'case'],
      ['120000', 'blob', firstBlob, 'link'],
      ['040000', 'tree', nested, 'directory'],
      ['160000', 'commit', baseSha, 'submodule'],
      ['100644', 'blob', 'f'.repeat(40), 'missing-object'],
    ]),
    baseSha
  );
  // A local replacement must never change the immutable object evidence.
  git(['update-ref', `refs/replace/${baseSha}`, headSha]);
}, 30_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

function inspect(paths, overrides = {}) {
  return inspectNamedPaths({ cwd: repo, baseSha, headSha, paths, ...overrides }).results;
}

describe('named path receipts', () => {
  it('finds a changed named path beyond a capped compare inventory', () => {
    const [changed, same] = inspect(['file-304', 'unchanged']);
    expect(changed).toMatchObject({
      status: 'changed',
      changes: ['content'],
      base: { oid: firstBlob },
      head: { oid: secondBlob },
    });
    expect(same).toMatchObject({ status: 'same', changes: [], base: { mode: '100644', oid: firstBlob } });
  });

  it('reports deletion, addition and mode changes without inferring a rename', () => {
    const [deleted, added, mode] = inspect(['old-name', 'new-name', 'executable']);
    expect(deleted).toMatchObject({ status: 'changed', changes: ['deleted'], head: null });
    expect(added).toMatchObject({ status: 'changed', changes: ['added'], base: null });
    expect(mode).toMatchObject({
      status: 'changed',
      changes: ['mode'],
      base: { mode: '100644' },
      head: { mode: '100755' },
    });
  });

  it('treats special path characters literally and walks named directories', () => {
    const [literal, nested, absent, directory, submodule] = inspect([
      'literal[1]*',
      'directory/inside.txt',
      'absent',
      'directory',
      'submodule',
    ]);
    expect(literal.status).toBe('changed');
    expect(nested.status).toBe('same');
    expect(absent.status).toBe('absent-both');
    expect(directory).toMatchObject({ status: 'unknown', reason: 'not-a-file', base: { type: 'tree' } });
    expect(submodule).toMatchObject({ status: 'unknown', reason: 'not-a-file', head: { type: 'commit' } });
  });

  it('preserves literal names, case, whitespace and symlink identity', () => {
    const [dash, spaced, upper, lower, link] = inspect(['-dash', ' spaced ', 'Case', 'case', 'link']);
    expect(dash.status).toBe('same');
    expect(spaced.status).toBe('same');
    expect(upper).toMatchObject({ status: 'changed', changes: ['content'] });
    expect(lower.status).toBe('same');
    expect(link).toMatchObject({ status: 'same', base: { mode: '120000', type: 'blob', oid: firstBlob } });
  });

  it('reports endpoint identity after a change and revert without claiming no intervening edits', () => {
    const originalTree = git(['--no-replace-objects', 'rev-parse', `${baseSha}^{tree}`]);
    const reverted = commit(originalTree, headSha);
    expect(inspect(['file-304'], { headSha: reverted })[0]).toMatchObject({ status: 'same', changes: [] });
  });

  it('never converts missing objects or endpoints into unchanged or absent', () => {
    expect(inspect(['missing-object'])[0]).toMatchObject({
      status: 'unknown',
      reason: 'object-unavailable',
      git: { command: 'cat-file', kind: 'exit' },
    });
    // Read, but not a file: no Git read failed, so there is nothing to report about Git.
    expect(inspect(['directory'])[0]).not.toHaveProperty('git');
    expect(inspect(['unchanged'], { headSha: 'e'.repeat(40) })[0]).toMatchObject({
      reason: 'endpoint-unavailable',
      git: { command: 'cat-file', kind: 'exit' },
      base: { oid: firstBlob },
      head: null,
    });
    expect(inspect(['unchanged'], { headSha: 'e'.repeat(40) })[0]).toMatchObject({
      status: 'unknown',
      reason: 'endpoint-unavailable',
    });
    expect(inspect(['unchanged'], { cwd: join(temp, 'missing-repo') })[0].status).toBe('unknown');
  });

  it('rejects mutable endpoints, ambiguous paths and duplicate or excessive requests', () => {
    for (const path of [
      '',
      '/absolute',
      '../file',
      'a//b',
      './file',
      'a/',
      'a\\b',
      'a\0b',
      'a\nb',
      'a\u0085b',
      'a\u202eb',
      'a\u2066b',
    ]) {
      expect(() => inspect([path])).toThrow(TypeError);
    }
    expect(() => inspect(['a', 'a'])).toThrow(TypeError);
    expect(() => inspect(Array.from({ length: 65 }, (_, i) => `p${i}`))).toThrow(TypeError);
    expect(() => inspect(['a'], { baseSha: 'main' })).toThrow(TypeError);
    expect(() => inspect(['a'], { headSha: headSha.slice(0, 12) })).toThrow(TypeError);
  });

  it('leaves the repository untouched and ignores replacement refs', () => {
    const before = git(['count-objects', '-v']);
    expect(inspect(['file-0'])[0]).toMatchObject({ status: 'changed', base: { oid: firstBlob } });
    expect(git(['count-objects', '-v'])).toBe(before);
    expect(git(['for-each-ref', '--format=%(refname)', 'refs/replace/'])).toBe(`refs/replace/${baseSha}`);
  });

  it.each([
    ['timeout', null],
    ['output-cap', null],
    ['spawn', null],
    [null, 128],
  ])('says which Git read failed (%s, status %s) without its output, and recovers next time', (kind, status) => {
    let failures = 1;
    const run = (cwd, args, options) =>
      args[0] === 'ls-tree' && failures-- > 0
        ? { ok: false, kind, status, stdout: Buffer.alloc(0), stderr: 'private detail' }
        : runGit(cwd, args, options);
    const [failed] = inspect(['unchanged'], { run });
    expect(failed).toMatchObject({
      status: 'unknown',
      reason: 'tree-unavailable',
      git: { command: 'ls-tree', kind: kind ?? 'exit', status },
      base: null,
    });
    expect(JSON.stringify(failed)).not.toContain('private detail');
    expect(inspect(['unchanged'], { run })[0].status).toBe('same');
  });

  it('says that the overall deadline passed before a read could start', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(60_000);
    try {
      expect(inspect(['unchanged'])[0]).toMatchObject({
        status: 'unknown',
        reason: 'endpoint-unavailable',
        git: { command: 'cat-file', kind: 'deadline', status: null },
      });
    } finally {
      now.mockRestore();
    }
  });
});
