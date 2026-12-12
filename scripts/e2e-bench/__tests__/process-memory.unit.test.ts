import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessTreeSampler, type MemorySample } from '../process-memory';

/**
 * `ProcessTreeSampler` runs `ps` through `promisify(execFile)`, captured once at import time.
 * The real `execFile` carries a `util.promisify.custom` implementation that resolves
 * `{ stdout, stderr }`, so the mock supplies that same symbol: `promisify` returns the custom
 * function itself, and `runPs` below is exactly what the module under test calls.
 */
const { runPs } = vi.hoisted(() => ({
  runPs:
    vi.fn<(file: string, args: readonly string[], options: { maxBuffer: number }) => Promise<{ stdout: string }>>(),
}));

vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: runPs }),
}));

type PsRow = readonly [pid: number, ppid: number, rssKiB: number, command: string];

/** `ps -A -o pid=,ppid=,rss=,command=` output: right-aligned numbers, then the command line. */
const psOutput = (rows: readonly PsRow[], extraLines: readonly string[] = []): string =>
  [
    ...rows.map(
      ([pid, ppid, rss, command]) =>
        `${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${String(rss).padStart(9)} ${command}`
    ),
    ...extraLines,
  ].join('\n') + '\n';

const ROOT = 100;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HELPER = '/Applications/Google Chrome.app/Contents/Frameworks/Helper';

/** A process tree: root browser (100) -> renderer (101) -> its utility child (102), plus a GPU process (103). */
const TREE: readonly PsRow[] = [
  [ROOT, 1, 10_240, `${CHROME} --remote-debugging-pipe`],
  [101, ROOT, 20_480, `${HELPER} --type=renderer --lang=en-US`],
  [102, 101, 5_120, `${HELPER} --type=utility --utility-sub-type=network.mojom.NetworkService`],
  [103, ROOT, 30_720, `${HELPER} --type=gpu-process --use-gl=angle`],
];

const sampleOf = (stdout: string, rootPid = ROOT) => {
  runPs.mockResolvedValueOnce({ stdout });
  return new ProcessTreeSampler(rootPid).sample();
};

describe('ProcessTreeSampler.sample', () => {
  beforeEach(() => {
    runPs.mockReset();
  });

  it('asks ps for every process with pid, ppid, rss and command, and no header', async () => {
    await sampleOf(psOutput([]));
    expect(runPs).toHaveBeenCalledTimes(1);
    expect(runPs).toHaveBeenCalledWith('ps', ['-A', '-o', 'pid=,ppid=,rss=,command='], {
      maxBuffer: 16 * 1024 * 1024,
    });
  });

  it('sums the resident set of the whole tree in MiB and buckets it by Chrome process type', async () => {
    const sample = await sampleOf(psOutput(TREE));
    // 10240 + 20480 + 5120 + 30720 KiB = 66560 KiB = 65 MiB.
    expect(sample).toEqual({
      totalMiB: 65,
      byTypeMiB: { browser: 10, renderer: 20, utility: 5, 'gpu-process': 30 },
    });
  });

  it('divides KiB by 1024, so 512 KiB is half a MiB and 1536 KiB one and a half', async () => {
    const sample = await sampleOf(psOutput([[ROOT, 1, 512, CHROME]]));
    expect(sample).toEqual({ totalMiB: 0.5, byTypeMiB: { browser: 0.5 } });
    const bigger = await sampleOf(psOutput([[ROOT, 1, 1_536, CHROME]]));
    expect(bigger.totalMiB).toBe(1.5);
  });

  it('adds up several processes of one type into a single bucket', async () => {
    const sample = await sampleOf(
      psOutput([
        [ROOT, 1, 1_024, CHROME],
        [101, ROOT, 2_048, `${HELPER} --type=renderer`],
        [102, ROOT, 3_072, `${HELPER} --type=renderer`],
      ])
    );
    expect(sample).toEqual({ totalMiB: 6, byTypeMiB: { browser: 1, renderer: 5 } });
  });

  it('includes grandchildren even when ps lists a child after its descendant', async () => {
    // Listed deepest first: 3 is a child of 2, which is a child of 1, which is a child of the root.
    // A single forward pass sees 3 before 2 is known to be in the tree.
    const sample = await sampleOf(
      psOutput([
        [104, 103, 4_096, `${HELPER} --type=utility`],
        [103, 102, 2_048, `${HELPER} --type=utility`],
        [102, 101, 1_024, `${HELPER} --type=renderer`],
        [101, ROOT, 3_072, `${HELPER} --type=gpu-process`],
        [ROOT, 1, 5_120, CHROME],
      ])
    );
    expect(sample.totalMiB).toBe(15);
    expect(sample.byTypeMiB).toEqual({ browser: 5, 'gpu-process': 3, renderer: 1, utility: 6 });
  });

  it('excludes unrelated processes, including the root’s own parent and a sibling subtree', async () => {
    const sample = await sampleOf(
      psOutput([
        [1, 0, 8_192, '/sbin/launchd'],
        [ROOT, 1, 1_024, CHROME],
        [101, ROOT, 1_024, `${HELPER} --type=renderer`],
        [200, 1, 99_999, '/usr/bin/other --type=renderer'],
        [201, 200, 99_999, '/usr/bin/other-child'],
      ])
    );
    expect(sample).toEqual({ totalMiB: 2, byTypeMiB: { browser: 1, renderer: 1 } });
  });

  it('gives a non-root process with no --type flag the type "other", and the root the type "browser"', async () => {
    const sample = await sampleOf(
      psOutput([
        [ROOT, 1, 1_024, CHROME],
        [101, ROOT, 2_048, `${HELPER} --enable-features=Foo`],
        // `--utility-sub-type=` contains `-type=` but is not the `--type=` flag.
        [102, ROOT, 4_096, `${HELPER} --utility-sub-type=audio.mojom.AudioService`],
      ])
    );
    expect(sample.byTypeMiB).toEqual({ browser: 1, other: 6 });
  });

  it('lets an explicit --type on the root win over the "browser" default', async () => {
    const sample = await sampleOf(psOutput([[ROOT, 1, 2_048, `${HELPER} --type=zygote`]]));
    expect(sample.byTypeMiB).toEqual({ zygote: 2 });
  });

  it('takes the first --type flag when a command line has more than one', async () => {
    const sample = await sampleOf(psOutput([[ROOT, 1, 1_024, `${HELPER} --type=gpu-process --type=renderer`]]));
    expect(sample.byTypeMiB).toEqual({ 'gpu-process': 1 });
  });

  it('keeps a hyphenated type whole and stops at the next flag', async () => {
    const sample = await sampleOf(psOutput([[ROOT, 1, 1_024, `${HELPER} --type=gpu-process --use-gl=angle`]]));
    expect(Object.keys(sample.byTypeMiB)).toEqual(['gpu-process']);
  });

  it('reads right-aligned columns and keeps spaces and digits inside the command', async () => {
    const sample = await sampleOf(
      `   100     1      2048 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --window-size=1280,720\n`
    );
    expect(sample).toEqual({ totalMiB: 2, byTypeMiB: { browser: 2 } });
  });

  it('ignores lines that are not four columns of ps output', async () => {
    const sample = await sampleOf(
      psOutput(
        [[ROOT, 1, 1_024, CHROME]],
        [
          '',
          '   ',
          'not a process line',
          // Negative control: each of these would add 1 GiB to the total if it were parsed.
          '   101   100   abc ' + HELPER + ' --type=renderer',
          '   102   100 1048576',
          '   x103   100 1048576 ' + HELPER + ' --type=gpu-process',
          '   104 1x0 1048576 ' + HELPER + ' --type=utility',
        ]
      )
    );
    expect(sample).toEqual({ totalMiB: 1, byTypeMiB: { browser: 1 } });
  });

  it('returns an empty sample when the root pid is not in the output', async () => {
    const sample = await sampleOf(psOutput([[200, 1, 4_096, '/usr/bin/other']]));
    expect(sample).toEqual({ totalMiB: 0, byTypeMiB: {} });
  });

  it('returns an empty sample for empty ps output', async () => {
    expect(await sampleOf('')).toEqual({ totalMiB: 0, byTypeMiB: {} });
  });

  it('rejects when ps fails', async () => {
    runPs.mockRejectedValueOnce(new Error('spawn ps ENOENT'));
    await expect(new ProcessTreeSampler(ROOT).sample()).rejects.toThrow('spawn ps ENOENT');
  });
});

describe('ProcessTreeSampler.start and stop', () => {
  /** A `ps` run the test settles by hand, to hold a sample in flight. */
  const deferredRun = () => {
    let resolve!: (value: { stdout: string }) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<{ stdout: string }>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  /** One browser process of the given size, so a sample's total is just `mib`. */
  const browserOf = (mib: number, type = 'browser') =>
    psOutput([[ROOT, 1, mib * 1024, type === 'browser' ? CHROME : `${HELPER} --type=${type}`]]);

  beforeEach(() => {
    runPs.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('samples once immediately and then every interval, 25 ms by default', async () => {
    runPs.mockResolvedValue({ stdout: browserOf(1) });
    const sampler = new ProcessTreeSampler(ROOT);
    sampler.start();
    expect(runPs).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(24);
    expect(runPs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runPs).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(runPs).toHaveBeenCalledTimes(4);
    await sampler.stop();
  });

  it('uses the interval it was given', async () => {
    runPs.mockResolvedValue({ stdout: browserOf(1) });
    const sampler = new ProcessTreeSampler(ROOT, 100);
    sampler.start();
    await vi.advanceTimersByTimeAsync(99);
    expect(runPs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runPs).toHaveBeenCalledTimes(2);
    await sampler.stop();
  });

  it('does not start a second sample while one is still running', async () => {
    const slow = deferredRun();
    runPs.mockReturnValueOnce(slow.promise);
    runPs.mockResolvedValue({ stdout: browserOf(1) });
    const sampler = new ProcessTreeSampler(ROOT, 10);
    sampler.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(runPs).toHaveBeenCalledTimes(1);

    slow.resolve({ stdout: browserOf(7) });
    await vi.advanceTimersByTimeAsync(10);
    expect(runPs).toHaveBeenCalledTimes(2);
    // Resolves the final sample inside stop().
    const peak = await sampler.stop();
    expect(peak.totalMiB).toBe(7);
  });

  it('returns the sample with the highest total, with the per-type values from that same sample', async () => {
    runPs
      .mockResolvedValueOnce({ stdout: browserOf(3, 'renderer') })
      .mockResolvedValueOnce({ stdout: browserOf(9, 'gpu-process') })
      .mockResolvedValueOnce({ stdout: browserOf(5, 'utility') })
      // The final sample taken by stop() is lower than the peak.
      .mockResolvedValueOnce({ stdout: browserOf(2, 'renderer') });
    const sampler = new ProcessTreeSampler(ROOT, 10);
    sampler.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(runPs).toHaveBeenCalledTimes(3);
    const peak = await sampler.stop();
    expect(runPs).toHaveBeenCalledTimes(4);
    expect(peak).toEqual({ totalMiB: 9, byTypeMiB: { 'gpu-process': 9 } });
  });

  it('takes the final sample in stop() into account when it is the highest', async () => {
    runPs.mockResolvedValueOnce({ stdout: browserOf(4) }).mockResolvedValueOnce({ stdout: browserOf(12, 'renderer') });
    const sampler = new ProcessTreeSampler(ROOT, 1000);
    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    const peak = await sampler.stop();
    expect(peak).toEqual({ totalMiB: 12, byTypeMiB: { renderer: 12 } });
  });

  it('keeps the first sample when a later one has an equal total', async () => {
    runPs
      .mockResolvedValueOnce({ stdout: browserOf(6, 'renderer') })
      .mockResolvedValueOnce({ stdout: browserOf(6, 'utility') });
    const sampler = new ProcessTreeSampler(ROOT, 1000);
    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    const peak = await sampler.stop();
    expect(peak.byTypeMiB).toEqual({ renderer: 6 });
  });

  it('waits for a sample in flight when stopping, and counts its result', async () => {
    const slow = deferredRun();
    runPs.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ stdout: browserOf(1) });
    const sampler = new ProcessTreeSampler(ROOT);
    sampler.start();
    const stopping = sampler.stop();
    await vi.advanceTimersByTimeAsync(0);
    // The final sample has not been taken yet: stop() is still waiting for the first.
    expect(runPs).toHaveBeenCalledTimes(1);
    slow.resolve({ stdout: browserOf(8) });
    expect(await stopping).toEqual({ totalMiB: 8, byTypeMiB: { browser: 8 } });
    expect(runPs).toHaveBeenCalledTimes(2);
  });

  it('stops the timer: no sample is taken after stop()', async () => {
    runPs.mockResolvedValue({ stdout: browserOf(1) });
    const sampler = new ProcessTreeSampler(ROOT, 10);
    sampler.start();
    await vi.advanceTimersByTimeAsync(30);
    await sampler.stop();
    const callsAtStop = runPs.mock.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(runPs).toHaveBeenCalledTimes(callsAtStop);
  });

  it('swallows a failing sample while running and keeps sampling', async () => {
    runPs
      .mockRejectedValueOnce(new Error('ps blew up'))
      .mockResolvedValueOnce({ stdout: browserOf(5) })
      .mockResolvedValue({ stdout: browserOf(2) });
    const sampler = new ProcessTreeSampler(ROOT, 10);
    sampler.start();
    await vi.advanceTimersByTimeAsync(10);
    // The immediate sample failed, the one at 10 ms succeeded: both were taken.
    expect(runPs).toHaveBeenCalledTimes(2);
    const peak = await sampler.stop();
    // The final sample inside stop() is the third call and is lower than the peak.
    expect(runPs).toHaveBeenCalledTimes(3);
    expect(peak.totalMiB).toBe(5);
  });

  it('starts the next sample after an in-flight one fails, so a slow failure does not stall sampling', async () => {
    const slow = deferredRun();
    runPs.mockReturnValueOnce(slow.promise);
    runPs.mockResolvedValue({ stdout: browserOf(4) });
    const sampler = new ProcessTreeSampler(ROOT, 10);
    sampler.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(runPs).toHaveBeenCalledTimes(1);

    slow.reject(new Error('ps timed out'));
    await vi.advanceTimersByTimeAsync(10);
    expect(runPs).toHaveBeenCalledTimes(2);
    expect((await sampler.stop()).totalMiB).toBe(4);
  });

  it('does not reject from stop() when the in-flight sample fails but the final one succeeds', async () => {
    const slow = deferredRun();
    runPs.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ stdout: browserOf(6) });
    const sampler = new ProcessTreeSampler(ROOT);
    sampler.start();
    const stopping = sampler.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(runPs).toHaveBeenCalledTimes(1);
    slow.reject(new Error('ps timed out'));
    expect(await stopping).toEqual({ totalMiB: 6, byTypeMiB: { browser: 6 } });
    expect(runPs).toHaveBeenCalledTimes(2);
  });

  it('rejects from stop() when the final sample fails, and has already stopped the timer', async () => {
    runPs.mockResolvedValueOnce({ stdout: browserOf(5) });
    const sampler = new ProcessTreeSampler(ROOT, 10);
    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    runPs.mockRejectedValueOnce(new Error('ps gone'));
    await expect(sampler.stop()).rejects.toThrow('ps gone');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forgets the previous peak when started again', async () => {
    runPs.mockResolvedValueOnce({ stdout: browserOf(50) }).mockResolvedValueOnce({ stdout: browserOf(50) });
    const sampler = new ProcessTreeSampler(ROOT, 1000);
    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect((await sampler.stop()).totalMiB).toBe(50);

    runPs.mockResolvedValueOnce({ stdout: browserOf(3) }).mockResolvedValueOnce({ stdout: browserOf(4) });
    sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect((await sampler.stop()).totalMiB).toBe(4);
  });

  it('stop() without start() returns one fresh sample', async () => {
    runPs.mockResolvedValueOnce({ stdout: browserOf(11, 'renderer') });
    const peak: MemorySample = await new ProcessTreeSampler(ROOT).stop();
    expect(peak).toEqual({ totalMiB: 11, byTypeMiB: { renderer: 11 } });
    expect(runPs).toHaveBeenCalledTimes(1);
  });
});
