import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordLandingBlocker } from '../lib/landing/blocker-report.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('landing blocker escalation', () => {
  it('records an unowned checkout without inferring an active merge or changing Git state', () => {
    const commonDir = mkdtempSync(join(tmpdir(), 'ph-blocker-test-'));
    roots.push(commonDir);
    const input = {
      commonDir,
      mainPath: '/example/main',
      state: {
        branch: 'main',
        head: 'a'.repeat(40),
        dirty: true,
        operations: [{ marker: 'AUTO_MERGE', operation: null }],
        unmerged: [],
      },
    };
    const first = recordLandingBlocker(input);
    const second = recordLandingBlocker(input);
    expect(second.file).toBe(first.file);
    expect(readdirSync(join(commonDir, 'ph-landing-blockers'))).toHaveLength(1);
    expect(JSON.parse(readFileSync(first.file, 'utf8'))).toMatchObject({
      head: input.state.head,
      dirty: true,
      owner: null,
      operations: input.state.operations,
    });
    expect(first.action).toContain('Preserve');
  });

  it('separates changed state and carries recorded ownership for escalation', () => {
    const commonDir = mkdtempSync(join(tmpdir(), 'ph-blocker-test-'));
    roots.push(commonDir);
    const input = {
      commonDir,
      mainPath: '/example/main',
      state: { branch: 'main', dirty: true, operations: [], unmerged: [] },
    };
    const unowned = recordLandingBlocker(input);
    const owned = recordLandingBlocker({
      ...input,
      owner: { leaseId: 'lease', owner: { branch: 'task/a', pid: 123 } },
    });
    expect(owned.file).not.toBe(unowned.file);
    expect(JSON.parse(readFileSync(owned.file, 'utf8')).owner).toMatchObject({
      leaseId: 'lease',
      branch: 'task/a',
      pid: 123,
    });
  });
});

it('refuses a corrupted existing report and records truncated status counts', () => {
  const commonDir = mkdtempSync(join(tmpdir(), 'ph-blocker-test-'));
  roots.push(commonDir);
  const input = {
    commonDir,
    mainPath: '/example/main',
    state: {
      branch: 'main',
      dirty: true,
      statusEntries: [' M a'],
      statusEntryCount: 150,
      unmerged: [],
    },
  };
  const report = recordLandingBlocker(input);
  const saved = JSON.parse(readFileSync(report.file, 'utf8'));
  expect(saved.statusEntryCount).toBe(150);
  writeFileSync(report.file, JSON.stringify({ ...saved, dirty: false }));
  expect(() => recordLandingBlocker(input)).toThrow(/identity mismatch/);
});
