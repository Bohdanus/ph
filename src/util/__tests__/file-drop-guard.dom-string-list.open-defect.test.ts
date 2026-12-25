// Goes next to file-drop-guard.ts (src/util/__tests__/). PEWORK-1421 review addition.
//
// OPEN DEFECT (low, old engines only): the guard asks `dataTransfer.types.includes('Files')`. Current browsers give a real
// array there, but older engines gave a DOMStringList, which has `contains` and `item` and no `includes`. The listener then
// throws before it cancels anything, so a file dropped outside the canvas is opened in place of the editor, which is what the
// guard exists to stop. The canvas's own drop handler asks the same question the same way, so those engines already fail
// there; this marks the guard's half.
//
// The `it.fails` case states what a fix should give. When the guard also reads the list through `contains`, it starts to
// pass and the marker goes.
import { afterEach, describe, expect, it } from 'vitest';
import { guardStrayFileDrops } from '../file-drop-guard.ts';

/** What an engine with a string list gives: `length`, `item`, `contains` and indexes, and no array methods. */
function stringList(...entries: string[]) {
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

let removeGuard: (() => void) | undefined;
afterEach(() => {
  removeGuard?.();
  removeGuard = undefined;
  document.body.innerHTML = '';
});

function dropOnto(place: Element, types: unknown) {
  const event = new Event('drop', { bubbles: true, cancelable: true });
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

describe('a drag whose type list is a string list, not an array', () => {
  it('is refused outside the canvas in the array form that current browsers give', () => {
    removeGuard = guardStrayFileDrops();
    const place = document.body.appendChild(document.createElement('div'));
    const arrayForm = dropOnto(place, ['Files']);
    expect(arrayForm).toEqual({ notCancelled: false, dropEffect: 'none', reported: [] });
  });

  it.fails('DEFECT: is refused outside the canvas like the array form', () => {
    removeGuard = guardStrayFileDrops();
    const place = document.body.appendChild(document.createElement('div'));
    const listForm = dropOnto(place, stringList('Files'));
    expect(listForm).toEqual({ notCancelled: false, dropEffect: 'none', reported: [] });
  });
});
