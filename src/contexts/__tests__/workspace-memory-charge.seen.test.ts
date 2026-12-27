/**
 * The largest canvas size seen with a document on screen (PEWORK-577), kept by the workspace's charge so a photo that is
 * counted after it left the screen is counted at the size it had there.
 *
 * The real `WorkspaceCharge` on a real `WorkspaceMemoryLedger`. Nothing here needs a store or the display.
 *
 * Fails if: a size seen is lost or shrinks, a document seen only counts as tracked, or a size seen is kept after the
 * document is forgotten, the workspace stopped charging, or the charge closed.
 */
import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { WorkspaceCharge } from '../workspace-memory-charge.ts';

const make = () => new WorkspaceCharge(new WorkspaceMemoryLedger(1_000_000));

describe('the canvas size seen with a document on screen', () => {
  it('is the largest seen, and zero for a document never seen', () => {
    const charge = make();
    charge.observe('a', 10);
    charge.observe('a', 40);
    charge.observe('a', 25);

    expect(charge.seenOf('a')).toBe(40);
    expect(charge.seenOf('b')).toBe(0);
  });

  it('holds nothing up until the document is tracked, and then only grows its mark', () => {
    const charge = make();
    charge.observe('a', 40);
    expect(charge.markOf('a')).toBeUndefined();
    expect(charge.sizeFor(5)).toBe(5);

    charge.track('a', 12);
    expect(charge.markOf('a')).toBe(12);
    charge.observe('a', 30);
    expect(charge.markOf('a')).toBe(30);
    charge.observe('a', 8);
    expect(charge.markOf('a')).toBe(30);
  });

  it('goes with the document when it is forgotten, tracked or not', () => {
    const charge = make();
    charge.track('a', 12);
    charge.observe('a', 40);
    charge.observe('b', 7);

    expect(charge.forget('a')).toBe(true);
    expect(charge.forget('b')).toBe(false);

    expect(charge.seenOf('a')).toBe(0);
    expect(charge.seenOf('b')).toBe(0);
    expect(charge.markOf('a')).toBeUndefined();
  });

  it('is dropped when the last admission is given back and nothing was published', () => {
    const charge = make();
    charge.claim();
    charge.observe('a', 40);

    charge.unclaim();

    expect(charge.seenOf('a')).toBe(0);
  });

  it('is kept when an admission is given back while the workspace is still charging', () => {
    const charge = make();
    charge.claim();
    charge.publish('p', [], () => undefined);
    charge.claim();
    charge.observe('a', 40);

    charge.unclaim();

    expect(charge.seenOf('a')).toBe(40);
  });

  it('is dropped when the charge closes', () => {
    const charge = make();
    charge.observe('a', 40);

    charge.close();

    expect(charge.seenOf('a')).toBe(0);
  });
});
