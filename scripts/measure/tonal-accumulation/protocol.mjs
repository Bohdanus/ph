// Expands protocol.json into the cases to perform. A stroke runs along the middle of one fixture stripe.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const protocol = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'protocol.json'), 'utf8')
);

export const STRIPE_HEIGHT = 75;
export const rowCentre = (row) => row * STRIPE_HEIGHT + Math.floor(STRIPE_HEIGHT / 2);

/** Where a gesture presses and moves, and the pixels that are measured. */
const geometry = (gesture, row) => {
  const y = rowCentre(row);
  if (gesture.type === 'hold') return { points: [[400, y]], probes: [[400, y]] };
  if (gesture.type === 'cross')
    // One press: left to right, then down, back up and across its own path at x = 400.
    return {
      points: [
        [100, y],
        [500, y],
        [500, y + 40],
        [400, y + 40],
        [400, y - 30],
      ],
      probes: [
        [400, y],
        [250, y],
      ],
    };
  return {
    points: [
      [100, y],
      [700, y],
    ],
    probes: [
      [250, y],
      [550, y],
    ],
  };
};

export const groupId = ({ tool, mode }, airbrush) => `${tool}${mode ? `-${mode}` : ''}${airbrush ? '-airbrush' : ''}`;

export function expandCases(source = protocol) {
  const { matrix, variants, baseline } = source;
  const cases = [];
  for (const target of matrix.tools)
    for (const airbrush of matrix.airbrush)
      for (const [name, gesture] of Object.entries(matrix.gestures)) {
        const group = groupId(target, airbrush);
        cases.push({
          id: `${group}.${name}`,
          group,
          gestureName: name,
          fixture: matrix.fixture,
          tool: target.tool,
          ...(target.mode ? { mode: target.mode } : {}),
          settings: { ...baseline, airbrush },
          gesture,
          ...geometry(gesture, target.probeRow),
        });
      }
  for (const variant of variants) {
    const gesture = matrix.gestures['pass-1'];
    const { id, tool, mode, fixture, probeRow, settings } = variant;
    cases.push({
      id: `variant.${id}`,
      group: 'variant',
      gestureName: id,
      fixture,
      tool,
      ...(mode ? { mode } : {}),
      settings: { ...baseline, ...settings },
      gesture,
      ...geometry(gesture, probeRow),
    });
  }
  return cases;
}
