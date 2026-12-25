// Goes next to file-drop-guard.ts (src/util/__tests__/). PEWORK-1421 review additions.
//
// An independent model of which drag events the stray-file-drop guard refuses, driven by seeded random trees, targets and
// event shapes. The model shares no code with the guard: it walks parent links by hand and reads attributes, where the guard
// asks the selector engine, and it knows nothing about how the guard is registered.
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { guardStrayFileDrops } from '../file-drop-guard.ts';

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
type Random = ReturnType<typeof random>;
const pick = <T>(next: Random, items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

/** Where a file dragged onto `target` is taken: a marked region, or an enabled file input, at or above it. */
function modelAccepts(target: EventTarget | null): boolean {
  if (!target || !('nodeType' in target)) return false;
  const node = target as Node;
  let at: Node | null = node.nodeType === 1 ? node : node.parentNode;
  while (at && at.nodeType === 1) {
    const element = at as Element;
    if (element.hasAttribute('data-file-drop-target')) return true;
    const isFileInput = element.tagName === 'INPUT' && (element.getAttribute('type') ?? '').toLowerCase() === 'file';
    if (isFileInput && !element.hasAttribute('disabled')) return true;
    at = at.parentNode;
  }
  return false;
}

const GUARDED = new Set(['dragover', 'drop']);
const EVENT_TYPES = ['dragover', 'drop', 'dragover', 'drop', 'dragenter', 'dragleave', 'drag', 'dragstart', 'dragend'];
const TRANSFER_TYPES: readonly (readonly string[] | null)[] = [
  ['Files'],
  ['Files'],
  ['Files'],
  ['text/plain', 'Files'],
  ['Files', 'text/uri-list'],
  ['text/plain'],
  ['application/x-layer-id'],
  [],
  ['files'],
  [' Files'],
  null,
];

function makeTree(next: Random) {
  const nodes: Node[] = [];
  const root = document.body.appendChild(document.createElement('div'));
  const fill = (parent: HTMLElement, depth: number) => {
    const count = 1 + Math.floor(next() * 3);
    for (let i = 0; i < count; i += 1) {
      const kind = pick(next, ['div', 'span', 'input', 'input', 'textarea', 'button', 'canvas', 'text']);
      if (kind === 'text') {
        const text = parent.appendChild(document.createTextNode('name'));
        nodes.push(text);
        continue;
      }
      const element = parent.appendChild(document.createElement(kind));
      if (kind === 'input') {
        element.setAttribute('type', pick(next, ['file', 'file', 'FILE', 'text', 'checkbox']));
        if (next() < 0.35) element.setAttribute('disabled', '');
      } else if (next() < 0.25) {
        element.setAttribute('data-file-drop-target', pick(next, ['', 'true']));
      } else if (next() < 0.1) {
        element.setAttribute('contenteditable', 'true');
      }
      nodes.push(element);
      if (kind !== 'input' && kind !== 'textarea' && kind !== 'canvas' && depth < 4) fill(element, depth + 1);
    }
  };
  fill(root, 0);
  nodes.push(root, document.body, document.documentElement, document);
  return { nodes, root };
}

type Drag = Event & { dataTransfer?: { types: readonly string[]; dropEffect: string } | null };
function dragEvent(type: string, types: readonly string[] | null, dropEffect = 'copy') {
  const event: Drag = new Event(type, { bubbles: true, cancelable: true });
  const transfer = types === null ? null : { types: Object.freeze([...types]), dropEffect };
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  return event;
}

let removeGuard: (() => void) | undefined;
afterEach(() => {
  removeGuard?.();
  removeGuard = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('guardStrayFileDrops against an independent model', () => {
  it('refuses exactly the guarded drags that carry files onto a place that does not take them, over 1200 seeded drags', () => {
    removeGuard = guardStrayFileDrops();
    const tally = { refused: 0, left: 0, textTargets: 0, windowTargets: 0, acceptedWithFiles: 0, preCancelled: 0 };
    const failures: string[] = [];

    for (let seed = 1; seed <= 150; seed += 1) {
      const next = random(seed);
      const { nodes, root } = makeTree(next);
      for (let step = 0; step < 8; step += 1) {
        const onWindow = next() < 0.06;
        const target: EventTarget = onWindow ? window : pick(next, nodes);
        const type = pick(next, EVENT_TYPES);
        const types = pick(next, TRANSFER_TYPES);
        const event = dragEvent(type, types);
        const preCancelled = next() < 0.1;
        if (preCancelled) event.preventDefault();

        // Bystanders on the way: something that stops propagation near the target, and something that watches the page.
        const heard: string[] = [];
        const bystanders = new AbortController();
        document.addEventListener(type, () => heard.push(type), { signal: bystanders.signal });
        const blocks = next() < 0.3 && target instanceof Node && target !== document;
        const blockAt = blocks ? (target instanceof Element ? target : (target as Node).parentElement) : null;
        blockAt?.addEventListener(type, (blocked) => blocked.stopPropagation(), { signal: bystanders.signal });

        const wantsRefusal = GUARDED.has(type) && types !== null && types.includes('Files') && !modelAccepts(target);
        const before = event.dataTransfer?.dropEffect;
        const notPrevented = target.dispatchEvent(event);
        const after = event.dataTransfer?.dropEffect;

        const refused = after === 'none' && before !== 'none';
        const label = `seed ${seed} step ${step} ${type} ${JSON.stringify(types)} on ${
          target instanceof Node ? ((target as Node).nodeName ?? '?') : 'window'
        }`;
        if (refused !== wantsRefusal) failures.push(`${label}: refused=${refused}, model=${wantsRefusal}`);
        if (wantsRefusal && notPrevented) failures.push(`${label}: not cancelled`);
        if (!wantsRefusal && !preCancelled && !notPrevented)
          failures.push(`${label}: cancelled but should be left alone`);
        if (!wantsRefusal && after !== before) failures.push(`${label}: dropEffect touched on a drag left alone`);
        // The guard never takes the drag away from anyone else.
        if (!blocks && target instanceof Node && target.isConnected && heard.length !== 1) {
          failures.push(`${label}: the page heard ${heard.length} times`);
        }

        if (wantsRefusal) tally.refused += 1;
        else tally.left += 1;
        if (target instanceof Node && target.nodeType === 3) tally.textTargets += 1;
        if (onWindow) tally.windowTargets += 1;
        if (GUARDED.has(type) && types?.includes('Files') && modelAccepts(target)) tally.acceptedWithFiles += 1;
        if (preCancelled) tally.preCancelled += 1;

        bystanders.abort();
      }
      root.remove();
    }

    expect(failures).toEqual([]);
    // The run is not vacuous: every branch of the model was reached many times.
    expect(tally.refused).toBeGreaterThan(100);
    expect(tally.left).toBeGreaterThan(300);
    expect(tally.textTargets).toBeGreaterThan(60);
    expect(tally.windowTargets).toBeGreaterThan(30);
    expect(tally.acceptedWithFiles).toBeGreaterThan(30);
    expect(tally.preCancelled).toBeGreaterThan(60);
  });

  it('takes a drag on the window or the document itself as a drag onto nothing', () => {
    removeGuard = guardStrayFileDrops();
    for (const target of [window, document]) {
      const event = dragEvent('drop', ['Files']);
      expect(target.dispatchEvent(event)).toBe(false);
      expect(event.dataTransfer?.dropEffect).toBe('none');
    }
  });

  it('is heard before a handler that stops propagation on the way down, and does not stop anything itself', () => {
    removeGuard = guardStrayFileDrops();
    const outer = document.body.appendChild(document.createElement('div'));
    const inner = outer.appendChild(document.createElement('div'));
    const order: string[] = [];
    const bystanders = new AbortController();
    onTestFinished(() => bystanders.abort());
    for (const type of ['dragover', 'drop']) {
      document.addEventListener(
        type,
        (event) => {
          order.push(`document capture ${event.defaultPrevented ? 'after' : 'before'} the guard`);
          event.stopPropagation();
        },
        { capture: true, signal: bystanders.signal }
      );
      inner.addEventListener(type, () => order.push('target'));
      outer.addEventListener(type, () => order.push('ancestor'));
      const event = dragEvent(type, ['Files']);
      expect(inner.dispatchEvent(event)).toBe(false);
      expect(event.dataTransfer?.dropEffect).toBe('none');
    }
    // The document's own capture listener stopped the drag after the guard had refused it.
    expect(order).toEqual(['document capture after the guard', 'document capture after the guard']);
  });

  it('lets every other listener hear a refused drag', () => {
    removeGuard = guardStrayFileDrops();
    const place = document.body.appendChild(document.createElement('div'));
    const heard: string[] = [];
    const bystanders = new AbortController();
    onTestFinished(() => bystanders.abort());
    const { signal } = bystanders;
    for (const type of ['dragover', 'drop']) {
      place.addEventListener(type, () => heard.push(`target ${type}`));
      document.body.addEventListener(type, () => heard.push(`body ${type}`), { signal });
      window.addEventListener(type, () => heard.push(`window bubble ${type}`), { signal });
      expect(place.dispatchEvent(dragEvent(type, ['Files']))).toBe(false);
    }
    expect(heard).toEqual([
      'target dragover',
      'body dragover',
      'window bubble dragover',
      'target drop',
      'body drop',
      'window bubble drop',
    ]);
  });

  it('leaves drags it does not guard alone even with files and no place to take them', () => {
    removeGuard = guardStrayFileDrops();
    const place = document.body.appendChild(document.createElement('div'));
    for (const type of ['dragenter', 'dragleave', 'drag', 'dragstart', 'dragend']) {
      const event = dragEvent(type, ['Files']);
      expect(place.dispatchEvent(event)).toBe(true);
      expect(event.dataTransfer?.dropEffect).toBe('copy');
    }
  });

  it('treats a text node, a nested element and a marked ancestor of an input all as part of the place that takes files', () => {
    removeGuard = guardStrayFileDrops();
    const region = document.body.appendChild(document.createElement('section'));
    region.setAttribute('data-file-drop-target', '');
    const deep = region.appendChild(document.createElement('div')).appendChild(document.createElement('p'));
    const text = deep.appendChild(document.createTextNode('caption'));
    const fileInput = document.body.appendChild(document.createElement('input'));
    fileInput.type = 'file';
    for (const target of [region, deep, text, fileInput]) {
      const event = dragEvent('drop', ['Files']);
      expect(target.dispatchEvent(event)).toBe(true);
      expect(event.dataTransfer?.dropEffect).toBe('copy');
    }
    fileInput.disabled = true;
    expect(fileInput.dispatchEvent(dragEvent('drop', ['Files']))).toBe(false);
    const textField = document.body.appendChild(document.createElement('input'));
    textField.type = 'text';
    expect(textField.dispatchEvent(dragEvent('drop', ['Files']))).toBe(false);
    // The marker is the attribute's presence, not its value.
    region.setAttribute('data-file-drop-target', 'false');
    expect(text.dispatchEvent(dragEvent('drop', ['Files']))).toBe(true);
  });

  it('refuses the drag a second time as readily, and still sets the no-drop cursor on one already cancelled', () => {
    removeGuard = guardStrayFileDrops();
    const place = document.body.appendChild(document.createElement('div'));
    const event = dragEvent('dragover', ['Files']);
    event.preventDefault();
    expect(place.dispatchEvent(event)).toBe(false);
    expect(event.dataTransfer?.dropEffect).toBe('none');
  });

  it('does nothing for an event with no data transfer at all', () => {
    removeGuard = guardStrayFileDrops();
    const place = document.body.appendChild(document.createElement('div'));
    expect(place.dispatchEvent(dragEvent('drop', null))).toBe(true);
    expect(place.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }))).toBe(true);
  });
});

describe('guardStrayFileDrops registration', () => {
  it('adds one capture listener for each of the two drags and removes those same ones, over 50 installs', () => {
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const place = document.body.appendChild(document.createElement('div'));
    const guarded = (calls: readonly (readonly unknown[])[]) =>
      calls.filter(([type]) => type === 'dragover' || type === 'drop');

    for (let cycle = 0; cycle < 50; cycle += 1) {
      const addedBefore = guarded(added.mock.calls).length;
      const removedBefore = guarded(removed.mock.calls).length;
      const remove = guardStrayFileDrops();
      expect(guarded(added.mock.calls)).toHaveLength(addedBefore + 2);
      expect(place.dispatchEvent(dragEvent('drop', ['Files']))).toBe(false);
      remove();
      expect(guarded(removed.mock.calls)).toHaveLength(removedBefore + 2);
      // Nothing is left behind after the removal.
      expect(place.dispatchEvent(dragEvent('drop', ['Files']))).toBe(true);
      expect(place.dispatchEvent(dragEvent('dragover', ['Files']))).toBe(true);
    }

    const adds = guarded(added.mock.calls);
    const removes = guarded(removed.mock.calls);
    expect(adds).toHaveLength(100);
    expect(removes).toHaveLength(100);
    for (const call of adds) expect(call[2]).toBe(true);
    for (const call of removes) expect(call[2]).toBe(true);
    // Each removal names the function that was added, with the same capture flag.
    for (let cycle = 0; cycle < 50; cycle += 1) {
      const pair = adds.slice(cycle * 2, cycle * 2 + 2);
      const gone = removes.slice(cycle * 2, cycle * 2 + 2);
      expect(pair.map((call) => call[0]).sort()).toEqual(['dragover', 'drop']);
      expect(gone.map((call) => call[0]).sort()).toEqual(['dragover', 'drop']);
      expect(pair[0]![1]).toBe(pair[1]![1]);
      expect(gone.map((call) => call[1])).toEqual(pair.map((call) => call[1]));
    }
  });

  it('is harmless to remove twice, and two installs at once each come off on their own', () => {
    const place = document.body.appendChild(document.createElement('div'));
    const first = guardStrayFileDrops();
    const second = guardStrayFileDrops();
    first();
    first();
    expect(place.dispatchEvent(dragEvent('drop', ['Files']))).toBe(false);
    second();
    expect(place.dispatchEvent(dragEvent('drop', ['Files']))).toBe(true);
  });
});
