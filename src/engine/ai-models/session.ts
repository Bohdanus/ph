/**
 * PEWORK-1025: the consent session for one model set in one tab (ADR 0008).
 *
 * Phases: idle -> prompting -> downloading -> ready | failed | cancelled. Only explicit events move it, and only two
 * paths can reach the network, both through `startDownload`:
 *
 * - `request` (intentional feature use) of a set whose missing bytes are strictly under the threshold
 *   (`silent-download`);
 * - `confirm` in the dialog (or an explicit `retry` after a failure) when this tab's consent ledger covers what is
 *   missing now.
 *
 * Opening the dialog, hover, idle, Escape and Cancel never touch the network port. The transfer itself is the model
 * vault's `ensureModel`, one asset at a time, advanced by `pump` (a scheduler in the app, a loop in the tests); the
 * session never retries on its own.
 */
import {
  classifyDisk,
  ensureModel,
  runToEnd,
  verifyFile,
  type EnsureResult,
  type Wait,
} from '../../util/model-vault.ts';
import type { ConsentLedger } from './ledger.ts';
import { consentCovers, planFirstUse } from './plan.ts';
import type { AssetCacheState, FirstUsePlan, ModelAsset, ModelSet } from './types.ts';
import { assetManifest, hasKnownSize } from './validate.ts';
import {
  createAssetDownload,
  readEnvFor,
  type AssetDownload,
  type ModelNetwork,
  type ModelStoragePort,
} from './vault-adapter.ts';

export type SessionPhase = 'idle' | 'prompting' | 'downloading' | 'ready' | 'failed' | 'cancelled';

/** What the user is told after a failed download. Nothing is kept from the failed file in any of them. */
export type FailureKind =
  'network' | 'quota' | 'oversize' | 'truncated' | 'digest-mismatch' | 'storage' | 'evicted' | 'blocked';

export const FAILURE_MESSAGES: Readonly<Record<FailureKind, string>> = Object.freeze({
  network: 'The download stopped. Check the connection and try again.',
  quota: 'There is not enough storage space for this model.',
  oversize: 'The download was larger than expected and was discarded.',
  truncated: 'The download ended early and was discarded.',
  'digest-mismatch': 'The downloaded file did not match its checksum and was discarded.',
  storage: 'The model could not be saved on this device.',
  evicted: 'Part of the model was removed from this device during the download. Try again.',
  blocked: 'This model is not available for download.',
});

export type SessionEvent = Readonly<{
  type: 'request' | 'hover' | 'idle' | 'escape' | 'cancel' | 'confirm' | 'retry' | 'dismiss';
}>;

export type SessionView = Readonly<{
  phase: SessionPhase;
  /** The plan shown (prompting) or being carried out (downloading, failed). */
  plan: FirstUsePlan | null;
  failure: FailureKind | null;
  /** Bytes stored of the plan's total, while downloading. */
  loaded: number;
  /** The download started without a dialog (under the threshold). */
  silent: boolean;
}>;

export type SessionPorts = Readonly<{
  storage: ModelStoragePort;
  network: ModelNetwork;
  ledger: ConsentLedger;
  /** Asset ids shipped with the app; never fetched, never counted. */
  bundled?: ReadonlySet<string>;
}>;

type Current = { asset: ModelAsset; download: AssetDownload; steps: Generator<Wait | undefined, EnsureResult> };

type Job = {
  plan: FirstUsePlan;
  queue: ModelAsset[];
  current: Current | null;
  wait: Wait | null;
  cancelRequested: boolean;
  doneBytes: number;
  assetLoaded: number;
};

export type PumpResult = 'no-download' | 'waiting' | 'running' | 'finished';

export class ModelConsentSession {
  private phase: SessionPhase = 'idle';
  private plan: FirstUsePlan | null = null;
  private failure: FailureKind | null = null;
  private silent = false;
  private job: Job | null = null;
  /** Assets this session has hashed (verified on disk, or hashed while downloading). */
  private readonly verified = new Set<string>();

  private readonly set: ModelSet;
  private readonly ports: SessionPorts;

  constructor(set: ModelSet, ports: SessionPorts) {
    this.set = set;
    this.ports = ports;
  }

  view(): SessionView {
    const job = this.job;
    return Object.freeze({
      phase: this.phase,
      plan: this.plan,
      failure: this.failure,
      loaded: job ? job.doneBytes + job.assetLoaded : 0,
      silent: this.silent,
    });
  }

  /** What the device holds now. Storage only: a `ready` file is hashed once per session before it counts. */
  cacheStates(): ReadonlyMap<string, AssetCacheState> {
    const states = new Map<string, AssetCacheState>();
    for (const asset of this.set.assets) {
      if (this.ports.bundled?.has(asset.id)) {
        states.set(asset.id, 'bundled');
        continue;
      }
      if (!hasKnownSize(asset)) {
        states.set(asset.id, 'absent');
        continue;
      }
      const file = assetManifest(this.set, asset);
      let state: AssetCacheState = classifyDisk(file, this.ports.storage.readDisk(file), this.verified.has(asset.id));
      if (state === 'ready' && !this.verified.has(asset.id)) {
        if (runToEnd(verifyFile(readEnvFor(this.ports.storage, file), file)) === 'ok') {
          this.verified.add(asset.id);
        } else {
          // The vault decides `ready` by manifest and length, so a flipped bit would read as ready to
          // `ensureModel` and never be fetched again: remove it (manifest first) so it is planned as missing.
          this.ports.storage.removeModel(file);
          state = 'corrupt';
        }
      }
      if (state !== 'ready') this.verified.delete(asset.id);
      states.set(asset.id, state);
    }
    return states;
  }

  private replan(): FirstUsePlan {
    return planFirstUse(this.set, this.cacheStates());
  }

  /**
   * Every event is handled without throwing: a port that throws (storage, ledger) leaves the session in a state the
   * dialog can show, with `failure: 'storage'`, never half-way between two phases.
   */
  dispatch(event: SessionEvent): SessionView {
    try {
      this.handle(event);
    } catch {
      this.failInPlace();
    }
    return this.view();
  }

  /** A port threw while handling an event: a dialog stays up with the failure, anything else becomes failed. */
  private failInPlace(): void {
    if (this.phase === 'prompting') {
      this.job = null;
      this.failure = 'storage';
      return;
    }
    if (this.phase === 'downloading') {
      this.abortJob();
    }
    const plan = this.plan;
    this.reset('failed', plan);
    this.failure = 'storage';
  }

  private handle(event: SessionEvent): void {
    switch (event.type) {
      case 'request':
        if (this.phase === 'idle' || this.phase === 'ready' || this.phase === 'cancelled' || this.phase === 'failed') {
          this.onRequest();
        }
        break;
      case 'confirm':
        if (this.phase === 'prompting') this.onConfirm();
        break;
      case 'retry':
        if (this.phase === 'failed') this.onRetry();
        break;
      case 'escape':
      case 'cancel':
        this.onCancel();
        break;
      case 'dismiss':
        if (this.phase === 'ready' || this.phase === 'failed' || this.phase === 'cancelled') {
          // A consent kept for an explicit Retry ends when the user walks away from the failure.
          this.revoke();
          this.reset('idle');
        }
        break;
      case 'hover':
      case 'idle':
        // Deliberately nothing: no prefetch, no HEAD, no warm-up.
        break;
    }
  }

  private reset(phase: SessionPhase, plan: FirstUsePlan | null = null): void {
    this.phase = phase;
    this.plan = plan;
    this.failure = null;
    this.silent = false;
    this.job = null;
  }

  private onRequest(): void {
    const plan = this.replan();
    if (plan.kind === 'ready') return this.reset('ready', plan);
    if (plan.kind === 'silent-download') return this.startDownload(plan, true);
    this.reset('prompting', plan);
  }

  private onConfirm(): void {
    const shown = this.plan;
    if (shown === null || shown.kind !== 'needs-consent' || shown.consentKey === null) return;
    // Look again: the disk may have changed while the dialog was up (another tab finished, or the browser evicted).
    const now = this.replan();
    if (now.kind === 'ready') return this.reset('ready', now);
    if (now.kind === 'silent-download') return this.startDownload(now, true);
    if (now.kind === 'needs-consent' && now.consentKey !== null && consentCovers(shown.consentKey, now.consentKey)) {
      this.ports.ledger.grant(shown.consentKey);
      return this.startDownload(now, false);
    }
    // Something grew or changed: that is a new question.
    this.reset('prompting', now);
  }

  private onRetry(): void {
    const plan = this.replan();
    if (plan.kind === 'ready') return this.reset('ready', plan);
    if (plan.kind === 'silent-download') return this.startDownload(plan, true);
    if (plan.kind === 'needs-consent' && plan.consentKey !== null && this.ports.ledger.covers(plan.consentKey)) {
      return this.startDownload(plan, false);
    }
    this.reset('prompting', plan);
  }

  private onCancel(): void {
    if (this.phase === 'prompting') {
      this.revoke();
      this.reset('cancelled');
    } else if (this.phase === 'downloading' && this.job !== null) {
      // Takes effect at the next pump: within one chunk, or at once while waiting for the lock.
      this.job.cancelRequested = true;
    }
  }

  private revoke(): void {
    if (this.set.setId === null) return;
    try {
      this.ports.ledger.revoke(this.set.setId);
    } catch {
      // A ledger that cannot forget is memory-only in production; nothing else to do.
    }
  }

  /** Stop the running asset (if any): end the generator, abort the stream, release or withdraw the lock. */
  private abortJob(): void {
    const current = this.job?.current;
    if (!current) return;
    try {
      current.steps.return('cancelled');
    } catch {
      // The generator's own cleanup threw; dispose below still releases what the adapter holds.
    }
    try {
      current.download.dispose();
    } catch {
      // Nothing more can be done for a port that throws on release.
    }
  }

  /** The only way into the network. Refuses anything not authorised by the rule or by this tab's ledger. */
  private startDownload(plan: FirstUsePlan, silent: boolean): void {
    const key = plan.consentKey;
    const allowed =
      key !== null &&
      (plan.kind === 'silent-download' || (plan.kind === 'needs-consent' && this.ports.ledger.covers(key)));
    if (!allowed) return this.reset(plan.kind === 'ready' ? 'ready' : 'prompting', plan);
    // A silent download carries no consent; an older, larger consent must not be replayed by a later Retry.
    if (silent) this.revoke();
    const ids = new Set(plan.missing.map((m) => m.id));
    this.reset('downloading', plan);
    this.silent = silent;
    this.job = {
      plan,
      queue: this.set.assets.filter((a) => ids.has(a.id)),
      current: null,
      wait: null,
      cancelRequested: false,
      doneBytes: 0,
      assetLoaded: 0,
    };
  }

  /** Advance the download by at most `maxSteps` vault steps. Does nothing outside `downloading`. Never throws. */
  pump(maxSteps = Number.POSITIVE_INFINITY): PumpResult {
    try {
      return this.advance(maxSteps);
    } catch {
      this.abortJob();
      return this.finishFailed('storage');
    }
  }

  private advance(maxSteps: number): PumpResult {
    let steps = 0;
    for (;;) {
      const job = this.job;
      if (this.phase !== 'downloading' || job === null) return 'no-download';
      if (job.current === null) {
        if (job.cancelRequested) return this.finishCancelled();
        const asset = job.queue.shift();
        if (asset === undefined) return this.finishReady();
        if (!hasKnownSize(asset)) return this.finishFailed('blocked');
        const file = assetManifest(this.set, asset);
        const download = createAssetDownload(this.ports.storage, this.ports.network, file, {
          cancelled: () => job.cancelRequested,
          progress: (loaded) => void (job.assetLoaded = Math.min(loaded, asset.bytes)),
        });
        job.current = { asset, download, steps: ensureModel(download.env, file) };
        job.wait = null;
        job.assetLoaded = 0;
      }
      const current = job.current;
      // A cancel before the stream opened stops here, so Cancel never causes a request. Once the stream is open the
      // vault sees the cancel at its next chunk and removes the partial file itself.
      if (job.cancelRequested && !current.download.opened()) {
        this.abortJob();
        return this.finishCancelled();
      }
      if (job.wait !== null && !job.wait()) return 'waiting';
      if (steps >= maxSteps) return 'running';
      steps++;
      let next: IteratorResult<Wait | undefined, EnsureResult>;
      try {
        next = current.steps.next();
      } catch {
        // `network.open` runs outside the vault's own try, and any storage port may throw: a failure, not a crash.
        const network = current.download.openFailed();
        this.abortJob();
        return this.finishFailed(network ? 'network' : 'storage');
      }
      if (!next.done) {
        job.wait = next.value ?? null;
        continue;
      }
      try {
        current.download.dispose();
      } catch {
        return this.finishFailed('storage');
      }
      job.current = null;
      job.wait = null;
      const result = next.value;
      if (result === 'ready') {
        this.verified.add(current.asset.id);
        job.doneBytes += current.asset.bytes ?? 0;
        job.assetLoaded = 0;
        continue;
      }
      if (result === 'cancelled') return this.finishCancelled();
      return this.finishFailed(
        result === 'offline'
          ? 'network'
          : result === 'no-space'
            ? 'quota'
            : result === 'corrupt'
              ? current.download.integrityFault()
              : result === 'not-admitted'
                ? 'blocked'
                : 'storage'
      );
    }
  }

  /**
   * Every queued file is stored, but a file that was ready when the plan was made may have been evicted since: look
   * again before calling the set ready. The consent is used up only when the set really is ready.
   */
  private finishReady(): PumpResult {
    let now: FirstUsePlan;
    try {
      now = this.replan();
    } catch {
      return this.finishFailed('storage');
    }
    if (now.kind !== 'ready') return this.finishFailed('evicted');
    if (this.set.setId !== null) {
      try {
        this.ports.ledger.consume(this.set.setId);
      } catch {
        // Memory-only in production; see `revoke`.
      }
    }
    this.reset('ready', now);
    return 'finished';
  }

  private finishCancelled(): PumpResult {
    this.revoke();
    this.reset('cancelled');
    return 'finished';
  }

  private finishFailed(kind: FailureKind): PumpResult {
    const plan = this.plan;
    this.reset('failed', plan);
    this.failure = kind;
    return 'finished';
  }
}
