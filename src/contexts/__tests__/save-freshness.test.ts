/**
 * PEWORK-1429, independent review: the contract of the helper that lets the caller of a Save ask again, when it applies
 * the result, whether the document moved on since the file was written.
 *
 *  - a response nobody remembered anything for answers with the value it carries (the value computed at resolve time);
 *  - a remembered response answers with the check, asked afresh every time, and that answer beats the value it carries,
 *    in both directions (stale at resolve time and unchanged now, unchanged then and moved now);
 *  - the answer follows the response object: a copy made by spreading does not carry the check, and two responses with
 *    equal contents keep their own checks.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ImageSaveResponse } from '../useFile.tsx';
import { documentSinceSaveAtApply, rememberSaveFreshness } from '../save-freshness.ts';

type Since = ImageSaveResponse['documentSinceSave'];
const response = (documentSinceSave?: Since): ImageSaveResponse => ({
  fileName: 'a.png',
  format: 'image/png',
  ...(documentSinceSave ? { documentSinceSave } : {}),
});

describe('a response nobody remembered anything for', () => {
  it.each<[Since]>([[undefined], ['edited'], ['replaced']])('answers with the value it carries: %s', (carried) => {
    expect(documentSinceSaveAtApply(response(carried))).toBe(carried);
  });
});

describe('a remembered response', () => {
  it('is returned as the very same object, so the caller passes it on intact', () => {
    const r = response();
    expect(rememberSaveFreshness(r, () => undefined)).toBe(r);
  });

  it.each<[Since, Since]>([
    ['edited', undefined],
    ['replaced', undefined],
    [undefined, 'edited'],
    [undefined, 'replaced'],
    ['edited', 'replaced'],
    ['replaced', 'edited'],
    [undefined, undefined],
    ['edited', 'edited'],
  ])('answers with the check, not with the value it carries: carried %s, check %s', (carried, now) => {
    const r = rememberSaveFreshness(response(carried), () => now);
    expect(documentSinceSaveAtApply(r)).toBe(now);
  });

  it('asks again every time it is asked, and never keeps an answer', () => {
    let now: Since;
    const check = vi.fn(() => now);
    const r = rememberSaveFreshness(response('edited'), check);
    expect(documentSinceSaveAtApply(r)).toBeUndefined();
    now = 'edited';
    expect(documentSinceSaveAtApply(r)).toBe('edited');
    now = undefined;
    expect(documentSinceSaveAtApply(r)).toBeUndefined();
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('asks nothing until it is applied', () => {
    const check = vi.fn<() => Since>(() => undefined);
    rememberSaveFreshness(response(), check);
    expect(check).not.toHaveBeenCalled();
  });

  it('keeps one check per response object: equal contents do not share, and a spread copy has none', () => {
    const a = rememberSaveFreshness(response(), () => 'replaced');
    const b = rememberSaveFreshness(response(), () => 'edited');
    const plain = response();
    expect(documentSinceSaveAtApply(a)).toBe('replaced');
    expect(documentSinceSaveAtApply(b)).toBe('edited');
    expect(documentSinceSaveAtApply(plain)).toBeUndefined();
    // A copy carries the value it was made with and nothing else: whoever rebuilds the response loses the re-ask.
    const copy: ImageSaveResponse = { ...a, documentSinceSave: 'edited' };
    expect(documentSinceSaveAtApply(copy)).toBe('edited');
  });

  it('a second check recorded for the same response replaces the first', () => {
    const r = response();
    rememberSaveFreshness(r, () => 'edited');
    rememberSaveFreshness(r, () => undefined);
    expect(documentSinceSaveAtApply(r)).toBeUndefined();
  });
});
