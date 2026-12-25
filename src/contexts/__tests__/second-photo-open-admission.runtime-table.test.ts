/**
 * PLACE IN: src/contexts/__tests__/second-photo-open-admission.runtime-table.test.ts (no registration needed under src/).
 *
 * Add Photo admission against the browser it runs in, as a table over every combination of the live display ratio,
 * the reviewed one, the runtime observer's answer, and what changes while the file header is being read or after the
 * grant. The expected answer is a three-line rule written here, not read from the module:
 *   admitted  <=>  the live ratio is a positive number, the observer names a runtime, nothing observed changed
 *                  between the two reads, and the live ratio is EXACTLY the reviewed one.
 * The judgement of the profile itself is replaced (it has its own suite) but records what runtime it was asked about,
 * so that "the runtime the decision is bound to is the one that was seen, never the one the evidence declares" is
 * checked on every admitted row.
 *
 * Kills: the observer being skipped or its failure being read as success; a ratio comparison that is loose, one-sided or
 * skipped; reading the ratio only once; a runtime kept by reference so an observer that edits it in place goes unseen;
 * binding the plan to the evidence's own runtime; reserving before refusing; `isCurrent` ignoring the runtime or the ratio.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const judged = vi.hoisted(() => ({ asked: [] as unknown[] }));
vi.mock('../../engine/memory/decode-profile-qualification.ts', () => ({
  qualifyDecodePlan: (request: { observedRuntime: unknown }) => {
    judged.asked.push(request.observedRuntime);
    // Enough for the 3 x 2 raster and its four staged canvases at the largest ratio in the table, 3.
    const phases = [{ phase: 'surface-stage', bytes: 888 }];
    return { kind: 'qualified', plan: { finalBytes: 24, rgba8FloorBytes: 24, peakExtraBytes: 864, phases } };
  },
}));

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { QualificationRuntime } from '../../engine/memory/decode-profile-qualification.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  installSecondPhotoDecodeEvidence,
  reserveSecondPhotoOpen,
  type SecondPhotoDecodeEvidence,
} from '../second-photo-open-admission.ts';

const BUDGET = 1024;
const RAW: QualificationRuntime = {
  browserName: 'chromium',
  browserVersion: '131.0.0.0',
  build: 'build-1',
  backend: 'webgl2',
  decoderPath: 'blob-url-image',
};
const DECLARED: QualificationRuntime = { ...RAW, build: 'declared-by-the-evidence-and-never-seen' };

/** The signature and IHDR of a 3x2 RGBA PNG. */
const HEADER = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0, 157, 116, 102,
  26,
]);

const evidenceAt = (devicePixelRatio: number) =>
  ({
    profile: { devicePixelRatio },
    qualification: {
      claimsUpperBound: true,
      requiredPhases: ['surface-stage', 'document-publication', 'retained-workspace'],
      runtime: DECLARED,
    },
    receipts: [],
    runtime: DECLARED,
  }) as unknown as SecondPhotoDecodeEvidence;

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

let ledger: WorkspaceMemoryLedger;
const setRatio = (ratio: unknown) =>
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: ratio });

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
  ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  judged.asked.length = 0;
  setRatio(1);
});
afterEach(() => {
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
  setRatio(1);
});

type Observer = 'named' | 'null' | 'throws' | 'edited-in-place' | 'different-keys';
type Change =
  'none' | 'ratio-in-header' | 'runtime-in-header' | 'ratio-after' | 'runtime-after' | 'observer-lost-after';

const RATIOS: unknown[] = [1, 1.25, 1.5, 2, 3, 0.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined, '2'];
const REVIEWED = [1, 1.25, 1.5, 2, 3, Number.NaN, 0, -1, Number.POSITIVE_INFINITY];
const OBSERVERS: Observer[] = ['named', 'null', 'throws', 'edited-in-place', 'different-keys'];
const CHANGES: Change[] = [
  'none',
  'ratio-in-header',
  'runtime-in-header',
  'ratio-after',
  'runtime-after',
  'observer-lost-after',
];

function reference(live: unknown, reviewed: number, observer: Observer, change: Change) {
  const readable = typeof live === 'number' && Number.isFinite(live) && live > 0;
  const named = observer === 'named';
  // "edited in place" and "different keys" are answers that differ from one read to the next: seen as a change.
  const steady = observer === 'named';
  const sameInHeader = change !== 'ratio-in-header' && change !== 'runtime-in-header';
  const ratioMatches = readable && live === reviewed;
  const admitted = readable && named && steady && sameInHeader && ratioMatches;
  const currentAfter = change === 'none' && admitted;
  return { admitted, currentAfter, named, readable };
}

describe('the second-photo admission table', () => {
  it('admits exactly the rows the rule admits, and keeps nothing charged for the rest', async () => {
    const random = rng(20261225);
    let admitted = 0;
    let rows = 0;
    for (const live of RATIOS) {
      for (const reviewed of REVIEWED) {
        for (const observer of OBSERVERS) {
          for (const change of CHANGES) {
            // Every row with a chance of being admitted, and a seeded third of the rest.
            const expected = reference(live, reviewed, observer, change);
            const interesting = expected.admitted || (live === reviewed && observer === 'named') || random() < 0.34;
            if (!interesting) continue;
            rows += 1;
            const label = `live ${String(live)}, reviewed ${reviewed}, observer ${observer}, change ${change}`;

            judged.asked.length = 0;
            ledger = new WorkspaceMemoryLedger(BUDGET);
            setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
            setRatio(live);
            const shared: Record<string, string> = { ...RAW };
            let reads = 0;
            let lost = false;
            let phase: 'header' | 'after' = 'header';
            const observe = (): QualificationRuntime | null => {
              reads += 1;
              if (lost) return null;
              if (observer === 'null') return null;
              if (observer === 'throws') throw new Error('no runtime');
              if (observer === 'edited-in-place') {
                // The same object each time, edited between reads.
                shared.build = `build-${reads}`;
                return shared as unknown as QualificationRuntime;
              }
              if (observer === 'different-keys')
                return (reads % 2 ? RAW : { ...RAW, extra: 'x' }) as unknown as QualificationRuntime;
              return {
                ...RAW,
                ...(change === 'runtime-in-header' && phase === 'header' && reads > 1 ? { build: 'changed' } : {}),
                ...(change === 'runtime-after' && phase === 'after' ? { build: 'changed-after' } : {}),
              };
            };
            installSecondPhotoDecodeEvidence(evidenceAt(reviewed), observe);
            const file = {
              name: 'b.png',
              size: HEADER.length,
              slice: () => ({
                arrayBuffer: async () => {
                  if (change === 'ratio-in-header') setRatio(typeof live === 'number' && live === 2 ? 3 : 2);
                  return HEADER.slice().buffer;
                },
              }),
            } as unknown as File;

            const result = await reserveSecondPhotoOpen(file);
            expect(result.ok, label).toBe(expected.admitted);
            if (!result.ok) {
              expect(ledger.snapshot().availableBytes, `nothing charged: ${label}`).toBe(BUDGET);
              continue;
            }
            admitted += 1;
            // The decision is bound to the runtime that was seen, not to the one the evidence declares.
            expect(judged.asked, label).toHaveLength(1);
            expect(judged.asked[0], label).toMatchObject({ build: 'build-1' });
            expect(judged.asked[0], label).not.toMatchObject({ build: DECLARED.build });
            expect(ledger.snapshot().availableBytes, label).toBe(BUDGET - 888);

            phase = 'after';
            if (change === 'ratio-after') setRatio(typeof live === 'number' && live === 2 ? 3 : 2);
            if (change === 'observer-lost-after') lost = true;
            expect(result.isCurrent(), `isCurrent: ${label}`).toBe(expected.currentAfter);
            result.pending.fail();
            result.scratch?.drained();
            expect(ledger.snapshot().availableBytes, `released: ${label}`).toBe(BUDGET);
          }
        }
      }
    }
    // The table is not vacuous: five reviewable ratios, each admitted under the four changes that only come after the grant,
    // and the many other rows refused.
    expect(admitted).toBe(5 * 4);
    expect(rows).toBeGreaterThan(admitted * 2);
  });

  it('refuses a ratio of 1 reviewed on a display of 2, and a ratio of 2 reviewed on a display of 1, by name', async () => {
    for (const [reviewed, live] of [
      [1, 2],
      [2, 1],
      [1, 1.0000001],
    ] as const) {
      setRatio(live);
      installSecondPhotoDecodeEvidence(evidenceAt(reviewed), () => ({ ...RAW }));
      const result = await reserveSecondPhotoOpen({
        name: 'b.png',
        size: HEADER.length,
        slice: () => ({ arrayBuffer: async () => HEADER.slice().buffer }),
      } as unknown as File);
      if (result.ok) throw new Error(`admitted live ${live} reviewed ${reviewed}`);
      expect(result.message).toContain('pixel ratio');
      expect(ledger.snapshot().availableBytes).toBe(BUDGET);
    }
  });

  it('reads the ratio from the window each time, so a ratio that is still the reviewed one after a change away and back is admitted', async () => {
    installSecondPhotoDecodeEvidence(evidenceAt(2), () => ({ ...RAW }));
    setRatio(1);
    setRatio(2);
    const result = await reserveSecondPhotoOpen({
      name: 'b.png',
      size: HEADER.length,
      slice: () => ({ arrayBuffer: async () => HEADER.slice().buffer }),
    } as unknown as File);
    if (!result.ok) throw new Error(result.message);
    expect(result.isCurrent()).toBe(true);
    setRatio(1);
    expect(result.isCurrent()).toBe(false);
    setRatio(2);
    expect(result.isCurrent()).toBe(true);
    result.pending.fail();
    result.scratch?.drained();
  });
});
