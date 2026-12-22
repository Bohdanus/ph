import { describe, expect, it } from 'vitest';

import { evaluateTopology, pinTopologySnapshot } from '../evaluate.ts';
import { migrateFlatLayers } from '../migrate.ts';
import type { TopologyResult } from '../types.ts';
import { validateTopology } from '../validate.ts';
import { doc } from './fixtures.ts';

const hostile = {
  [Symbol.toPrimitive](): never {
    throw new Error('conversion failed');
  },
};
const fail = (): never => {
  throw hostile;
};

function expectMalformed(result: TopologyResult<unknown>, context: string) {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('expected refusal');
  expect(result.refusals).toEqual([
    expect.objectContaining({ code: 'malformed', nodeId: null, detail: `${context}: unprintable thrown value` }),
  ]);
}

describe('topology refusal boundaries', () => {
  it('refuses hostile values without converting thrown values outside a guard', () => {
    expectMalformed(
      validateTopology(new Proxy({}, { get: fail, getPrototypeOf: fail, ownKeys: fail })),
      'document could not be read'
    );
    expectMalformed(
      migrateFlatLayers(
        {
          layer: {
            id: 'layer',
            visible: true,
            opacity: 1,
            blendMode: 'source-over',
            order: 0,
            pos: { x: 0, y: 0, width: 1, height: 1 },
            presentationBounds: null,
            operations: [],
          },
        },
        { contentOf: fail }
      ),
      'flat record could not be read'
    );
    expectMalformed(
      migrateFlatLayers(new Proxy({}, { ownKeys: fail }), { contentOf: fail }),
      'flat record could not be read'
    );
    expectMalformed(
      pinTopologySnapshot(new Proxy({} as Parameters<typeof pinTopologySnapshot>[0], { get: fail })),
      'pin input could not be read'
    );
    const pinned = pinTopologySnapshot({
      document: doc([]),
      frame: { x: 0, y: 0, width: 1, height: 1 },
      contents: {},
      masks: {},
    });
    if (!pinned.ok) throw new Error('expected valid empty snapshot');
    expectMalformed(
      evaluateTopology(pinned.value, {
        get scratchBudgetBytes(): number {
          return fail();
        },
      }),
      'snapshot could not be evaluated'
    );
    expect(evaluateTopology(pinned.value, { scratchBudgetBytes: 1024 }).ok).toBe(true);
  });

  it('preserves ordinary error details', () => {
    const result = validateTopology(
      new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('ordinary');
          },
          get() {
            throw new Error('ordinary');
          },
          ownKeys() {
            throw new Error('ordinary');
          },
        }
      )
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals[0].detail).toContain('Error: ordinary');
  });
});
