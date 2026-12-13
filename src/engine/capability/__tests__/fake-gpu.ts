/**
 * A fake WebGPU that behaves the way the real one does where PEWORK-211 depends on it:
 *  - `limits` objects expose each limit through a prototype getter, so `Object.keys`, `Object.entries`
 *    and spreads see nothing (the real `GPUSupportedLimits` is the same);
 *  - a device gets the WebGPU defaults unless `requiredLimits` asks for more, and a request above
 *    what the adapter offers is rejected;
 *  - an adapter is CONSUMED by its first successful `requestDevice`; the second rejects with
 *    "adapter is consumed";
 *  - `device.destroy()` resolves `device.lost` with reason "destroyed"; a driver reset reports
 *    "unknown".
 */
import { LIMIT_NAMES, WEBGPU_DEFAULT_LIMITS, type LimitName, type LimitSet } from '../device-limits.ts';

const limitValues = new WeakMap<object, Record<string, number>>();

/** Like `GPUSupportedLimits`: values live behind prototype getters, so the instance has no own keys. */
class FakeLimitsObject {}
export type FakeLimits = Record<LimitName, number>;
for (const name of LIMIT_NAMES) {
  Object.defineProperty(FakeLimitsObject.prototype, name, {
    get(this: object) {
      return (limitValues.get(this) as Record<string, number>)[name];
    },
    enumerable: true,
    configurable: true,
  });
}

export function makeLimits(values: LimitSet): FakeLimits {
  const limits = new FakeLimitsObject();
  limitValues.set(limits, { ...WEBGPU_DEFAULT_LIMITS, ...values });
  return limits as unknown as FakeLimits;
}

export type LostInfo = { reason: string; message: string };

export class FakeDevice {
  readonly limits: FakeLimits;
  readonly features: Set<string>;
  readonly lost: Promise<LostInfo>;
  destroyCalls = 0;
  onuncapturederror: ((event: unknown) => void) | null = null;
  #resolveLost!: (info: LostInfo) => void;
  #listeners = new Set<(event: unknown) => void>();
  constructor(limits: LimitSet, features: string[]) {
    this.limits = makeLimits(limits);
    this.features = new Set(features);
    this.lost = new Promise((resolve) => {
      this.#resolveLost = resolve;
    });
  }
  destroy(): void {
    this.destroyCalls++;
    this.#resolveLost({ reason: 'destroyed', message: 'device destroyed' });
  }
  /** A driver reset or GPU-process loss. */
  loseNow(reason = 'unknown', message = 'GPU process crashed'): void {
    this.#resolveLost({ reason, message });
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (type === 'uncapturederror') this.#listeners.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    if (type === 'uncapturederror') this.#listeners.delete(listener);
  }
  // The three calls `probeCapabilities` makes to check a storage layout. This fake accepts all of them.
  pushErrorScope(): void {}
  createBindGroupLayout(): object {
    return {};
  }
  async popErrorScope(): Promise<null> {
    return null;
  }
  get listenerCount(): number {
    return this.#listeners.size;
  }
  fireError(error: unknown, extra: Record<string, unknown> = {}): void {
    const event = { error, ...extra };
    for (const listener of [...this.#listeners]) listener(event);
    this.onuncapturederror?.(event);
  }
}

/**
 * What a real adapter rejects `requestDevice` with when a required limit exceeds `adapter.limits`
 * (verified in Chromium: a DOMException named OperationError).
 */
export class OperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationError';
  }
}

export type FakeAdapterOptions = {
  limits?: LimitSet;
  features?: string[];
  isFallbackAdapter?: boolean;
  info?: { vendor: string; architecture: string; description: string };
  /** Make `requestDevice` reject (any reason). */
  rejectRequestDevice?: boolean;
  /** Make `requestDevice` throw synchronously. */
  throwRequestDevice?: boolean;
  /** Grant less than requested for these limits (a misbehaving driver). */
  grantInstead?: LimitSet;
};

export class FakeAdapter {
  readonly limits: FakeLimits;
  readonly features: Set<string>;
  readonly isFallbackAdapter: boolean | undefined;
  readonly info: { vendor: string; architecture: string; description: string };
  consumed = false;
  /** How many `requestDevice` calls were rejected because a required limit exceeded the offer. */
  overLimitRejections = 0;
  devices: FakeDevice[] = [];
  lastDescriptor: { requiredLimits?: Record<string, number>; requiredFeatures?: string[] } | undefined;
  readonly #options: FakeAdapterOptions;
  constructor(options: FakeAdapterOptions) {
    this.#options = options;
    this.limits = makeLimits(options.limits ?? {});
    this.features = new Set(options.features ?? []);
    this.isFallbackAdapter = options.isFallbackAdapter;
    this.info = options.info ?? { vendor: 'acme', architecture: 'acme-arch', description: 'Acme GPU' };
  }
  async requestDevice(descriptor?: {
    requiredLimits?: Record<string, number>;
    requiredFeatures?: string[];
  }): Promise<FakeDevice> {
    this.lastDescriptor = descriptor;
    if (this.#options.throwRequestDevice) throw new Error('requestDevice threw');
    if (this.#options.rejectRequestDevice) throw new Error('requestDevice rejected');
    if (this.consumed) throw new Error('adapter is consumed');
    for (const [name, value] of Object.entries(descriptor?.requiredLimits ?? {})) {
      const offered = (this.limits as unknown as Record<string, number>)[name];
      if (typeof offered !== 'number' || value > offered) {
        this.overLimitRejections++;
        throw new OperationError(`required limit ${name} (${value}) exceeds the adapter limit`);
      }
    }
    for (const feature of descriptor?.requiredFeatures ?? []) {
      if (!this.features.has(feature)) throw new Error(`feature ${feature} not supported`);
    }
    this.consumed = true;
    const granted: LimitSet = {};
    for (const name of LIMIT_NAMES) {
      const asked = descriptor?.requiredLimits?.[name];
      if (asked !== undefined && asked > WEBGPU_DEFAULT_LIMITS[name]) granted[name] = asked;
    }
    const device = new FakeDevice({ ...granted, ...this.#options.grantInstead }, descriptor?.requiredFeatures ?? []);
    this.devices.push(device);
    return device;
  }
}

export type FakeGpuOptions = FakeAdapterOptions & {
  /** `requestAdapter` resolves null. */
  noAdapter?: boolean;
  /** `requestAdapter` rejects. */
  rejectRequestAdapter?: boolean;
  /** A per-call override: adapter number n (1-based) is built with these options instead. */
  perAdapter?: Record<number, FakeAdapterOptions>;
};

export class FakeGpu {
  readonly adapters: FakeAdapter[] = [];
  requestAdapterCalls: unknown[] = [];
  readonly #options: FakeGpuOptions;
  constructor(options: FakeGpuOptions = {}) {
    this.#options = options;
  }
  async requestAdapter(options?: unknown): Promise<FakeAdapter | null> {
    this.requestAdapterCalls.push(options);
    if (this.#options.rejectRequestAdapter) throw new Error('requestAdapter rejected');
    if (this.#options.noAdapter) return null;
    const n = this.adapters.length + 1;
    const adapter = new FakeAdapter({ ...this.#options, ...this.#options.perAdapter?.[n] });
    this.adapters.push(adapter);
    return adapter;
  }
  /** Every device ever created, in creation order. */
  get devices(): FakeDevice[] {
    return this.adapters.flatMap((adapter) => adapter.devices);
  }
}

/** A GPU adapter like the one the card measured in headless Chromium: no shader-f16, a few extras. */
export const CI_LIKE_ADAPTER: FakeAdapterOptions = {
  limits: {
    maxComputeWorkgroupStorageSize: 32_768,
    maxBufferSize: 4_294_967_296,
    maxStorageBufferBindingSize: 2_147_483_647,
    maxTextureDimension2D: 16_384,
  },
  features: ['subgroups', 'timestamp-query', 'float32-filterable'],
  isFallbackAdapter: false,
  info: { vendor: 'ci-vendor', architecture: 'ci-arch', description: 'CI Adapter' },
};
