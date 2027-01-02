import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectReviewQueue } from '../lib/king-pr-queue.mjs';

const NOW = Date.parse('2027-01-02T12:00:00Z');
const acquiredAt = new Date(NOW).toISOString();
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function history() {
  const cwd = mkdtempSync(join(tmpdir(), 'pe2468-current-base-'));
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'PEWORK-2468 fixture');
  git(cwd, 'config', 'user.email', 'pe2468@example.invalid');

  const commit = (path, body, message) => {
    writeFileSync(join(cwd, path), body);
    git(cwd, 'add', path);
    git(cwd, 'commit', '-qm', message);
    return git(cwd, 'rev-parse', 'HEAD');
  };

  const A = commit('root.txt', 'A\n', 'A: common ancestor');
  git(cwd, 'checkout', '-qb', 'pull');
  const H = commit('pull.txt', 'H\n', 'H: pull request head');
  git(cwd, 'checkout', '-q', 'main');
  const B = commit('main.txt', 'B\n', 'B: main advances');
  const mergeBase = git(cwd, 'merge-base', H, B);
  const mergeTree = git(cwd, 'merge-tree', '--write-tree', B, H).split('\n')[0];

  return { cwd, A, H, B, mergeBase, mergeTree };
}

function pull(head, base) {
  return {
    number: 1,
    state: 'OPEN',
    isDraft: true,
    headRefOid: head,
    baseRefOid: base,
    baseRefName: 'main',
    updatedAt: acquiredAt,
    author: { login: 'someone' },
    headRepository: { name: 'ph' },
    headRepositoryOwner: { login: 'Bohdanus' },
    mergeable: 'MERGEABLE',
    statusCheckRollup: [],
  };
}

function queueRow({ head, metadataBase, reviewedBase, originTip, mirrorTip, finished = true, blocked = null }) {
  const pr = pull(head, metadataBase);
  const identity = {
    repository: 'Bohdanus/ph',
    number: pr.number,
    headSha: pr.headRefOid,
    baseSha: pr.baseRefOid,
  };
  const handoff = {
    headSha: head,
    at: acquiredAt,
    writer: 'released',
    deltaAuthors: ['author-1'],
    scope: 's1',
    finished,
  };
  const review = {
    headSha: head,
    baseSha: reviewedBase,
    scope: 's1',
    verdict: 'pass',
    reviewer: 'reviewer-1',
    receipt: 'PEMSG-2468-review',
  };
  const input = {
    acquiredAt,
    originTip,
    mirrorTip,
    pullRequests: [pr],
    pullRequestLimit: 100,
    evidenceInventoryComplete: true,
    cards: [],
    cardTotal: 0,
    evidence: [
      {
        number: pr.number,
        handoff,
        review,
        coverage: {
          ...identity,
          acquiredAt,
          outcome: 'complete',
          receipt: { id: 'PEMSG-2468-read', readRange: { ...identity, complete: true } },
        },
      },
    ],
  };
  return projectReviewQueue(input, { now: NOW }).rows[0];
}

describe('PEWORK-2468 current-base qualification before ready-handoff', () => {
  it('uses a real Git A/H history and shows the current review lane ignores stale or unknown main tips', () => {
    const h = history();
    try {
      assert.equal(h.mergeBase, h.A);
      assert.notEqual(h.mergeTree, git(h.cwd, 'rev-parse', h.H + '^{tree}'));
      assert.notEqual(h.A, h.B);
      assert.notEqual(h.H, h.B);

      const current = queueRow({
        head: h.H,
        metadataBase: h.B,
        reviewedBase: h.B,
        originTip: h.B,
        mirrorTip: h.B,
      });
      const stale = queueRow({
        head: h.H,
        metadataBase: h.A,
        reviewedBase: h.A,
        originTip: h.B,
        mirrorTip: h.B,
      });
      const unknownTips = queueRow({
        head: h.H,
        metadataBase: h.A,
        reviewedBase: h.A,
        originTip: null,
        mirrorTip: null,
      });

      expect([current.lane, current.reason]).toEqual(['ready-handoff', 'reviewed-finished-draft']);
      expect([stale.lane, stale.reason]).toEqual(['ready-handoff', 'reviewed-finished-draft']);
      expect([unknownTips.lane, unknownTips.reason]).toEqual(['ready-handoff', 'reviewed-finished-draft']);
      // This proves only what the advisory queue emits; it does not mark a PR ready or start GitHub CI.
    } finally {
      rmSync(h.cwd, { recursive: true, force: true });
    }
  });

  it('keeps an unfinished or held draft blocked', () => {
    const h = history();
    try {
      const unfinished = queueRow({
        head: h.H,
        metadataBase: h.B,
        reviewedBase: h.B,
        originTip: h.B,
        mirrorTip: h.B,
        finished: false,
      });
      const held = queueRow({
        head: h.H,
        metadataBase: h.B,
        reviewedBase: h.B,
        originTip: h.B,
        mirrorTip: h.B,
        blocked: 'explicit owner hold',
      });
      expect([unfinished.lane, unfinished.reason]).toEqual(['blocked-draft', 'draft-ready-check']);
      expect([held.lane, held.reason]).toEqual(['blocked-draft', 'blocked']);
    } finally {
      rmSync(h.cwd, { recursive: true, force: true });
    }
  });
});
