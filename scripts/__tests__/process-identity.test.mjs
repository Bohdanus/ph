import { spawnSync } from 'node:child_process';

import { describe, expect, it, vi } from 'vitest';

import {
  pidExists,
  processRuntimeScopeToken,
  processStartToken,
  recordedProcessIsAlive,
} from '../lib/process-identity.mjs';

// PEWORK-358. A protected Windows run once reported `current token null` for the real lookup after 15,469 ms; null is
// what the lookup returns for a timeout, a missing executable, a spawn error, a nonzero exit and unreadable output alike,
// so the failure could not be told apart. The wrapper below watches the REAL runner the lookup is given and, only when
// the token is missing, names the reason. It changes nothing about the lookup or the assertion, retries nothing, and
// reports a category, a status, a signal name, an error code and the SHAPE of the output: never the command, stderr,
// paths, environment or any raw output text.
const WINDOWS_FILE_TIME = /^\d{1,20}$/;
const DARWIN_LSTART = /^[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
const ERROR_CODE = /^E[A-Z0-9_]{1,24}$/;
const SIGNAL_NAME = /^SIG[A-Z0-9]{1,12}$/;
const MAX_REPORTED_MS = 120_000;
const MAX_REPORT_LENGTH = 300;

/** The runner `processStartToken` gets, recording each call's raw outcome in memory (never printed as it is). */
function observingRunner(run, now = () => performance.now()) {
  const calls = [];
  const wrapped = (...args) => {
    const started = now();
    try {
      const result = run(...args);
      calls.push({ elapsedMs: now() - started, result });
      return result;
    } catch (error) {
      calls.push({ elapsedMs: now() - started, thrown: error });
      throw error;
    }
  };
  return { run: wrapped, calls };
}

const normalizedCode = (error) => (typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : null);
const lengthOf = (text) => (text.length > 999 ? '>999' : String(text.length));

/** What went wrong in ONE runner call, or null when it produced a valid answer. Unrecognised shapes stay `unknown`. */
function classifyCall(call, platform) {
  const elapsed = Math.min(MAX_REPORTED_MS, Math.max(0, Math.round(Number(call.elapsedMs) || 0)));
  const at = `after ${elapsed} ms`;
  if ('thrown' in call) return `runner-threw (error code ${normalizedCode(call.thrown) ?? 'none'}) ${at}`;
  const { result } = call;
  if (result === null || typeof result !== 'object') return `unknown (no result object) ${at}`;
  if (result.error !== undefined && result.error !== null) {
    const code = normalizedCode(result.error);
    if (code === 'ETIMEDOUT')
      return `timeout (native, signal ${SIGNAL_NAME.test(result.signal) ? result.signal : 'none'}) ${at}`;
    if (code === 'ENOENT') return `executable-missing ${at}`;
    return code === null ? `unknown (error without a recognised code) ${at}` : `spawn-error (error code ${code}) ${at}`;
  }
  if (typeof result.status === 'number') {
    if (result.status !== 0) return `nonzero-exit (status ${Math.trunc(result.status)}) ${at}`;
    const output = String(result.stdout ?? '').trim();
    const valid = platform === 'darwin' ? DARWIN_LSTART.test(output) : WINDOWS_FILE_TIME.test(output);
    if (valid) return null;
    const shape = output === '' ? 'empty' : /^\d+$/.test(output) ? 'digits-only but too long' : 'not a number';
    return `malformed-output (exit 0, output ${shape}, ${lengthOf(output)} characters) ${at}`;
  }
  if (result.status === null && SIGNAL_NAME.test(result.signal)) return `killed-by-signal (${result.signal}) ${at}`;
  return `unknown (no exit status) ${at}`;
}

/** The sentence for a failed lookup: one line, bounded, free of anything the runner printed. */
function describeMissingToken(calls, platform) {
  const reasons = calls.map((call) => classifyCall(call, platform)).filter((reason) => reason !== null);
  const why =
    calls.length === 0
      ? 'the runner was never called (not a spawned lookup on this platform)'
      : reasons.length === 0
        ? 'the runner answered validly but no token resulted'
        : reasons.join('; ');
  return `process start token is missing on ${platform}: ${why}`.slice(0, MAX_REPORT_LENGTH);
}

/** The lookup with its diagnosis: `message` is undefined when a token was found, so a passing lookup says nothing. */
function lookUpWithDiagnosis(pid, options = {}) {
  const { platform = process.platform } = options;
  const observed = observingRunner(options.run ?? spawnSync, options.now);
  const token = processStartToken(pid, { ...options, platform, run: observed.run });
  return { token, message: typeof token === 'string' ? undefined : describeMissingToken(observed.calls, platform) };
}

/** The one assertion about a found token: the smoke test and the fixtures below make exactly this one. */
const expectTokenFound = ({ token, message }) => expect(token, message).toEqual(expect.any(String));

describe('processStartToken', () => {
  it('can identify the current process on a supported runtime', () => {
    expectTokenFound(lookUpWithDiagnosis(process.pid));
  });

  it('uses the Linux boot ID and parses starttime after a command name containing parentheses', () => {
    const pid = 123;
    const fields = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 1)), '8675309'];
    const readlink = (path) => {
      if (path === '/proc/self') return String(pid);
      if (path === '/proc/self/ns/pid') return 'pid:[4026531836]';
      if (path === '/proc/self/ns/time') return 'time:[4026531837]';
      throw new Error(`unexpected path: ${path}`);
    };
    const readFile = vi.fn((path) => {
      if (path === '/proc/self/status') return `Name:\ttest\nNStgid:\t${pid}\n`;
      if (path === '/proc/sys/kernel/random/boot_id') return 'boot-uuid\n';
      if (path === `/proc/${pid}/stat`) return `${pid} (odd ) command) ${fields.join(' ')}\n`;
      throw new Error('unexpected path');
    });

    expect(processStartToken(pid, { platform: 'linux', readFile, readlink, currentPid: pid })).toBe(
      'linux:pid:[4026531836]:time:[4026531837]:boot-uuid:8675309'
    );
    expect(readFile).toHaveBeenCalledTimes(3);
  });

  it('returns no Linux token when the process entry is unreadable or malformed', () => {
    const readlink = (path) => {
      if (path === '/proc/self') return '123';
      if (path === '/proc/self/ns/pid') return 'pid:[4026531836]';
      if (path === '/proc/self/ns/time') return 'time:[4026531837]';
      throw new Error(`unexpected path: ${path}`);
    };
    expect(
      processStartToken(123, {
        platform: 'linux',
        readFile: () => {
          throw new Error('denied');
        },
        readlink,
      })
    ).toBeNull();
    expect(
      processStartToken(123, {
        platform: 'linux',
        readFile: (path) => (path === '/proc/self/status' ? 'Name:\ttest\nNStgid:\t123\n' : '123 (name) S 1 2'),
        readlink,
      })
    ).toBeNull();
    expect(
      processStartToken(123, {
        platform: 'linux',
        readFile: (path) => {
          if (path === '/proc/self/status') return 'Name:\ttest\nNStgid:\t123\n';
          return path.includes('boot_id') ? 'boot-uuid' : '124 (name) S';
        },
        readlink,
      })
    ).toBeNull();
  });

  it('rejects Linux procfs when its self PID is outside the caller PID view', () => {
    const readFile = vi.fn();
    expect(
      processStartToken(123, {
        platform: 'linux',
        currentPid: 123,
        readlink: (path) => (path === '/proc/self' ? '456' : 'pid:[4026531836]'),
        readFile,
      })
    ).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('identifies the caller PID and time namespaces without treating another namespace as this one', () => {
    const readlink = (path) => {
      if (path === '/proc/self') return '/proc/123';
      if (path === '/proc/self/ns/pid') return 'pid:[4026531836]';
      if (path === '/proc/self/ns/time') return 'time:[4026531837]';
      throw new Error(`unexpected path: ${path}`);
    };
    const readFile = () => 'Name:\ttest\nNStgid:\t123\n';
    expect(processRuntimeScopeToken({ platform: 'linux', readFile, readlink, currentPid: 123 })).toBe(
      'linux:pid:[4026531836]:time:[4026531837]'
    );
    expect(processRuntimeScopeToken({ platform: 'linux', readFile, readlink, currentPid: 124 })).toBeNull();
    expect(processRuntimeScopeToken({ platform: 'win32', readFile, readlink, currentPid: 123 })).toBeNull();
  });

  it('rejects a numerically coincident PID from a procfs mount in an ancestor PID namespace', () => {
    const readlink = (path) => {
      if (path === '/proc/self') return '123';
      if (path === '/proc/self/ns/pid') return 'pid:[4026531836]';
      if (path === '/proc/self/ns/time') return 'time:[4026531837]';
      throw new Error(`unexpected path: ${path}`);
    };
    const readFile = () => 'Name:\ttest\nNStgid:\t123 123\n';
    expect(processRuntimeScopeToken({ platform: 'linux', readFile, readlink, currentPid: 123 })).toBeNull();
  });

  it('rejects Linux process identity when time namespace identity is unavailable', () => {
    const readlink = (path) => {
      if (path === '/proc/self') return '123';
      if (path === '/proc/self/ns/pid') return 'pid:[4026531836]';
      throw new Error(`unexpected path: ${path}`);
    };
    const readFile = () => 'Name:\ttest\nNStgid:\t123\n';
    expect(processRuntimeScopeToken({ platform: 'linux', readFile, readlink, currentPid: 123 })).toBeNull();
  });

  it('rejects Linux process identity when the procfs PID hierarchy is missing', () => {
    const readlink = (path) => {
      if (path === '/proc/self') return '123';
      if (path === '/proc/self/ns/pid') return 'pid:[4026531836]';
      if (path === '/proc/self/ns/time') return 'time:[4026531837]';
      throw new Error(`unexpected path: ${path}`);
    };
    const readFile = () => 'Name:\ttest\n';
    expect(processRuntimeScopeToken({ platform: 'linux', readFile, readlink, currentPid: 123 })).toBeNull();
  });

  it('pins Darwin lstart formatting to a stable locale and UTC and accepts a padded day', () => {
    const run = vi.fn(() => ({ status: 0, stdout: 'Sun Nov  2 02:31:35 2026\n' }));

    expect(processStartToken(456, { platform: 'darwin', run, env: { PATH: '/bin', TZ: 'Pacific/Honolulu' } })).toBe(
      'darwin:Sun Nov  2 02:31:35 2026'
    );
    expect(run).toHaveBeenCalledWith(
      'ps',
      ['-p', '456', '-o', 'lstart='],
      expect.objectContaining({ env: expect.objectContaining({ LC_ALL: 'C', TZ: 'UTC' }) })
    );
  });

  it('uses invariant UTC file time on Windows and fails closed when lookup fails', () => {
    const run = vi.fn(() => ({ status: 0, stdout: '134095123456789000\r\n' }));
    expect(processStartToken(789, { platform: 'win32', run })).toBe('win32:134095123456789000');
    const command = run.mock.calls[0][1].at(-1);
    expect(command).toContain('Get-Process -Id 789');
    expect(command).toContain('ToUniversalTime');
    expect(command).toContain('ToFileTimeUtc');
    expect(command).toContain('InvariantCulture');
    expect(run.mock.calls[0][2]).toEqual(expect.objectContaining({ timeout: 15_000, windowsHide: true }));
    expect(processStartToken(789, { platform: 'win32', run: () => ({ status: 1, stdout: '' }) })).toBeNull();
    const timedOut = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    expect(
      processStartToken(789, {
        platform: 'win32',
        run: () => ({ status: null, stdout: '', error: timedOut }),
      })
    ).toBeNull();
  });

  it('returns no token for unsupported platforms, invalid PIDs, and failed commands', () => {
    expect(processStartToken(0, { platform: 'linux', readFile: vi.fn() })).toBeNull();
    expect(processStartToken(123, { platform: 'freebsd' })).toBeNull();
    expect(
      processStartToken(123, {
        platform: 'darwin',
        run: () => {
          throw new Error('spawn failed');
        },
      })
    ).toBeNull();
    expect(
      processStartToken(123, { platform: 'darwin', run: () => ({ status: 0, stdout: 'not a timestamp' }) })
    ).toBeNull();
  });
});

describe('recordedProcessIsAlive', () => {
  it('proves a different process start token is not the recorded process', () => {
    expect(recordedProcessIsAlive(123, 'start-a', { exists: () => true, startToken: () => 'start-b' })).toBe(false);
    expect(recordedProcessIsAlive(123, 'start-a', { exists: () => true, startToken: () => 'start-a' })).toBe(true);
  });

  it('keeps legacy and unavailable identities fail-safe while preserving explicit absence', () => {
    const startToken = vi.fn(() => 'different-process');
    expect(recordedProcessIsAlive(123, null, { exists: () => true, startToken })).toBe(true);
    expect(startToken).not.toHaveBeenCalled();
    expect(recordedProcessIsAlive(123, 'recorded', { exists: () => true, startToken: () => null })).toBe(true);
    expect(recordedProcessIsAlive(123, 'recorded', { exists: () => null, startToken: () => 'different' })).toBeNull();
    expect(recordedProcessIsAlive(123, 'recorded', { exists: () => false })).toBe(false);
    expect(recordedProcessIsAlive(0, 'recorded', { exists: () => false })).toBeNull();
  });

  it('treats permission-limited PID existence as alive and missing PIDs as stopped', () => {
    const originalKill = process.kill;
    const kill = vi.spyOn(process, 'kill');
    try {
      kill.mockImplementation(() => {
        const error = new Error('permission denied');
        error.code = 'EPERM';
        throw error;
      });
      expect(pidExists(123)).toBe(true);
      kill.mockImplementation(() => {
        const error = new Error('no such process');
        error.code = 'ESRCH';
        throw error;
      });
      expect(pidExists(123)).toBe(false);
    } finally {
      kill.mockRestore();
      expect(process.kill).toBe(originalKill);
    }
  });
});

describe('the diagnosis of a missing process start token (PEWORK-358)', () => {
  const GOOD = '134095123456789000';
  const win = (run, extra = {}) => lookUpWithDiagnosis(789, { platform: 'win32', run, ...extra });
  const timedOut = () =>
    Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      syscall: 'spawnSync powershell.exe',
    });

  it('says nothing for a valid token, and the result is the token the lookup always gave', () => {
    const outcome = win(() => ({ status: 0, stdout: `${GOOD}\r\n` }));
    expect(outcome).toEqual({ token: `win32:${GOOD}`, message: undefined });
  });

  it('keeps the assertion failing for a missing token and tells a timeout from unreadable output', () => {
    const timeout = win(() => ({ status: null, signal: 'SIGTERM', stdout: '', error: timedOut() }));
    const malformed = win(() => ({ status: 0, stdout: 'Get-Process : Cannot find a process\r\n' }));
    for (const outcome of [timeout, malformed]) {
      expect(outcome.token).toBeNull();
      // the same assertion the smoke test makes, still failing, now saying why
      expect(() => expectTokenFound(outcome)).toThrow(/process start token is missing/);
    }
    expect(timeout.message).toContain('timeout (native, signal SIGTERM)');
    expect(malformed.message).toContain('malformed-output (exit 0, output not a number');
    expect(timeout.message).not.toContain('malformed-output');
    expect(malformed.message).not.toContain('timeout');
  });

  it.each([
    [
      'an executable that is missing',
      { status: null, stdout: '', error: Object.assign(new Error('x'), { code: 'ENOENT' }) },
      'executable-missing',
    ],
    [
      'a spawn error with its own code',
      { status: null, stdout: '', error: Object.assign(new Error('x'), { code: 'EACCES' }) },
      'spawn-error (error code EACCES)',
    ],
    ['a nonzero exit', { status: 1, stdout: '' }, 'nonzero-exit (status 1)'],
    ['a kill by signal', { status: null, signal: 'SIGKILL', stdout: '' }, 'killed-by-signal (SIGKILL)'],
    [
      'an empty answer after a clean exit',
      { status: 0, stdout: '  \r\n' },
      'malformed-output (exit 0, output empty, 0 characters)',
    ],
    [
      'digits that are too many for a file time',
      { status: 0, stdout: '1'.repeat(25) },
      'malformed-output (exit 0, output digits-only but too long, 25 characters)',
    ],
  ])('names %s', (_name, result, expected) => {
    const { token, message } = win(() => result);
    expect(token).toBeNull();
    // the reason leads the sentence, so a different category cannot hide behind a matching word further on
    expect(message).toContain(`process start token is missing on win32: ${expected}`);
  });

  it('names a runner that threw by its error code only', () => {
    const { token, message } = win(() => {
      throw Object.assign(new Error('boom in C:\\Users\\someone\\secret'), { code: 'EPERM' });
    });
    expect(token).toBeNull();
    expect(message).toContain('runner-threw (error code EPERM)');
    expect(message).not.toContain('someone');
  });

  it('leaves a shape it does not recognise as unknown, never as a guess', () => {
    for (const result of [
      undefined,
      null,
      'oops',
      {},
      { status: 'x', stdout: '' },
      { status: null, signal: 'wat', stdout: '' },
    ]) {
      const { token, message } = win(() => result);
      expect(token, String(result)).toBeNull();
      expect(message, String(result)).toContain('unknown');
      expect(message, String(result)).not.toMatch(/timeout|malformed|nonzero|executable|spawn-error|signal \(/);
    }
    // an error object without a usable code is unknown too, not a timeout and not a spawn error
    for (const error of [new Error('timed out'), { code: 'etimedout' }, { code: 7 }, { code: 'E'.padEnd(40, 'X') }]) {
      const { message } = win(() => ({ status: null, stdout: '', error }));
      expect(message, JSON.stringify(error)).toContain('unknown (error without a recognised code)');
    }
  });

  it('reports a runner that was never called, and a validly answered lookup that still gave no token, as such', () => {
    expect(lookUpWithDiagnosis(123, { platform: 'freebsd' }).message).toContain('the runner was never called');
    expect(lookUpWithDiagnosis(0, { platform: 'win32', run: () => ({ status: 0, stdout: GOOD }) }).message).toContain(
      'the runner was never called'
    );
  });

  it('puts nothing the runner printed, ran or was given into the message: no command, stderr, paths, environment or output text', () => {
    const SECRETS = [
      'TOP_SECRET_TOKEN',
      'C:\\Users\\bohdan',
      '/home/runner/work',
      'GITHUB_TOKEN',
      'Get-Process -Id 789',
    ];
    const noisy = {
      status: 3,
      signal: null,
      stdout: `${SECRETS.join(' ')}\n`,
      stderr: `${SECRETS.join(' ')}\n`,
      output: [null, SECRETS.join(' ')],
      pid: 4242,
    };
    const { message } = win(() => noisy, { env: { GITHUB_TOKEN: 'TOP_SECRET_TOKEN' } });
    for (const secret of SECRETS) expect(message).not.toContain(secret);
    expect(message).toContain('nonzero-exit (status 3)');
    const malformed = win(() => ({ status: 0, stdout: `${SECRETS.join(' ')}\n`.repeat(400) })).message;
    for (const secret of SECRETS) expect(malformed).not.toContain(secret);
    expect(malformed).toContain('>999 characters');
    expect(malformed.length).toBeLessThanOrEqual(300);
  });

  it('bounds the whole message however many lookups failed', () => {
    const calls = Array.from({ length: 40 }, () => ({ elapsedMs: 15_000, result: { status: 1, stdout: '' } }));
    const message = describeMissingToken(calls, 'win32');
    expect(message.length).toBeLessThanOrEqual(300);
    expect(message).toContain('nonzero-exit (status 1)');
  });

  it('reports the elapsed time rounded and bounded, from the clock it is given', () => {
    const times = [10, 15_479.4];
    const { message } = win(() => ({ status: null, stdout: '', error: timedOut() }), { now: () => times.shift() });
    expect(message).toContain('after 15469 ms');
    const huge = [0, 9e12];
    expect(win(() => ({ status: 1, stdout: '' }), { now: () => huge.shift() }).message).toContain('after 120000 ms');
    const backwards = [50, 40];
    expect(win(() => ({ status: 1, stdout: '' }), { now: () => backwards.shift() }).message).toContain('after 0 ms');
  });

  it('names a lookup whose runner answered validly yet gave no token, so a code defect is not blamed on the machine', () => {
    expect(describeMissingToken([{ elapsedMs: 1, result: { status: 0, stdout: GOOD } }], 'win32')).toContain(
      'the runner answered validly but no token resulted'
    );
  });

  it('lets an error from the runner through unchanged: the lookup, not the observer, decides what it means', () => {
    const boom = Object.assign(new Error('boom'), { code: 'EPERM' });
    const observed = observingRunner(() => {
      throw boom;
    });
    expect(() => observed.run('powershell.exe', [], {})).toThrow(boom);
    expect(observed.calls).toHaveLength(1);
  });

  it('observes the runner without changing what it returns or throws, and without a second call', () => {
    const run = vi.fn(() => ({ status: 0, stdout: GOOD }));
    expect(win(run).token).toBe(`win32:${GOOD}`);
    expect(run).toHaveBeenCalledTimes(1);
    const failing = vi.fn(() => ({ status: 1, stdout: '' }));
    win(failing);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('classifies a darwin lookup by its own output format', () => {
    const run = (stdout) => () => ({ status: 0, stdout });
    expect(lookUpWithDiagnosis(7, { platform: 'darwin', run: run('Mon Dec 14 12:00:00 2026\n') })).toEqual({
      token: 'darwin:Mon Dec 14 12:00:00 2026',
      message: undefined,
    });
    expect(lookUpWithDiagnosis(7, { platform: 'darwin', run: run(GOOD) }).message).toContain('malformed-output');
  });
});
