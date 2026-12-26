// PEWORK-1421 review addition, next to the model of the stray-file-drop guard. The guard and the canvas's drop handlers read
// the type list of a drag through `carriesFiles`: current engines give an array, older ones a DOMStringList, which has `contains`
// and `item` and no array methods. This holds both shapes to the same exact-membership rule, over seeded lists, and states what
// the reader does with a list that is neither.
import { afterEach, describe, expect, it } from 'vitest';
import { carriesFiles, guardStrayFileDrops } from '../file-drop-guard.ts';

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Entries that are, and are not, the one the guard looks for. */
const POOL = [
  'Files',
  'files',
  ' Files',
  'Files ',
  'File',
  'text/plain',
  'text/uri-list',
  'application/x-layer-id',
  '',
];

/** What an engine with a string list gives: `length`, `item`, `contains` and indexes, and no array methods. */
function stringList(entries: readonly string[]) {
  const list: Record<string, unknown> = {
    length: entries.length,
    item: (index: number) => entries[index] ?? null,
    contains: (value: string) => entries.includes(value),
  };
  entries.forEach((entry, index) => {
    list[index] = entry;
  });
  return list;
}

const shapes: readonly (readonly [string, (entries: readonly string[]) => unknown])[] = [
  ['an array', (entries) => [...entries]],
  ['a frozen array', (entries) => Object.freeze([...entries])],
  ['a string list', stringList],
];

function lists(seed: number): string[][] {
  const next = random(seed);
  const out: string[][] = [[], ['Files'], ['text/plain', 'Files'], ['Files', 'text/uri-list'], ['files'], [' Files']];
  for (let index = 0; index < 120; index += 1) {
    const size = Math.floor(next() * 5);
    out.push(Array.from({ length: size }, () => POOL[Math.floor(next() * POOL.length)]!));
  }
  return out;
}

describe('carriesFiles', () => {
  it('is exact membership of "Files", whether the list is an array or a string list, over 126 seeded lists', () => {
    let carrying = 0;
    let notCarrying = 0;
    for (const entries of lists(7)) {
      const want = entries.includes('Files');
      for (const [name, make] of shapes) {
        expect(carriesFiles(make(entries) as readonly string[]), `${name} ${JSON.stringify(entries)}`).toBe(want);
      }
      if (want) carrying += 1;
      else notCarrying += 1;
    }
    expect(carrying).toBeGreaterThan(15);
    expect(notCarrying).toBeGreaterThan(30);
  });

  it('does not take a near miss for the files type, in either shape', () => {
    for (const entries of [['files'], [' Files'], ['Files '], ['File'], ['text/uri-list', 'text/plain'], []]) {
      for (const [, make] of shapes) expect(carriesFiles(make(entries) as readonly string[])).toBe(false);
    }
  });

  it('finds the files type among others, wherever it stands in the list', () => {
    for (const entries of [
      ['text/uri-list', 'Files'],
      ['Files', 'text/uri-list'],
      ['text/plain', 'Files', 'application/x-layer-id'],
    ]) {
      for (const [, make] of shapes) expect(carriesFiles(make(entries) as readonly string[])).toBe(true);
    }
  });
});

let removeGuard: (() => void) | undefined;
afterEach(() => {
  removeGuard?.();
  removeGuard = undefined;
  document.body.innerHTML = '';
});

function dragOnto(place: Element, type: string, types: unknown) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const transfer = { types, dropEffect: 'copy' };
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  const reported: unknown[] = [];
  const hear = (error: ErrorEvent) => {
    error.preventDefault();
    reported.push(error.error);
  };
  window.addEventListener('error', hear);
  const notCancelled = place.dispatchEvent(event);
  window.removeEventListener('error', hear);
  return { notCancelled, dropEffect: transfer.dropEffect, reported };
}

describe('guardStrayFileDrops over the shapes of the type list', () => {
  it('decides each drag the same way for an array and a string list, over every guarded and unguarded drag', () => {
    removeGuard = guardStrayFileDrops();
    const stray = document.body.appendChild(document.createElement('div'));
    const region = document.body.appendChild(document.createElement('section'));
    region.setAttribute('data-file-drop-target', '');
    const input = document.body.appendChild(document.createElement('input'));
    input.type = 'file';
    const disabled = document.body.appendChild(document.createElement('input'));
    disabled.type = 'file';
    disabled.disabled = true;
    const places: readonly [Element, boolean][] = [
      [stray, false],
      [region, true],
      [input, true],
      [disabled, false],
    ];
    const guarded = new Set(['dragover', 'drop']);
    let refusals = 0;
    for (const entries of lists(11)) {
      for (const type of ['dragover', 'drop', 'dragenter', 'dragleave', 'dragstart']) {
        for (const [place, takes] of places) {
          const refused = guarded.has(type) && entries.includes('Files') && !takes;
          for (const [name, make] of shapes) {
            const answer = dragOnto(place, type, make(entries));
            const label = `${name} ${JSON.stringify(entries)} ${type} on ${place.nodeName}`;
            expect(answer, label).toEqual({
              notCancelled: !refused,
              dropEffect: refused ? 'none' : 'copy',
              reported: [],
            });
          }
          if (refused) refusals += 1;
        }
      }
    }
    expect(refusals).toBeGreaterThan(100);
  });

  // The type lists below are not what any engine gives. They state what happens to one today: the reader throws inside the
  // guard's own listener, the error is reported on the window, nobody else is cut off, and the drag is not refused.
  // If the reader is ever made tolerant of them, this is the place to change.
  it('today: a type list that is not a list throws inside the guard alone and leaves the drag as it was', () => {
    removeGuard = guardStrayFileDrops();
    const stray = document.body.appendChild(document.createElement('div'));
    let heardByOthers = 0;
    stray.addEventListener('drop', () => {
      heardByOthers += 1;
    });
    const withLengthAndItem = { length: 1, item: () => 'Files' };
    for (const types of [null, undefined, withLengthAndItem]) {
      const answer = dragOnto(stray, 'drop', types);
      expect(answer.notCancelled, String(types)).toBe(true);
      expect(answer.dropEffect).toBe('copy');
      expect(answer.reported).toHaveLength(1);
      expect(answer.reported[0]).toBeInstanceOf(TypeError);
    }
    expect(heardByOthers).toBe(3);
  });
});
