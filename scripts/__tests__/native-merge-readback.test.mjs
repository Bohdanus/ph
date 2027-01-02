import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inspectNativeMergeReadback } from '../lib/native-merge-readback.mjs';

vi.setConfig({ testTimeout: 30_000 });

let temp;
let repo;
let env;
let base;
let head;
let synthetic;
let actual;
let descendant;
let wrongMerge;
let unrelated;
let changedTip;
let expected;

function git(args, input) {
  return execFileSync('git', ['-C', repo, ...args], { env, input, encoding: 'utf8' }).trim();
}

function tree(entries) {
  return git(['mktree', '-z'], entries.map(([mode, type, oid, path]) => `${mode} ${type} ${oid}\t${path}\0`).join(''));
}

function commit(treeSha, parents, message) {
  return git(['commit-tree', treeSha, ...parents.flatMap((parent) => ['-p', parent]), '-m', message]);
}

function entryAt(commitSha, path) {
  const line = git(['--literal-pathspecs', 'ls-tree', '--full-tree', commitSha, '--', path]);
  const [identity, name] = line.split('\t');
  if (name !== path) throw new Error('fixture path not found');
  return { path, identity };
}

function scopeAt(commitSha) {
  if (git(['--literal-pathspecs', 'ls-tree', '--full-tree', commitSha, '--', 'retired.txt']) !== '') {
    throw new Error('fixture retired path is not absent');
  }
  return [entryAt(commitSha, 'photo.txt'), { path: 'retired.txt', identity: { kind: 'absent', version: 1 } }];
}

function metadata(commitSha) {
  const [treeSha, ...parents] = git(['show', '-s', '--format=%T %P', commitSha]).split(' ');
  return { sha: commitSha, treeSha, parents };
}

function ancestor(ancestorSha, descendantSha) {
  const result = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', ancestorSha, descendantSha], { env });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return null;
}

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'native-merge-readback-'));
  repo = join(temp, 'bare.git');
  const config = join(temp, 'empty-config');
  writeFileSync(config, '');
  env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: '',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  execFileSync('git', ['init', '--bare', '--quiet', '--object-format=sha1', repo], { env });
  const one = git(['hash-object', '-w', '--stdin'], 'one');
  const two = git(['hash-object', '-w', '--stdin'], 'two');
  const originalTree = tree([
    ['100644', 'blob', one, 'photo.txt'],
    ['100644', 'blob', one, 'retired.txt'],
  ]);
  const mergedTree = tree([['100644', 'blob', two, 'photo.txt']]);
  base = commit(originalTree, [], 'base');
  head = commit(mergedTree, [base], 'head');
  synthetic = commit(mergedTree, [base, head], 'synthetic CI merge');
  actual = commit(mergedTree, [base, head], 'provider merge');
  descendant = commit(mergedTree, [actual], 'later primary commit');
  const changedBase = commit(originalTree, [base], 'changed base');
  wrongMerge = commit(mergedTree, [changedBase, head], 'wrong base merge');
  unrelated = commit(mergedTree, [], 'unrelated same tree');
  changedTip = commit(originalTree, [actual], 'later recreation');
  git(['update-ref', 'refs/heads/main', descendant]);
  expected = {
    repositoryId: 'repository-123',
    prNumber: 23,
    targetRef: 'refs/heads/main',
    scopeId: 'scope-attempt-4',
    baseSha: base,
    headSha: head,
    treeSha: mergedTree,
    entries: scopeAt(actual),
  };
}, 30_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

function observed(resultSha = actual, primarySha = git(['rev-parse', 'refs/heads/main'])) {
  return {
    pr: {
      repositoryId: expected.repositoryId,
      number: expected.prNumber,
      targetRef: expected.targetRef,
      merged: true,
      method: 'merge',
      resultSha,
    },
    result: metadata(resultSha),
    primary: { repositoryId: expected.repositoryId, ref: expected.targetRef, sha: primarySha },
    containment: {
      repositoryId: expected.repositoryId,
      ancestor: resultSha,
      descendant: primarySha,
      isAncestor: ancestor(resultSha, primarySha),
    },
    scope: {
      id: expected.scopeId,
      resultSha,
      primarySha,
      resultEntries: scopeAt(resultSha),
      primaryEntries: scopeAt(primarySha),
    },
    receipt: { status: 'absent' },
  };
}

describe('native merge readback observations', () => {
  it('accepts a distinct actual merge commit with the reviewed tree and ordered parents', () => {
    expect(synthetic).not.toBe(actual);
    expect(metadata(synthetic).treeSha).toBe(metadata(actual).treeSha);
    expect(entryAt(base, 'retired.txt').identity).toMatch(/^100644 blob /);
    expect(expected.entries[1].identity).toEqual({ kind: 'absent', version: 1 });
    expect(inspectNativeMergeReadback(expected, observed())).toEqual({
      status: 'matched-observation',
      next: 'consider-fenced-recording',
    });
  });

  it('refuses the same head with a different actual base even when its tree matches', () => {
    expect(metadata(wrongMerge).treeSha).toBe(expected.treeSha);
    expect(inspectNativeMergeReadback(expected, observed(wrongMerge, wrongMerge))).toEqual({
      status: 'unproven',
      reason: 'result-tree-or-parents',
    });
  });

  it('refuses squash, changed result tree, reversed parents and unreadable result', () => {
    for (const change of [{ method: 'squash' }, { method: 'rebase' }]) {
      const readback = observed();
      Object.assign(readback.pr, change);
      expect(inspectNativeMergeReadback(expected, readback).status).toBe('unproven');
    }
    for (const change of [{ treeSha: 'a'.repeat(40) }, { parents: [head, base] }, { sha: null }]) {
      const readback = observed();
      Object.assign(readback.result, change);
      expect(inspectNativeMergeReadback(expected, readback).status).toBe('unproven');
    }
  });

  it('refuses wrong repository, ref, PR and unrelated primary despite identical file blobs', () => {
    const unrelatedTip = observed(actual, unrelated);
    expect(unrelatedTip.scope.primaryEntries).toEqual(expected.entries);
    expect(unrelatedTip.containment.isAncestor).toBe(false);
    expect(inspectNativeMergeReadback(expected, unrelatedTip).status).toBe('unproven');
    for (const [part, changes] of [
      ['pr', { repositoryId: 'wrong', number: 23 }],
      ['pr', { number: 24 }],
      ['primary', { repositoryId: 'wrong' }],
      ['primary', { ref: 'refs/heads/other' }],
      ['containment', { isAncestor: null }],
      ['containment', { descendant: base }],
    ]) {
      const readback = observed();
      Object.assign(readback[part], changes);
      expect(inspectNativeMergeReadback(expected, readback).status).toBe('unproven');
    }
  });

  it('refuses stale, missing, changed or duplicated scope entries', () => {
    for (const change of [
      { id: 'old-scope' },
      { resultSha: synthetic },
      { primarySha: base },
      { resultEntries: [] },
      { primaryEntries: [{ path: 'photo.txt', identity: { kind: 'absent', version: 1 } }] },
      { primaryEntries: [expected.entries[0], expected.entries[0]] },
    ]) {
      const readback = observed();
      Object.assign(readback.scope, change);
      expect(inspectNativeMergeReadback(expected, readback).status).toBe('unproven');
    }
  });

  it('refuses a real descendant that recreates an accepted deletion', () => {
    const readback = observed();
    readback.primary.sha = changedTip;
    readback.containment = {
      repositoryId: expected.repositoryId,
      ancestor: actual,
      descendant: changedTip,
      isAncestor: ancestor(actual, changedTip),
    };
    readback.scope.primarySha = changedTip;
    readback.scope.primaryEntries = [entryAt(changedTip, 'photo.txt'), entryAt(changedTip, 'retired.txt')];
    expect(readback.containment.isAncestor).toBe(true);
    expect(inspectNativeMergeReadback(expected, readback)).toEqual({ status: 'unproven', reason: 'accepted-scope' });
  });

  it('distinguishes proof recording from an already-recorded receipt and never requests a merge', () => {
    const readback = observed();
    expect(inspectNativeMergeReadback(expected, readback).next).toBe('consider-fenced-recording');
    readback.receipt = {
      status: 'recorded',
      repositoryId: expected.repositoryId,
      scopeId: expected.scopeId,
      resultSha: actual,
      primarySha: descendant,
    };
    expect(inspectNativeMergeReadback(expected, readback).next).toBe('already-recorded');
    readback.receipt.scopeId = 'stale';
    expect(inspectNativeMergeReadback(expected, readback)).toEqual({
      status: 'unproven',
      reason: 'receipt-unknown-or-stale',
    });
    readback.receipt = { status: 'unknown' };
    expect(inspectNativeMergeReadback(expected, readback).status).toBe('unproven');
    readback.pr.merged = null;
    expect(inspectNativeMergeReadback(expected, readback).status).toBe('unproven');
  });
});
