/**
 * PEWORK-584, independent review: the photo row's keyboard against a small model, over seeded random sequences.
 *
 * Model (from the card and the commit message, written before reading the handler):
 *  - ArrowLeft / ArrowRight on a tile move focus to the neighbouring tile, and wrap at the ends; Shift changes nothing,
 *    key repeat and composition change nothing;
 *  - a key the row used is consumed (default prevented AND stopped), so a document-level listener never sees it;
 *  - Ctrl, Meta and Alt chords are not the row's; neither are Home, End, Enter, Space, ArrowUp, ArrowDown or any other
 *    key: they are not consumed, focus stays, and the keydown alone calls neither activate nor close (the browser's own
 *    button behaviour is not simulated by a synthetic event);
 *  - keys inside a text field in or on the row are the field's: not consumed, focus stays;
 *  - removing the focused tile moves focus to the active tile (else the first); adding or activating a tile moves nothing;
 *  - an arrow pressed on a tile's close control is NOT checked here: the commit leaves it to the browser (see the
 *    open-defect file next to this one), so the run only requires that it activates and closes nothing.
 * Env: PHOTO_ROW_SEQUENCES (default 80), PHOTO_ROW_SEED_BASE (default 1).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PhotoCarousel, { type PhotoCarouselPhoto } from '../PhotoCarousel.tsx';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mods = { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean };
type Step =
  | { k: 'focusTab'; i: number }
  | { k: 'focusClose'; i: number }
  | { k: 'key'; key: string; mods: Mods; repeat: boolean; composing: boolean }
  | { k: 'remove'; i: number }
  | { k: 'add'; at: number }
  | { k: 'activate'; i: number }
  | { k: 'fieldKey'; where: 'strip' | 'tab'; field: 'input' | 'textarea' | 'contenteditable'; key: string };

const KEYS = [
  'ArrowLeft',
  'ArrowRight',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'Enter',
  ' ',
  'Escape',
  'Delete',
  'a',
  'Tab',
];
const MODS: Mods[] = [
  {},
  {},
  {},
  {},
  { shiftKey: true },
  { ctrlKey: true },
  { metaKey: true },
  { altKey: true },
  { shiftKey: true, altKey: true },
];

function genSteps(seed: number): { n: number; steps: Step[]; rtl: boolean } {
  const r = mulberry32(seed);
  const n = 2 + Math.floor(r() * 5);
  const steps: Step[] = [{ k: 'focusTab', i: Math.floor(r() * n) }];
  const len = 10 + Math.floor(r() * 14);
  for (let s = 0; s < len; s += 1) {
    const x = r();
    if (x < 0.55)
      steps.push({
        k: 'key',
        key: KEYS[Math.floor(r() * KEYS.length)]!,
        mods: MODS[Math.floor(r() * MODS.length)]!,
        repeat: r() < 0.15,
        composing: r() < 0.08,
      });
    else if (x < 0.65) steps.push({ k: 'focusTab', i: Math.floor(r() * 8) });
    else if (x < 0.73) steps.push({ k: 'focusClose', i: Math.floor(r() * 8) });
    else if (x < 0.8) steps.push({ k: 'remove', i: Math.floor(r() * 8) });
    else if (x < 0.87) steps.push({ k: 'add', at: Math.floor(r() * 8) });
    else if (x < 0.93) steps.push({ k: 'activate', i: Math.floor(r() * 8) });
    else
      steps.push({
        k: 'fieldKey',
        where: r() < 0.5 ? 'strip' : 'tab',
        field: (['input', 'textarea', 'contenteditable'] as const)[Math.floor(r() * 3)]!,
        key: ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' '][Math.floor(r() * 6)]!,
      });
  }
  return { n, steps, rtl: r() < 0.15 };
}

afterEach(() => cleanup());

const SEQUENCES = Number(process.env.PHOTO_ROW_SEQUENCES ?? 80);
const SEED_BASE = Number(process.env.PHOTO_ROW_SEED_BASE ?? 1);

describe('PhotoCarousel keyboard against the independent model (PEWORK-584)', () => {
  it(`${SEQUENCES} seeded sequences agree with the model`, () => {
    const violations: string[] = [];
    const stats: Record<string, number> = {};
    const bump = (k: string) => (stats[k] = (stats[k] ?? 0) + 1);
    for (let q = 0; q < SEQUENCES; q += 1) {
      const seed = SEED_BASE + q;
      const { n, steps, rtl } = genSteps(seed);
      let nextId = 0;
      const mk = (): PhotoCarouselPhoto => ({
        id: `p${nextId}`,
        label: `photo-${nextId++}.jpg`,
        dirty: nextId % 3 === 0,
      });
      let photos: PhotoCarouselPhoto[] = Array.from({ length: n }, mk);
      let activeId: string | null = photos[0]!.id;
      const onActivate = vi.fn();
      const onRequestClose = vi.fn();
      const ui = () => (
        <div dir={rtl ? 'rtl' : 'ltr'}>
          <PhotoCarousel photos={photos} activeId={activeId} onActivate={onActivate} onRequestClose={onRequestClose} />
        </div>
      );
      const view = render(ui());
      const seen: string[] = [];
      const listen = (event: Event) => seen.push((event as KeyboardEvent).key);
      document.addEventListener('keydown', listen);
      // model focus: tile id and which control of it
      let focus: { id: string; part: 'tab' | 'close' } | null = null;
      const tabEl = (id: string) => document.querySelector<HTMLElement>(`[role="tab"][data-photo-id="${id}"]`);
      const closeEl = (id: string) =>
        tabEl(id)?.parentElement?.querySelector<HTMLElement>('[data-testid="photo-carousel-close"]') ?? null;
      const fail = (msg: string) =>
        violations.push(`seed ${seed} (${n} tiles, rtl=${rtl}) step ${trace.length}: ${msg} :: ${trace.join(' ')}`);
      const trace: string[] = [];
      try {
        for (const step of steps) {
          trace.push(JSON.stringify(step).replace(/"/g, ''));
          const visible = photos.length >= 2;
          if (step.k === 'focusTab' && visible) {
            const p = photos[step.i % photos.length]!;
            act(() => tabEl(p.id)!.focus());
            focus = { id: p.id, part: 'tab' };
          } else if (step.k === 'focusClose' && visible) {
            const p = photos[step.i % photos.length]!;
            const el = closeEl(p.id);
            if (el) {
              act(() => el.focus());
              focus = { id: p.id, part: 'close' };
            }
          } else if (step.k === 'activate') {
            const p = photos[step.i % photos.length];
            if (p) {
              activeId = p.id;
              view.rerender(ui());
            }
          } else if (step.k === 'remove') {
            if (photos.length === 0) continue;
            const idx = step.i % photos.length;
            const removed = photos[idx]!;
            photos = photos.filter((_, i) => i !== idx);
            if (activeId === removed.id) activeId = photos[0]?.id ?? null;
            const wasFocused = focus?.id === removed.id;
            view.rerender(ui());
            if (photos.length < 2) {
              focus = null;
              continue;
            }
            if (wasFocused) {
              // model: focus goes to the active tile (else the first)
              const expectedId = activeId && photos.some((p) => p.id === activeId) ? activeId : photos[0]!.id;
              focus = { id: expectedId, part: 'tab' };
              bump('removed-focused-refocus');
            }
          } else if (step.k === 'add') {
            const at = step.at % (photos.length + 1);
            photos = [...photos.slice(0, at), mk(), ...photos.slice(at)];
            if (activeId === null) activeId = photos[0]!.id;
            view.rerender(ui());
          } else if (step.k === 'fieldKey' && visible) {
            const parent = step.where === 'strip' ? screen.getByRole('tablist') : tabEl(photos[0]!.id)!;
            const el = document.createElement(step.field === 'contenteditable' ? 'div' : step.field);
            if (step.field === 'contenteditable') el.setAttribute('contenteditable', 'true');
            parent.appendChild(el);
            const before = document.activeElement;
            seen.length = 0;
            const notPrevented = fireEvent.keyDown(el, { key: step.key });
            if (!notPrevented) fail(`key ${step.key} in a ${step.field} (${step.where}) was consumed`);
            if (!seen.includes(step.key))
              fail(`key ${step.key} in a ${step.field} (${step.where}) did not reach the document`);
            if (document.activeElement !== before) fail(`focus moved by a key in a ${step.field}`);
            parent.removeChild(el);
            bump('field-key-checked');
          } else if (step.k === 'key') {
            const el = document.activeElement as HTMLElement | null;
            if (!visible || !focus || !el || el === document.body) continue;
            const init = {
              key: step.key,
              repeat: step.repeat,
              ...step.mods,
              ...(step.composing ? { isComposing: true } : {}),
            };
            const callsBefore = onActivate.mock.calls.length + onRequestClose.mock.calls.length;
            seen.length = 0;
            const notPrevented = fireEvent.keyDown(el, init);
            const consumedByStrip = !notPrevented;
            const reachedDocument = seen.includes(step.key);
            const ids = photos.map((p) => p.id);
            const idx = ids.indexOf(focus.id);
            const arrow = step.key === 'ArrowLeft' || step.key === 'ArrowRight';
            const chord = !!(step.mods.ctrlKey || step.mods.metaKey || step.mods.altKey);
            const expectConsumed = focus.part === 'tab' && arrow && !chord;
            if (focus.part === 'close' && arrow && !chord) {
              // Not part of the model: take wherever the browser left focus and only require that nothing was activated or closed.
              bump('arrow-on-close-control');
              if (onActivate.mock.calls.length + onRequestClose.mock.calls.length !== callsBefore)
                fail(`${step.key} on the close control called activate/close`);
              const now = document.activeElement as HTMLElement | null;
              const owner = now?.parentElement?.querySelector('[role="tab"]')?.getAttribute('data-photo-id');
              focus = owner ? { id: owner, part: now?.getAttribute('role') === 'tab' ? 'tab' : 'close' } : null;
              continue;
            }
            if (expectConsumed !== consumedByStrip) {
              fail(
                `${step.key} ${JSON.stringify(step.mods)} on ${focus.part}: consumed model=${expectConsumed} real=${consumedByStrip}`
              );
            }
            if (expectConsumed && reachedDocument) fail(`${step.key} was consumed but still reached the document`);
            if (!expectConsumed && !reachedDocument)
              fail(
                `${step.key} ${JSON.stringify(step.mods)} on ${focus.part} was not consumed but did not reach the document`
              );
            if (expectConsumed) {
              const to = ids[(idx + (step.key === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length]!;
              focus = { id: to, part: 'tab' };
              if (idx === 0 && step.key === 'ArrowLeft') bump('wrap-left');
              if (idx === ids.length - 1 && step.key === 'ArrowRight') bump('wrap-right');
              bump('arrow-moved');
              if (step.mods.shiftKey) bump('shift-arrow-moved');
              if (step.composing) bump('composing-arrow-moved');
              if (rtl) bump('rtl-arrow-moved-in-dom-order');
            } else if (['Home', 'End'].includes(step.key)) bump('home-end-not-handled');
            if (onActivate.mock.calls.length + onRequestClose.mock.calls.length !== callsBefore)
              fail(`key ${step.key} on ${focus.part} called activate/close from keydown alone`);
            const now = document.activeElement as HTMLElement | null;
            const expectEl = focus.part === 'tab' ? tabEl(focus.id) : closeEl(focus.id);
            if (now !== expectEl)
              fail(
                `focus is on ${now?.getAttribute('data-photo-id') ?? now?.tagName} model expects ${focus.id}/${focus.part}`
              );
          }
          // after any structural step, real focus must match the model when the model has one
          if (['remove', 'add', 'activate'].includes(step.k) && focus && photos.length >= 2) {
            const expectEl = focus.part === 'tab' ? tabEl(focus.id) : closeEl(focus.id);
            if (document.activeElement !== expectEl)
              fail(
                `after ${step.k}: focus is on ${(document.activeElement as HTMLElement | null)?.getAttribute('data-photo-id') ?? document.activeElement?.tagName}, model expects ${focus.id}/${focus.part}`
              );
          }
        }
      } finally {
        document.removeEventListener('keydown', listen);
        cleanup();
      }
    }
    expect(violations.slice(0, 5)).toEqual([]);
  });
});
