import { describe, expect, it } from 'vitest';
import {
  MANIFEST_SCHEMA,
  MAX_MODEL_BYTES,
  MAX_VERSIONS_PER_FAMILY,
  MIB,
  VAULT_CHUNK_BYTES,
  VAULT_HEADROOM_BYTES,
  admission,
  classifyDisk,
  downloadLockName,
  ensureModel,
  modelDirectory,
  planEviction,
  runToEnd,
  useLockName,
  validateManifest,
  verifyFile,
  type DiskView,
  type EnsureResult,
  type ModelManifest,
  type ReadEnv,
  type VaultEntry,
  type VaultEnv,
  type Wait,
} from '../model-vault.ts';
import { sha256, toHex } from '../sha256.ts';

const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const makePayload = (bytes: number, seed = 1): Uint8Array => {
  const random = mulberry32(seed);
  return Uint8Array.from({ length: bytes }, () => Math.floor(random() * 256));
};

const GOOD_LICENSE = {
  spdx: 'Apache-2.0',
  commercialUse: 'yes',
  weightsOrigin: 'https://example.test/original',
  trainingData: 'documented',
  reviewedOn: '2026-12-12',
} as const;

const payload = makePayload(3000);

const makeSpec = (overrides: Partial<ModelManifest> = {}, data: Uint8Array = payload): ModelManifest => ({
  schema: MANIFEST_SCHEMA,
  family: 'sam2.1',
  version: 'tiny',
  file: 'encoder.onnx',
  sha256: toHex(sha256(data)),
  bytes: data.length,
  sourceUrl: 'https://example.test/encoder.onnx',
  license: GOOD_LICENSE,
  ...overrides,
});

const spec = makeSpec();

describe('manifest schema', () => {
  it('accepts a complete manifest and gives it back', () => {
    const result = validateManifest(JSON.parse(JSON.stringify(spec)));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest).toEqual(spec);
  });

  const reject = (change: (m: Record<string, unknown>) => void): string[] => {
    const copy = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
    change(copy);
    const result = validateManifest(copy);
    expect(result.ok).toBe(false);
    return result.ok ? [] : result.errors;
  };

  it('rejects what is not an object', () => {
    for (const value of [null, undefined, 3, 'x', [], [spec]]) {
      const result = validateManifest(value);
      expect(result).toEqual({ ok: false, errors: ['manifest is not an object'] });
    }
  });

  it('rejects another schema version', () => {
    expect(reject((m) => (m.schema = 2))).toEqual(['schema must be 1']);
    expect(reject((m) => delete m.schema)).toEqual(['schema must be 1']);
  });

  it('rejects names that could leave the model directory', () => {
    for (const key of ['family', 'version', 'file']) {
      for (const bad of ['', '..', 'a/b', 'a\\b', '.hidden', 'a..b', '../x', 'a b', 5]) {
        expect(reject((m) => (m[key] = bad))).toEqual([`${key} must be a plain name`]);
      }
    }
    const ok = validateManifest({ ...spec, family: 'big-lama_v1.2', file: 'model.fp16.onnx' });
    expect(ok.ok).toBe(true);
  });

  it('rejects a hash that is not 64 lower-case hex digits', () => {
    for (const bad of [
      '',
      'abc',
      spec.sha256.toUpperCase(),
      spec.sha256 + '0',
      spec.sha256.slice(1),
      `g${spec.sha256.slice(1)}`,
      5,
      [spec.sha256],
    ]) {
      expect(reject((m) => (m.sha256 = bad))).toEqual(['sha256 must be 64 lower-case hex digits']);
    }
  });

  it('rejects a length that is not a positive integer under 2 GiB', () => {
    for (const bad of [0, -1, 1.5, MAX_MODEL_BYTES + 1, '3000', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(reject((m) => (m.bytes = bad))).toEqual([`bytes must be an integer from 1 to ${MAX_MODEL_BYTES}`]);
    }
    expect(validateManifest({ ...spec, bytes: 1 }).ok).toBe(true);
    expect(validateManifest({ ...spec, bytes: MAX_MODEL_BYTES }).ok).toBe(true);
  });

  it('rejects a source that is not https', () => {
    for (const bad of [
      '',
      'http://example.test/a',
      'ftp://example.test/a',
      'not a url',
      'file:///etc/passwd',
      5,
      [spec.sourceUrl],
    ]) {
      expect(reject((m) => (m.sourceUrl = bad))).toEqual(['sourceUrl must be an https URL']);
    }
  });

  it('rejects a license that is missing or malformed', () => {
    expect(reject((m) => delete m.license)).toEqual(['license is missing']);
    expect(reject((m) => (m.license = [] as unknown))).toEqual(['license is missing']);
    const withLicense = (change: (l: Record<string, unknown>) => void): string[] =>
      reject((m) => change(m.license as Record<string, unknown>));
    expect(withLicense((l) => (l.spdx = ''))).toEqual(['license.spdx must be a non-empty string']);
    expect(withLicense((l) => (l.spdx = 3))).toEqual(['license.spdx must be a non-empty string']);
    expect(withLicense((l) => (l.commercialUse = 'maybe'))).toEqual(['license.commercialUse is invalid']);
    expect(withLicense((l) => (l.weightsOrigin = 3))).toEqual(['license.weightsOrigin must be a string']);
    expect(withLicense((l) => (l.trainingData = 'known'))).toEqual(['license.trainingData is invalid']);
    expect(withLicense((l) => (l.reviewedOn = '12/12/2026'))).toEqual([
      'license.reviewedOn must be empty or an ISO date',
    ]);
    expect(withLicense((l) => (l.reviewedOn = 20261212))).toEqual(['license.reviewedOn must be empty or an ISO date']);
    expect(withLicense((l) => (l.reviewedOn = ['2026-12-12']))).toEqual([
      'license.reviewedOn must be empty or an ISO date',
    ]);
    for (const bad of [
      'x2026-12-12',
      '2026-12-12x',
      '2026-12-123',
      '2024-13-45',
      '2024-00-10',
      '2024-01-00',
      '2024-01-32',
      '2023-02-29',
      '2100-02-29',
      '2024-04-31',
      ' 2026-12-12',
      '2026-12-12 ',
      '+2026-12-12',
      '2026-1-2',
    ]) {
      expect(withLicense((l) => (l.reviewedOn = bad))).toEqual(['license.reviewedOn must be empty or an ISO date']);
    }
    expect(validateManifest({ ...spec, license: { ...GOOD_LICENSE, reviewedOn: '' } }).ok).toBe(true);
    for (const good of ['2024-02-29', '2000-02-29', '2026-12-31', '2026-01-01', '2025-04-30']) {
      expect(validateManifest({ ...spec, license: { ...GOOD_LICENSE, reviewedOn: good } }).ok, good).toBe(true);
    }
  });

  it('lists every problem at once', () => {
    const result = validateManifest({ schema: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBe(7);
  });
});

describe('license admission', () => {
  const withLicense = (l: Partial<ModelManifest['license']>): ModelManifest => ({
    ...spec,
    license: { ...GOOD_LICENSE, ...l },
  });

  it('admits a reviewed license that allows commercial use', () => {
    expect(admission(spec)).toEqual({ status: 'admitted', reasons: [] });
  });

  it('blocks a license that does not allow commercial use, however well documented', () => {
    expect(admission(withLicense({ spdx: 'CC-BY-NC-4.0', commercialUse: 'no' }))).toEqual({
      status: 'blocked',
      reasons: ['CC-BY-NC-4.0 does not allow commercial use'],
    });
    expect(admission(withLicense({ spdx: 'unknown', commercialUse: 'no', reviewedOn: '' })).status).toBe('blocked');
  });

  it('wants a review for an unknown license, an unclear commercial use or a card that was not read', () => {
    expect(admission(withLicense({ spdx: 'unknown' }))).toEqual({
      status: 'needs-review',
      reasons: ['license is unknown'],
    });
    expect(admission(withLicense({ commercialUse: 'unknown' }))).toEqual({
      status: 'needs-review',
      reasons: ['commercial use is not established'],
    });
    expect(admission(withLicense({ reviewedOn: '' }))).toEqual({
      status: 'needs-review',
      reasons: ['license was not read from the model card'],
    });
    expect(
      admission(
        withLicense({ spdx: 'unknown', commercialUse: 'unknown', reviewedOn: '', trainingData: 'undocumented' })
      ).reasons
    ).toEqual([
      'license is unknown',
      'commercial use is not established',
      'license was not read from the model card',
      'training data terms are not established',
    ]);
  });

  it('wants a review while the terms of the training data are unread, however clear the license', () => {
    for (const trainingData of ['undocumented', 'unknown'] as const) {
      expect(admission(withLicense({ trainingData }))).toEqual({
        status: 'needs-review',
        reasons: ['training data terms are not established'],
      });
    }
    expect(admission(withLicense({ trainingData: 'documented' })).status).toBe('admitted');
  });

  it('still blocks a license that forbids commercial use whatever the training data says', () => {
    expect(admission(withLicense({ commercialUse: 'no', trainingData: 'documented' })).status).toBe('blocked');
  });
});

describe('constants', () => {
  it('are the values the brief states', () => {
    expect(VAULT_HEADROOM_BYTES).toBe(64 * MIB);
    expect(VAULT_CHUNK_BYTES).toBe(1 * MIB);
    expect(MAX_MODEL_BYTES).toBe(2147483647);
    expect(MAX_VERSIONS_PER_FAMILY).toBe(2);
    expect(MANIFEST_SCHEMA).toBe(1);
  });
});

describe('names', () => {
  it('names the directory and the locks by family and version', () => {
    expect(modelDirectory(spec)).toBe('models/sam2.1/tiny');
    expect(downloadLockName(spec)).toBe('model-download:sam2.1/tiny');
    expect(useLockName(spec)).toBe('model-use:sam2.1/tiny');
  });
});

describe('what is on disk', () => {
  const manifestText = JSON.stringify(spec);
  const disk = (fileBytes: number | null, text: string | null): DiskView => ({ fileBytes, manifestText: text });

  it('is absent, or evicted when it was ready before, when there is nothing', () => {
    expect(classifyDisk(spec, disk(null, null))).toBe('absent');
    expect(classifyDisk(spec, disk(null, null), true)).toBe('evicted');
  });

  it('is ready with the right manifest and a file of its length', () => {
    expect(classifyDisk(spec, disk(spec.bytes, manifestText))).toBe('ready');
    expect(classifyDisk(spec, disk(spec.bytes, manifestText), true)).toBe('ready');
  });

  it('is partial for a file without a manifest, or with one that does not parse or validate', () => {
    expect(classifyDisk(spec, disk(100, null))).toBe('partial');
    expect(classifyDisk(spec, disk(100, '{"schema":1'))).toBe('partial');
    expect(classifyDisk(spec, disk(100, '{}'))).toBe('partial');
    expect(classifyDisk(spec, disk(100, ''))).toBe('partial');
    expect(classifyDisk(spec, disk(spec.bytes, 'null'))).toBe('partial');
  });

  it('is evicted when a manifest is left without its file, absent when that manifest is no good', () => {
    expect(classifyDisk(spec, disk(null, manifestText))).toBe('evicted');
    expect(classifyDisk(spec, disk(null, '{"schema":1'))).toBe('absent');
    expect(classifyDisk(spec, disk(null, '{"schema":1'), true)).toBe('evicted');
  });

  it('is corrupt when the file has another length', () => {
    expect(classifyDisk(spec, disk(spec.bytes - 1, manifestText))).toBe('corrupt');
    expect(classifyDisk(spec, disk(spec.bytes + 1, manifestText))).toBe('corrupt');
    expect(classifyDisk(spec, disk(0, manifestText))).toBe('corrupt');
  });

  it('is corrupt when the manifest is for another file than the expected one', () => {
    for (const other of [
      makeSpec({ sha256: toHex(sha256(makePayload(3000, 2))) }),
      makeSpec({ bytes: 3001 }),
      makeSpec({ family: 'hq-sam' }),
      makeSpec({ version: 'base' }),
      makeSpec({ file: 'decoder.onnx' }),
    ]) {
      expect(classifyDisk(spec, disk(other.bytes, JSON.stringify(other)))).toBe('corrupt');
    }
  });

  it('is corrupt when the manifest states another length than the file has, even if the file is the expected size', () => {
    const longer = makeSpec({ bytes: spec.bytes + 1 });
    expect(classifyDisk(spec, disk(spec.bytes, JSON.stringify(longer)))).toBe('corrupt');
    expect(classifyDisk(spec, disk(spec.bytes + 1, JSON.stringify(longer)))).toBe('corrupt');
  });

  it('ignores the license text when comparing', () => {
    const relicensed = makeSpec({ license: { ...GOOD_LICENSE, reviewedOn: '2027-01-01' } });
    expect(classifyDisk(spec, disk(spec.bytes, JSON.stringify(relicensed)))).toBe('ready');
  });
});

// ---------------------------------------------------------------------------------------------
// The protocol, every interleaving

type World = {
  file: Uint8Array | null;
  manifest: string | null;
  free: number;
  holder: string | null;
  queue: string[];
  streams: number;
  progress: [string, number, number][];
};

type EnvOptions = {
  /** Stop the stream with a network error after this many chunks. */
  networkFailsAfter?: number;
  /** Cancel after this many chunks have been read. */
  cancelAfter?: number;
  /** Serve this instead of the payload. */
  data?: Uint8Array;
  chunk?: number;
  /** Grant the lock to everyone at once (no mutual exclusion). */
  noLock?: boolean;
};

const newWorld = (free = 1024 * MIB): World => ({
  file: null,
  manifest: null,
  free,
  holder: null,
  queue: [],
  streams: 0,
  progress: [],
});

const pump = (w: World): void => {
  if (w.holder === null && w.queue.length > 0) w.holder = w.queue.shift()!;
};

const named = (name: string): Error => Object.assign(new Error(name), { name });

const concat = (a: Uint8Array | null, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array((a?.length ?? 0) + b.length);
  if (a) out.set(a, 0);
  out.set(b, a?.length ?? 0);
  return out;
};

const envFor = (w: World, tab: string, o: EnvOptions = {}): VaultEnv => {
  const data = o.data ?? payload;
  const step = o.chunk ?? 1000;
  let cursor = 0;
  let chunksRead = 0;
  return {
    readDisk: () => ({ fileBytes: w.file ? w.file.length : null, manifestText: w.manifest }),
    removeModel: () => {
      w.free += w.file?.length ?? 0;
      w.file = null;
      w.manifest = null;
    },
    freeBytes: () => w.free,
    requestDownloadLock: () => {
      if (o.noLock) return { granted: () => true };
      w.queue.push(tab);
      pump(w);
      return { granted: () => w.holder === tab };
    },
    releaseDownloadLock: () => {
      if (o.noLock) return;
      if (w.holder === tab) {
        w.holder = null;
        pump(w);
      }
    },
    openStream: () => {
      w.streams++;
      cursor = 0;
    },
    fetchNext: () => {
      if (o.networkFailsAfter !== undefined && chunksRead >= o.networkFailsAfter) throw named('NetworkError');
      if (cursor >= data.length) return null;
      const chunk = data.slice(cursor, cursor + step);
      cursor += chunk.length;
      chunksRead++;
      return chunk;
    },
    append: (chunk) => {
      if (w.free < chunk.length) throw named('QuotaExceededError');
      w.free -= chunk.length;
      w.file = concat(w.file, chunk);
    },
    writeManifest: (text) => {
      w.manifest = text;
    },
    progress: (loaded, total) => void w.progress.push([tab, loaded, total]),
    cancelled: () => o.cancelAfter !== undefined && chunksRead >= o.cancelAfter,
  };
};

const killTab = (w: World, tab: string): void => {
  w.queue = w.queue.filter((t) => t !== tab);
  if (w.holder === tab) {
    w.holder = null;
    pump(w);
  }
};

type Agent = { tab: string; make: (w: World) => Generator<Wait | undefined, EnsureResult> };

type Final = { world: World; results: (EnsureResult | 'killed' | undefined)[] };

/** Visit the final state of every interleaving, with an optional kill of one tab at any point. */
const everySchedule = (
  setup: (w: World) => void,
  agents: Agent[],
  killable: number[],
  visit: (f: Final, schedule: string) => void
): number => {
  let leaves = 0;
  const replay = (actions: string[]): { final: Final; runnable: string[]; stuck: boolean } => {
    const world = newWorld();
    setup(world);
    const generators = agents.map((a) => a.make(world));
    const pending: (Wait | undefined)[] = agents.map(() => undefined);
    const state: ('open' | 'done' | 'killed')[] = agents.map(() => 'open');
    const results: Final['results'] = agents.map(() => undefined);
    for (const action of actions) {
      const [kind, index] = action.split(':') as ['step' | 'kill', string];
      const i = Number(index);
      if (kind === 'kill') {
        state[i] = 'killed';
        results[i] = 'killed';
        killTab(world, agents[i]!.tab);
      } else {
        const next = generators[i]!.next();
        if (next.done) {
          state[i] = 'done';
          results[i] = next.value;
        } else pending[i] = next.value;
      }
    }
    const runnable: string[] = [];
    state.forEach((s, i) => {
      if (s !== 'open') return;
      const wait = pending[i];
      if (wait === undefined || wait()) runnable.push(`step:${i}`);
      if (killable.includes(i) && !actions.includes(`kill:${i}`)) runnable.push(`kill:${i}`);
    });
    const open = state.some((s) => s === 'open');
    const stuck = open && !runnable.some((a) => a.startsWith('step'));
    return { final: { world, results }, runnable: open ? runnable : [], stuck };
  };
  const walk = (actions: string[]): void => {
    const { final, runnable, stuck } = replay(actions);
    expect(stuck).toBe(false);
    if (runnable.length === 0) {
      leaves++;
      visit(final, actions.join(' '));
      return;
    }
    for (const action of runnable) walk([...actions, action]);
  };
  walk([]);
  return leaves;
};

const tab = (name: string, o: EnvOptions = {}, s: ModelManifest = spec): Agent => ({
  tab: name,
  make: (w) => ensureModel(envFor(w, name, o), s),
});

const readyDisk = (w: World): boolean =>
  classifyDisk(spec, { fileBytes: w.file ? w.file.length : null, manifestText: w.manifest }) === 'ready';

describe('downloading under a lock', () => {
  it('downloads a model, writes the manifest last and leaves it ready', () => {
    const w = newWorld();
    const result = runToEnd(ensureModel(envFor(w, 'A'), spec));
    expect(result).toBe('ready');
    expect(readyDisk(w)).toBe(true);
    expect(Array.from(w.file!)).toEqual(Array.from(payload));
    expect(JSON.parse(w.manifest!)).toEqual(spec);
    expect(w.streams).toBe(1);
    expect(w.holder).toBeNull();
    expect(w.progress).toEqual([
      ['A', 1000, 3000],
      ['A', 2000, 3000],
      ['A', 3000, 3000],
    ]);
  });

  it('writes the manifest after the last byte, never before', () => {
    const w = newWorld();
    const env = envFor(w, 'A');
    const seen: string[] = [];
    const steps = ensureModel(
      {
        ...env,
        writeManifest: (t) => {
          seen.push(`manifest after ${w.file?.length ?? 0} bytes`);
          env.writeManifest(t);
        },
      },
      spec
    );
    runToEnd(steps);
    expect(seen).toEqual(['manifest after 3000 bytes']);
  });

  it('does nothing for a model that is ready: no lock, no download', () => {
    const w = newWorld();
    runToEnd(ensureModel(envFor(w, 'A'), spec));
    w.streams = 0;
    let locks = 0;
    const env = envFor(w, 'B');
    const result = runToEnd(
      ensureModel(
        {
          ...env,
          requestDownloadLock: () => {
            locks++;
            return env.requestDownloadLock();
          },
        },
        spec
      )
    );
    expect(result).toBe('ready');
    expect(locks).toBe(0);
    expect(w.streams).toBe(0);
  });

  it('refuses a model that is not admitted before it touches the network', () => {
    const w = newWorld();
    for (const l of [
      { commercialUse: 'no' as const },
      { spdx: 'unknown' },
      { reviewedOn: '' },
      { trainingData: 'unknown' as const },
    ]) {
      const blocked = makeSpec({ license: { ...GOOD_LICENSE, ...l } });
      expect(runToEnd(ensureModel(envFor(w, 'A'), blocked))).toBe('not-admitted');
    }
    expect(w.streams).toBe(0);
    expect(w.queue).toEqual([]);
    expect(w.holder).toBeNull();
  });

  it('never looks ready to another reader before the last check, whatever the disk held before', () => {
    const starts: [string, (w: World) => void][] = [
      ['empty', () => {}],
      ['a partial file', (w) => void (w.file = payload.slice(0, 1500))],
      ['an orphan manifest', (w) => void (w.manifest = JSON.stringify(spec))],
      ['a full-length wrong file with no manifest', (w) => void (w.file = makePayload(3000, 4))],
    ];
    for (const [name, setup] of starts) {
      const w = newWorld();
      setup(w);
      const env = envFor(w, 'A');
      const looks: string[] = [];
      const watching: VaultEnv = {
        ...env,
        append: (chunk) => {
          env.append(chunk);
          looks.push(classifyDisk(spec, { fileBytes: w.file!.length, manifestText: w.manifest }));
        },
      };
      expect(runToEnd(ensureModel(watching, spec)), name).toBe('ready');
      expect(looks.length, name).toBe(3);
      expect(looks.includes('ready'), name).toBe(false);
      expect(readyDisk(w), name).toBe(true);
    }
  });

  it('detects a download whose bytes are wrong, and removes it', () => {
    const w = newWorld();
    const bent = payload.slice();
    bent[1234] ^= 1;
    expect(runToEnd(ensureModel(envFor(w, 'A', { data: bent }), spec))).toBe('corrupt');
    expect(w.file).toBeNull();
    expect(w.manifest).toBeNull();
    expect(w.holder).toBeNull();
    expect(w.free).toBe(1024 * MIB);
  });

  it('detects a download that is too short or too long', () => {
    for (const data of [
      payload.slice(0, 2999),
      payload.slice(0, 1000),
      new Uint8Array(0),
      concat(payload, new Uint8Array([7])),
    ]) {
      const w = newWorld();
      expect(runToEnd(ensureModel(envFor(w, 'A', { data }), spec))).toBe('corrupt');
      expect(w.file).toBeNull();
      expect(w.manifest).toBeNull();
    }
  });

  it('stops reading once the stream is longer than the manifest says', () => {
    const w = newWorld();
    const long = concat(payload, makePayload(5000, 9));
    let chunks = 0;
    const env = envFor(w, 'A', { data: long });
    runToEnd(
      ensureModel(
        {
          ...env,
          fetchNext: () => {
            chunks++;
            return env.fetchNext();
          },
        },
        spec
      )
    );
    expect(chunks).toBe(4);
  });

  it('reports a network failure, removes the partial file and releases the lock', () => {
    const w = newWorld();
    expect(runToEnd(ensureModel(envFor(w, 'A', { networkFailsAfter: 2 }), spec))).toBe('offline');
    expect(w.file).toBeNull();
    expect(w.manifest).toBeNull();
    expect(w.holder).toBeNull();
    expect(w.streams).toBe(1);
  });

  it('can be retried after a failure', () => {
    const w = newWorld();
    runToEnd(ensureModel(envFor(w, 'A', { networkFailsAfter: 1 }), spec));
    expect(runToEnd(ensureModel(envFor(w, 'A'), spec))).toBe('ready');
    expect(readyDisk(w)).toBe(true);
    expect(w.streams).toBe(2);
  });

  it('stops for lack of space before it downloads', () => {
    const w = newWorld(3000 + VAULT_HEADROOM_BYTES - 1);
    expect(runToEnd(ensureModel(envFor(w, 'A'), spec))).toBe('no-space');
    expect(w.streams).toBe(0);
    expect(w.holder).toBeNull();
    const exact = newWorld(3000 + VAULT_HEADROOM_BYTES);
    expect(runToEnd(ensureModel(envFor(exact, 'A'), spec))).toBe('ready');
  });

  it('stops when the quota runs out in the middle, and frees what it wrote', () => {
    const w = newWorld(3000 + VAULT_HEADROOM_BYTES);
    const env = envFor(w, 'A');
    const result = runToEnd(
      ensureModel(
        {
          ...env,
          append: (c) => {
            if (w.file && w.file.length >= 1000) throw named('QuotaExceededError');
            env.append(c);
          },
        },
        spec
      )
    );
    expect(result).toBe('no-space');
    expect(w.file).toBeNull();
    expect(w.manifest).toBeNull();
    expect(w.free).toBe(3000 + VAULT_HEADROOM_BYTES);
    expect(w.holder).toBeNull();
  });

  it('reports another write error as a failure', () => {
    const w = newWorld();
    const env = envFor(w, 'A');
    const result = runToEnd(
      ensureModel(
        {
          ...env,
          append: () => {
            throw named('InvalidStateError');
          },
        },
        spec
      )
    );
    expect(result).toBe('failed');
    expect(w.file).toBeNull();
    const odd = runToEnd(
      ensureModel(
        {
          ...env,
          append: () => {
            throw 'no name';
          },
        },
        spec
      )
    );
    expect(odd).toBe('failed');
  });

  it('cancels between chunks, removes the partial file and releases the lock', () => {
    const w = newWorld();
    expect(runToEnd(ensureModel(envFor(w, 'A', { cancelAfter: 1 }), spec))).toBe('cancelled');
    expect(w.file).toBeNull();
    expect(w.manifest).toBeNull();
    expect(w.holder).toBeNull();
    expect(w.progress).toEqual([['A', 1000, 3000]]);
    const never = newWorld();
    expect(runToEnd(ensureModel(envFor(never, 'A', { cancelAfter: 0 }), spec))).toBe('cancelled');
    expect(never.progress).toEqual([]);
  });

  it('deletes what a killed download left, and a manifest left without its file, before it starts again', () => {
    const partial = newWorld();
    partial.file = payload.slice(0, 1500);
    expect(runToEnd(ensureModel(envFor(partial, 'B'), spec))).toBe('ready');
    expect(readyDisk(partial)).toBe(true);
    expect(partial.free).toBe(1024 * MIB - 3000 + 1500);

    const orphan = newWorld();
    orphan.manifest = JSON.stringify(spec);
    expect(runToEnd(ensureModel(envFor(orphan, 'B'), spec))).toBe('ready');
    expect(readyDisk(orphan)).toBe(true);

    const wrong = newWorld();
    wrong.file = makePayload(2999, 5);
    wrong.manifest = JSON.stringify(spec);
    expect(runToEnd(ensureModel(envFor(wrong, 'B'), spec))).toBe('ready');
    expect(Array.from(wrong.file!)).toEqual(Array.from(payload));

    // The length and the manifest cannot see a flipped bit: that is verifyFile's job, not ensureModel's.
    const flipped = newWorld();
    flipped.file = payload.slice();
    flipped.file[7] ^= 1;
    flipped.manifest = JSON.stringify(spec);
    expect(runToEnd(ensureModel(envFor(flipped, 'B'), spec))).toBe('ready');
    expect(flipped.streams).toBe(0);
    expect(runToEnd(verifyFile({ readChunk: (o, l) => flipped.file!.slice(o, o + l) }, spec))).toBe('corrupt');
  });

  describe('two tabs', () => {
    it('race to the same model: one download, both ready, in every interleaving', () => {
      let schedules = 0;
      const leaves = everySchedule(
        () => {},
        [tab('A'), tab('B')],
        [],
        ({ world, results }) => {
          schedules++;
          expect(results).toEqual(['ready', 'ready']);
          expect(world.streams).toBe(1);
          expect(readyDisk(world)).toBe(true);
          expect(world.holder).toBeNull();
          expect(world.queue).toEqual([]);
        }
      );
      expect(leaves).toBe(schedules);
      // The count pins the step granularity: one storage or network call per step. Merging or splitting a step
      // changes it, and so changes what the other tabs can see in between.
      expect(leaves).toBe(202);
    });

    it('three tabs, 400 random schedules: still one download', () => {
      const random = mulberry32(2026);
      for (let run = 0; run < 400; run++) {
        const w = newWorld();
        const tabs = ['A', 'B', 'C'];
        const generators = tabs.map((name) => ensureModel(envFor(w, name), spec));
        const waits: (Wait | undefined)[] = tabs.map(() => undefined);
        const results: (EnsureResult | undefined)[] = tabs.map(() => undefined);
        for (let guard = 0; guard < 1000 && results.some((r) => r === undefined); guard++) {
          const ready = tabs
            .map((_, i) => i)
            .filter((i) => results[i] === undefined && (waits[i] === undefined || waits[i]!()));
          expect(ready.length).toBeGreaterThan(0);
          const pick = ready[Math.floor(random() * ready.length)]!;
          const next = generators[pick]!.next();
          if (next.done) results[pick] = next.value;
          else waits[pick] = next.value;
        }
        expect(results).toEqual(['ready', 'ready', 'ready']);
        expect(w.streams).toBe(1);
        expect(readyDisk(w)).toBe(true);
        expect(w.holder).toBeNull();
      }
    });

    it('without the lock two tabs in step write the file twice and both believe they succeeded', () => {
      const w = newWorld();
      const noLock = { noLock: true } as const;
      const generators = [ensureModel(envFor(w, 'A', noLock), spec), ensureModel(envFor(w, 'B', noLock), spec)];
      const results: (EnsureResult | undefined)[] = [undefined, undefined];
      while (results.some((r) => r === undefined)) {
        generators.forEach((g, i) => {
          if (results[i] !== undefined) return;
          const next = g.next();
          if (next.done) results[i] = next.value;
        });
      }
      expect(results).toEqual(['ready', 'ready']);
      expect(w.streams).toBe(2);
      expect(w.file!.length).toBe(6000);
      expect(readyDisk(w)).toBe(false);
      expect(classifyDisk(spec, { fileBytes: w.file!.length, manifestText: w.manifest })).toBe('corrupt');
    });

    it('a tab killed at any point leaves the other one ready, whatever was on disk', () => {
      let killedBeforeStart = 0;
      let killedMidDownload = 0;
      let killedAfter = 0;
      const leaves = everySchedule(
        () => {},
        [tab('A'), tab('B')],
        [0],
        ({ world, results }) => {
          expect(results[1]).toBe('ready');
          expect(readyDisk(world)).toBe(true);
          expect(world.holder).toBeNull();
          expect(world.streams).toBeGreaterThanOrEqual(1);
          expect(world.streams).toBeLessThanOrEqual(2);
          if (results[0] === 'killed') {
            if (world.streams === 2) killedMidDownload++;
            else killedBeforeStart++;
          } else killedAfter++;
        }
      );
      expect(leaves).toBe(1449);
      expect(killedMidDownload).toBeGreaterThan(0);
      expect(killedBeforeStart).toBeGreaterThan(0);
      expect(killedAfter).toBeGreaterThan(0);
    });

    it('either tab may be the one killed, with a partial file already on disk', () => {
      const counts: number[] = [];
      for (const victim of [0, 1]) {
        counts.push(
          everySchedule(
            (w) => {
              w.file = payload.slice(0, 700);
            },
            [tab('A'), tab('B')],
            [victim],
            ({ world, results }) => {
              expect(results[1 - victim]).toBe('ready');
              expect(readyDisk(world)).toBe(true);
            }
          )
        );
      }
      expect(counts).toEqual([1744, 1744]);
    }, 120_000);

    it('a tab with a bad download does not stop the other from finishing', () => {
      const bent = payload.slice();
      bent[10] ^= 255;
      everySchedule(
        () => {},
        [tab('A', { data: bent }), tab('B')],
        [],
        ({ world, results }) => {
          expect(results).toContain('ready');
          expect(readyDisk(world) || results.includes('corrupt')).toBe(true);
          expect(world.holder).toBeNull();
        }
      );
    });

    it('a tab that hits the quota leaves the lock to the next tab, which then has no space either', () => {
      everySchedule(
        (w) => {
          w.free = 3000 + VAULT_HEADROOM_BYTES - 5;
        },
        [tab('A'), tab('B')],
        [],
        ({ world, results }) => {
          expect(results).toEqual(['no-space', 'no-space']);
          expect(world.file).toBeNull();
          expect(world.streams).toBe(0);
        }
      );
    });
  });
});

describe('checking a file on disk', () => {
  const reader = (data: Uint8Array): ReadEnv => ({
    readChunk: (offset, length) => data.slice(offset, offset + length),
  });

  it('accepts the file, whatever the chunk size', () => {
    for (const chunk of [1, 7, 1000, 1500, 2999, 3000, 3001, 1 * MIB]) {
      expect(runToEnd(verifyFile(reader(payload), spec, chunk))).toBe('ok');
    }
    expect(VAULT_CHUNK_BYTES).toBe(MIB);
  });

  it('sees one flipped bit anywhere, which the length cannot', () => {
    for (const at of [0, 1, 999, 1000, 1001, 2999]) {
      const bent = payload.slice();
      bent[at] ^= 0x80;
      expect(runToEnd(verifyFile(reader(bent), spec, 1000))).toBe('corrupt');
    }
  });

  it('sees a file that is shorter than the manifest says', () => {
    expect(runToEnd(verifyFile(reader(payload.slice(0, 2500)), spec, 1000))).toBe('corrupt');
    expect(runToEnd(verifyFile(reader(payload.slice(0, 2999)), spec, 3000))).toBe('corrupt');
  });

  it('stops at the first short read instead of reading on', () => {
    const offsets: number[] = [];
    const flaky: ReadEnv = {
      readChunk: (o, l) => {
        offsets.push(o);
        return payload.slice(o, o + (o === 1000 ? l - 1 : l));
      },
    };
    expect(runToEnd(verifyFile(flaky, spec, 1000))).toBe('corrupt');
    expect(offsets).toEqual([0, 1000]);
  });

  it('reads a small file in one piece by default', () => {
    const lengths: number[] = [];
    const counting: ReadEnv = {
      readChunk: (o, l) => {
        lengths.push(l);
        return payload.slice(o, o + l);
      },
    };
    expect(runToEnd(verifyFile(counting, spec))).toBe('ok');
    expect(lengths).toEqual([3000]);
  });

  it('reads the manifest length, not more', () => {
    let read = 0;
    const counting: ReadEnv = {
      readChunk: (o, l) => {
        read += l;
        return payload.slice(o, o + l);
      },
    };
    runToEnd(verifyFile(counting, spec, 1000));
    expect(read).toBe(3000);
    const longer = concat(payload, new Uint8Array([1, 2, 3]));
    expect(runToEnd(verifyFile(reader(longer), spec, 1000))).toBe('ok');
  });

  it('yields once per chunk, so the memory is one chunk', () => {
    const sizes: number[] = [];
    const watching: ReadEnv = {
      readChunk: (o, l) => {
        sizes.push(l);
        return payload.slice(o, o + l);
      },
    };
    const steps = verifyFile(watching, spec, 1000);
    let yields = 0;
    for (;;) {
      const next = steps.next();
      if (next.done) break;
      yields++;
    }
    expect(yields).toBe(3);
    expect(sizes).toEqual([1000, 1000, 1000]);
    const uneven: number[] = [];
    runToEnd(
      verifyFile(
        {
          readChunk: (o, l) => {
            uneven.push(l);
            return payload.slice(o, o + l);
          },
        },
        spec,
        1300
      )
    );
    expect(uneven).toEqual([1300, 1300, 400]);
  });
});

describe('eviction', () => {
  const entry = (family: string, version: string, bytes: number, lastUsed: number, inUse = false): VaultEntry => ({
    family,
    version,
    bytes,
    lastUsed,
    inUse,
  });
  const incoming = { family: 'sam2.1', version: 'large', bytes: 100 * MIB };
  const names = (plan: { evict: readonly VaultEntry[] }): string[] => plan.evict.map((e) => `${e.family}/${e.version}`);

  it('keeps two versions of a family, the incoming one included, evicting the least recently used', () => {
    expect(MAX_VERSIONS_PER_FAMILY).toBe(2);
    const entries = [
      entry('sam2.1', 'tiny', 40 * MIB, 5),
      entry('sam2.1', 'small', 40 * MIB, 3),
      entry('sam2.1', 'base', 40 * MIB, 9),
    ];
    const plan = planEviction(entries, incoming, 10 * 1024 * MIB);
    expect(names(plan)).toEqual(['sam2.1/small', 'sam2.1/tiny']);
    expect(plan.blocked).toBe(false);
  });

  it('evicts nothing when the family has room and the quota is ample', () => {
    const plan = planEviction(
      [entry('sam2.1', 'tiny', 40 * MIB, 5), entry('lama', 'big', 200 * MIB, 1)],
      incoming,
      10 * 1024 * MIB
    );
    expect(plan).toEqual({ evict: [], blocked: false });
    expect(planEviction([], incoming, 10 * 1024 * MIB)).toEqual({ evict: [], blocked: false });
  });

  it('never evicts a model that a session uses, and says so when that blocks', () => {
    const entries = [entry('sam2.1', 'tiny', 40 * MIB, 1, true), entry('sam2.1', 'small', 40 * MIB, 2, true)];
    const plan = planEviction(entries, incoming, 10 * 1024 * MIB);
    expect(plan).toEqual({ evict: [], blocked: true });
    const mixed = [entry('sam2.1', 'tiny', 40 * MIB, 1, true), entry('sam2.1', 'small', 40 * MIB, 2)];
    expect(names(planEviction(mixed, incoming, 10 * 1024 * MIB))).toEqual(['sam2.1/small']);
  });

  it('does not count or evict the version it is about to replace', () => {
    const entries = [entry('sam2.1', 'large', 100 * MIB, 1), entry('sam2.1', 'tiny', 40 * MIB, 2)];
    const plan = planEviction(entries, incoming, 10 * 1024 * MIB);
    expect(plan).toEqual({ evict: [], blocked: false });
  });

  it('frees space across families, least recently used first, when the quota is short', () => {
    const entries = [
      entry('lama', 'big', 200 * MIB, 4),
      entry('rmbg', 'v1', 80 * MIB, 2),
      entry('hq-sam', 'base', 150 * MIB, 3),
      entry('sam2.1', 'tiny', 40 * MIB, 1),
    ];
    const free = 100 * MIB + VAULT_HEADROOM_BYTES - 100 * MIB;
    const plan = planEviction(entries, incoming, free);
    expect(names(plan)).toEqual(['sam2.1/tiny', 'rmbg/v1']);
    expect(plan.blocked).toBe(false);
  });

  it('skips models in use when freeing space, and blocks when not enough can be freed', () => {
    const entries = [entry('rmbg', 'v1', 80 * MIB, 1, true), entry('lama', 'big', 20 * MIB, 2)];
    const plan = planEviction(entries, incoming, 0);
    expect(names(plan)).toEqual(['lama/big']);
    expect(plan.blocked).toBe(true);
    const roomy = planEviction(entries, incoming, 100 * MIB + VAULT_HEADROOM_BYTES - 20 * MIB);
    expect(names(roomy)).toEqual(['lama/big']);
    expect(roomy.blocked).toBe(false);
  });

  it('counts the bytes of the evicted family versions towards the space it needs', () => {
    const entries = [
      entry('sam2.1', 'tiny', 100 * MIB, 1),
      entry('sam2.1', 'small', 100 * MIB, 2),
      entry('lama', 'big', 300 * MIB, 3),
    ];
    const need = 100 * MIB + VAULT_HEADROOM_BYTES;
    const plan = planEviction(entries, incoming, need - 100 * MIB);
    expect(names(plan)).toEqual(['sam2.1/tiny']);
    expect(plan.blocked).toBe(false);
    const short = planEviction(entries, incoming, need - 100 * MIB - 1);
    expect(names(short)).toEqual(['sam2.1/tiny', 'sam2.1/small']);
  });

  it('stops freeing as soon as the space is exactly enough', () => {
    const entries = [
      entry('lama', 'big', 50 * MIB, 1),
      entry('rmbg', 'v1', 50 * MIB, 2),
      entry('hq-sam', 'base', 50 * MIB, 3),
    ];
    const need = 100 * MIB + VAULT_HEADROOM_BYTES;
    const plan = planEviction(entries, incoming, need - 50 * MIB);
    expect(names(plan)).toEqual(['lama/big']);
    expect(plan.blocked).toBe(false);
    const two = planEviction(entries, incoming, need - 100 * MIB);
    expect(names(two)).toEqual(['lama/big', 'rmbg/v1']);
    expect(two.blocked).toBe(false);
    const three = planEviction(entries, incoming, need - 150 * MIB);
    expect(names(three)).toEqual(['lama/big', 'rmbg/v1', 'hq-sam/base']);
    expect(three.blocked).toBe(false);
    expect(planEviction(entries, incoming, need - 150 * MIB - 1).blocked).toBe(true);
  });

  it('frees space by least recent use over everything left, the family being refilled included', () => {
    const entries = [
      entry('sam2.1', 'tiny', 10 * MIB, 1),
      entry('sam2.1', 'small', 10 * MIB, 2),
      entry('sam2.1', 'base', 10 * MIB, 3),
      entry('lama', 'big', 1000 * MIB, 4),
    ];
    const plan = planEviction(entries, incoming, 0, 3);
    expect(names(plan)).toEqual(['sam2.1/tiny', 'sam2.1/small', 'sam2.1/base', 'lama/big']);
    expect(plan.blocked).toBe(false);
    const enough = planEviction(entries, incoming, 100 * MIB + VAULT_HEADROOM_BYTES - 20 * MIB, 3);
    expect(names(enough)).toEqual(['sam2.1/tiny', 'sam2.1/small']);
  });

  it('takes the version limit and the headroom as parameters', () => {
    const entries = [entry('sam2.1', 'tiny', 10, 1), entry('sam2.1', 'small', 10, 2)];
    expect(names(planEviction(entries, incoming, 1e12, 3, 0))).toEqual([]);
    expect(names(planEviction(entries, incoming, 1e12, 1, 0))).toEqual(['sam2.1/tiny', 'sam2.1/small']);
    expect(planEviction([], incoming, 100 * MIB, 2, 0).blocked).toBe(false);
    expect(planEviction([], incoming, 100 * MIB - 1, 2, 0).blocked).toBe(true);
  });
});
