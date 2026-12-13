import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  RECEIPT_SCHEMA,
  SENTINELS,
  THEMES,
  isAllowedCommand,
  openFindingsAfter,
  planNight,
  warsawNight,
} from '../lib/nightly-hardening/plan.mjs';
import { acquireRunLock, executePlan, readReceipts } from '../lib/nightly-hardening/run.mjs';
import { main, parseArgs } from '../nightly-hardening.mjs';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const NOW = new Date('2026-12-13T01:30:00Z'); // 02:30 in Warsaw, night of 2026-12-13
const finding = (id, severity = 'P0', extra = {}) => ({
  id,
  severity,
  title: id,
  command: ['npx', 'vitest', 'run', `src/${id}.test.ts`],
  ...extra,
});

let root;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'nightly-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const pass = async () => ({ exitCode: 0, durationMs: 5 });
const deps = (over = {}) => ({ runCommand: pass, receiptRoot: root, cwd: root, now: () => new Date(NOW), ...over });

describe('planNight', () => {
  it('orders A1, A2, open P0 then P1 findings, then exactly one rotating theme, inside the budget', () => {
    const plan = planNight({
      sha: SHA,
      now: NOW,
      findings: [finding('F-b', 'P1'), finding('F-a', 'P0'), finding('F-low', 'P2')],
    });
    expect(plan.items.map((i) => i.id)).toEqual(['A1', 'A2', 'F-a', 'F-b', THEMES[0].id]);
    expect(plan.plannedMinutes).toBeLessThanOrEqual(60);
    expect(plan.debt).toEqual([]);
    expect(plan.night).toBe('2026-12-13');
  });

  it('is deterministic: the same inputs give the same plan', () => {
    const input = { sha: SHA, now: NOW, findings: [finding('F-a')] };
    expect(planNight(input)).toEqual(planNight(input));
  });

  it('puts what does not fit the budget in explicit debt, never silently dropped, and never drops a sentinel', () => {
    const plan = planNight({
      sha: SHA,
      now: NOW,
      budgetMinutes: 8,
      findings: [finding('F-a', 'P0', { estimateMinutes: 20 })],
    });
    expect(plan.items.map((i) => i.id)).toEqual(['A1', 'A2']);
    expect(plan.debt.map((d) => d.id)).toEqual(['F-a', THEMES[0].id]);
    expect(() => planNight({ sha: SHA, now: NOW, budgetMinutes: 5 })).toThrow(RangeError);
  });

  it('refuses a finding whose check is not an allowed read-only test command', () => {
    const plan = planNight({
      sha: SHA,
      now: NOW,
      findings: [finding('F-push', 'P0', { command: ['git', 'push', 'origin', 'main'] }), finding('F-ok')],
    });
    expect(plan.refused.map((r) => r.id)).toEqual(['F-push']);
    expect(plan.items.map((i) => i.id)).toContain('F-ok');
  });

  it('rejects a malformed sha, a bad clock and an absurd budget', () => {
    expect(() => planNight({ sha: 'main', now: NOW })).toThrow(TypeError);
    expect(() => planNight({ sha: SHA.toUpperCase(), now: NOW })).toThrow(TypeError);
    expect(() => planNight({ sha: SHA, now: new Date('x') })).toThrow(TypeError);
    expect(() => planNight({ sha: SHA, now: NOW, budgetMinutes: 0 })).toThrow(TypeError);
  });

  it('names the night in Warsaw time: a run at 23:30 UTC belongs to the next Warsaw date', () => {
    expect(warsawNight(new Date('2026-12-12T23:30:00Z'))).toBe('2026-12-13');
    expect(warsawNight(new Date('2026-07-12T22:30:00Z'))).toBe('2026-07-13'); // summer time, UTC+2
    expect(warsawNight(new Date('2026-12-12T22:30:00Z'))).toBe('2026-12-12'); // winter time, UTC+1
  });
});

describe('duplicate target, next target', () => {
  it('a completed run makes the same target a duplicate that plans nothing, and the next night rotates the theme', async () => {
    const first = planNight({ sha: SHA, now: NOW });
    await executePlan(first, deps());
    const receipts = await readReceipts(path.join(root, SHA));
    expect(receipts).toHaveLength(1);

    const again = planNight({ sha: SHA, now: NOW, receipts });
    expect(again.duplicate).toBe(true);
    expect(again.items).toEqual([]);
    const result = await executePlan(again, deps());
    expect(result.outcome).toBe('duplicate');
    expect(await readReceipts(path.join(root, SHA))).toHaveLength(1);

    const next = planNight({ sha: SHA, now: new Date('2026-12-14T01:30:00Z'), receipts });
    expect(next.duplicate).toBe(false);
    expect(next.theme).toBe(THEMES[1].id);
    expect(next.items.at(-1).id).toBe(THEMES[1].id);
  });

  it('a new open finding on the same SHA and night is a new target, not a duplicate', async () => {
    await executePlan(planNight({ sha: SHA, now: NOW }), deps());
    const receipts = await readReceipts(path.join(root, SHA));
    const withFinding = planNight({ sha: SHA, now: NOW, receipts, findings: [finding('F-new')] });
    expect(withFinding.duplicate).toBe(false);
    expect(withFinding.items.map((i) => i.id)).toContain('F-new');
  });

  it('a new SHA on the same night is a new target; the theme rotation wraps around', () => {
    const receipt = (theme, n) => ({
      schema: RECEIPT_SCHEMA,
      sha: SHA,
      night: '2026-12-1' + n,
      itemKey: 'x',
      theme,
      outcome: 'complete',
      startedAt: `2026-12-1${n}T01:00:00Z`,
      results: [],
    });
    expect(planNight({ sha: SHA2, now: NOW, receipts: [receipt(THEMES[0].id, 1)] }).theme).toBe(THEMES[1].id);
    expect(planNight({ sha: SHA2, now: NOW, receipts: [receipt(THEMES.at(-1).id, 1)] }).theme).toBe(THEMES[0].id);
  });

  it('an unavailable or cancelled night does not consume the theme and is not a duplicate', async () => {
    await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({ hostAvailable: async () => ({ ok: false, reason: 'asleep' }) })
    );
    const receipts = await readReceipts(path.join(root, SHA));
    expect(receipts[0].outcome).toBe('unavailable');
    const again = planNight({ sha: SHA, now: NOW, receipts });
    expect(again.duplicate).toBe(false);
    expect(again.theme).toBe(THEMES[0].id);
  });
});

describe('executePlan', () => {
  it('records a PASS per item with the command, and retains one receipt per SHA', async () => {
    const plan = planNight({ sha: SHA, now: NOW });
    const receipt = await executePlan(plan, deps());
    expect(receipt).toMatchObject({ outcome: 'complete', failed: 0, pushed: false, mutatedSource: false });
    expect(receipt.results.map((r) => [r.id, r.status])).toEqual([
      ['A1', 'PASS'],
      ['A2', 'PASS'],
      [THEMES[0].id, 'PASS'],
    ]);
    await executePlan(planNight({ sha: SHA2, now: NOW }), deps());
    expect((await readdir(root)).filter((n) => /^[0-9a-f]{40}$/.test(n)).sort()).toEqual([SHA, SHA2]);
  });

  it('an injected fault: a failing command is FAIL with its output tail, the rest still run', async () => {
    const calls = [];
    const receipt = await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        runCommand: async (label) => {
          calls.push(label);
          return label.endsWith('A1') ? { exitCode: 1, tail: 'expected 3 received 2' } : { exitCode: 0 };
        },
      })
    );
    expect(calls).toHaveLength(3);
    expect(receipt.failed).toBe(1);
    expect(receipt.results[0]).toMatchObject({ id: 'A1', status: 'FAIL', exitCode: 1, tail: 'expected 3 received 2' });
  });

  it('a throwing runner is a FAIL, not a crashed night', async () => {
    const receipt = await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        runCommand: async () => {
          throw new Error('spawn exploded');
        },
      })
    );
    expect(receipt.results.every((r) => r.status === 'FAIL' && /spawn exploded/.test(r.tail))).toBe(true);
    expect(receipt.outcome).toBe('complete');
  });

  it('a timeout is TIMEOUT and counts as failed', async () => {
    const receipt = await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        runCommand: async () => ({ exitCode: null, timedOut: true, tail: 'slow' }),
      })
    );
    expect(receipt.results[0].status).toBe('TIMEOUT');
    expect(receipt.failed).toBe(3);
  });

  it('cancellation stops the night: the current item is CANCELLED, the rest NOT-RUN and listed as debt', async () => {
    const controller = new AbortController();
    const receipt = await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        signal: controller.signal,
        runCommand: async (label) => {
          if (label.endsWith('A2')) {
            controller.abort();
            return { exitCode: null, cancelled: true };
          }
          return { exitCode: 0 };
        },
      })
    );
    expect(receipt.outcome).toBe('cancelled');
    expect(receipt.results.map((r) => r.status)).toEqual(['PASS', 'CANCELLED', 'NOT-RUN']);
    expect(receipt.debt.map((d) => d.id)).toEqual(['A2', THEMES[0].id]);
  });

  it('an unavailable host runs nothing, says so, and records every item as debt', async () => {
    let ran = 0;
    const receipt = await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        hostAvailable: async () => ({ ok: false, reason: 'heavy slot not obtainable' }),
        runCommand: async () => {
          ran++;
          return { exitCode: 0 };
        },
      })
    );
    expect(ran).toBe(0);
    expect(receipt).toMatchObject({ outcome: 'unavailable', reason: 'heavy slot not obtainable' });
    expect(receipt.debt.map((d) => d.id)).toEqual(['A1', 'A2', THEMES[0].id]);
  });

  it('never overlaps: a second run while the lock is held is refused and runs nothing', async () => {
    const held = await acquireRunLock(root);
    expect(held.ok).toBe(true);
    let ran = 0;
    const receipt = await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        runCommand: async () => {
          ran++;
          return { exitCode: 0 };
        },
      })
    );
    expect(ran).toBe(0);
    expect(receipt).toMatchObject({ outcome: 'unavailable', reason: 'another nightly run holds the lock' });
    await held.release();
    expect((await executePlan(planNight({ sha: SHA2, now: NOW }), deps())).outcome).toBe('complete');
  });

  it('a stale lock (older than the cap) is taken over, a fresh one is not', async () => {
    let t = 1_000;
    const a = await acquireRunLock(root, { now: () => t });
    t += 10_000;
    expect((await acquireRunLock(root, { now: () => t, maxAgeMs: 60_000 })).ok).toBe(false);
    t += 4 * 60 * 60 * 1000;
    expect((await acquireRunLock(root, { now: () => t, isAlive: () => false })).ok).toBe(true);
    await a.release();
  });

  it('an empty lock (holder between create and write) is held, not stolen', async () => {
    const { writeFile: write } = await import('node:fs/promises');
    await write(path.join(root, 'run.lock'), '');
    const result = await acquireRunLock(root);
    expect(result.ok).toBe(false);
  });

  it('an empty lock left behind long ago is junk and is replaced', async () => {
    const { writeFile: write } = await import('node:fs/promises');
    await write(path.join(root, 'run.lock'), '');
    const result = await acquireRunLock(root, { graceMs: -1 });
    expect(result.ok).toBe(true);
    await result.release();
  });

  it('a live holder older than the age cap is never displaced', async () => {
    let t = 1_000;
    const a = await acquireRunLock(root, { now: () => t, isAlive: () => true });
    t += 5 * 60 * 60 * 1000;
    expect((await acquireRunLock(root, { now: () => t, isAlive: () => true })).ok).toBe(false);
    expect((await acquireRunLock(root, { now: () => t, isAlive: () => true })).ok).toBe(false);
    await a.release();
  });

  it('release only removes the lock this run owns', async () => {
    let t = 1_000;
    const first = await acquireRunLock(root, { now: () => t, isAlive: () => false });
    t += 4 * 60 * 60 * 1000;
    const second = await acquireRunLock(root, { now: () => t, isAlive: () => false });
    expect(second.ok).toBe(true);
    await first.release(); // the displaced run finishing late must not delete the new lock
    const third = await acquireRunLock(root, { now: () => t, isAlive: () => true });
    expect(third.ok).toBe(false);
    await second.release();
    expect((await acquireRunLock(root)).ok).toBe(true);
  });

  it('releases the lock even when the runner throws unexpectedly', async () => {
    await executePlan(
      planNight({ sha: SHA, now: NOW }),
      deps({
        hostAvailable: async () => {
          throw new Error('probe broke');
        },
      })
    ).catch(() => {});
    expect((await acquireRunLock(root)).ok).toBe(true);
  });

  it('a corrupt receipt on disk is ignored, not a crash', async () => {
    await executePlan(planNight({ sha: SHA, now: NOW }), deps());
    const dir = path.join(root, SHA);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dir, 'receipt-0000.json'), '{not json');
    expect(await readReceipts(dir)).toHaveLength(1);
  });
});

describe('stale findings persist', () => {
  const findings = [finding('F-a'), finding('F-b')];
  const receipt = (n, results) => ({ schema: RECEIPT_SCHEMA, startedAt: `2026-12-1${n}T01:00:00Z`, results });

  it('stay open with no receipt, after a FAIL, after NOT-RUN, TIMEOUT, CANCELLED and after a run that did not include them', () => {
    expect(openFindingsAfter(findings, []).map((f) => f.id)).toEqual(['F-a', 'F-b']);
    for (const status of ['FAIL', 'NOT-RUN', 'TIMEOUT', 'CANCELLED']) {
      expect(openFindingsAfter(findings, [receipt(1, [{ id: 'F-a', status }])]).map((f) => f.id)).toContain('F-a');
    }
    expect(openFindingsAfter(findings, [receipt(1, [{ id: 'A1', status: 'PASS' }])]).map((f) => f.id)).toEqual([
      'F-a',
      'F-b',
    ]);
  });

  it('close only on a PASS of their own check, and reopen if a newer run fails it', () => {
    const passed = receipt(1, [{ id: 'F-a', status: 'PASS' }]);
    expect(openFindingsAfter(findings, [passed]).map((f) => f.id)).toEqual(['F-b']);
    const regressed = receipt(2, [{ id: 'F-a', status: 'FAIL' }]);
    expect(openFindingsAfter(findings, [regressed, passed]).map((f) => f.id)).toEqual(['F-a', 'F-b']);
  });
});

describe('no push, no automatic repair', () => {
  it.each([
    [['git', 'push']],
    [['npx', 'vitest', 'run', '-u']],
    [['npx', 'vitest', 'run', '--update']],
    [['npx', 'vitest']],
    [['npm', 'run', 'test']],
    [['npx', 'eslint', '--fix', 'src']],
    [['sed', '-i', 's/a/b/', 'f']],
    [['python3', 'x.py']],
    [['npx', 'vitest', 'run', 'src/a.test.ts', 'git']],
    [['gh', 'pr', 'create']],
    [[]],
    ['npx vitest run'],
  ])('refuses %j', (command) => {
    expect(isAllowedCommand(command)).toBe(false);
  });

  it('allows only vitest run, tsc -b and a reporter flag', () => {
    expect(isAllowedCommand(['npx', 'vitest', 'run', 'src/a.test.ts'])).toBe(true);
    expect(isAllowedCommand(['npx', 'vitest', 'run', '--reporter=dot', 'src/a.test.ts'])).toBe(true);
    expect(isAllowedCommand(['npx', 'tsc', '-b'])).toBe(true);
  });

  it('every built-in sentinel and theme is an allowed command', () => {
    for (const item of [...SENTINELS, ...THEMES]) expect(isAllowedCommand(item.command)).toBe(true);
  });

  it('the executor refuses a disallowed command even if one is smuggled into a plan', async () => {
    const plan = { ...planNight({ sha: SHA, now: NOW }) };
    plan.items = [{ id: 'X', kind: 'finding', command: ['git', 'push'], estimateMinutes: 1 }];
    let ran = 0;
    const receipt = await executePlan(
      plan,
      deps({
        runCommand: async () => {
          ran++;
          return { exitCode: 0 };
        },
      })
    );
    expect(ran).toBe(0);
    expect(receipt.results[0]).toMatchObject({ status: 'NOT-RUN', reason: 'command not allowed' });
  });
});

describe('CLI', () => {
  const io = () => {
    const out = [];
    const err = [];
    return { out, err, log: (m) => out.push(m), error: (m) => err.push(m) };
  };

  it('parses commands and refuses unknown arguments', () => {
    expect(parseArgs([])).toMatchObject({ command: 'plan', manual: false, budget: 60 });
    expect(parseArgs(['run', '--manual', '--budget', '30'])).toMatchObject({
      command: 'run',
      manual: true,
      budget: 30,
    });
    expect(() => parseArgs(['deploy'])).toThrow(/unknown command/);
    expect(() => parseArgs(['plan', '--push'])).toThrow(/unknown argument/);
  });

  it('`run` without --manual executes nothing and exits 2', async () => {
    const sink = io();
    let ran = 0;
    const code = await main(['run', '--sha', SHA, '--receipts', root], sink, {
      cwd: root,
      runCommand: async () => {
        ran++;
        return { exitCode: 0 };
      },
    });
    expect(code).toBe(2);
    expect(ran).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses to run when the checkout is not the pinned clean SHA', async () => {
    const sink = io();
    let ran = 0;
    const code = await main(['run', '--manual', '--sha', SHA, '--receipts', root], sink, {
      cwd: root,
      checkPinned: () => ({ ok: false, reason: 'the working tree is not clean' }),
      runCommand: async () => {
        ran++;
        return { exitCode: 0 };
      },
    });
    expect(code).toBe(3);
    expect(ran).toBe(0);
    expect(sink.err.join()).toMatch(/not clean/);
  });

  it('a manual run on the pinned SHA writes a receipt and exits 0; a failing item exits 1', async () => {
    const sink = io();
    const code = await main(['run', '--manual', '--sha', SHA, '--receipts', root], sink, {
      cwd: root,
      checkPinned: () => ({ ok: true }),
      runCommand: pass,
    });
    expect(code).toBe(0);
    const receipt = JSON.parse(sink.out.at(-1));
    expect(receipt).toMatchObject({ outcome: 'complete', sha: SHA, pushed: false });
    expect(JSON.parse(await readFile(path.join(root, SHA, (await readdir(path.join(root, SHA)))[0]), 'utf8')).sha).toBe(
      SHA
    );

    const failing = io();
    const code2 = await main(['run', '--manual', '--sha', SHA2, '--receipts', root], failing, {
      cwd: root,
      checkPinned: () => ({ ok: true }),
      runCommand: async () => ({ exitCode: 1 }),
    });
    expect(code2).toBe(1);
  });
});
