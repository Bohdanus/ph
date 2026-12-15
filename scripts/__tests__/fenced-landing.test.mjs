import { describe, expect, it, vi } from 'vitest';
import { confirmFencedOutcome, prepareLandingFence, loadLandingAuthority } from '../lib/landing/fenced-landing.mjs';

const sha = (n) => n.toString(16).padStart(40, '0');
const claim = {
  ticket: 'PEWORK-123',
  actor: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  attempt: 1,
  claimEventId: 7,
  incoming: sha(2),
  expectedCandidate: sha(2),
  repositoryRoot: sha(1),
};
const pins = { branch: 'task/example', incomingSha: sha(2) };
const authority = (overrides = {}) => ({
  loadClaim: vi.fn(async () => claim),
  read: vi.fn(async () => null),
  held: vi.fn(async () => []),
  ...overrides,
});

describe('ticketed landing authority', () => {
  it('requires an approved absolute adapter path', async () => {
    await expect(loadLandingAuthority('relative.mjs', {})).rejects.toThrow(/absolute/);
  });
  it('requires live read and held-list sources', async () => {
    await expect(prepareLandingFence({ authority: {}, pins })).rejects.toThrow(/authority/);
    await expect(prepareLandingFence({ authority: authority({ held: null }), pins })).rejects.toThrow(/authority/);
  });
  it('rejects missing original claim pins and mismatched candidates', async () => {
    for (const change of [
      { claimEventId: null },
      { expectedCandidate: null },
      { incoming: sha(3) },
      { expectedCandidate: sha(3) },
      { handoff: { from: claim.actor, actor: claim.actor, attempt: 1, candidate: sha(2) } },
    ]) {
      await expect(
        prepareLandingFence({ authority: authority({ loadClaim: async () => ({ ...claim, ...change }) }), pins })
      ).rejects.toThrow();
    }
  });
  it('binds the authority lookup to the reviewed branch, chat and candidate', async () => {
    const source = authority();
    const fence = await prepareLandingFence({ authority: source, pins, cwd: '.', chatId: 'session' });
    expect(source.loadClaim).toHaveBeenCalledWith({
      branch: pins.branch,
      incoming: pins.incomingSha,
      chatId: 'session',
    });
    expect(fence.beforeCompareAndSwap.claim.ticket).toBe(claim.ticket);
    await expect(fence.confirm()).rejects.toThrow(/no admitted/);
  });
});

describe('ticketed landing boundary', () => {
  it('refuses an unavailable held list before a ref update', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const cwd = mkdtempSync(join(tmpdir(), 'ph-fenced-boundary-'));
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      git('init', '-b', 'main');
      git('config', 'user.name', 'Fixture');
      git('config', 'user.email', 'fixture@example.invalid');
      writeFileSync(join(cwd, 'base'), 'base');
      git('add', '.');
      git('commit', '-m', 'base');
      const base = git('rev-parse', 'HEAD');
      git('switch', '-c', 'task/example');
      writeFileSync(join(cwd, 'feature'), 'feature');
      git('add', '.');
      git('commit', '-m', 'feature');
      const incoming = git('rev-parse', 'HEAD');
      const merge = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', base, '-p', incoming, '-m', 'merge');
      const source = authority({
        loadClaim: async () => ({ ...claim, incoming, expectedCandidate: incoming, repositoryRoot: base }),
        held: async () => null,
      });
      const fence = await prepareLandingFence({ authority: source, pins: { ...pins, incomingSha: incoming }, cwd });
      await expect(fence.beforeCompareAndSwap({ newCommit: merge, oldCommit: base })).rejects.toMatchObject({
        code: 'ancestry-unavailable',
      });
      expect(git('rev-parse', 'refs/heads/main')).toBe(base);
      await expect(fence.confirm()).rejects.toThrow(/no admitted/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('fenced postflight', () => {
  it('confirms even when CAS reports a failure after advancing the ref', async () => {
    const fence = { confirm: vi.fn(async () => ({ status: 'raced' })) };
    expect(await confirmFencedOutcome({ status: 'failed', landed: true, exitCode: 0 }, fence)).toEqual({
      exitCode: 2,
      confirmation: { status: 'raced' },
    });
    expect(fence.confirm).toHaveBeenCalledOnce();
  });
  it('reports an unavailable confirmation and does not confirm a refused ref update', async () => {
    const fence = {
      confirm: vi.fn(async () => {
        throw new Error('offline');
      }),
    };
    expect(await confirmFencedOutcome({ status: 'failed', landed: false, exitCode: 2 }, fence)).toEqual({
      exitCode: 2,
    });
    expect(fence.confirm).not.toHaveBeenCalled();
    expect(await confirmFencedOutcome({ status: 'landed', exitCode: 0 }, fence)).toEqual({
      exitCode: 2,
      confirmation: { status: 'unconfirmed' },
    });
  });
});
