// PEWORK-2332: do long string keys make Map operations expensive for materialization keys?
//
//   node --expose-gc scripts/bench-materialization-long-keys.mjs [--json=out.json] [--repeats=7] [--chrome]
//
// Node 24 (it type-strips the imported `src` files). `--chrome` also runs the synthetic part in the installed
// Google Chrome through Playwright. A measurement tool only: it asserts its controls and no timing.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { AssetRegistry } from '../src/contexts/asset-registry.ts';
import { replayDurableDocument } from '../src/contexts/durable-replay.ts';
import { legacyHistoryToDurable } from '../src/contexts/history-adapter.ts';
import { createMaterializationKey, nestedMaterializationKeys } from '../src/contexts/materialization.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../src/util/constants.ts';

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const REPEATS = Number(option('repeats') ?? 7);
const MODELLED = [
  'src/contexts/materialization.ts',
  'src/contexts/asset-registry.ts',
  'src/contexts/outgoing-photo-census.ts',
  'src/contexts/materialization-key-interner.ts',
];

// Self-contained: `--chrome` serialises this function into the page.
function runSynthetic({ repeats, seed }) {
  const MiB = 1024 * 1024;
  const TRIAL_MS = 1000;
  // Bounds the strings a cohort keeps; the decoded string each one is cut from is garbage at once.
  const STRING_CAP = 32 * MiB;
  const now = () => performance.now();
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const shuffle = (list) => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  };
  const check = (ok, what) => {
    if (!ok) throw new Error(`control failed: ${what}`);
  };

  // Every "fresh" string is decoded, cut in two, concatenated and flattened (`charCodeAt`), so it is a new flat
  // string with no cached hash. A bare TextDecoder result is not enough: in Chrome the first Map lookup of one
  // costs the same as the next. `hitAgain` repeats the first lookup on the same string to show the difference.
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const filler = encoder.encode('{"x":412,"y":300},'.repeat(4000));
  const bufferFor = (length, id, differ) => {
    const bytes = new Uint8Array(length);
    for (let at = 0; at < length; at += filler.length) bytes.set(filler.subarray(0, length - at), at);
    bytes.set(encoder.encode(String(id).padStart(8, '0')), differ === 'head' ? 0 : length - 8);
    return bytes;
  };

  const freshString = (bytes) => {
    const decoded = decoder.decode(bytes);
    const half = decoded.length >> 1;
    const joined = decoded.slice(0, half) + decoded.slice(half);
    joined.charCodeAt(0);
    return joined;
  };

  const cohorts = [];
  const skipped = [];
  for (const length of [1024, 8192, 16383, 16384, 32768, 65536]) {
    for (const entries of [64, 256, 1024]) {
      for (const lengths of ['same', 'mixed']) {
        for (const differ of ['tail', 'head']) {
          const probes = Math.max(64, Math.min(1024, Math.floor((4 * MiB) / length)));
          const chars = (entries + 3 * probes) * (length + (lengths === 'mixed' ? entries : 0));
          const cohort = { length, entries, lengths, differ, probes };
          (chars <= STRING_CAP ? cohorts : skipped).push(cohort);
        }
      }
    }
  }

  // Runs `step(i)` up to `count` times; stops a trial at 1 s and reports how far it got.
  const timed = (count, step) => {
    const start = now();
    let done = 0;
    while (done < count) {
      step(done);
      done += 1;
      if ((done & 15) === 0 && now() - start > TRIAL_MS) break;
    }
    return { nsPerOp: done ? ((now() - start) * 1e6) / done : null, done, capped: done < count };
  };

  const trial = ({ length, entries, lengths, differ, probes }) => {
    const size = (id) => length + (lengths === 'mixed' ? id % entries : 0);
    // The probes are spread evenly over the stored keys, in random order.
    const targets = shuffle(Array.from({ length: probes }, (_, i) => Math.floor((i * entries) / probes)));
    // Byte buffers are built outside the timings; only the string creation is timed.
    const storedBytes = Array.from({ length: entries }, (_, id) => bufferFor(size(id), id, differ));
    const keys = new Array(entries);
    const result = {};
    result.construct = timed(entries, (i) => {
      keys[i] = freshString(storedBytes[i]);
    });
    const built = result.construct.done;
    const map = new Map();
    result.insert = timed(built, (i) => map.set(keys[i], i));
    const stored = result.insert.done;
    check(map.size === stored, 'distinct keys');
    const usable = targets.filter((id) => id < stored);
    const copies = () => usable.map((id) => freshString(storedBytes[id]));

    let wrong = 0;
    const hitCopies = copies();
    result.hitFresh = timed(usable.length, (i) => {
      if (map.get(hitCopies[i]) !== usable[i]) wrong += 1;
    });
    result.hitAgain = timed(usable.length, (i) => {
      if (map.get(hitCopies[i]) !== usable[i]) wrong += 1;
    });
    const storedProbes = usable.map((id) => keys[id]);
    result.hitCached = timed(usable.length * 4, (i) => {
      if (map.get(storedProbes[i % usable.length]) !== usable[i % usable.length]) wrong += 1;
    });
    const absent = Array.from({ length: probes }, (_, i) =>
      freshString(bufferFor(size(entries + i), entries + i, differ))
    );
    result.missFresh = timed(probes, (i) => {
      if (map.get(absent[i]) !== undefined) wrong += 1;
    });
    // The interner's hit path: look up a rebuilt key, delete it, set it again (`internNestedKey`).
    const moveCopies = copies();
    result.deleteReinsert = timed(usable.length, (i) => {
      const value = map.get(moveCopies[i]);
      if (value !== usable[i] || !map.delete(moveCopies[i])) wrong += 1;
      map.set(moveCopies[i], value);
    });
    let seen = 0;
    const passes = Math.ceil(100_000 / Math.max(1, stored));
    const iteration = timed(passes, () => {
      for (const key of map.keys()) seen += key.length > 0 ? 1 : 0;
    });
    result.iterate = { nsPerOp: iteration.nsPerOp / stored, done: iteration.done * stored, capped: iteration.capped };
    check(wrong === 0, 'lookup results');
    check(map.size === stored && seen === iteration.done * stored, 'entry count');
    return result;
  };

  // Warm-up, discarded.
  for (let i = 0; i < 20; i++) {
    for (const lengths of ['same', 'mixed']) trial({ length: 1024, entries: 64, lengths, differ: 'tail', probes: 64 });
  }
  const raw = cohorts.map(() => []);
  const order = shuffle(cohorts.flatMap((_, index) => Array.from({ length: repeats }, () => index)));
  for (const index of order) {
    globalThis.gc?.();
    raw[index].push(trial(cohorts[index]));
  }

  const median = (values) => {
    const sorted = values.filter((v) => v !== null).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  };
  const rows = cohorts.map((cohort, index) => {
    const row = { ...cohort };
    for (const op of Object.keys(raw[index][0])) row[op] = Math.round(median(raw[index].map((t) => t[op].nsPerOp)));
    row.cappedOps = [...new Set(raw[index].flatMap((t) => Object.keys(t).filter((op) => t[op].capped)))];
    return row;
  });
  return { rows, skipped, raw: cohorts.map((cohort, index) => ({ ...cohort, repeats: raw[index] })) };
}

// A small document through the real history adapter, reducer, key builder and asset registry.
async function runReal({ name, pointsPerStroke, fractional, edits }) {
  const documentId = `bench-${name}`;
  const size = { width: 800, height: 600 };
  const pos = { x: 0, y: 0, ...size };
  const ids = ['background', 'paint', 'top'];
  const layers = Object.fromEntries(
    ids.map((id, order) => [
      id,
      {
        ...{ id, name: id, isBedrock: false, tmpCanvas: null, bitmap: null, visible: true, opacity: 1 },
        ...{ locked: false, blendMode: 'source-over', order, pos, presentationBounds: null, operations: [] },
        source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
      },
    ])
  );
  const coordinate = (value) => (fractional ? value + 1 / 3 : Math.round(value));
  const points = (edit) =>
    Array.from({ length: pointsPerStroke }, (_, i) => ({
      x: coordinate(20 + ((i * 3 + edit * 17) % 700)),
      y: coordinate(300 + 200 * Math.sin((i + edit) / 20)),
    }));
  // Every fourth edit is a Sample All Layers smudge on the top layer; the others paint the lower two in turn.
  const strokes = Array.from({ length: edits }, (_, edit) => {
    const sample = edit % 4 === 3;
    const args = sample
      ? {
          ...{ toolName: 'smudge', size: 10, hardness: 100, strength: 80, algorithm: 2 },
          ...{ points: points(edit), layerBounds: pos, documentBounds: pos, sampleAllLayers: true },
        }
      : { toolName: edit % 2 ? 'pencil' : 'brush', alpha: 1, color: '#000000', lineWidth: 5, points: points(edit) };
    return { id: `s${edit}`, actionName: TOOL_ACTION, layerId: sample ? 'top' : ids[edit % 2], args };
  });
  const open = {
    id: 'open',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId: 'background',
    documentSource: { layers, size, frame: pos },
  };
  const registry = new AssetRegistry();
  const { document, diagnostics } = legacyHistoryToDurable([open, ...strokes], { documentId, registry });
  if (diagnostics.length || document.history.length !== edits) {
    throw new Error(`control failed: every stroke must replay durably: ${JSON.stringify(diagnostics[0])}`);
  }
  const generation = registry.getDocumentGeneration(documentId);
  const requestAt = (replay, revision) => ({
    ...{ documentId, baselineAssetGeneration: generation, operationSetRevision: revision },
    ...{ assetRegistry: registry, pixelGridFrame: replay.frame },
  });
  const materialize = async (key) => {
    const lease = await registry.materialize({
      ...{ key, documentId, expectedDocumentGeneration: generation },
      producer: async () => ({ width: 1, height: 1, close() {} }),
    });
    lease.release();
  };

  let replay;
  let request;
  const nestedBefore = new Set(nestedMaterializationKeys());
  for (let cursor = 0; cursor < document.history.length; cursor++) {
    replay = replayDurableDocument(document, cursor);
    request = requestAt(replay, cursor);
    for (const id of ids) await materialize(createMaterializationKey(replay.layers[id], request));
  }
  const cache = registry.censusHoldings().cache.filter((entry) => entry.documentId === documentId);
  const nested = nestedMaterializationKeys().filter((key) => !nestedBefore.has(key));
  const current = ids.map((id) => replay.layers[id]);
  const build = () => current.map((layer) => createMaterializationKey(layer, request));
  const wrap = (key) => JSON.stringify(['document', key, documentId, generation]);

  const samples = { buildKeys: [], registryHit: [], wrapKey: [], mapHit: [], internerHit: [], censusStrings: [] };
  const time = async (bucket, count, body) => {
    const start = performance.now();
    await body();
    bucket.push(((performance.now() - start) * 1000) / count);
  };
  const registryMap = new Map(cache.map((entry, index) => [entry.cacheKey, index]));
  const interner = new Map(nested.map((key, index) => [key, index]));
  // `Walk.string` in the census: one Map keyed by value over every cache key and interned key.
  const censusInput = [...nested, ...cache.flatMap((entry) => [entry.key, entry.cacheKey])];
  const decoder = new TextDecoder();
  const nestedBytes = nested.map((key) => new TextEncoder().encode(key));
  const WARMUP = 10;
  for (let repeat = -WARMUP; repeat < REPEATS * 3; repeat++) {
    const keep = repeat >= 0;
    const bucket = (name) => (keep ? samples[name] : []);
    let built;
    await time(bucket('buildKeys'), ids.length, () => {
      built = build();
    });
    await time(bucket('registryHit'), ids.length, async () => {
      for (const key of built) await materialize(key);
    });
    const again = build();
    let wrapped;
    await time(bucket('wrapKey'), ids.length, () => {
      wrapped = again.map(wrap);
    });
    let hits = 0;
    await time(bucket('mapHit'), ids.length, () => {
      for (const key of wrapped) if (registryMap.has(key)) hits += 1;
    });
    if (hits !== ids.length) throw new Error('control failed: rebuilt real keys must hit');
    const copies = nestedBytes.map((bytes) => decoder.decode(bytes));
    await time(bucket('internerHit'), Math.max(1, copies.length), () => {
      for (const key of copies) {
        const id = interner.get(key);
        if (id === undefined || !interner.delete(key)) throw new Error('control failed: interner hit');
        interner.set(key, id);
      }
    });
    await time(bucket('censusStrings'), 1, () => {
      const strings = new Map();
      for (const key of censusInput) if (!strings.has(key)) strings.set(key, 'workspace');
    });
  }

  const medianUs = Object.fromEntries(
    Object.entries(samples).map(([op, values]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return [op, Number(sorted[Math.floor(sorted.length / 2)].toFixed(2))];
    })
  );
  const describe = (keys) => {
    const lengths = keys.map((key) => key.length).sort((a, b) => a - b);
    // Keys over 16383 code units that share a length are the ones V8 puts in one hash chain.
    const groups = new Map();
    for (const key of keys.filter((k) => k.length > 16383))
      groups.set(key.length, [...(groups.get(key.length) ?? []), key]);
    const largest = [...groups.values()].sort((a, b) => b.length - a.length)[0] ?? [];
    const firstDifference = largest.slice(1).map((key) => {
      let i = 0;
      while (key[i] === largest[0][i]) i++;
      return i;
    });
    return {
      count: keys.length,
      totalCodeUnits: lengths.reduce((sum, length) => sum + length, 0),
      min: lengths[0] ?? 0,
      median: lengths[Math.floor(lengths.length / 2)] ?? 0,
      max: lengths.at(-1) ?? 0,
      over16383: lengths.filter((l) => l > 16383).length,
      largestSameLengthOver16383: largest.length,
      firstDifferenceAt: firstDifference.length ? [Math.min(...firstDifference), Math.max(...firstDifference)] : null,
    };
  };
  return {
    ...{ name, pointsPerStroke, fractional, edits },
    cacheKeys: describe(cache.map((entry) => entry.cacheKey)),
    internedKeys: describe(nested),
    medianUs,
    rawUs: samples,
  };
}

async function runChrome(config) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    // Cross-origin isolation gives the finer `performance.now`. The request is answered here, never sent.
    await page.route('https://bench.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
        body: '<!doctype html>',
      })
    );
    await page.goto('https://bench.test/');
    const result = await page.evaluate(`(${runSynthetic.toString()})(${JSON.stringify(config)})`);
    return { version: browser.version(), ...result };
  } finally {
    await browser.close();
  }
}

// Medians in ns per operation; `x1K` is the ratio to the 1K cohort of the same shape.
function printTable(title, { rows, skipped }) {
  const ops = ['construct', 'insert', 'hitFresh', 'hitAgain', 'hitCached', 'missFresh', 'deleteReinsert', 'iterate'];
  console.log(`\n${title}: median ns per operation (x1K = ratio to the 1024-character cohort of the same shape)`);
  console.log(['length', 'n', 'lengths', 'differ', ...ops, 'hitFresh x1K', 'insert x1K', 'capped'].join('\t'));
  for (const row of rows) {
    const base = rows.find(
      (r) => r.length === 1024 && r.entries === row.entries && r.lengths === row.lengths && r.differ === row.differ
    );
    const ratio = (op) => (row[op] / base[op]).toFixed(1);
    console.log(
      [
        ...[row.length, row.entries, row.lengths, row.differ, ...ops.map((op) => row[op])],
        ...[ratio('hitFresh'), ratio('insert'), row.cappedOps.join(',') || '-'],
      ].join('\t')
    );
  }
  console.log(
    `skipped by the 32 MiB cap: ${skipped.map((s) => `${s.length}x${s.entries}/${s.lengths}/${s.differ}`).join(' ')}`
  );
}

const git = (...args) =>
  execFileSync('git', args, { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' }).trim();
const environment = {
  node: process.versions.node,
  v8: process.versions.v8,
  platform: `${process.platform}-${process.arch}`,
  exposedGc: typeof globalThis.gc === 'function',
  head: git('rev-parse', 'HEAD'),
  blobs: Object.fromEntries(MODELLED.map((path) => [path, git('hash-object', path)])),
};
console.log(JSON.stringify(environment, null, 2));

const heapBefore = process.memoryUsage().heapUsed;
const real = [];
for (const profile of [
  { name: 'short-strokes', pointsPerStroke: 60, fractional: false, edits: 12 },
  { name: 'long-strokes', pointsPerStroke: 400, fractional: false, edits: 40 },
  { name: 'long-fractional', pointsPerStroke: 400, fractional: true, edits: 40 },
]) {
  real.push(await runReal(profile));
}
console.log('\nReal documents (key lengths in code units; times are median us per key, census per pass)');
for (const { rawUs: _rawUs, ...sample } of real) console.log(JSON.stringify(sample));

const config = { repeats: REPEATS, seed: 2332 };
const synthetic = runSynthetic(config);
printTable(`Node ${environment.node}, V8 ${environment.v8}`, synthetic);

globalThis.gc?.();
const memory = {
  heapUsedBeforeMiB: Math.round(heapBefore / 1048576),
  heapUsedAfterMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
  maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
};
console.log(`\nmemory: ${JSON.stringify(memory)}`);

let chrome;
if (process.argv.includes('--chrome')) {
  chrome = await runChrome(config);
  printTable(`Chrome ${chrome.version}`, chrome);
}

const json = option('json');
if (json) {
  writeFileSync(json, JSON.stringify({ environment, memory, real, synthetic, chrome }));
  console.log(`\nraw results: ${json}`);
}
