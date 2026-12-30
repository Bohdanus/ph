import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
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
import {
  DEFERRED_EXIT_CODE,
  MAX_TIMEOUT_MS,
  QUARANTINE_FILE,
  acquireRunLock,
  executePlan,
  parseTimeoutMinutes,
  readReceipts,
  runThroughHeavySlot,
} from '../lib/nightly-hardening/run.mjs';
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
        runCommand: async () => ({ exitCode: null, timedOut: true, drained: true, tail: 'slow' }),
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
            return { exitCode: null, cancelled: true, drained: true };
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
    // A negative grace stands for "written long ago" without depending on the clock: on Windows a file's mtime can sit a
    // few milliseconds ahead of Date.now(), which made a grace of -1 ms flaky (CI 482 on 527d0f206).
    const result = await acquireRunLock(root, { graceMs: -60_000 });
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

describe('PEWORK-288 review remediation (PEMSG-1291, PEMSG-1298)', () => {
  const STALE = JSON.stringify({ pid: 999_999, at: 1, token: 'stale' });
  const BIG = 5_000_000_000; // "now" for the lock tests: far newer than the stale lock, so it is old enough to break
  const lockOpts = (over = {}) => ({ now: () => BIG, maxAgeMs: 1000, isAlive: () => false, graceMs: 0, ...over });
  const writeFileLater = async (file, body) => (await import('node:fs/promises')).writeFile(file, body);

  describe('stale-lock break', () => {
    it('a breaker paused after judging a lock stale cannot delete the lock that replaced it', async () => {
      await writeFileLater(path.join(root, 'run.lock'), STALE);
      let successor;
      const paused = await acquireRunLock(
        root,
        lockOpts({
          hooks: {
            afterJudgedStale: async () => {
              // While the first run is paused between its read and its break, a second run breaks and takes the lock.
              successor = await acquireRunLock(root, lockOpts());
            },
          },
        })
      );
      expect(successor.ok).toBe(true);
      expect(paused.ok).toBe(false); // it found a live successor, and must not enter
      const onDisk = JSON.parse(await readFile(path.join(root, 'run.lock'), 'utf8'));
      expect(onDisk.token).not.toBe('stale');
      expect(onDisk.at).toBe(BIG); // still the successor's file, not deleted and not replaced
      expect((await acquireRunLock(root, lockOpts({ isAlive: () => true }))).ok).toBe(false);
      await successor.release();
      expect((await acquireRunLock(root, lockOpts())).ok).toBe(true);
    });

    it('twelve contenders on one stale lock: exactly one wins, in every one of fifteen rounds', async () => {
      for (let round = 0; round < 15; round++) {
        await writeFileLater(path.join(root, 'run.lock'), STALE);
        const locks = await Promise.all(Array.from({ length: 12 }, () => acquireRunLock(root, lockOpts())));
        const winners = locks.filter((lock) => lock.ok);
        expect(winners).toHaveLength(1);
        await winners[0].release();
      }
    });

    it('fails closed while another run holds the break mutex, and leaves the stale lock alone', async () => {
      await writeFileLater(path.join(root, 'run.lock'), STALE);
      await writeFileLater(
        path.join(root, 'run.lock.break'),
        JSON.stringify({ pid: process.pid, at: BIG, token: 'x' })
      );
      const result = await acquireRunLock(root, lockOpts({ isAlive: (pid) => pid === process.pid }));
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/breaking a stale lock right now/);
      expect(await readFile(path.join(root, 'run.lock'), 'utf8')).toBe(STALE);
    });

    it('never breaks a break mutex a crashed run left behind: it names the file and refuses', async () => {
      await writeFileLater(path.join(root, 'run.lock'), STALE);
      await writeFileLater(path.join(root, 'run.lock.break'), JSON.stringify({ pid: 999_998, at: 1, token: 'x' }));
      const result = await acquireRunLock(root, lockOpts());
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/run\.lock\.break/);
      expect(await readFile(path.join(root, 'run.lock'), 'utf8')).toBe(STALE);
      expect(await readFile(path.join(root, 'run.lock.break'), 'utf8')).toContain('"token":"x"');
      await (await import('node:fs/promises')).rm(path.join(root, 'run.lock.break'));
      expect((await acquireRunLock(root, lockOpts())).ok).toBe(true); // after the operator looked
    });

    it('a leftover break mutex does not block a free lock, and the mutex is gone after a normal break', async () => {
      await writeFileLater(path.join(root, 'run.lock.break'), JSON.stringify({ pid: 999_998, at: 1, token: 'x' }));
      const free = await acquireRunLock(root, lockOpts());
      expect(free.ok).toBe(true);
      await free.release();
      await (await import('node:fs/promises')).rm(path.join(root, 'run.lock.break'));
      await writeFileLater(path.join(root, 'run.lock'), STALE);
      const broken = await acquireRunLock(root, lockOpts());
      expect(broken.ok).toBe(true);
      expect(await readdir(root)).toEqual(['run.lock']);
    });
  });

  describe('timeout validation and the run deadline', () => {
    it('parseTimeoutMinutes accepts plain minutes from 1 to 240 and nothing else', () => {
      for (const good of ['1', '30', '240', '12.5', 1, 240, ' 45 '])
        expect(Number.isFinite(parseTimeoutMinutes(good))).toBe(true);
      for (const bad of [
        'abc',
        '',
        ' ',
        '0',
        '-5',
        '0.5',
        'Infinity',
        '1e3',
        '0x10',
        '241',
        '100000',
        NaN,
        Infinity,
        -1,
        0,
        241,
        null,
        undefined,
        {},
      ]) {
        expect(() => parseTimeoutMinutes(bad), String(bad)).toThrow(RangeError);
      }
    });

    it('the CLI refuses a bad --timeout-min with exit 2 before anything runs', async () => {
      const sink = { out: [], err: [], log: (m) => sink.out.push(m), error: (m) => sink.err.push(m) };
      for (const bad of ['abc', '0', '-5', '100000']) {
        let ran = 0;
        const code = await main(['run', '--manual', '--sha', SHA, '--receipts', root, '--timeout-min', bad], sink, {
          cwd: root,
          checkPinned: () => ({ ok: true }),
          runCommand: async () => {
            ran++;
            return { exitCode: 0 };
          },
        });
        expect(code, bad).toBe(2);
        expect(ran, bad).toBe(0);
      }
      expect(await readdir(root)).toEqual([]);
      expect(sink.err.join('\n')).toMatch(/timeout must be a number of minutes from 1 to 240/);
    });

    it('executePlan refuses an unbounded timeout or deadline before it takes the lock or starts anything', async () => {
      for (const over of [
        { perItemTimeoutMs: NaN },
        { perItemTimeoutMs: 0 },
        { perItemTimeoutMs: -1 },
        { perItemTimeoutMs: Infinity },
        { perItemTimeoutMs: 'abc' },
        { perItemTimeoutMs: MAX_TIMEOUT_MS + 1 },
        { runDeadlineMs: NaN },
        { runDeadlineMs: 0 },
        { runDeadlineMs: MAX_TIMEOUT_MS + 1 },
      ]) {
        let ran = 0;
        await expect(
          executePlan(
            planNight({ sha: SHA, now: NOW }),
            deps({
              ...over,
              runCommand: async () => {
                ran++;
                return { exitCode: 0 };
              },
            })
          ),
          JSON.stringify(over)
        ).rejects.toThrow(RangeError);
        expect(ran).toBe(0);
        expect(await readdir(root)).toEqual([]); // no lock, no receipt
      }
    });

    it('one deadline spans the whole run: each item gets only the time left, and none starts once it is spent', async () => {
      const MIN = 60_000;
      let clock = 0;
      const seen = [];
      const plan = planNight({ sha: SHA, now: NOW });
      expect(plan.items.length).toBeGreaterThanOrEqual(3);
      const receipt = await executePlan(
        plan,
        deps({
          monotonic: () => clock,
          perItemTimeoutMs: 30 * MIN,
          runCommand: async (label, command, options) => {
            seen.push([label, options.timeoutMs / MIN]);
            clock += 40 * MIN; // each item overruns what it was given
            return { exitCode: 0, durationMs: 1 };
          },
        })
      );
      expect(seen.map(([, minutes]) => minutes)).toEqual([30, 20]); // 60-minute plan budget, 40 min spent after the first
      expect(receipt.results.map((r) => r.status)).toEqual([
        'PASS',
        'PASS',
        'NOT-RUN',
        ...plan.items.slice(3).map(() => 'NOT-RUN'),
      ]);
      expect(receipt.results[2].reason).toMatch(/run deadline exhausted/);
      expect(receipt.debt.map((d) => d.id)).toEqual(plan.items.slice(2).map((i) => i.id));
    });
  });

  describe('runThroughHeavySlot: stop, drain and protection', () => {
    // A scripted wrapper: no real process. `close()` is what the wrapper's exit looks like to the runner.
    const fake = (script = {}) => {
      const log = [];
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      const deliver = (sig) => {
        if (sig === 'SIGTERM' && script.closeOn === 'SIGTERM') setTimeout(close, 5);
        if (sig === 'SIGKILL' && script.closeOn !== 'never') setTimeout(close, 5);
      };
      child.kill = (sig) => {
        log.push(`child.kill:${sig}`);
        deliver(sig);
      };
      const state = { closed: false, groups: new Map([[777, true]]), holder: true, ...script.state };
      const close = () => {
        state.closed = true;
        log.push('wrapper-exit');
        if (script.groupSurvives !== 777) state.groups.set(777, false);
        if (!script.holderSurvives) state.holder = false;
        child.emit('close', null);
      };
      const options = {
        cwd: root,
        env: { PH_HEAVY_REQUIRE_PROTECTION: '0', KEEP: 'yes' },
        platform: 'linux',
        timeoutMs: 20,
        termGraceMs: 40,
        killGraceMs: 40,
        drainGraceMs: 80,
        pollMs: 4,
        wrapper: ['wrapper-bin', 'wrapper.mjs'],
        spawnFn: (cmd, args, opts) => {
          log.push({ spawn: [cmd, args, opts] });
          return child;
        },
        signalGroup: (pgid, sig) => {
          log.push(`group:${pgid}:${sig}`);
          if (pgid === 4242) deliver(sig);
          if (pgid === 777 && sig === 'SIGKILL' && script.killableGroup) state.groups.set(777, false);
          return true;
        },
        groupAlive: (pgid) => (pgid === 4242 ? !state.closed : (state.groups.get(pgid) ?? false)),
        holders: () => {
          if (script.holdersThrow) throw new Error('lock dir unreadable');
          return state.holder ? [{ pid: 4242, pgid: 777 }] : [];
        },
        ...script.options,
      };
      return { log, child, state, options, close };
    };

    it('starts the wrapper with protection required whatever the caller says, in its own group, and reports a normal exit', async () => {
      const f = fake();
      const pending = runThroughHeavySlot('nightly:A1', ['npx', 'vitest', 'run'], { ...f.options, timeoutMs: 1000 });
      const spawned = f.log.find((e) => e.spawn).spawn;
      expect(spawned[0]).toBe('wrapper-bin');
      expect(spawned[1]).toEqual(['wrapper.mjs', 'nightly:A1', '--', 'npx', 'vitest', 'run']);
      expect(spawned[2].env).toMatchObject({ PH_HEAVY_REQUIRE_PROTECTION: '1', KEEP: 'yes' });
      expect(spawned[2].detached).toBe(true);
      f.child.stdout.emit('data', Buffer.from('ok'));
      f.child.emit('close', 0);
      await expect(pending).resolves.toMatchObject({ exitCode: 0, drained: true, tail: 'ok' });
    });

    it('starts nothing when the signal is already aborted or the timeout is not a bounded positive number', async () => {
      const f = fake();
      const controller = new AbortController();
      controller.abort();
      expect(await runThroughHeavySlot('x', ['y'], { ...f.options, signal: controller.signal })).toMatchObject({
        cancelled: true,
        drained: true,
      });
      for (const timeoutMs of [NaN, 0, -1, Infinity, 'abc', undefined, MAX_TIMEOUT_MS + 1]) {
        expect(await runThroughHeavySlot('x', ['y'], { ...f.options, timeoutMs }), String(timeoutMs)).toMatchObject({
          spawnError: expect.stringMatching(/invalid timeout/),
        });
      }
      expect(f.log.filter((e) => e.spawn)).toEqual([]);
    });

    it('on timeout it resolves only after the wrapper exited, its group is gone and the slot record is released', async () => {
      const f = fake({ closeOn: 'SIGTERM' });
      const result = await runThroughHeavySlot('x', ['y'], f.options);
      expect(result).toMatchObject({ timedOut: true, drained: true });
      expect(f.log.filter((e) => typeof e === 'string')).toEqual(['child.kill:SIGTERM', 'wrapper-exit']);
      expect(f.state.closed).toBe(true); // resolved after, not at, the SIGTERM
    });

    it('escalates to SIGKILL when the wrapper ignores SIGTERM, and still proves the drain', async () => {
      const f = fake({ closeOn: 'SIGKILL' });
      const result = await runThroughHeavySlot('x', ['y'], f.options);
      expect(result).toMatchObject({ timedOut: true, drained: true });
      expect(f.log.filter((e) => typeof e === 'string' && e.startsWith('child.kill:'))).toEqual([
        'child.kill:SIGTERM',
        'child.kill:SIGKILL',
      ]);
    });

    it('a surviving descendant is not a drain: the guarded group stays alive after the wrapper exits', async () => {
      const f = fake({ closeOn: 'SIGTERM', groupSurvives: 777 });
      const result = await runThroughHeavySlot('x', ['y'], f.options);
      expect(result).toMatchObject({ timedOut: true, drained: false });
      expect(result.drainReason).toMatch(/process group\(s\) still alive: 777/);
      expect(f.log).not.toContain('group:777:SIGKILL'); // a numeric ID alone cannot authorize a signal
    });

    it('a delayed poll never signals an unverified surviving group', async () => {
      const f = fake({ closeOn: 'SIGTERM', groupSurvives: 777, options: { drainGraceMs: 40, pollMs: 120 } });
      const result = await runThroughHeavySlot('x', ['y'], f.options);
      expect(result).toMatchObject({ timedOut: true, drained: false });
      expect(f.log).not.toContain('group:777:SIGKILL');
    });

    it('a heavy-slot record that outlives the wrapper means protection was not released', async () => {
      const f = fake({ closeOn: 'SIGTERM', holderSurvives: true });
      const result = await runThroughHeavySlot('x', ['y'], f.options);
      expect(result).toMatchObject({ timedOut: true, drained: false });
      expect(result.drainReason).toMatch(/holder record is still present/);
    });

    it('a wrapper that does not die, an unreadable slot, and a platform without process groups are all unproven', async () => {
      expect(await runThroughHeavySlot('x', ['y'], fake({ closeOn: 'never' }).options)).toMatchObject({
        drained: false,
        drainReason: expect.stringMatching(/did not exit after SIGKILL/),
      });
      expect(
        await runThroughHeavySlot('x', ['y'], fake({ closeOn: 'SIGTERM', holdersThrow: true }).options)
      ).toMatchObject({
        drained: false,
        drainReason: expect.stringMatching(/unreadable/),
      });
      expect(
        await runThroughHeavySlot('x', ['y'], fake({ closeOn: 'SIGTERM', options: { platform: 'win32' } }).options)
      ).toMatchObject({ drained: false, drainReason: expect.stringMatching(/win32/) });
    });

    it('an abort goes through the same drain and reports cancelled', async () => {
      const f = fake({ closeOn: 'SIGTERM', options: { timeoutMs: 10_000 } });
      const controller = new AbortController();
      const pending = runThroughHeavySlot('x', ['y'], { ...f.options, signal: controller.signal });
      controller.abort();
      expect(await pending).toMatchObject({ cancelled: true, drained: true });
      expect(f.state.closed).toBe(true);
    });
  });

  describe('executePlan: deferred protection and quarantine', () => {
    const DEFERRED_TAIL =
      '[ph-heavy] nightly:A1: DEFERRED: the heavy slot could not be held (busy); nothing was started';

    it('a deferred wrapper (exit 75) is NOT-RUN debt, not success and not a failure of the command, and the night stops', async () => {
      let calls = 0;
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({
          runCommand: async () => {
            calls++;
            return { exitCode: DEFERRED_EXIT_CODE, tail: DEFERRED_TAIL };
          },
        })
      );
      expect(calls).toBe(1);
      expect(receipt.outcome).toBe('unavailable');
      expect(receipt.reason).toMatch(/protection unavailable/);
      expect(receipt.results.every((r) => r.status === 'NOT-RUN')).toBe(true);
      expect(receipt.failed).toBe(0);
      expect(receipt.debt.length).toBeGreaterThanOrEqual(receipt.results.length);
      // an unavailable night consumes nothing: the same target is planned again
      expect(planNight({ sha: SHA, now: NOW, receipts: [receipt] }).duplicate).toBeFalsy();
    });

    it('exit 75 from the command itself (no DEFERRED line) is an ordinary FAIL', async () => {
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({ runCommand: async () => ({ exitCode: DEFERRED_EXIT_CODE, tail: 'vitest exploded' }) })
      );
      expect(receipt.results[0].status).toBe('FAIL');
      expect(receipt.outcome).toBe('complete');
    });

    it('the exit code and the message the runner keys on are the ones scripts/ph-heavy.mjs really uses', async () => {
      const source = await readFile(path.join(import.meta.dirname, '..', 'ph-heavy.mjs'), 'utf8');
      expect(source).toContain(`DEFERRED_EXIT_CODE = ${DEFERRED_EXIT_CODE}`);
      expect(source).toContain("': DEFERRED: '");
    });

    for (const [name, outcome] of [
      ['reports drained: false', { drained: false, drainReason: 'process group(s) still alive: 777' }],
      ['says nothing about draining', {}],
    ]) {
      it(`a timed-out command that ${name} quarantines the night: no further heavy task, explicit debt, later runs refused`, async () => {
        let calls = 0;
        const plan = planNight({ sha: SHA, now: NOW });
        const receipt = await executePlan(
          plan,
          deps({
            runCommand: async () => {
              calls++;
              return { exitCode: null, timedOut: true, tail: 'slow', ...outcome };
            },
          })
        );
        expect(calls).toBe(1);
        expect(receipt.outcome).toBe('unavailable');
        expect(receipt.reason).toMatch(/quarantined/);
        expect(receipt.results[0]).toMatchObject({ status: 'TIMEOUT', drained: false });
        expect(receipt.results.slice(1).every((r) => r.status === 'NOT-RUN' && /drain unproven/.test(r.reason))).toBe(
          true
        );
        expect(receipt.debt.map((d) => d.id)).toEqual(plan.items.slice(1).map((i) => i.id));
        expect(JSON.parse(await readFile(path.join(root, QUARANTINE_FILE), 'utf8'))).toMatchObject({
          sha: SHA,
          item: plan.items[0].id,
        });

        // the next night, even on a new SHA, starts nothing until an operator removes the marker
        const next = await executePlan(
          planNight({ sha: SHA2, now: NOW }),
          deps({
            runCommand: async () => {
              calls++;
              return { exitCode: 0 };
            },
          })
        );
        expect(calls).toBe(1);
        expect(next).toMatchObject({ outcome: 'unavailable' });
        expect(next.reason).toMatch(/quarantined.*remove quarantine\.json/);
        await rm(path.join(root, QUARANTINE_FILE));
        expect((await executePlan(planNight({ sha: SHA2, now: NOW }), deps())).outcome).toBe('complete');
      });
    }

    it('a deferred wrapper with unproven drainage still quarantines the night', async () => {
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({
          runCommand: async () => ({
            exitCode: DEFERRED_EXIT_CODE,
            tail: DEFERRED_TAIL,
            drained: false,
            drainReason: 'unreadable holder',
          }),
        })
      );
      expect(receipt.outcome).toBe('unavailable');
      expect(receipt.reason).toMatch(/quarantined/);
      expect(JSON.parse(await readFile(path.join(root, QUARANTINE_FILE), 'utf8'))).toMatchObject({
        reason: 'unreadable holder',
      });
    });

    it('never records PASS for an unproven drain even when the command exits zero', async () => {
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({ runCommand: async () => ({ exitCode: 0, drained: false, drainReason: 'unreadable holder' }) })
      );
      expect(receipt.outcome).toBe('unavailable');
      expect(receipt.results[0]).toMatchObject({ status: 'FAIL', drained: false });
    });

    it('an abnormal wrapper exit with unproven drainage quarantines the night', async () => {
      let calls = 0;
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({
          runCommand: async () => {
            calls++;
            return { exitCode: 1, drained: false, drainReason: 'unreadable holder' };
          },
        })
      );
      expect(calls).toBe(1);
      expect(receipt.outcome).toBe('unavailable');
      expect(receipt.results[0]).toMatchObject({ status: 'FAIL', drained: false, drainReason: 'unreadable holder' });
      expect(JSON.parse(await readFile(path.join(root, QUARANTINE_FILE), 'utf8'))).toMatchObject({
        reason: 'unreadable holder',
      });
    });

    it('a timeout whose drain IS proven is an ordinary TIMEOUT: the rest of the night still runs and nothing is quarantined', async () => {
      let calls = 0;
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({
          runCommand: async () => {
            calls++;
            return calls === 1 ? { exitCode: null, timedOut: true, drained: true, tail: 'slow' } : { exitCode: 0 };
          },
        })
      );
      expect(receipt.outcome).toBe('complete');
      expect(receipt.results.map((r) => r.status)).toEqual(['TIMEOUT', 'PASS', 'PASS']);
      expect(await readdir(root)).not.toContain(QUARANTINE_FILE);
    });

    it('a marker that cannot be read or understood refuses the night instead of being treated as absent', async () => {
      const fsp = await import('node:fs/promises');
      const marker = path.join(root, QUARANTINE_FILE);
      // unreadable for a reason other than "missing": the marker path is a directory
      await fsp.mkdir(marker);
      for (const content of [null, 'null', 'false', '0', '[]', '"x"', '{not json', '']) {
        if (content !== null) {
          await fsp.rm(marker, { recursive: true, force: true });
          await fsp.writeFile(marker, content);
        }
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
        expect(ran, String(content)).toBe(0);
        expect(receipt.outcome, String(content)).toBe('unavailable');
        expect(receipt.reason, String(content)).toMatch(/quarantined/);
      }
    });

    it('a quarantine written by another run after this one looked, and before it took the lock, still stops it', async () => {
      let ran = 0;
      const receipt = await executePlan(
        planNight({ sha: SHA, now: NOW }),
        deps({
          // the seam sits between the first look at the marker and taking the lock: the other run's whole life fits there
          afterQuarantineCheck: async () =>
            writeFileLater(path.join(root, QUARANTINE_FILE), '{"reason":"written meanwhile"}'),
          runCommand: async () => {
            ran++;
            return { exitCode: 0 };
          },
        })
      );
      expect(ran).toBe(0);
      expect(receipt).toMatchObject({ outcome: 'unavailable' });
      expect(receipt.reason).toMatch(/quarantined: written meanwhile/);
      expect(await readdir(root)).not.toContain('run.lock'); // and it let go of the lock
    });

    it('the status command says when the night is quarantined', async () => {
      const sink = { out: [], err: [], log: (m) => sink.out.push(m), error: (m) => sink.err.push(m) };
      await main(['status', '--sha', SHA, '--receipts', root], sink, { cwd: root });
      expect(JSON.parse(sink.out.at(-1)).quarantined).toBe(false);
      await writeFileLater(path.join(root, QUARANTINE_FILE), '{}');
      await main(['status', '--sha', SHA, '--receipts', root], sink, { cwd: root });
      expect(JSON.parse(sink.out.at(-1)).quarantined).toBe(true);
    });
  });
});

describe('PEWORK-288 independent review', () => {
  const receiptOf = (over = {}) => ({
    schema: RECEIPT_SCHEMA,
    sha: SHA,
    night: '2026-12-10',
    itemKey: 'x',
    targetKey: 'A1,A2',
    theme: THEMES[0].id,
    outcome: 'complete',
    startedAt: '2026-12-10T01:00:00Z',
    results: [],
    debt: [],
    ...over,
  });
  const sink = () => {
    const out = [];
    const err = [];
    return { out, err, log: (m) => out.push(m), error: (m) => err.push(m) };
  };

  describe('the theme rotation and the duplicate rule', () => {
    it('a cancelled night does not consume the theme', () => {
      const cancelled = receiptOf({ theme: THEMES[0].id, outcome: 'cancelled' });
      expect(planNight({ sha: SHA2, now: NOW, receipts: [cancelled] }).theme).toBe(THEMES[0].id);
      // control: the same receipt, completed, does move the rotation on
      expect(planNight({ sha: SHA2, now: NOW, receipts: [{ ...cancelled, outcome: 'complete' }] }).theme).toBe(
        THEMES[1].id
      );
    });

    it('neither a cancelled nor an unavailable night makes its target a duplicate', () => {
      const target = planNight({ sha: SHA, now: NOW });
      const earlier = (outcome) => receiptOf({ night: target.night, targetKey: target.targetKey, outcome });
      expect(planNight({ sha: SHA, now: NOW, receipts: [earlier('complete')] }).duplicate).toBe(true); // control
      for (const outcome of ['cancelled', 'unavailable']) {
        expect(planNight({ sha: SHA, now: NOW, receipts: [earlier(outcome)] }).duplicate, outcome).toBe(false);
      }
    });

    it('rotates from the NEWEST receipt, whatever order the receipts were read in', () => {
      // main() reads the receipts one SHA directory after another, so the list is not in time order.
      const older = receiptOf({ theme: THEMES[0].id, startedAt: '2026-12-10T01:00:00Z' });
      const newest = receiptOf({ theme: THEMES[2].id, startedAt: '2026-12-12T01:00:00Z' });
      const middle = receiptOf({ theme: THEMES[1].id, startedAt: '2026-12-11T01:00:00Z' });
      for (const receipts of [
        [newest, older, middle],
        [older, middle, newest],
        [middle, newest, older],
      ]) {
        expect(planNight({ sha: SHA2, now: NOW, receipts }).theme).toBe(THEMES[3].id);
      }
    });

    it('a night that left its theme as debt does not consume it: the theme is retried until it runs', async () => {
      const crowded = { budgetMinutes: 8, findings: [finding('F-a', 'P0', { estimateMinutes: 20 })] };
      const night = (n) => new Date(`2026-12-${String(10 + n).padStart(2, '0')}T01:30:00Z`);
      const run = async (n, extra) => {
        const receipts = await readReceipts(path.join(root, SHA));
        const plan = planNight({ sha: SHA, now: night(n), receipts, ...extra });
        await executePlan(plan, deps({ now: () => night(n) }));
        return plan;
      };
      // Three nights in which a P0 finding crowds the theme out of the 8-minute budget.
      for (const n of [0, 1, 2]) {
        const plan = await run(n, crowded);
        expect(plan.theme, `night ${n}`).toBe(THEMES[0].id);
        expect(plan.items.map((i) => i.id)).toEqual(['A1', 'A2']);
        expect(plan.debt.map((d) => d.id)).toContain(THEMES[0].id);
      }
      // A night with room runs it; only then does the rotation move on.
      const roomy = await run(3, {});
      expect(roomy.theme).toBe(THEMES[0].id);
      expect(roomy.items.map((i) => i.id)).toContain(THEMES[0].id);
      expect((await run(4, {})).theme).toBe(THEMES[1].id);
    });

    it('rejects a budget above 240 minutes and one that is not a whole number', () => {
      for (const budgetMinutes of [241, 1000, 60.5, Number.NaN, Number.POSITIVE_INFINITY, -1, '60']) {
        expect(() => planNight({ sha: SHA, now: NOW, budgetMinutes }), String(budgetMinutes)).toThrow(TypeError);
      }
      expect(planNight({ sha: SHA, now: NOW, budgetMinutes: 240 }).budgetMinutes).toBe(240);
      expect(planNight({ sha: SHA, now: NOW, budgetMinutes: 6 }).items.map((i) => i.id)).toEqual(['A1', 'A2']);
    });
  });

  describe('the lock takeover rule is "older than the cap AND the process is gone"', () => {
    it('a holder whose process is gone is still held while its lock is younger than the cap', async () => {
      let t = 1_000;
      const first = await acquireRunLock(root, { now: () => t, isAlive: () => false });
      expect(first.ok).toBe(true);
      t += 60_000;
      const second = await acquireRunLock(root, { now: () => t, isAlive: () => false });
      expect(second.ok).toBe(false);
      expect(second.holder).toMatchObject({ pid: process.pid, at: 1_000 });
      await first.release();
    });

    it('the cap is inclusive: one millisecond short is held, exactly the cap may be taken over', async () => {
      const cap = 60_000;
      let t = 1_000;
      const first = await acquireRunLock(root, { now: () => t, maxAgeMs: cap, isAlive: () => false });
      t = 1_000 + cap - 1;
      expect((await acquireRunLock(root, { now: () => t, maxAgeMs: cap, isAlive: () => false })).ok).toBe(false);
      t = 1_000 + cap;
      const taken = await acquireRunLock(root, { now: () => t, maxAgeMs: cap, isAlive: () => false });
      expect(taken.ok).toBe(true);
      await first.release();
      await taken.release();
    });
  });

  describe('a night the run lock refuses', () => {
    it('keeps every planned item in the receipt as NOT-RUN debt, never as an empty night', async () => {
      const held = await acquireRunLock(root);
      expect(held.ok).toBe(true);
      const plan = planNight({ sha: SHA, now: NOW, findings: [finding('F-a')] });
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
      expect(receipt).toMatchObject({ outcome: 'unavailable', reason: 'another nightly run holds the lock' });
      const ids = plan.items.map((i) => i.id);
      expect(ids).toEqual(['A1', 'A2', 'F-a', THEMES[0].id]);
      expect(receipt.results.map((r) => [r.id, r.status])).toEqual(ids.map((id) => [id, 'NOT-RUN']));
      expect(receipt.debt.map((d) => d.id)).toEqual(ids);
      const [written] = await readReceipts(path.join(root, SHA));
      expect(written.debt.map((d) => d.id)).toEqual(ids);
      // and the target is not consumed by it
      expect(planNight({ sha: SHA, now: NOW, receipts: [written], findings: [finding('F-a')] }).duplicate).toBe(false);
      await held.release();
    });
  });

  describe('a --findings file that cannot be used is a bad argument (exit 2), not a failed night', () => {
    const write = async (name, text) => (await import('node:fs/promises')).writeFile(path.join(root, name), text);

    it.each([
      ['a missing file', undefined, /cannot read --findings/],
      ['malformed JSON', '{not json', /cannot read --findings/],
      ['a JSON object instead of a list', '{"id":"F-a"}', /must be a JSON array/],
      ['JSON null', 'null', /must be a JSON array/],
    ])('%s, for plan, run and status', async (_name, text, message) => {
      if (text !== undefined) await write('findings.json', text);
      for (const command of [['plan'], ['status'], ['run', '--manual']]) {
        const io = sink();
        let ran = 0;
        const code = await main(
          [...command, '--sha', SHA, '--receipts', path.join(root, 'receipts'), '--findings', 'findings.json'],
          io,
          {
            cwd: root,
            checkPinned: () => ({ ok: true }),
            runCommand: async () => {
              ran++;
              return { exitCode: 0 };
            },
          }
        );
        expect(code, command.join(' ')).toBe(2);
        expect(ran).toBe(0);
        expect(io.err.join('\n'), command.join(' ')).toMatch(message);
        expect(io.out).toEqual([]);
      }
      expect((await readdir(root)).filter((n) => n === 'receipts')).toEqual([]); // nothing was written
    });

    it('control: a findings file that is a list is read', async () => {
      await write('findings.json', JSON.stringify([finding('F-a')]));
      const io = sink();
      const code = await main(['plan', '--sha', SHA, '--receipts', root, '--findings', 'findings.json'], io, {
        cwd: root,
      });
      expect(code).toBe(0);
      expect(JSON.parse(io.out.at(-1)).items.map((i) => i.id)).toContain('F-a');
    });
  });
});
