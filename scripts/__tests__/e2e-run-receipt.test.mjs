import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run as runUnderTest } from '../e2e-run.mjs';

// PEWORK-1827. The run record must name the output directory Playwright was actually given, and must be closed even
// when the runner rejects. The runner, the lock and the port are injected: nothing here starts a browser or a queue.
const REPO_ROOT = path.join(import.meta.dirname, '..', '..');

let recordDir;
let recordPath;

beforeEach(() => {
  recordDir = mkdtempSync(path.join(tmpdir(), 'e2e-run-receipt-'));
  recordPath = path.join(recordDir, 'e2e-last-run.json');
});

afterEach(() => rmSync(recordDir, { recursive: true, force: true }));

const readRecord = () => JSON.parse(readFileSync(recordPath, 'utf8'));

function fakeLock({ release = async () => true } = {}) {
  const listeners = [];
  return {
    status: 'locked',
    protected: true,
    forClass: () => ({ status: 'locked' }),
    onLost: (listener) => listeners.push(listener),
    lose: (reason) => listeners.forEach((listener) => listener(reason)),
    release,
  };
}

/** `run()` with an injected runner; returns the argv that runner received. */
async function start(argv, { runner = async () => 0, ...options } = {}) {
  const seen = { args: null, started: null };
  const code = await runUnderTest(argv, {
    env: {},
    log: () => {},
    lock: fakeLock(),
    reservePort: async () => ({ port: 5999, attempt: 1 }),
    runRecordPath: recordPath,
    runPlaywright: async (args) => {
      seen.args = args;
      seen.started = readRecord();
      return runner();
    },
    ...options,
  });
  return { ...seen, code };
}

/** The `--output` value Playwright would read: options stop at `--`. */
function givenOutput(args) {
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  const index = options.findIndex((arg) => arg === '--output' || arg.startsWith('--output='));
  if (index === -1) return null;
  return options[index] === '--output' ? options[index + 1] : options[index].slice('--output='.length);
}

describe('e2e-run receipt: output destination (PEWORK-1827)', () => {
  it('records the default directory it passes to the runner', async () => {
    const { args, started } = await start(['e2e/a.spec.ts']);

    expect(givenOutput(args)).toMatch(/test-results[\\/]runs[\\/]/);
    expect(started.outputDir).toBe(givenOutput(args));
    expect(readRecord().outputDir).toBe(givenOutput(args));
  });

  it.each([
    ['two tokens, relative', ['--output', 'test-results/mine'], 'test-results/mine'],
    ['one token, relative', ['--output=test-results/mine'], 'test-results/mine'],
    ['two tokens, absolute', ['--output', path.resolve('/abs/out')], path.resolve('/abs/out')],
  ])('records an explicit --output given as %s', async (_label, argv, value) => {
    const { args, started } = await start(argv);

    expect(args).toEqual(['test', ...argv]);
    expect(started.outputDir).toBe(path.resolve(REPO_ROOT, value));
    expect(readRecord().outputDir).toBe(path.resolve(REPO_ROOT, value));
    expect(readRecord()).not.toHaveProperty('outputDirUnknown');
  });

  it('resolves a relative --output against the directory the runner is started in', async () => {
    await start(['--output', 'mine'], { cwd: recordDir });

    expect(readRecord().outputDir).toBe(path.resolve(recordDir, 'mine'));
  });

  it.each([
    ['a filter after the separator', ['e2e/a.spec.ts', '--', 'b.spec.ts']],
    ['an --output after the separator, which is only a filter', ['--', '--output', 'elsewhere']],
  ])('places the default before `--` with %s', async (_label, argv) => {
    const { args } = await start(argv);

    expect(args.slice(args.indexOf('--'))).toEqual(argv.slice(argv.indexOf('--')));
    expect(givenOutput(args)).toMatch(/test-results[\\/]runs[\\/]/);
    expect(readRecord().outputDir).toBe(givenOutput(args));
  });

  it.each([
    ['a missing value', ['--output']],
    ['an empty value', ['--output=']],
    ['a flag as the value', ['--output', '--retries=1']],
    ['a repeated flag', ['--output=a', '--output', 'b']],
    ['a value cut off by the separator', ['--output', '--', 'a.spec.ts']],
  ])('records an unknown destination for %s, and leaves argv alone', async (_label, argv) => {
    const { args } = await start(argv);

    expect(args).toEqual(['test', ...argv]);
    expect(readRecord().outputDir).toBeNull();
    expect(readRecord().outputDirUnknown).toEqual(expect.any(String));
  });

  it('records no default directory in CI, but does record an explicit one', async () => {
    const plain = await start([], { env: { CI: '1' } });
    expect(plain.args).toEqual(['test']);
    expect(readRecord().outputDir).toBeNull();

    await start(['--output', 'mine'], { env: { CI: '1' } });
    expect(readRecord().outputDir).toBe(path.resolve(REPO_ROOT, 'mine'));
  });
});

describe('e2e-run receipt: terminal record (PEWORK-1827)', () => {
  const rejectWith = (error) => async () => {
    throw error;
  };

  it('closes the record with a bounded diagnostic when the runner rejects, and still rejects', async () => {
    const error = new Error(`spawn failed ${'x'.repeat(5000)}`);

    await expect(start([], { runner: rejectWith(error) })).rejects.toBe(error);

    const record = readRecord();
    expect(record.finishedAt).toBeTruthy();
    expect(record.exitCode).toBeNull();
    expect(record.error).toMatch(/^spawn failed x/);
    expect(record.error.length).toBeLessThanOrEqual(500);
  });

  it('closes the record when the rejection is not an Error', async () => {
    await expect(start([], { runner: rejectWith('plain reason') })).rejects.toBe('plain reason');

    expect(readRecord()).toMatchObject({ exitCode: null, error: 'plain reason' });
    expect(readRecord().finishedAt).toBeTruthy();
  });

  it('keeps the lost lock in the record of a runner that then rejects', async () => {
    const lock = fakeLock();
    const runner = async () => {
      lock.lose('keeper died');
      throw new Error('stopped');
    };

    await expect(start([], { lock, runner })).rejects.toThrow('stopped');

    expect(readRecord()).toMatchObject({ lock: { status: 'lost', reason: 'keeper died' }, error: 'stopped' });
    expect(readRecord().lockLostAt).toBeTruthy();
    expect(readRecord().finishedAt).toBeTruthy();
  });

  it('closes the record when releasing the lock throws after a green suite', async () => {
    const lock = fakeLock({ release: rejectWith(new Error('release broke')) });

    await expect(start([], { lock })).rejects.toThrow('release broke');

    expect(readRecord()).toMatchObject({ exitCode: null, error: 'release broke' });
    expect(readRecord().finishedAt).toBeTruthy();
  });

  it("throws the runner's error and keeps the release's beside it when both fail", async () => {
    const lock = fakeLock({ release: rejectWith(new Error('release broke')) });

    await expect(start([], { lock, runner: rejectWith(new Error('runner broke')) })).rejects.toThrow('runner broke');

    expect(readRecord()).toMatchObject({ exitCode: null, error: 'runner broke', releaseError: 'release broke' });
  });

  it.each([
    ['success', 0, {}, 0],
    ['a signal exit', 130, {}, 130],
    ['a release that cannot be verified', 0, { release: async () => false }, 1],
  ])('records %s without an error field', async (_label, suiteCode, lockOptions, expected) => {
    const { code } = await start([], { lock: fakeLock(lockOptions), runner: async () => suiteCode });

    expect(code).toBe(expected);
    expect(readRecord().exitCode).toBe(expected);
    expect(readRecord().finishedAt).toBeTruthy();
    expect(readRecord()).not.toHaveProperty('error');
  });
});

// The slots are released before the outcome is known, so a newer run can start while an older one is still finishing.
describe('e2e-run receipt: a newer run keeps the shared record (PEWORK-1827)', () => {
  const port = (value) => async () => ({ port: value, attempt: 1 });

  /** Run A, which passes; `whileReleasing` runs after A gave the slots back and before A records its outcome. */
  const finishAfter = (whileReleasing) =>
    start([], {
      reservePort: port(5901),
      lock: fakeLock({
        release: async () => {
          await whileReleasing();
          return true;
        },
      }),
    });

  it('leaves a run that started during the release in place, and keeps that run truthful', async () => {
    let finishB;
    let b;
    const a = await finishAfter(
      () =>
        new Promise((started) => {
          b = start([], {
            reservePort: port(5902),
            runner: () =>
              new Promise((resolve) => {
                finishB = resolve;
                started();
              }),
          });
        })
    );

    expect(a.code).toBe(0);
    expect(readRecord().port).toBe('5902');
    expect(readRecord()).not.toHaveProperty('finishedAt');

    finishB(1);
    await b;

    expect(readRecord()).toMatchObject({ port: '5902', exitCode: 1 });
    expect(readRecord().finishedAt).toBeTruthy();
  });

  it('leaves the outcome of a newer run that has already finished', async () => {
    await finishAfter(() => start([], { reservePort: port(5902), runner: async () => 1 }));

    expect(readRecord()).toMatchObject({ port: '5902', exitCode: 1 });
  });
});
