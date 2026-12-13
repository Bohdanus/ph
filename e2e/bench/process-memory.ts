import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type MemorySample = {
  /** Sum of resident set sizes over the browser's whole process tree, in MiB. */
  totalMiB: number;
  /** The same, per Chrome process type (`browser`, `renderer`, `gpu-process`, `utility`, ...). */
  byTypeMiB: Record<string, number>;
};

/**
 * Samples the resident memory of a browser's process tree with `ps`, from outside the browser, so
 * typed-array backing stores and GPU-process allocations that no in-page API reports are counted.
 *
 * Caveat, stated wherever the numbers are used: RSS is what `ps` reports. On Apple silicon, Metal
 * allocations in the GPU process are only partly visible as RSS, so GPU texture memory is also
 * given analytically next to these samples.
 */
export class ProcessTreeSampler {
  private timer: NodeJS.Timeout | null = null;
  private peak: MemorySample = { totalMiB: 0, byTypeMiB: {} };
  private pending: Promise<void> | null = null;
  private readonly rootPid: number;
  private readonly intervalMs: number;

  constructor(rootPid: number, intervalMs = 25) {
    this.rootPid = rootPid;
    this.intervalMs = intervalMs;
  }

  async sample(): Promise<MemorySample> {
    const { stdout } = await run('ps', ['-A', '-o', 'pid=,ppid=,rss=,command='], { maxBuffer: 16 * 1024 * 1024 });
    const rows = stdout
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => ({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        rssKiB: Number(match[3]),
        command: match[4]!,
      }));
    const tree = new Set([this.rootPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of rows) {
        if (!tree.has(row.pid) && tree.has(row.ppid)) {
          tree.add(row.pid);
          grew = true;
        }
      }
    }
    const byTypeMiB: Record<string, number> = {};
    let totalMiB = 0;
    for (const row of rows) {
      if (!tree.has(row.pid)) continue;
      const type = /--type=([\w-]+)/.exec(row.command)?.[1] ?? (row.pid === this.rootPid ? 'browser' : 'other');
      const mib = row.rssKiB / 1024;
      byTypeMiB[type] = (byTypeMiB[type] ?? 0) + mib;
      totalMiB += mib;
    }
    return { totalMiB, byTypeMiB };
  }

  /** Starts sampling; `stop()` returns the peak total and the per-type values at that peak. */
  start() {
    this.peak = { totalMiB: 0, byTypeMiB: {} };
    const tick = () => {
      if (this.pending) return;
      this.pending = this.sample()
        .then((sample) => {
          if (sample.totalMiB > this.peak.totalMiB) this.peak = sample;
        })
        .catch(() => undefined)
        .finally(() => {
          this.pending = null;
        });
    };
    tick();
    this.timer = setInterval(tick, this.intervalMs);
  }

  async stop(): Promise<MemorySample> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.pending;
    const last = await this.sample();
    if (last.totalMiB > this.peak.totalMiB) this.peak = last;
    return this.peak;
  }
}
