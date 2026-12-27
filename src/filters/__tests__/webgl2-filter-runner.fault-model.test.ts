/**
 * PEWORK-1529: the WebGL2 runner against a fault-injecting fake context and a model of what it must do.
 *
 * The fake counts every call, keeps GL's error flags as an ordered set (`getError` returns and clears the oldest), and
 * injects a fault at the nth call of any method: an error flag (OUT_OF_MEMORY, another flag, several in either order), a
 * lost context, a null texture or framebuffer, an incomplete framebuffer, a delete or bind that throws. `readPixels` writes
 * a function of the uploaded bytes, so what the run returns can be told from zeros and from its own input.
 *
 * The model is written from the stated rules: the runner asks for errors after each texture, before it reserves the
 * readback and after it; a lost context first, then OUT_OF_MEMORY over any other flag; a stale OUT_OF_MEMORY refuses the
 * next run once and is then gone; cleanup attempts every delete, raises nothing, and leaves a run whose cleanup failed
 * counted as live. A fault at an allocation or at the readback stops there; a failed draw is found by the next check, which
 * is after the next texture has its storage but before anything is read back.
 *
 * Per scenario: the outcome and reason against the model; the number of texture allocations, readbacks and readback
 * buffers against the model's; every texture and framebuffer created is deleted exactly once; no pixels come back from a
 * failed run; the caller's input is untouched; the failure is counted once, with the reason it raised.
 *
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as shared from '../webgl2-filter-runner.ts';
import { INVERT_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';

type Runner = typeof shared;

const OUT_OF_MEMORY = 0x0505;
const INVALID_VALUE = 0x0501;
const INVALID_OPERATION = 0x0502;
const FRAMEBUFFER_COMPLETE = 0x8cd5;
const INCOMPLETE = 0x8cd6;

type Effect = number | 'lost' | 'null' | 'throw' | 'incomplete';
type Injection = { method: string; nth: number; effects: readonly Effect[] };

const CONSTANTS: Record<string, number> = {
  NO_ERROR: 0,
  INVALID_VALUE,
  INVALID_OPERATION,
  OUT_OF_MEMORY,
  FRAMEBUFFER_COMPLETE,
  MAX_TEXTURE_SIZE: 0x0d33,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
};

/** A context whose `readPixels` writes `3 * source + 7 * i + 11 * draws`, from the first texture uploaded. */
function fakeContext(injections: readonly Injection[], stale: readonly number[]) {
  const state = {
    counts: new Map<string, number>(),
    order: [] as string[],
    flags: [...stale],
    lost: false,
    firedAt: null as number | null,
    createdTextures: new Set<object>(),
    createdFramebuffers: new Set<object>(),
    deletes: new Map<object, number>(),
    throws: 0,
  };
  let made = 0;
  let draws = 0;
  let uploads = 0;
  let source: Uint8Array | null = null;
  const count = (method: string) => {
    const nth = (state.counts.get(method) ?? 0) + 1;
    state.counts.set(method, nth);
    state.order.push(method);
    return nth;
  };
  /** Applies the injections due at this call; what the call must do beyond the flags it raised. */
  const hit = (method: string, nth: number) => {
    const out = { nullOut: false, throwOut: false, incomplete: false };
    for (const injection of injections) {
      if (injection.method !== method || injection.nth !== nth) continue;
      state.firedAt ??= state.order.length;
      for (const effect of injection.effects) {
        if (typeof effect === 'number') state.flags.push(effect);
        else if (effect === 'lost') state.lost = true;
        else if (effect === 'null') out.nullOut = true;
        else if (effect === 'throw') out.throwOut = true;
        else out.incomplete = true;
      }
    }
    return out;
  };
  const target: Record<string, unknown> = {
    isContextLost: () => state.lost,
    getParameter: (name: number) => (name === CONSTANTS.MAX_TEXTURE_SIZE ? 16384 : 0),
    getError: () => {
      count('getError');
      return state.flags.shift() ?? 0;
    },
    createVertexArray: () => ({ vao: 1 }),
    createShader: () => ({}),
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    createProgram: () => ({}),
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: () => ({}),
    getExtension: () => null,
    createTexture: () => {
      const effects = hit('createTexture', count('createTexture'));
      if (effects.nullOut) return null;
      const texture = { texture: ++made };
      state.createdTextures.add(texture);
      return texture;
    },
    createFramebuffer: () => {
      const effects = hit('createFramebuffer', count('createFramebuffer'));
      if (effects.nullOut) return null;
      const framebuffer = { framebuffer: ++made };
      state.createdFramebuffers.add(framebuffer);
      return framebuffer;
    },
    texImage2D: (...args: unknown[]) => {
      hit('texImage2D', count('texImage2D'));
      uploads += 1;
      const data = args[args.length - 1] as ArrayLike<number> | null;
      if (uploads === 1 && data) source = Uint8Array.from(data);
    },
    checkFramebufferStatus: () => {
      const effects = hit('checkFramebufferStatus', count('checkFramebufferStatus'));
      return effects.incomplete ? INCOMPLETE : FRAMEBUFFER_COMPLETE;
    },
    drawArrays: () => {
      hit('drawArrays', count('drawArrays'));
      draws += 1;
    },
    readPixels: (...args: unknown[]) => {
      hit('readPixels', count('readPixels'));
      const out = args[args.length - 1] as Uint8ClampedArray;
      for (let i = 0; i < out.length; i++)
        out[i] = ((source ? source[i % source.length] : 0) * 3 + i * 7 + draws * 11) & 255;
    },
  };
  for (const method of ['deleteTexture', 'deleteFramebuffer', 'bindFramebuffer', 'bindVertexArray']) {
    target[method] = (object: object | null) => {
      const effects = hit(method, count(method));
      if (effects.throwOut) {
        state.throws += 1;
        throw new TypeError(`injected ${method} failure`);
      }
      if (object && (method === 'deleteTexture' || method === 'deleteFramebuffer')) {
        state.deletes.set(object, (state.deletes.get(object) ?? 0) + 1);
      }
    };
  }
  const gl = new Proxy(target, {
    get: (object, key) => {
      if (key in object) return object[key as string];
      if (typeof key === 'string' && key in CONSTANTS) return CONSTANTS[key];
      if (typeof key === 'string' && /^[A-Z0-9_]+$/.test(key)) return 0x9000 + key.length;
      return () => {};
    },
  });
  return { gl, state };
}

const W = 5;
const H = 4;
const bytesOf = (seed: number) => {
  const pixels = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + seed * 101) & 255;
  return pixels;
};

type Runner_ = NonNullable<ReturnType<Runner['getWebGL2FilterRunner']>>;

const FILTERS = {
  invert: (runner: Runner_, px: Uint8ClampedArray) => runner.runFragment(px, W, H, INVERT_FRAGMENT_SHADER),
  gaussian: (runner: Runner_, px: Uint8ClampedArray) => runner.gaussianBlur(px, W, H, 1),
  stack: (runner: Runner_, px: Uint8ClampedArray) =>
    runner.run(
      px,
      W,
      H,
      {
        version: 1,
        filters: [
          { id: 'a', type: 'adjustment.invert', enabled: true },
          { id: 'b', type: 'adjustment.invert', enabled: true },
        ],
      },
      new Uint8Array(W * H).fill(200)
    ),
  defringe: (runner: Runner_, px: Uint8ClampedArray) =>
    runner.defringe(px, W, H, { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 }),
} as const;
type FilterName = keyof typeof FILTERS;

type Record_ = {
  ok: boolean;
  reason: string | null;
  output: number[] | null;
  inputIntact: boolean;
  /** What the context saw during the run itself, copied before any later run. */
  state: {
    counts: Map<string, number>;
    order: string[];
    createdTextures: Set<object>;
    createdFramebuffers: Set<object>;
    deletes: Map<object, number>;
    throws: number;
  };
  readbackBuffers: number;
  live: boolean;
  failures: number;
  lastFailure: string | null;
};

/** One run on a fresh module state; `second` is a healthy run on the same context afterwards. */
async function runOnce(filter: FilterName, injections: readonly Injection[], stale: readonly number[], fresh = false) {
  // A fresh module has its own live-run count; the shared one keeps whatever an earlier cleanup failure left in it.
  if (fresh) vi.resetModules();
  const mod: Runner = fresh ? await import('../webgl2-filter-runner.ts') : shared;
  const live = [...injections];
  const fake = fakeContext(live, stale);
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext(kind: string) {
        return kind === 'webgl2' ? fake.gl : null;
      }
      addEventListener() {}
      removeEventListener() {}
    }
  );
  mod.resetWebGL2FilterRunnerForTests();
  const runner = mod.getWebGL2FilterRunner();
  if (!runner) throw new Error('no runner');
  const input = bytesOf(1);
  const before = input.slice();
  const Real = Uint8ClampedArray;
  let readbackBuffers = 0;
  vi.stubGlobal(
    'Uint8ClampedArray',
    class extends Real {
      constructor(...args: [number]) {
        super(...args);
        if (args[0] === W * H * 4) readbackBuffers += 1;
      }
    }
  );
  let output: Uint8ClampedArray | null = null;
  let error: unknown = null;
  try {
    output = FILTERS[filter](runner, input);
  } catch (thrown) {
    error = thrown;
  } finally {
    vi.stubGlobal('Uint8ClampedArray', Real);
  }
  const state = mod.getGpuState();
  const result: Record_ = {
    ok: error === null,
    reason: error === null ? null : error instanceof mod.FilterGpuUnavailableError ? error.reason : `${String(error)}`,
    output: output ? Array.from(output) : null,
    inputIntact: Array.from(input).join() === Array.from(before).join(),
    state: {
      counts: new Map(fake.state.counts),
      order: [...fake.state.order],
      createdTextures: new Set(fake.state.createdTextures),
      createdFramebuffers: new Set(fake.state.createdFramebuffers),
      deletes: new Map(fake.state.deletes),
      throws: fake.state.throws,
    },
    readbackBuffers,
    live: mod.hasWebGL2FilterRunResources(),
    failures: state.runFailures,
    lastFailure: state.lastRunFailure,
  };
  // A later run on the same context: nothing more is injected, the flags are as the failed run left them, and a lost
  // context is given back.
  live.length = 0;
  fake.state.lost = false;
  let second: { ok: boolean; live: boolean } = { ok: false, live: false };
  try {
    const again = mod.getWebGL2FilterRunner();
    if (again) {
      FILTERS[filter](again, bytesOf(2));
      second = { ok: true, live: mod.hasWebGL2FilterRunResources() };
    }
  } catch {
    second = { ok: false, live: mod.hasWebGL2FilterRunResources() };
  }
  return { result, second };
}

/** The healthy call order of each filter, as the fake sees it. */
async function skeleton(filter: FilterName) {
  const { result } = await runOnce(filter, [], []);
  const wanted = new Set([
    'createTexture',
    'texImage2D',
    'createFramebuffer',
    'checkFramebufferStatus',
    'drawArrays',
    'readPixels',
  ]);
  const order = result.state.order.filter((method) => wanted.has(method));
  const count = (method: string) => order.filter((m) => m === method).length;
  return {
    order,
    textures: count('createTexture'),
    framebuffers: count('createFramebuffer'),
    draws: count('drawArrays'),
    binds: result.state.counts.get('bindFramebuffer') ?? 0,
  };
}

type Expected = { ok: boolean; reason: string | null; textures: number; readPixels: number; readbackBuffers: number };

/** My model of the stated rules over the healthy skeleton. */
function simulate(order: readonly string[], injections: readonly Injection[], stale: readonly number[]): Expected {
  const flags = [...stale];
  let lost = false;
  const n: Record<string, number> = {
    createTexture: 0,
    texImage2D: 0,
    createFramebuffer: 0,
    checkFramebufferStatus: 0,
    drawArrays: 0,
    readPixels: 0,
  };
  let buffers = 0;
  const effectsAt = (method: string) =>
    injections
      .filter((injection) => injection.method === method && injection.nth === n[method])
      .flatMap((injection) => injection.effects);
  const apply = (method: string) => {
    const effects = effectsAt(method);
    for (const effect of effects) {
      if (typeof effect === 'number') flags.push(effect);
      else if (effect === 'lost') lost = true;
    }
    return effects;
  };
  const drain = () => {
    const read = flags.splice(0, 8);
    return read.length === 0 ? 0 : read.includes(OUT_OF_MEMORY) ? OUT_OF_MEMORY : read[0];
  };
  const finish = (ok: boolean, thrown: string | null): Expected => {
    let reason = thrown;
    if (!ok) {
      if (lost) reason = 'context-lost';
      else if (drain() === OUT_OF_MEMORY) reason = 'out-of-memory';
    }
    return {
      ok,
      reason: ok ? null : reason,
      textures: n.texImage2D,
      readPixels: n.readPixels,
      readbackBuffers: buffers,
    };
  };
  const check = (): string | null => {
    if (lost) return 'context-lost';
    const flag = drain();
    return flag === 0 ? null : flag === OUT_OF_MEMORY ? 'out-of-memory' : 'gl-error';
  };
  if (drain() === OUT_OF_MEMORY) return finish(false, 'out-of-memory');
  for (let i = 0; i < order.length; i++) {
    const method = order[i];
    n[method] += 1;
    const effects = apply(method);
    if ((method === 'createTexture' || method === 'createFramebuffer') && effects.includes('null'))
      return finish(false, 'gl-error');
    if (method === 'checkFramebufferStatus' && effects.includes('incomplete')) return finish(false, 'gl-error');
    if (method === 'texImage2D') {
      const thrown = check();
      if (thrown) return finish(false, thrown);
    }
    if (method === 'drawArrays' && order[i + 1] === 'readPixels') {
      const thrown = check();
      if (thrown) return finish(false, thrown);
      buffers += 1;
    }
    if (method === 'readPixels') {
      const thrown = check();
      if (thrown) return finish(false, thrown);
    }
  }
  return finish(true, null);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const FLAGS: Record<string, readonly Effect[]> = {
  oom: [OUT_OF_MEMORY],
  lost: ['lost'],
  other: [INVALID_VALUE],
  'other then oom': [INVALID_VALUE, OUT_OF_MEMORY],
  'oom then other': [OUT_OF_MEMORY, INVALID_VALUE],
  'lost and oom': ['lost', OUT_OF_MEMORY],
  'oom and lost': [OUT_OF_MEMORY, 'lost'],
  'lost and other': ['lost', INVALID_VALUE],
  'three flags': [INVALID_VALUE, INVALID_OPERATION, OUT_OF_MEMORY],
};
const STALE: Record<string, readonly number[]> = {
  none: [],
  oom: [OUT_OF_MEMORY],
  other: [INVALID_OPERATION],
  'other then oom': [INVALID_OPERATION, OUT_OF_MEMORY],
  'oom then other': [OUT_OF_MEMORY, INVALID_OPERATION],
  'two oom': [OUT_OF_MEMORY, OUT_OF_MEMORY],
};

function scenariosFor(shape: Awaited<ReturnType<typeof skeleton>>) {
  const list: { name: string; injections: Injection[]; stale: readonly number[] }[] = [];
  for (const [name, stale] of Object.entries(STALE)) list.push({ name: `stale ${name}`, injections: [], stale });
  for (let k = 1; k <= shape.textures; k++) {
    for (const [name, effects] of Object.entries(FLAGS))
      list.push({ name: `texture ${k}: ${name}`, injections: [{ method: 'texImage2D', nth: k, effects }], stale: [] });
    list.push({
      name: `texture ${k}: no object`,
      injections: [{ method: 'createTexture', nth: k, effects: ['null'] }],
      stale: [],
    });
    list.push({
      name: `texture ${k}: no object, oom pending`,
      injections: [{ method: 'createTexture', nth: k, effects: ['null', OUT_OF_MEMORY] }],
      stale: [],
    });
    list.push({
      name: `texture ${k}: no object, lost`,
      injections: [{ method: 'createTexture', nth: k, effects: ['null', 'lost'] }],
      stale: [],
    });
  }
  for (let k = 1; k <= shape.framebuffers; k++) {
    list.push({
      name: `framebuffer ${k}: no object`,
      injections: [{ method: 'createFramebuffer', nth: k, effects: ['null'] }],
      stale: [],
    });
    list.push({
      name: `framebuffer ${k}: incomplete`,
      injections: [{ method: 'checkFramebufferStatus', nth: k, effects: ['incomplete'] }],
      stale: [],
    });
    list.push({
      name: `framebuffer ${k}: incomplete, oom pending`,
      injections: [{ method: 'checkFramebufferStatus', nth: k, effects: ['incomplete', OUT_OF_MEMORY] }],
      stale: [],
    });
  }
  for (let k = 1; k <= shape.draws; k++) {
    for (const flag of ['oom', 'lost', 'other', 'other then oom', 'oom then other', 'lost and oom']) {
      list.push({
        name: `draw ${k}: ${flag}`,
        injections: [{ method: 'drawArrays', nth: k, effects: FLAGS[flag] }],
        stale: [],
      });
    }
  }
  for (const flag of ['oom', 'lost', 'other', 'other then oom', 'oom then other', 'lost and oom']) {
    list.push({
      name: `readback: ${flag}`,
      injections: [{ method: 'readPixels', nth: 1, effects: FLAGS[flag] }],
      stale: [],
    });
  }
  // Two faults at two boundaries, the earlier one decides.
  const boundaries: Injection[] = [
    ...Array.from({ length: shape.textures }, (_, i) => ({ method: 'texImage2D', nth: i + 1, effects: FLAGS.other })),
    ...Array.from({ length: shape.draws }, (_, i) => ({ method: 'drawArrays', nth: i + 1, effects: FLAGS.oom })),
    { method: 'readPixels', nth: 1, effects: FLAGS.lost },
  ];
  for (let a = 0; a < boundaries.length; a++) {
    for (let b = 0; b < boundaries.length; b++) {
      if (a === b || boundaries[a].method === boundaries[b].method) continue;
      list.push({
        name: `two faults ${boundaries[a].method}#${boundaries[a].nth} + ${boundaries[b].method}#${boundaries[b].nth}`,
        injections: [boundaries[a], boundaries[b]],
        stale: [],
      });
    }
  }
  return list;
}

describe.each(Object.keys(FILTERS) as FilterName[])('%s: the runner against the fault model', (filter) => {
  it('a healthy run returns what the context read, deletes everything once and asks the context 1 + textures + 2 times', async () => {
    const { result, second } = await runOnce(filter, [], []);
    const shape = await skeleton(filter);
    expect(result.ok).toBe(true);
    expect(result.output).not.toBeNull();
    expect(result.output!.some((byte) => byte !== 0)).toBe(true);
    expect(result.inputIntact).toBe(true);
    expect(result.readbackBuffers).toBe(1);
    expect(result.state.counts.get('getError')).toBe(1 + shape.textures + 2);
    expect([...result.state.createdTextures].every((t) => result.state.deletes.get(t) === 1)).toBe(true);
    expect([...result.state.createdFramebuffers].every((f) => result.state.deletes.get(f) === 1)).toBe(true);
    expect(result.live).toBe(false);
    expect(second).toEqual({ ok: true, live: false });
  });

  it('every injected fault: the reason, the allocations, the deletes and the counts match the model', async () => {
    const shape = await skeleton(filter);
    for (const scenario of scenariosFor(shape)) {
      const { result, second } = await runOnce(filter, scenario.injections, scenario.stale);
      const expected = simulate(shape.order, scenario.injections, scenario.stale);
      const where = `${filter} ${scenario.name}`;
      expect(result.ok, where).toBe(expected.ok);
      expect(result.reason, where).toBe(expected.reason);
      expect(result.state.counts.get('texImage2D') ?? 0, `${where}: textures given storage`).toBe(expected.textures);
      expect(result.state.counts.get('readPixels') ?? 0, `${where}: readbacks`).toBe(expected.readPixels);
      expect(result.readbackBuffers, `${where}: readback buffers`).toBe(expected.readbackBuffers);
      if (!expected.ok) {
        expect(result.output, `${where}: no pixels from a failed run`).toBeNull();
        expect(result.failures, `${where}: failures counted`).toBe(1);
        expect(result.lastFailure, where).toBe(expected.reason);
      }
      expect(result.inputIntact, where).toBe(true);
      for (const texture of result.state.createdTextures)
        expect(result.state.deletes.get(texture), `${where}: a texture`).toBe(1);
      for (const framebuffer of result.state.createdFramebuffers)
        expect(result.state.deletes.get(framebuffer), `${where}: a framebuffer`).toBe(1);
      expect(result.live, `${where}: counted live`).toBe(false);
      // A lost context is gone; any other failure leaves the context usable for the next run, stale flags included.
      if (expected.reason !== 'context-lost') expect(second.ok, `${where}: the next run`).toBe(true);
    }
  });

  it('a failed cleanup never replaces the run, deletes everything it still can, and leaves the run counted as live', async () => {
    const shape = await skeleton(filter);
    const primaries: { name: string; injections: Injection[] }[] = [
      { name: 'a healthy run', injections: [] },
      { name: 'oom at the second texture', injections: [{ method: 'texImage2D', nth: 2, effects: [OUT_OF_MEMORY] }] },
      { name: 'a lost context at the first draw', injections: [{ method: 'drawArrays', nth: 1, effects: ['lost'] }] },
      { name: 'no second texture', injections: [{ method: 'createTexture', nth: 2, effects: ['null'] }] },
    ];
    for (const primary of primaries) {
      const alone = await runOnce(filter, primary.injections, [], true);
      const lastCall = (method: string) => alone.result.state.counts.get(method) ?? 0;
      const throwing = (method: string, nth: number): Injection => ({ method, nth, effects: ['throw'] });
      // Only a step this run really takes can be made to throw.
      const at = (method: string, nth: number): Injection[] =>
        nth >= 1 && nth <= lastCall(method) ? [throwing(method, nth)] : [];
      const cleanups: Injection[][] = [
        at('deleteTexture', 1),
        at('deleteTexture', lastCall('deleteTexture')),
        at('deleteFramebuffer', 1),
        at('deleteFramebuffer', lastCall('deleteFramebuffer')),
        at('bindFramebuffer', lastCall('bindFramebuffer')),
        at('bindVertexArray', lastCall('bindVertexArray')),
        [
          ...Array.from({ length: lastCall('deleteTexture') }, (_, i) => throwing('deleteTexture', i + 1)),
          ...Array.from({ length: lastCall('deleteFramebuffer') }, (_, i) => throwing('deleteFramebuffer', i + 1)),
        ],
      ].filter((cleanup) => cleanup.length > 0);
      expect(cleanups.length, `${filter} ${primary.name}`).toBeGreaterThan(2);
      for (const cleanup of cleanups) {
        const { result } = await runOnce(filter, [...primary.injections, ...cleanup], [], true);
        const where = `${filter} ${primary.name} + ${JSON.stringify(cleanup.map((c) => `${c.method}#${c.nth}`))}`;
        // The run's own outcome is exactly what it was without the cleanup failure.
        expect(result.ok, where).toBe(alone.result.ok);
        expect(result.reason, where).toBe(alone.result.reason);
        expect(result.output, where).toEqual(alone.result.output);
        // Every step was attempted: every object created had its delete called, whether or not it threw.
        const attempts =
          (result.state.counts.get('deleteTexture') ?? 0) + (result.state.counts.get('deleteFramebuffer') ?? 0);
        expect(attempts, where).toBe(result.state.createdTextures.size + result.state.createdFramebuffers.size);
        // A run counts as live exactly when a cleanup step threw.
        expect(result.state.throws > 0, `${where}: a step threw`).toBe(true);
        expect(result.live, where).toBe(true);
      }
    }
    expect(shape.textures).toBeGreaterThan(0);
  });
});

describe('the stale error flags', () => {
  it('a stale OUT_OF_MEMORY refuses the next run once, before anything is allocated, and is gone after', async () => {
    const first = await runOnce('invert', [], [INVALID_OPERATION, OUT_OF_MEMORY], true);
    expect(first.result.ok).toBe(false);
    expect(first.result.reason).toBe('out-of-memory');
    expect(first.result.state.counts.get('createTexture') ?? 0).toBe(0);
    expect(first.result.failures).toBe(1);
    // The run after it goes through on the same context, and nothing more is counted.
    expect(first.second.ok).toBe(true);
  });

  it('a context that answers every getError with a flag is read at most 8 times by each drain', async () => {
    const endless = Array.from({ length: 500 }, () => INVALID_OPERATION);
    const run = await runOnce('invert', [], endless, true);
    const reads = run.result.state.counts.get('getError') ?? 0;
    // One drain before the run, one at the first texture (which refuses), one to classify the failure.
    expect(run.result.reason).toBe('gl-error');
    expect(reads % 8).toBe(0);
    expect(reads).toBeGreaterThanOrEqual(16);
    expect(reads).toBeLessThanOrEqual(32);
  });

  it('a stale flag that is not OUT_OF_MEMORY is drained and ignored', async () => {
    const run = await runOnce('invert', [], [INVALID_OPERATION, INVALID_VALUE], true);
    expect(run.result.ok).toBe(true);
    expect(run.result.failures).toBe(0);
  });
});

describe('the cleanup latch', () => {
  it('a run whose cleanup failed stays counted as live for later healthy runs too (a census cannot measure it)', async () => {
    const first = await runOnce('invert', [{ method: 'deleteTexture', nth: 1, effects: ['throw'] }], [], true);
    expect(first.result.ok).toBe(true);
    expect(first.result.live).toBe(true);
    expect(first.second).toEqual({ ok: true, live: true });
  });
});
