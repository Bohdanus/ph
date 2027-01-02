import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inspectNamedPaths } from '../lib/named-path-receipt.mjs';
import { observeReviewedDeletions } from '../lib/reviewed-deletion-observation.mjs';
import { runGit } from '../lib/review-dossier.mjs';

vi.setConfig({ testTimeout: 30_000 });

let temp;
let repo;
let env;
let base;
let candidate;
let later;
let recreated;
let treeId;

function git(args, input) {
  return execFileSync('git', ['-C', repo, ...args], { env, input, encoding: 'utf8' }).trim();
}

function tree(entries) {
  return git(['mktree', '-z'], entries.map(([mode, type, oid, path]) => `${mode} ${type} ${oid}\t${path}\0`).join(''));
}

function commit(treeSha, parent) {
  return git(['commit-tree', treeSha, ...(parent ? ['-p', parent] : []), '-m', 'fixture']);
}

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'reviewed-deletion-'));
  repo = join(temp, 'bare.git');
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
  execFileSync('git', ['init', '--bare', '--quiet', '--object-format=sha1', repo], { env });
  const blob = git(['hash-object', '-w', '--stdin'], 'content');
  const nested = tree([['100644', 'blob', blob, 'file']]);
  const keep = ['100644', 'blob', blob, 'keep'];
  const old = ['100644', 'blob', blob, 'old[1]'];
  base = commit(tree([keep, old, ['040000', 'tree', nested, 'directory']]));
  treeId = tree([keep, ['100644', 'blob', blob, 'new[1]']]);
  candidate = commit(treeId, base);
  later = commit(treeId, candidate);
  recreated = commit(tree([keep, old, ['100644', 'blob', blob, 'new[1]']]), candidate);
});

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

function observe(paths, overrides = {}) {
  return observeReviewedDeletions({
    cwd: repo,
    baseSha: base,
    candidateSha: candidate,
    originSha: later,
    mirrorSha: candidate,
    paths,
    ...overrides,
  });
}

describe('reviewed deletion observations', () => {
  it('observes an explicit old rename path absent on both tips and the new path present', () => {
    const [old] = observe(['old[1]']);
    expect(old.observed).toBe(true);
    expect(old.reviewed.changes).toEqual(['deleted']);
    const [renamed] = inspectNamedPaths({ cwd: repo, baseSha: base, headSha: candidate, paths: ['new[1]'] }).results;
    expect(renamed.changes).toEqual(['added']);
    expect(renamed.head.oid).toBe(old.reviewed.base.oid);
  });

  it('refuses a typo already absent at the review base', () => {
    const [result] = observe(['does-not-exist']);
    expect(result.observed).toBe(false);
    expect(result.reviewed.status).toBe('absent-both');
  });

  it('refuses recreation on either endpoint or rollback to the old commit', () => {
    expect(observe(['old[1]'], { originSha: recreated })[0].observed).toBe(false);
    expect(observe(['old[1]'], { mirrorSha: recreated })[0].observed).toBe(false);
    expect(observe(['old[1]'], { originSha: base })[0].observed).toBe(false);
  });

  it('refuses unknown endpoints, tree objects, and missing repositories', () => {
    expect(observe(['old[1]'], { originSha: 'f'.repeat(40) })[0].observed).toBe(false);
    expect(observe(['old[1]'], { mirrorSha: treeId })[0].observed).toBe(false);
    const [missing] = observe(['old[1]'], { cwd: join(temp, 'missing') });
    expect(missing.observed).toBe(false);
    expect(missing.reviewed.status).toBe('unknown');
  });

  it('refuses a failed tree read instead of interpreting it as absence', () => {
    const run = (cwd, args, options) =>
      args[0] === 'ls-tree' && args.includes(candidate)
        ? { ok: false, kind: 'exit', status: 128 }
        : runGit(cwd, args, options);
    const [result] = observe(['old[1]'], { run });
    expect(result.observed).toBe(false);
    expect(result.reviewed.status).toBe('unknown');
  });

  it('refuses a directory and preserves the exact requested path set', () => {
    const results = observe(['old[1]', 'directory']);
    expect(results.map(({ path }) => path)).toEqual(['old[1]', 'directory']);
    expect(results.map(({ observed }) => observed)).toEqual([true, false]);
    expect(results[1].reviewed.reason).toBe('not-a-file');
    expect(() => observe(['old[1]', 'old[1]'])).toThrow();
  });
});
