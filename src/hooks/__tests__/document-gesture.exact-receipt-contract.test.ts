// PEWORK-2183: a claim, and the selection preview beside it, belong to the gesture that made them, not to whoever can repeat its
// kind and pointer id (the next press of one mouse repeats both, and `null` is every synthetic pointer's).
//
// Fails if: a late release, a losing claimant or a stale transfer frees or takes a successor's claim; a transfer leaves an idle gap
// or a second key to the claim; a held page starts handing out receipts; a late cleanup erases a newer gesture's preview; or a
// production caller claims, releases, transfers, publishes or clears without saying which gesture it is.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import {
  cancelDocumentOperation,
  claimDocumentGesture,
  documentGestureEnd,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  isDocumentOperationHeld,
  readDocumentGesture,
  refuseWhileDocumentGestureOpen,
  refuseWhileOperationHeld,
  releaseDocumentGesture,
  releaseDocumentOperation,
  resetDocumentGestures,
  subscribeDocumentGesture,
  transferDocumentGestureToOperation,
  type DocumentGestureReceiptSlot,
} from '../document-gesture.ts';
import {
  clearSelectionDragPreview,
  publishSelectionDragPreview,
  readSelectionDragPreview,
  type SelectionDragPreview,
} from '../selection-drag-preview.ts';

const slot = (): DocumentGestureReceiptSlot => ({ current: null });

/** Claims for one surface and hands back its slot, as a tool area's ref would hold it. */
function claim(pointerId: number | null): DocumentGestureReceiptSlot {
  const held = slot();
  expect(claimDocumentGesture('paint-stroke', pointerId, held)).toBe(true);
  expect(held.current).not.toBeNull();
  return held;
}

const flush = () =>
  new Promise<void>((done) => {
    setTimeout(done);
  });

afterEach(() => {
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
  clearSelectionDragPreview();
});

describe.each([7, null])('the claim of pointer %s', (pointerId) => {
  const winner = { kind: 'paint-stroke', pointerId } as const;
  const release = (held: DocumentGestureReceiptSlot) => releaseDocumentGesture('paint-stroke', pointerId, held.current);

  /** A claimed and released, then B claimed with the same kind and pointer. */
  function successor() {
    const a = claim(pointerId);
    release(a);
    expect(readDocumentGesture()).toBeNull();
    const b = claim(pointerId);
    expect(b.current).not.toBe(a.current);
    return { a, b };
  }

  it('is released by its own receipt, once', () => {
    const a = claim(pointerId);
    expect(holdsDocumentGesture(a.current)).toBe(true);
    release(a);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(holdsDocumentGesture(a.current)).toBe(false);
  });

  it("survives the previous claim's late release", () => {
    const { a, b } = successor();
    release(a);
    expect(readDocumentGesture()).toEqual(winner);
    expect(holdsDocumentGesture(b.current)).toBe(true);
    release(b);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('is not released without its receipt', () => {
    const a = claim(pointerId);
    releaseDocumentGesture('paint-stroke', pointerId);
    releaseDocumentGesture('paint-stroke', pointerId, null);
    releaseDocumentGesture('paint-stroke', pointerId, Symbol('forged'));
    expect(holdsDocumentGesture(a.current)).toBe(true);
    expect(transferDocumentGestureToOperation('paint-stroke', pointerId, { abort: () => {} })).toBeNull();
    expect(isDocumentOperationHeld()).toBe(false);
  });

  it('survives the cleanup of a claimant that lost', () => {
    const a = claim(pointerId);
    const loser = slot();
    expect(claimDocumentGesture('paint-stroke', pointerId, loser)).toBe(false);
    expect(loser.current).toBeNull();
    release(loser);
    expect(holdsDocumentGesture(a.current)).toBe(true);
  });

  it('leaves the receipt a slot already holds when that slot is refused', () => {
    const a = claim(pointerId);
    const receipt = a.current;
    expect(claimDocumentGesture('paint-stroke', pointerId, a)).toBe(false);
    expect(a.current).toBe(receipt);
  });

  it('is not taken by a stale transfer', () => {
    const { a, b } = successor();
    const stale = vi.fn();
    const live = vi.fn();
    expect(transferDocumentGestureToOperation('paint-stroke', pointerId, { abort: stale }, a.current)).toBeNull();
    expect(isDocumentOperationHeld()).toBe(false);
    expect(cancelDocumentOperation()).toBe(false);
    expect(holdsDocumentGesture(b.current)).toBe(true);

    expect(transferDocumentGestureToOperation('paint-stroke', pointerId, { abort: live }, b.current)).not.toBeNull();
    expect(cancelDocumentOperation()).toBe(true);
    expect(stale).not.toHaveBeenCalled();
    expect(live).toHaveBeenCalledTimes(1);
  });

  it('ignores the wrong kind or pointer even with the right receipt', () => {
    const a = claim(pointerId);
    const other = pointerId === null ? 7 : null;
    releaseDocumentGesture('brush-stroke', pointerId, a.current);
    releaseDocumentGesture('paint-stroke', other, a.current);
    expect(transferDocumentGestureToOperation('brush-stroke', pointerId, { abort: () => {} }, a.current)).toBeNull();
    expect(transferDocumentGestureToOperation('paint-stroke', other, { abort: () => {} }, a.current)).toBeNull();
    expect(holdsDocumentGesture(a.current)).toBe(true);
  });

  it('passes to the pending operation without a gap, and then answers only to its ticket', async () => {
    const first = claim(pointerId);
    const earlier = transferDocumentGestureToOperation('paint-stroke', pointerId, { abort: () => {} }, first.current)!;
    releaseDocumentOperation(earlier);

    const b = claim(pointerId);
    const ended = vi.fn();
    void documentGestureEnd().then(ended);
    const abort = vi.fn();
    const ticket = transferDocumentGestureToOperation('paint-stroke', pointerId, { abort }, b.current)!;
    expect(isDocumentGestureOpen()).toBe(true);

    release(first);
    release(b);
    releaseDocumentOperation(earlier);
    await flush();
    expect(isDocumentOperationHeld()).toBe(true);
    expect(holdsDocumentGesture(b.current)).toBe(false);
    expect(refuseWhileOperationHeld()).toBe(true);
    expect(refuseWhileDocumentGestureOpen()).toBe(true);
    expect(claimDocumentGesture('paint-stroke', pointerId, slot())).toBe(false);
    expect(ended).not.toHaveBeenCalled();

    releaseDocumentOperation(ticket);
    await flush();
    expect(ended).toHaveBeenCalledTimes(1);
    const c = claim(pointerId);
    releaseDocumentOperation(ticket);
    expect(holdsDocumentGesture(c.current)).toBe(true);
    expect(abort).not.toHaveBeenCalled();
  });

  it('keeps a waiter pending when a successor claims before the notification runs', async () => {
    const a = claim(pointerId);
    const ended = vi.fn();
    void documentGestureEnd().then(ended);
    release(a);
    const b = claim(pointerId);
    await flush();
    expect(ended).not.toHaveBeenCalled();
    release(b);
    await flush();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('is gone after a reset, and its receipt frees nothing later', () => {
    const a = claim(pointerId);
    resetDocumentGestures();
    expect(isDocumentGestureOpen()).toBe(false);
    const b = claim(pointerId);
    release(a);
    expect(holdsDocumentGesture(b.current)).toBe(true);
  });
});

describe('a claim made without a slot', () => {
  it('is not held by the null receipt of a surface that claimed nothing', () => {
    expect(claimDocumentGesture('paint-stroke', 7)).toBe(true);
    expect(holdsDocumentGesture(null)).toBe(false);
  });
});

describe('a held page hands out no receipt', () => {
  it.each([
    [
      'a file decode',
      () => {
        const token = Symbol('held.png');
        expect(openPhysicalScope().hold(token)).toBe(true);
        expect(openPhysicalScope().startDecoding(token, 'held.png')).toBe(true);
        return () => openPhysicalScope().release(token);
      },
    ],
    [
      'a topology command',
      () => {
        const owner = {};
        expect(openPhysicalScope().beginTopology(owner)).toBe(true);
        return () => openPhysicalScope().endTopology(owner);
      },
    ],
    [
      'a page operation',
      () => {
        const taken = openPhysicalScope().holdOperation('undo');
        if (!('held' in taken)) throw new Error(`the operation was refused: ${taken.refused}`);
        return () => taken.held.release();
      },
    ],
  ])('while %s holds it', (_, hold) => {
    const end = hold();
    const held = slot();
    expect(claimDocumentGesture('paint-stroke', 7, held)).toBe(false);
    expect(held.current).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);
    end();
    expect(claimDocumentGesture('paint-stroke', 7, held)).toBe(true);
    expect(held.current).not.toBeNull();
  });
});

describe('the selection drag preview', () => {
  const shape = (): SelectionDragPreview => ({ kind: 'marquee' });

  it('publishes the latest of one gesture and is cleared by it once', () => {
    const own = {};
    const latest = shape();
    publishSelectionDragPreview(shape(), own);
    publishSelectionDragPreview(latest, own);
    expect(readSelectionDragPreview()).toBe(latest);
    clearSelectionDragPreview(own);
    expect(readSelectionDragPreview()).toBeNull();

    const next = shape();
    publishSelectionDragPreview(next, {});
    clearSelectionDragPreview(own);
    expect(readSelectionDragPreview()).toBe(next);
  });

  it('belongs to the published value itself when no owner is named', () => {
    const shown: SelectionDragPreview = { kind: 'marquee' };
    publishSelectionDragPreview(shown);
    clearSelectionDragPreview({});
    expect(readSelectionDragPreview()).toBe(shown);
    clearSelectionDragPreview(shown);
    expect(readSelectionDragPreview()).toBeNull();
  });

  it("survives an earlier gesture's late clear, even when both published one value", () => {
    const a = {};
    const b = {};
    const value = shape();
    publishSelectionDragPreview(value, a);
    publishSelectionDragPreview(value, b);
    clearSelectionDragPreview(a);
    expect(readSelectionDragPreview()).toBe(value);
    clearSelectionDragPreview(b);
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('is left alone by a surface that had no gesture', () => {
    const value = shape();
    publishSelectionDragPreview(value, {});
    clearSelectionDragPreview(null);
    clearSelectionDragPreview({});
    expect(readSelectionDragPreview()).toBe(value);
  });

  it('survives a late cleanup when a release subscriber has already published the next one', async () => {
    const a = claim(7);
    publishSelectionDragPreview(shape(), a.current);
    const next = shape();
    const stop = subscribeDocumentGesture(() => publishSelectionDragPreview(next, {}));
    releaseDocumentGesture('paint-stroke', 7, a.current);
    await flush();
    stop();
    clearSelectionDragPreview(a.current);
    expect(readSelectionDragPreview()).toBe(next);
  });
});

describe('every production caller names its gesture', () => {
  /** The fewest arguments each call needs for the receipt or owner to be among them. */
  const REQUIRED: Record<string, number> = {
    claimDocumentGesture: 3,
    releaseDocumentGesture: 3,
    transferDocumentGestureToOperation: 4,
    publishSelectionDragPreview: 2,
    clearSelectionDragPreview: 1,
  };

  it('passes the receipt or owner in every call', () => {
    const root = resolve(import.meta.dirname, '../..');
    const calls: string[] = [];
    const short: string[] = [];
    for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(name) || /(^|\/)__tests__\/|\.test\.tsx?$/.test(name)) continue;
      const path = join(root, name);
      const text = readFileSync(path, 'utf8');
      if (!Object.keys(REQUIRED).some((call) => text.includes(call))) continue;
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const call = node.expression.text;
          if (Object.hasOwn(REQUIRED, call)) {
            calls.push(call);
            if (node.arguments.length < REQUIRED[call]) short.push(`${relative(root, path)}: ${node.getText()}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(new Set(calls)).toEqual(new Set(Object.keys(REQUIRED)));
    expect(short).toEqual([]);
  });
});
