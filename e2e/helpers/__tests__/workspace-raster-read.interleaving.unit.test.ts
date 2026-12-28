import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeWorkspaceRaster, readReplacementWorkspaceRaster } from '../workspace-raster-read';

/**
 * The real helper against a fake page whose document keeps changing between reads, checked against an
 * independent statement of the contract:
 *
 * - one call is one page evaluation, so the geometry, the backing size and the paint identity it judges
 *   are one snapshot of the page, never a mix of two documents;
 * - the helper never encodes a backing that is not the target document, painted after the previous one;
 * - a wrong device pixel ratio and a failed paint are errors, never a pending answer;
 * - everything else that is not yet the target is reported as pending, with the numbers it saw.
 *
 * The world changes after every evaluation (as a replacement open does between polls). Heavier seed counts
 * can be requested with WORKSPACE_RASTER_SEEDS.
 */

type Target = { width: number; height: number; dpr: number; previousPaintCursor: string };

type Canvas = {
  width: number;
  height: number;
  source: string | undefined;
  cursor: string | undefined;
};

type World = {
  fitWidth: string | null;
  fitHeight: string | null;
  canvas: Canvas | null;
  dpr: number;
  token: number;
};

const CANVAS_SELECTOR = 'canvas[data-testid="workspace-canvas"]';

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Probe = {
  page: Page;
  encodes: { format: string | undefined; token: number }[];
  evaluations: number;
  selectors: string[];
  testIds: string[];
  targets: unknown[];
};

/** A page whose single workspace evaluation runs the helper's callback against `world`, then lets `advance` change it. */
function fakePage(world: World, advance: (world: World) => World): { probe: Probe; read: () => World } {
  let current = world;
  const probe: Probe = {
    page: undefined as unknown as Page,
    encodes: [],
    evaluations: 0,
    selectors: [],
    testIds: [],
    targets: [],
  };
  const evaluate = async (callback: (node: unknown, target: unknown) => unknown, target: unknown) => {
    probe.evaluations += 1;
    probe.targets.push(target);
    const snapshot = current;
    vi.stubGlobal('window', { devicePixelRatio: snapshot.dpr });
    const attributes: Record<string, string | null> = {
      'data-fit-document-width': snapshot.fitWidth,
      'data-fit-document-height': snapshot.fitHeight,
    };
    const canvas = snapshot.canvas && {
      width: snapshot.canvas.width,
      height: snapshot.canvas.height,
      dataset: { presentationPaintSource: snapshot.canvas.source, presentationPaintCursor: snapshot.canvas.cursor },
      toDataURL: (format?: string) => {
        probe.encodes.push({ format, token: snapshot.token });
        return `data:image/png;base64,TOKEN${snapshot.token}`;
      },
    };
    const workspace = {
      querySelector: (selector: string) => {
        probe.selectors.push(selector);
        return selector === CANVAS_SELECTOR ? (canvas ?? null) : null;
      },
      getAttribute: (name: string) => (name in attributes ? attributes[name] : null),
    };
    try {
      return callback(workspace, target);
    } finally {
      // The page keeps changing once the evaluation is over, as it does between two polls.
      current = advance(snapshot);
    }
  };
  probe.page = {
    getByTestId: (id: string) => {
      probe.testIds.push(id);
      return { evaluate };
    },
  } as unknown as Page;
  return { probe, read: () => current };
}

type Outcome =
  { kind: 'ready'; token: number } | { kind: 'pending'; fragments: string[] } | { kind: 'throws'; message: string };

/** The contract, restated without looking at the helper's code. */
function oracle(world: World, target: Target): Outcome {
  if (!Number.isInteger(world.dpr) || world.dpr < 1 || world.dpr !== target.dpr) {
    return { kind: 'throws', message: `Expected workspace DPR ${target.dpr}, received ${world.dpr}` };
  }
  const canvas = world.canvas;
  if (!canvas) return { kind: 'pending', fragments: ['workspace canvas is missing'] };
  if (canvas.source === 'failed') {
    return { kind: 'throws', message: `Workspace paint failed at cursor ${canvas.cursor ?? 'missing'}` };
  }
  const geometryIsTarget =
    world.fitWidth === String(target.width) &&
    world.fitHeight === String(target.height) &&
    canvas.width === target.width * world.dpr &&
    canvas.height === target.height * world.dpr;
  const paintIsCommitted = canvas.source === 'legacy' || canvas.source === 'durable';
  const paintIsNew = Boolean(canvas.cursor) && canvas.cursor !== target.previousPaintCursor;
  if (geometryIsTarget && paintIsCommitted && paintIsNew) return { kind: 'ready', token: world.token };
  return {
    kind: 'pending',
    fragments: [
      `document ${world.fitWidth ?? '?'}x${world.fitHeight ?? '?'}`,
      `backing ${canvas.width}x${canvas.height} at ${world.dpr}x`,
      `paint ${canvas.source ?? '?'} at cursor ${canvas.cursor ?? '?'}`,
    ],
  };
}

function settledWorld(target: Target, token: number): World {
  return {
    fitWidth: String(target.width),
    fitHeight: String(target.height),
    canvas: {
      width: target.width * target.dpr,
      height: target.height * target.dpr,
      source: 'durable',
      cursor: '0',
    },
    dpr: target.dpr,
    token,
  };
}

/** One step of a replacement open, or a corruption of it. Every kind is drawn from the seeded stream. */
function perturb(world: World, target: Target, random: () => number): World {
  const next: World = { ...world, canvas: world.canvas && { ...world.canvas }, token: world.token + 1 };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const oldWidth = String(target.width + 17);
  const oldHeight = String(target.height + 9);
  switch (Math.floor(random() * 16)) {
    case 0:
      next.fitWidth = String(target.width);
      break;
    case 1:
      next.fitHeight = String(target.height);
      break;
    case 2:
      next.fitWidth = pick([oldWidth, null, `0${target.width}`, `${target.width}.0`, ` ${target.width}`, '']);
      break;
    case 3:
      next.fitHeight = pick([oldHeight, null, `0${target.height}`, `${target.height}.0`, '']);
      break;
    case 4:
      if (next.canvas) next.canvas.width = target.width * target.dpr;
      break;
    case 5:
      if (next.canvas) next.canvas.height = target.height * target.dpr;
      break;
    case 6:
      if (next.canvas)
        next.canvas.width = pick([(target.width + 17) * target.dpr, target.width, target.height * target.dpr, 0]);
      break;
    case 7:
      if (next.canvas)
        next.canvas.height = pick([(target.height + 9) * target.dpr, target.height, target.width * target.dpr, 0]);
      break;
    case 8:
      if (next.canvas)
        next.canvas.source = pick(['legacy', 'durable', 'rendering', 'failed', undefined, '', 'Durable']);
      break;
    case 9:
      if (next.canvas) next.canvas.cursor = pick([target.previousPaintCursor, '0', '7', undefined, '', ' ']);
      break;
    case 10:
      next.canvas = next.canvas ? null : settledWorld(target, next.token).canvas;
      break;
    case 11:
      next.dpr = pick([target.dpr, target.dpr, target.dpr + 1, 1.5, 0, Math.max(1, target.dpr - 1)]);
      break;
    case 12:
      return settledWorld(target, next.token);
    case 13: {
      // A different document painted at the target size: the replaced one is still the previous cursor.
      const painted = settledWorld(target, next.token);
      if (painted.canvas) painted.canvas.cursor = target.previousPaintCursor;
      return painted;
    }
    case 14: {
      // The previous document at its own size with a fresh-looking paint.
      const old = settledWorld({ ...target, width: target.width + 17, height: target.height + 9 }, next.token);
      old.dpr = target.dpr;
      old.fitWidth = oldWidth;
      old.fitHeight = oldHeight;
      return old;
    }
    default:
      if (next.canvas) next.canvas.source = pick(['rendering', 'legacy', 'durable']);
  }
  return next;
}

function describeOutcome(outcome: Outcome) {
  return outcome.kind === 'ready'
    ? `ready token ${outcome.token}`
    : outcome.kind === 'throws'
      ? `throws "${outcome.message}"`
      : `pending ${outcome.fragments.join(' | ')}`;
}

async function poll(
  world: World,
  target: Target,
  advance: (world: World) => World,
  maxAttempts: number
): Promise<{ log: string[]; failures: string[]; attempts: number; ended: string }> {
  const { probe, read } = fakePage(world, advance);
  const log: string[] = [];
  const failures: string[] = [];
  let ended = 'exhausted';
  let attempts = 0;
  for (; attempts < maxAttempts; attempts += 1) {
    const before = read();
    const expected = oracle(before, target);
    const evaluationsBefore = probe.evaluations;
    const encodesBefore = probe.encodes.length;
    let actual: Outcome;
    try {
      const snapshot = await readReplacementWorkspaceRaster(probe.page, target);
      actual =
        snapshot.state === 'ready'
          ? { kind: 'ready', token: Number(/TOKEN(\d+)$/.exec(snapshot.dataUrl)?.[1]) }
          : { kind: 'pending', fragments: [snapshot.detail] };
    } catch (error) {
      actual = { kind: 'throws', message: (error as Error).message };
    }
    const label = `attempt ${attempts}: want ${describeOutcome(expected)}, got ${describeOutcome(actual)}`;
    if (probe.evaluations - evaluationsBefore !== 1)
      failures.push(`${label}: ${probe.evaluations - evaluationsBefore} evaluations`);
    const encoded = probe.encodes.slice(encodesBefore);
    if (expected.kind !== actual.kind) failures.push(label);
    else if (expected.kind === 'throws' && actual.kind === 'throws' && expected.message !== actual.message)
      failures.push(label);
    else if (expected.kind === 'pending' && actual.kind === 'pending') {
      const missing = expected.fragments.filter((fragment) => !actual.fragments[0]?.includes(fragment));
      if (missing.length) failures.push(`${label}: detail lacks ${missing.join(' | ')}`);
    } else if (expected.kind === 'ready' && actual.kind === 'ready' && expected.token !== actual.token)
      failures.push(label);
    if (expected.kind === 'ready') {
      if (encoded.length !== 1 || encoded[0]?.format !== 'image/png' || encoded[0]?.token !== before.token) {
        failures.push(`${label}: encoded ${JSON.stringify(encoded)}`);
      }
    } else if (encoded.length) failures.push(`${label}: encoded without a coherent target`);
    log.push(label);
    if (actual.kind !== 'pending') {
      ended = actual.kind;
      attempts += 1;
      break;
    }
  }
  if (probe.testIds.some((id) => id !== 'workspace-container')) failures.push(`wrong test id ${probe.testIds.join()}`);
  if (probe.selectors.some((selector) => selector !== CANVAS_SELECTOR))
    failures.push(`wrong selector ${probe.selectors.join()}`);
  if (probe.targets.some((passed) => passed !== target)) failures.push('the target was not passed through unchanged');
  return { log, failures, attempts, ended };
}

afterEach(() => vi.unstubAllGlobals());

const SEEDS = (() => {
  const configured = Number(process.env.WORKSPACE_RASTER_SEEDS);
  return Number.isInteger(configured) && configured > 0 ? configured : 400;
})();

describe('readReplacementWorkspaceRaster against a document that keeps changing', () => {
  it(`judges every one of ${SEEDS} seeded replacement timelines exactly as the contract does`, async () => {
    const failures: string[] = [];
    const ends = { ready: 0, throws: 0, exhausted: 0 };
    let polls = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = seededRandom(seed);
      const dpr = 1 + Math.floor(random() * 3);
      const target: Target = {
        width: 1 + Math.floor(random() * 96),
        height: 1 + Math.floor(random() * 96),
        dpr,
        previousPaintCursor: String(1 + Math.floor(random() * 4)),
      };
      // The previous document: its own size, painted at the previous cursor.
      const previous: World = {
        fitWidth: String(target.width + 17),
        fitHeight: String(target.height + 9),
        canvas: {
          width: (target.width + 17) * dpr,
          height: (target.height + 9) * dpr,
          source: 'durable',
          cursor: target.previousPaintCursor,
        },
        dpr,
        token: 0,
      };
      const result = await poll(previous, target, (world) => perturb(world, target, random), 40);
      polls += result.attempts;
      ends[result.ended as keyof typeof ends] += 1;
      if (result.failures.length && failures.length < 4) {
        failures.push(`seed ${seed}: ${result.failures.slice(0, 3).join(' || ')}`);
      }
    }
    expect(failures).toEqual([]);
    // The sweep must actually reach all three ways a poll can end, or it proves nothing.
    expect(ends.ready).toBeGreaterThan(SEEDS / 10);
    expect(ends.throws).toBeGreaterThan(SEEDS / 20);
    expect(polls).toBeGreaterThan(SEEDS * 2);
  });

  it('never reads the document and the backing in separate evaluations, even when the page changes in between', async () => {
    const target: Target = { width: 48, height: 32, dpr: 2, previousPaintCursor: '1' };
    // Alternating worlds: whichever evaluation sees one of them must judge it whole.
    const stale: World = {
      fitWidth: '800',
      fitHeight: '600',
      canvas: { width: 96, height: 64, source: 'durable', cursor: '0' },
      dpr: 2,
      token: 1,
    };
    const fresh = settledWorld(target, 2);
    let flip = 0;
    const { probe } = fakePage(stale, () => (flip++ % 2 === 0 ? fresh : stale));
    const first = await readReplacementWorkspaceRaster(probe.page, target);
    expect(first.state).toBe('pending');
    expect(probe.evaluations).toBe(1);
    const second = await readReplacementWorkspaceRaster(probe.page, target);
    expect(second).toEqual({ state: 'ready', dataUrl: 'data:image/png;base64,TOKEN2' });
    expect(probe.evaluations).toBe(2);
    expect(probe.encodes).toEqual([{ format: 'image/png', token: 2 }]);
  });
});

describe('readReplacementWorkspaceRaster edge states', () => {
  const target: Target = { width: 48, height: 32, dpr: 2, previousPaintCursor: '1' };
  const attempt = async (world: World) => {
    const { probe } = fakePage(world, (w) => w);
    return readReplacementWorkspaceRaster(probe.page, target).then(
      (snapshot) => ({ snapshot, encodes: probe.encodes.length }),
      (error: Error) => ({ error, encodes: probe.encodes.length })
    );
  };

  it('accepts a legacy paint as well as a durable one once the cursor has moved', async () => {
    const world = settledWorld(target, 5);
    world.canvas!.source = 'legacy';
    expect(await attempt(world)).toMatchObject({ snapshot: { state: 'ready' }, encodes: 1 });
  });

  it.each([
    ['no cursor', undefined],
    ['an empty cursor', ''],
    ['the previous document cursor', '1'],
  ])('keeps waiting with %s even though geometry and paint source agree', async (_label, cursor) => {
    const world = settledWorld(target, 5);
    world.canvas!.cursor = cursor;
    expect(await attempt(world)).toMatchObject({ snapshot: { state: 'pending' }, encodes: 0 });
  });

  it('judges a non-square target on each axis separately', async () => {
    const swappedBacking = settledWorld(target, 5);
    swappedBacking.canvas = { ...swappedBacking.canvas!, width: 32 * 2, height: 48 * 2 };
    expect(await attempt(swappedBacking)).toMatchObject({ snapshot: { state: 'pending' }, encodes: 0 });
    const swappedFit = settledWorld(target, 5);
    swappedFit.fitWidth = '32';
    swappedFit.fitHeight = '48';
    expect(await attempt(swappedFit)).toMatchObject({ snapshot: { state: 'pending' }, encodes: 0 });
  });

  it('names a missing fit attribute and a missing paint identity with question marks', async () => {
    const world = settledWorld(target, 5);
    world.fitWidth = null;
    world.fitHeight = null;
    world.canvas!.source = undefined;
    world.canvas!.cursor = undefined;
    const result = await attempt(world);
    expect(result).toMatchObject({
      snapshot: { state: 'pending', detail: expect.stringContaining('document ?x?') },
      encodes: 0,
    });
    expect(result).toMatchObject({ snapshot: { detail: expect.stringContaining('paint ? at cursor ?') } });
  });

  it('only looks for the workspace canvas by its own test id', async () => {
    const { probe } = fakePage(settledWorld(target, 5), (w) => w);
    await readReplacementWorkspaceRaster(probe.page, target);
    expect(probe.selectors).toEqual([CANVAS_SELECTOR]);
    expect(probe.testIds).toEqual(['workspace-container']);
  });

  it('throws on a failed paint before anything else about the geometry is judged, and says the cursor is missing', async () => {
    const stale: World = {
      fitWidth: '800',
      fitHeight: '600',
      canvas: { width: 10, height: 10, source: 'failed', cursor: undefined },
      dpr: 2,
      token: 3,
    };
    expect(await attempt(stale)).toMatchObject({
      error: { message: 'Workspace paint failed at cursor missing' },
      encodes: 0,
    });
  });

  it('judges the device pixel ratio before it looks for the canvas', async () => {
    const world = settledWorld(target, 5);
    world.canvas = null;
    world.dpr = 1;
    expect(await attempt(world)).toMatchObject({
      error: { message: 'Expected workspace DPR 2, received 1' },
      encodes: 0,
    });
  });

  it.each([1.5, 0.5, 0])('refuses a target ratio of %s even when the window agrees with it', async (ratio) => {
    const odd: Target = { ...target, dpr: ratio };
    const world = settledWorld({ ...odd, dpr: 1 }, 5);
    world.dpr = ratio;
    const { probe } = fakePage(world, (w) => w);
    await expect(readReplacementWorkspaceRaster(probe.page, odd)).rejects.toThrow(
      `Expected workspace DPR ${ratio}, received ${ratio}`
    );
    expect(probe.encodes).toEqual([]);
  });
});

describe('decodeWorkspaceRaster input discipline', () => {
  it.each([
    ['a jpeg data URL', 'data:image/jpeg;base64,AAAA'],
    ['text before the data URL', 'x data:image/png;base64,AAAA'],
    ['text after the base64', 'data:image/png;base64,AAAA!'],
    ['a trailing newline', 'data:image/png;base64,AAAA\n'],
    ['a non-base64 PNG data URL', 'data:image/png,AAAA'],
    ['an empty payload', 'data:image/png;base64,'],
  ])('refuses %s with the base64 PNG message, before any decoding', async (_label, dataUrl) => {
    await expect(decodeWorkspaceRaster(dataUrl)).rejects.toThrow('Workspace canvas did not return a base64 PNG');
  });

  it('reads the payload as base64, with or without padding', async () => {
    const fixture = await readFile(new URL('../../fixtures/split-half-red-blue.png', import.meta.url));
    const decoded = await decodeWorkspaceRaster(`data:image/png;base64,${fixture.toString('base64')}`);
    expect(decoded).toMatchObject({ width: 64, height: 64 });
    expect([...decoded.data.slice(0, 4)]).toEqual([255, 0, 0, 255]);

    // Bytes after the PNG end make the base64 text carry padding. Whatever the decoder then says, the helper must
    // have read the text as base64 and passed it on, so the answer is never the malformed-input message.
    const trailing = Buffer.concat([fixture, Buffer.alloc(fixture.length % 3 === 1 ? 1 : 2)]);
    expect(trailing.toString('base64')).toMatch(/=$/);
    const outcome = await decodeWorkspaceRaster(`data:image/png;base64,${trailing.toString('base64')}`).then(
      (raster) => `decoded ${raster.width}x${raster.height}`,
      (error: Error) => error.message
    );
    expect(outcome).not.toBe('Workspace canvas did not return a base64 PNG');
  });
});
