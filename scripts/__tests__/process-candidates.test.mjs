import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULTS,
  REASONS,
  classifyCandidate,
  cpuLoad,
  executableName,
  inspectProcesses,
  isKnownApplication,
  isNodeExecutable,
  launcherHint,
  parseDuration,
  parseLsofPidCwd,
  parsePsTable,
  readReceipts,
  redactCommand,
  revalidateCandidate,
} from '../lib/process-candidates.mjs';
import { formatInspection, parseArgs } from '../process-housekeeping.mjs';

// The one real-process test only runs `ps` once, but the suite spawns a process, so its budget is declared.
vi.setConfig({ testTimeout: 15_000 });

/** Facts for a process that is provably abandoned and owned; each test perturbs one. */
function proven(overrides = {}) {
  return {
    pid: 4242,
    ppid: 1,
    pgid: 4242,
    stat: 'R',
    isNode: true,
    knownApplication: false,
    cpu: { avg: 0.99, min: 0.97, intervals: [0.97, 1.01] },
    elapsedSec: 3 * 3600,
    startToken: 'darwin:Thu Dec 25 01:00:00 2026',
    cwd: '/repo/.kilo/worktrees/w1',
    cwdInRepository: true,
    receipt: { pid: 4242, startToken: 'darwin:Thu Dec 25 01:00:00 2026', ticket: 'PEWORK-1', attempt: 1 },
    parent: 'gone',
    liveDescendants: 0,
    command: 'node /repo/.kilo/worktrees/w1/node_modules/.bin/vitest run',
    ...overrides,
  };
}

describe('parseDuration', () => {
  it.each([
    ['00:30', 30],
    ['3:04', 184],
    ['1:02:03', 3723],
    ['2-01:00:00', 2 * 86400 + 3600],
    ['403:27.02', 403 * 60 + 27.02],
    ['0:22.79', 22.79],
  ])('reads %s', (text, seconds) => {
    expect(parseDuration(text)).toBeCloseTo(seconds, 5);
  });

  it.each(['', '12', 'abc', '1:2:3:4', '-1:00', null, undefined, 7])('refuses %j', (text) => {
    expect(parseDuration(text)).toBeNull();
  });
});

describe('parsePsTable', () => {
  it('reads rows and counts the ones it cannot read instead of guessing', () => {
    const text = [
      '    1     0     1 Ss   20-05:18:35 403:27.02 /sbin/launchd',
      '  146 92242 92242 S    03-14:03:49   0:22.79 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      'garbage line',
      '  200     1   200 Z       00:10     0:00.00 (defunct)',
      '  300     1   300 R       10:00 abc node broken',
      '',
    ].join('\n');
    const { rows, malformed } = parsePsTable(text);
    expect(malformed).toBe(2);
    expect(rows.map((r) => r.pid)).toEqual([1, 146, 200]);
    expect(rows[1]).toMatchObject({
      ppid: 92242,
      pgid: 92242,
      stat: 'S',
      command: expect.stringContaining('Google Chrome'),
    });
    expect(rows[0].elapsedSec).toBe(20 * 86400 + 5 * 3600 + 18 * 60 + 35);
  });

  it('refuses a non-string', () => {
    expect(parsePsTable(undefined)).toEqual({ rows: [], malformed: 0 });
  });

  it.skipIf(process.platform === 'win32')('reads this machine’s real ps output, including this very process', () => {
    const result = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,time=,command='], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const { rows, malformed } = parsePsTable(result.stdout);
    expect(malformed).toBeLessThan(rows.length / 20);
    const self = rows.find((r) => r.pid === process.pid);
    expect(self).toBeDefined();
    expect(isNodeExecutable(self.command)).toBe(true);
  });
});

describe('redactCommand', () => {
  it.each([
    ['node app.js --token=abc123', 'node app.js --token=[redacted]'],
    ['node app.js --api-key abc123 --x 1', 'node app.js --api-key [redacted] --x 1'],
    ['node x.js GITHUB_TOKEN=ghp_abc123', 'node x.js GITHUB_TOKEN=[redacted]'],
    ['node x.js --url https://user:pw@example.com/a', 'node x.js --url https://[redacted]@example.com/a'],
    ['curl -H Authorization: Bearer abcdef', 'curl -H Authorization: Bearer [redacted]'],
    ['node x.js --password hunter2', 'node x.js --password [redacted]'],
    [
      'node x.js SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.sig',
      'node x.js SUPABASE_SERVICE_ROLE_KEY=[redacted]',
    ],
    ['node x.js --key sk_live_abc123456789', 'node x.js --key [redacted]'],
    ['node x.js --token "abc def ghi"', 'node x.js --token [redacted]'],
    ['node x.js --url https://user:p@ss@host/path', 'node x.js --url https://[redacted]@host/path'],
    ['node x.js ghp_abcdefghij1234567890', 'node x.js [redacted]'],
    ['node x.js eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.abc', 'node x.js [redacted]'],
  ])('redacts %s', (input, expected) => {
    expect(redactCommand(input)).toBe(expected);
  });

  it('removes long opaque strings and caps the length', () => {
    expect(redactCommand(`node x.js ${'a'.repeat(50)}`)).toBe('node x.js [redacted]');
    expect(redactCommand(`node ${'/very/long/path'.repeat(40)}`, 60).length).toBeLessThanOrEqual(63);
  });

  it('keeps a long path and a long file name, which are not secrets', () => {
    const command = `node /Users/someone/.nvm/versions/node/v24.15.0/lib/node_modules/typescript/bin/${'x'.repeat(45)}.js -b`;
    expect(redactCommand(command, 400)).toBe(command);
  });

  it('leaves an ordinary test command alone', () => {
    const command = 'node /repo/.kilo/worktrees/w/node_modules/.bin/vitest run --reporter=json src/a.test.ts';
    expect(redactCommand(command)).toBe(command);
  });
});

describe('what a process is', () => {
  it('recognises Node by its executable only', () => {
    expect(isNodeExecutable('node /a/b.js')).toBe(true);
    expect(isNodeExecutable('/Users/x/.nvm/versions/node/v24/bin/node --max-old-space-size=4096 a.js')).toBe(true);
    expect(isNodeExecutable('node.exe a.js')).toBe(true);
    expect(isNodeExecutable('/usr/bin/python3 node.py')).toBe(false);
    expect(isNodeExecutable('nodemon a.js')).toBe(false);
    expect(executableName('')).toBe('');
  });

  it.each([
    [
      '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility',
      true,
    ],
    ['/Applications/Cursor.app/Contents/MacOS/Cursor', true],
    ['claude --resume', true],
    ['node /x/node_modules/.bin/vite', true],
    ['node /x/node_modules/vite/bin/vite.js --port 5173', true],
    ['node /x/node_modules/.bin/tsserver', true],
    ['node --max-old-space-size=4096 --trace-warnings /x/node_modules/.bin/vite', true],
    ['node /repo/node_modules/.bin/vitest run src/export/chromium-pdf.test.ts', false],
    ['/opt/google/chrome/chrome --type=renderer', true],
    ['node /x/node_modules/.bin/vite build', false],
    ['node /Users/x/.kilo/worktrees/w/node_modules/vite-node/dist/cli.mjs', false],
    ['node /Users/x/.codex/worktrees/c/ph/node_modules/.bin/vitest run', false],
    ['node scripts/mutate.mjs', false],
  ])('treats %s as application=%s', (command, expected) => {
    expect(isKnownApplication(command)).toBe(expected);
  });

  it('only hints at a launcher', () => {
    expect(launcherHint('node vitest run mutation')).toEqual(['vitest', 'mutat']);
    expect(launcherHint('node something.js')).toEqual([]);
  });
});

describe('cpuLoad', () => {
  it('measures consecutive intervals and reports the lowest', () => {
    expect(
      cpuLoad([
        { atMs: 0, cpuSec: 0 },
        { atMs: 5000, cpuSec: 5 },
        { atMs: 10000, cpuSec: 10 },
      ])
    ).toEqual({
      avg: 1,
      min: 1,
      intervals: [1, 1],
    });
    const burst = cpuLoad([
      { atMs: 0, cpuSec: 0 },
      { atMs: 5000, cpuSec: 5 },
      { atMs: 10000, cpuSec: 5 },
    ]);
    expect(burst.avg).toBe(0.5);
    expect(burst.min).toBe(0);
  });

  it.each([
    [[{ atMs: 0, cpuSec: 0 }]],
    [
      [
        { atMs: 0, cpuSec: 5 },
        { atMs: 5000, cpuSec: 1 },
      ],
    ],
    [
      [
        { atMs: 5000, cpuSec: 0 },
        { atMs: 5000, cpuSec: 1 },
      ],
    ],
    [
      [
        { atMs: 0, cpuSec: 0 },
        { atMs: 1000, cpuSec: Number.NaN },
      ],
    ],
    [null],
  ])('cannot measure %j', (samples) => {
    expect(cpuLoad(samples)).toBeNull();
  });
});

describe('classifyCandidate', () => {
  it('calls a process abandoned and owned only when every proof is present', () => {
    expect(classifyCandidate(proven())).toEqual({ verdict: 'abandoned-owned', reasons: [] });
  });

  it('ignores a zombie, which cannot consume CPU, whatever else is true', () => {
    expect(classifyCandidate(proven({ stat: 'Z+' }))).toEqual({ verdict: 'ignore', reasons: ['zombie'] });
  });

  it.each([
    [{ isNode: false }, 'ignore', ['not-node']],
    [{ knownApplication: true }, 'exclude', ['known-application']],
    [{ cpu: null }, 'preserve-report', ['cpu-unmeasured']],
    [{ cpu: { avg: Number.NaN, min: 1 } }, 'preserve-report', ['cpu-unmeasured']],
    [{ cpu: { avg: 0.3, min: 0.3 } }, 'ignore', ['cpu-below-threshold']],
    [{ cpu: { avg: 0.9, min: 0.1 } }, 'ignore', ['cpu-not-sustained']],
    [{ elapsedSec: 60 }, 'ignore', ['too-young']],
    [{ elapsedSec: null }, 'ignore', ['too-young']],
  ])('settles early on %j as %s', (overrides, verdict, reasons) => {
    expect(classifyCandidate(proven(overrides))).toEqual({ verdict, reasons });
  });

  it.each([
    [{ startToken: null }, ['identity-unavailable']],
    [{ startToken: '' }, ['identity-unavailable', 'receipt-identity-mismatch']],
    [{ cwd: null, cwdInRepository: null }, ['cwd-unknown']],
    [{ cwdInRepository: false }, ['cwd-outside-repository']],
    [{ cwdInRepository: null }, ['cwd-outside-repository']],
    [{ receipt: null }, ['ownership-unproven']],
    [{ receipt: { pid: 9, startToken: 'darwin:Thu Dec 25 01:00:00 2026' } }, ['receipt-identity-mismatch']],
    [{ receipt: { pid: 4242, startToken: 'darwin:another' } }, ['receipt-identity-mismatch']],
    [{ parent: 'alive' }, ['parent-alive']],
    [{ parent: 'unknown' }, ['parent-unknown']],
    [{ parent: undefined }, ['parent-unknown']],
    [{ liveDescendants: 2 }, ['live-descendants']],
    [{ liveDescendants: null }, ['descendants-unknown']],
  ])('preserves and reports on %j', (overrides, reasons) => {
    const result = classifyCandidate(proven(overrides));
    expect(result.verdict).toBe('preserve-report');
    expect(result.reasons).toEqual(expect.arrayContaining(reasons));
  });

  it('does not take parent pid 1, high CPU, age and the node name as proof without a receipt and a known directory', () => {
    const noReceipt = classifyCandidate(proven({ receipt: null, cwdInRepository: false }));
    expect(noReceipt.verdict).toBe('preserve-report');
    expect(noReceipt.reasons).toEqual(expect.arrayContaining(['ownership-unproven', 'cwd-outside-repository']));
  });

  it('does not decide on facts it was not given', () => {
    const { knownApplication, ...withoutApplication } = proven();
    expect(classifyCandidate(withoutApplication)).toEqual({
      verdict: 'preserve-report',
      reasons: ['application-unknown'],
    });
    const { stat, ...withoutState } = proven();
    expect(classifyCandidate(withoutState)).toEqual({ verdict: 'preserve-report', reasons: ['state-unknown'] });
    expect(classifyCandidate(proven({ stat: '' })).reasons).toEqual(['state-unknown']);
  });

  it('keeps every reason in the published list', () => {
    const every = classifyCandidate({ isNode: true, cpu: { avg: 1, min: 1 }, elapsedSec: 99_999 });
    for (const reason of every.reasons) expect(REASONS).toContain(reason);
    expect(every.verdict).toBe('preserve-report');
    expect(classifyCandidate(undefined).verdict).toBe('ignore');
  });

  it('honours the thresholds it is given', () => {
    const tight = classifyCandidate(proven({ cpu: { avg: 0.5, min: 0.5 } }), { minCpuFraction: 0.4 });
    expect(tight.verdict).toBe('abandoned-owned');
    expect(classifyCandidate(proven({ elapsedSec: 100 }), { minAgeSec: 50 }).verdict).toBe('abandoned-owned');
  });
});

describe('revalidateCandidate', () => {
  const recorded = proven();

  it('allows a one-pid manual step only when nothing has changed', () => {
    expect(revalidateCandidate(recorded, proven())).toEqual({ ok: true, reason: null });
  });

  it.each([
    [null, 'process-gone'],
    [{ ...proven(), pid: 4243 }, 'pid-differs'],
    [{ ...proven(), startToken: 'darwin:Thu Dec 25 02:00:00 2026' }, 'start-token-changed'],
    [{ ...proven(), command: 'node other.js' }, 'command-changed'],
    [{ ...proven(), ppid: 77 }, 'parentage-changed'],
    [{ ...proven(), pgid: 77 }, 'parentage-changed'],
  ])('refuses a recycled or changed process: %# (%s)', (fresh, reason) => {
    expect(revalidateCandidate(recorded, fresh).reason).toBe(reason);
  });

  it('refuses when the process now has a live descendant or stopped being busy', () => {
    expect(revalidateCandidate(recorded, proven({ liveDescendants: 1 }))).toEqual({
      ok: false,
      reason: 'no-longer-abandoned:live-descendants',
    });
    expect(revalidateCandidate(recorded, proven({ cpu: { avg: 0.05, min: 0 } })).ok).toBe(false);
  });

  it('refuses a recorded inspection that lacks what it compares', () => {
    for (const missing of ['command', 'ppid', 'pgid']) {
      const incomplete = { ...recorded };
      delete incomplete[missing];
      const fresh = { ...proven() };
      delete fresh[missing];
      expect(revalidateCandidate(incomplete, fresh).reason).toBe('incomplete-recorded-inspection');
    }
  });

  it('refuses without a recorded inspection or a recorded identity', () => {
    expect(revalidateCandidate(null, proven()).reason).toBe('no-recorded-inspection');
    expect(revalidateCandidate({ ...recorded, startToken: null }, proven()).reason).toBe('identity-unavailable');
  });
});

describe('collector', () => {
  const START = 'darwin:Thu Dec 25 01:00:00 2026';
  const line = (pid, ppid, stat, cpuSec, command, pgid = pid, etime = '03:00:00') =>
    `${pid} ${ppid} ${pgid} ${stat} ${etime} ${Math.floor(cpuSec / 60)}:${String(cpuSec % 60).padStart(2, '0')} ${command}`;
  const NODE = '/usr/local/bin/node /repo/.kilo/worktrees/w1/node_modules/.bin/vitest run';

  /** Three ps snapshots, 5 s apart, in which each process either burns a core or idles. */
  function machine(
    processes,
    {
      cwds = {},
      lsofFails = false,
      lsofKilled = false,
      tokens = {},
      psFails = false,
      worktrees = ['/repo', '/repo/.kilo/worktrees/w1'],
      tokenAfter = null,
    } = {}
  ) {
    let psCall = 0;
    const run = (file, args) => {
      if (file === 'ps') {
        if (psFails) return { status: 1, stdout: '' };
        const tick = psCall;
        psCall += 1;
        return {
          status: 0,
          stdout: processes
            .map((p) =>
              line(p.pid, p.ppid, p.stat ?? 'R', p.cpuAtStart + (p.busy ? tick * 5 : 0), p.command, p.pgid ?? p.pid)
            )
            .join('\n'),
        };
      }
      if (file === 'lsof') {
        if (lsofFails) return { status: 1, stdout: '', error: new Error('denied') };
        if (lsofKilled)
          return { status: null, signal: 'SIGTERM', stdout: 'p500\nfcwd\n'.concat('n/repo/.kilo/worktrees/w1\n') };
        const wanted = args.at(-1).split(',').map(Number);
        return {
          status: 0,
          stdout: wanted
            .filter((pid) => cwds[pid])
            .map((pid) => `p${pid}\nfcwd\nn${cwds[pid]}\n`)
            .join(''),
        };
      }
      if (file === 'git')
        return { status: 0, stdout: worktrees.map((w) => `worktree ${w}\nHEAD abc\nbranch refs/heads/b\n`).join('\n') };
      throw new Error(`unexpected ${file}`);
    };
    let clock = 0;
    const calls = {};
    return {
      run,
      sleep: async () => {},
      now: () => (clock += 5000),
      startToken: (pid) => {
        calls[pid] = (calls[pid] ?? 0) + 1;
        return tokenAfter && calls[pid] > 1 ? tokenAfter[pid] : (tokens[pid] ?? null);
      },
      platform: 'darwin',
    };
  }

  const base = { cpuAtStart: 100, busy: true, command: NODE };

  it('identifies an escaped, owned, abandoned child and leaves it unsignalled', async () => {
    const m = machine([{ ...base, pid: 500, ppid: 1 }], {
      cwds: { 500: '/repo/.kilo/worktrees/w1' },
      tokens: { 500: START },
    });
    const result = await inspectProcesses({
      ...m,
      receipts: [{ pid: 500, startToken: START, ticket: 'PEWORK-9', attempt: 2 }],
    });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      pid: 500,
      verdict: 'abandoned-owned',
      reasons: [],
      parent: 'gone',
      liveDescendants: 0,
      launcher: ['vitest'],
      receipt: { ticket: 'PEWORK-9' },
    });
    expect(result.candidates[0].cpu.avg).toBeCloseTo(1, 5);
  });

  it('reports the same process but cannot call it abandoned without a receipt', async () => {
    const m = machine([{ ...base, pid: 500, ppid: 1 }], {
      cwds: { 500: '/repo/.kilo/worktrees/w1' },
      tokens: { 500: START },
    });
    const [c] = (await inspectProcesses(m)).candidates;
    expect(c.verdict).toBe('preserve-report');
    expect(c.reasons).toEqual(['ownership-unproven']);
  });

  it('preserves a busy child whose parent is alive, an active worker', async () => {
    const m = machine(
      [
        { pid: 400, ppid: 1, command: '/usr/bin/python3 runner.py', cpuAtStart: 10, busy: false },
        { ...base, pid: 500, ppid: 400 },
      ],
      { cwds: { 500: '/repo/.kilo/worktrees/w1' }, tokens: { 500: START } }
    );
    const [c] = (await inspectProcesses({ ...m, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(c.verdict).toBe('preserve-report');
    expect(c.reasons).toEqual(['parent-alive']);
  });

  it('does not touch an unrelated same-name process in another directory', async () => {
    const m = machine([{ ...base, pid: 600, ppid: 1, command: 'node /Users/someone/other-project/server.js' }], {
      cwds: { 600: '/Users/someone/other-project' },
      tokens: { 600: START },
    });
    const [c] = (await inspectProcesses(m)).candidates;
    expect(c.verdict).toBe('preserve-report');
    expect(c.reasons).toEqual(expect.arrayContaining(['cwd-outside-repository', 'ownership-unproven']));
  });

  it('reports only, with every unknown named, when lsof and the start token are unavailable', async () => {
    const m = machine([{ ...base, pid: 500, ppid: 1 }], { lsofFails: true });
    const [c] = (await inspectProcesses(m)).candidates;
    expect(c.verdict).toBe('preserve-report');
    expect(c.reasons).toEqual(expect.arrayContaining(['cwd-unknown', 'identity-unavailable', 'ownership-unproven']));
    expect(c.cwd).toBeNull();
    expect(c.startToken).toBeNull();
  });

  it('counts only the checkouts git registers as part of the repository, wherever they live', async () => {
    const registered = machine([{ ...base, pid: 500, ppid: 1 }], {
      cwds: { 500: '/other/place/.kilo/worktrees/w9/src' },
      tokens: { 500: START },
      worktrees: ['/repo', '/other/place/.kilo/worktrees/w9'],
    });
    const [yes] = (await inspectProcesses({ ...registered, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(yes).toMatchObject({ verdict: 'abandoned-owned', cwdInRepository: true });

    const lookalike = machine([{ ...base, pid: 500, ppid: 1 }], {
      cwds: { 500: '/other/place/.kilo/worktrees/w9' },
      tokens: { 500: START },
    });
    const [no] = (await inspectProcesses({ ...lookalike, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(no.reasons).toEqual(['cwd-outside-repository']);
  });

  it('keeps POSIX path rules when the machine evaluating the collection is Windows', async () => {
    vi.resetModules();
    vi.doMock('node:path', async () => {
      const actual = await vi.importActual('node:path');
      const host = { ...actual.default, resolve: actual.win32.resolve, sep: actual.win32.sep };
      return { ...actual, default: host, resolve: host.resolve, sep: host.sep };
    });
    try {
      const onWindows = await import('../lib/process-candidates.mjs');
      const m = machine([{ ...base, pid: 500, ppid: 1 }], {
        cwds: { 500: '/repo/.kilo/worktrees/w1' },
        tokens: { 500: START },
      });
      const [c] = (await onWindows.inspectProcesses({ ...m, receipts: [{ pid: 500, startToken: START }] })).candidates;
      expect(c).toMatchObject({ cwdInRepository: true, verdict: 'abandoned-owned' });
    } finally {
      vi.doUnmock('node:path');
      vi.resetModules();
    }
  });

  it('does not confuse /repo with /repo2, and finds none when git cannot list worktrees', async () => {
    const sibling = machine([{ ...base, pid: 500, ppid: 1 }], { cwds: { 500: '/repo2/x' }, tokens: { 500: START } });
    expect((await inspectProcesses(sibling)).candidates[0].cwdInRepository).toBe(false);
    const none = machine([{ ...base, pid: 500, ppid: 1 }], {
      cwds: { 500: '/repo/x' },
      tokens: { 500: START },
      worktrees: [],
    });
    expect((await inspectProcesses(none)).candidates[0].cwdInRepository).toBe(false);
  });

  it('drops the identity when the pid changes between the two reads of its start token', async () => {
    const m = machine([{ ...base, pid: 500, ppid: 1 }], {
      cwds: { 500: '/repo/.kilo/worktrees/w1' },
      tokens: { 500: START },
      tokenAfter: { 500: 'darwin:Thu Dec 25 03:00:00 2026' },
    });
    const [c] = (await inspectProcesses({ ...m, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(c.startToken).toBeNull();
    expect(c.reasons).toEqual(expect.arrayContaining(['identity-unavailable']));
    expect(c.verdict).toBe('preserve-report');
  });

  it('counts a live member of the same process group even when it is not a descendant', async () => {
    const m = machine(
      [
        { ...base, pid: 500, ppid: 1 },
        { pid: 650, ppid: 1, pgid: 500, command: 'node reparented-server.js', cpuAtStart: 1, busy: false, stat: 'S' },
      ],
      { cwds: { 500: '/repo/.kilo/worktrees/w1' }, tokens: { 500: START } }
    );
    const [c] = (await inspectProcesses({ ...m, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(c.liveDescendants).toBe(1);
    expect(c.reasons).toEqual(['live-descendants']);
  });

  it('does not trust a working-directory listing that lsof was killed in the middle of', async () => {
    const m = machine([{ ...base, pid: 500, ppid: 1 }], { lsofKilled: true, tokens: { 500: START } });
    const [c] = (await inspectProcesses({ ...m, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(c.cwd).toBeNull();
    expect(c.reasons).toEqual(['cwd-unknown']);
  });

  it('counts a live descendant and refuses to call the parent abandoned', async () => {
    const m = machine(
      [
        { ...base, pid: 500, ppid: 1 },
        { pid: 501, ppid: 500, command: 'node child.js', cpuAtStart: 1, busy: false, stat: 'S' },
        { pid: 502, ppid: 500, command: 'node dead.js', cpuAtStart: 1, busy: false, stat: 'Z' },
      ],
      { cwds: { 500: '/repo/.kilo/worktrees/w1' }, tokens: { 500: START } }
    );
    const [c] = (await inspectProcesses({ ...m, receipts: [{ pid: 500, startToken: START }] })).candidates;
    expect(c.liveDescendants).toBe(1);
    expect(c.reasons).toEqual(['live-descendants']);
  });

  it('does not list a zombie, an idle process, a burst, or a non-Node process', async () => {
    const m = machine([
      { ...base, pid: 700, ppid: 1, stat: 'Z' },
      { ...base, pid: 701, ppid: 1, busy: false },
      { ...base, pid: 702, ppid: 1, command: '/usr/bin/python3 busy.py' },
    ]);
    expect((await inspectProcesses(m)).candidates).toEqual([]);
  });

  it('excludes a busy editor helper but still shows it, marked', async () => {
    const m = machine([
      { ...base, pid: 800, ppid: 1, command: '/Applications/Cursor.app/Contents/MacOS/Cursor Helper node' },
    ]);
    expect((await inspectProcesses(m)).candidates).toEqual([]);
    const helper = machine([
      { ...base, pid: 801, ppid: 1, command: 'node /Applications/Cursor.app/Contents/Resources/app/out/server.js' },
    ]);
    const [c] = (await inspectProcesses(helper)).candidates;
    expect(c).toMatchObject({ verdict: 'exclude', reasons: ['known-application'] });
  });

  it('lists at most maxCandidates, busiest first, and says it truncated', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ ...base, pid: 900 + i, ppid: 1 }));
    const result = await inspectProcesses({ ...machine(many), options: { maxCandidates: 2 } });
    expect(result.candidates).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it('inspects a single pid when asked', async () => {
    const m = machine([
      { ...base, pid: 500, ppid: 1 },
      { ...base, pid: 501, ppid: 1 },
    ]);
    const result = await inspectProcesses({ ...m, onlyPid: 501 });
    expect(result.candidates.map((c) => c.pid)).toEqual([501]);
  });

  it('says so, instead of guessing, when ps cannot be read', async () => {
    const result = await inspectProcesses(machine([], { psFails: true }));
    expect(result).toMatchObject({ supported: true, error: 'ps could not be read', candidates: [] });
    expect(formatInspection(result)).toMatch(/inspection failed/);
  });

  it('is diagnosis-only on native Windows', async () => {
    const result = await inspectProcesses({ platform: 'win32' });
    expect(result.supported).toBe(false);
    expect(result.candidates).toEqual([]);
    expect(formatInspection(result)).toMatch(/unsupported/);
  });

  it('spends exactly the configured number of samples, never sleeping before the first', async () => {
    const sleeps = [];
    const m = machine([]);
    const result = await inspectProcesses({
      ...m,
      sleep: async (ms) => sleeps.push(ms),
      options: { samples: 4, intervalMs: 7 },
    });
    expect(result.samples).toBe(4);
    expect(sleeps).toEqual([7, 7, 7]);
  });

  it('carries the defaults it documents', () => {
    expect(DEFAULTS).toMatchObject({ samples: 3, minAgeSec: 1800, maxCandidates: 20 });
  });
});

describe('inputs and output', () => {
  it('reads lsof output for specific pids', () => {
    const map = parseLsofPidCwd('p10\nfcwd\nn/a/b\nftxt\nn/bin/node\np11\nfcwd\nn/c\n');
    expect([...map]).toEqual([
      [10, '/a/b'],
      [11, '/c'],
    ]);
    expect(parseLsofPidCwd(undefined).size).toBe(0);
  });

  it('reads receipts, keeping only complete ones', () => {
    const read = () =>
      JSON.stringify({ receipts: [{ pid: 5, startToken: 't' }, { pid: 6 }, { startToken: 'x' }, null] });
    expect(readReceipts('x', read)).toEqual([{ pid: 5, startToken: 't' }]);
    expect(() => readReceipts('x', () => '{"a":1}')).toThrow(/array of receipts/);
  });

  it('parses and validates arguments', () => {
    expect(parseArgs(['--json', '--samples=4', '--interval-ms', '10', '--receipt', 'r.json'])).toMatchObject({
      json: true,
      samples: 4,
      intervalMs: 10,
      receipt: 'r.json',
    });
    expect(parseArgs(['--revalidate', 'c.json', '--pid', '321'])).toMatchObject({ revalidate: 'c.json', pid: 321 });
    expect(() => parseArgs(['--kill'])).toThrow(/unknown argument/);
    expect(() => parseArgs(['--revalidate', 'c.json'])).toThrow(/needs --pid/);
    expect(() => parseArgs(['--samples', '1'])).toThrow(/at least 2/);
    expect(() => parseArgs(['--pid', '1'])).toThrow(/at least 2/);
  });

  it('summarises processes that do not matter instead of listing them in full', () => {
    const text = formatInspection({
      supported: true,
      samples: 3,
      intervalMs: 5000,
      malformedRows: 0,
      truncated: false,
      candidates: [{ ...proven({ pid: 77 }), verdict: 'ignore', reasons: ['cpu-not-sustained'], launcher: [] }],
    });
    expect(text).toMatch(/not sustained or too young to matter: 77/);
    expect(text).not.toMatch(/- pid 77/);
  });

  it('prints what a person needs and states that nothing was signalled', () => {
    const text = formatInspection({
      supported: true,
      samples: 3,
      intervalMs: 5000,
      malformedRows: 0,
      truncated: false,
      candidates: [{ ...proven(), verdict: 'abandoned-owned', reasons: [], launcher: ['vitest'] }],
    });
    expect(text).toMatch(/pid 4242 abandoned-owned/);
    expect(text).toMatch(/--revalidate/);
    expect(text).toMatch(/Nothing was signalled/);
  });
});
