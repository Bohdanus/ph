/**
 * PEWORK-1024 (R1B-CAROUSEL): the photo carousel. It replaces the tab-style strip of PEWORK-583. Switching between open
 * photos uses a row of thumbnails along the bottom of the page, not tabs: one of the few deliberate differences from
 * Photoshop. WorkspaceCarousel mounts it once the workspace has multiple sessions and routes switching and explicit
 * close requests through the workspace owner. File > Add Photo is the separate, default-off route that creates those
 * sessions; this component still reads no files and performs no decoding.
 *
 * CONTRACT.
 *  - Plain props only: no store, registry or context. The caller owns every decision.
 *  - Identity is `id`. A label is display text, shown as a caption over the bottom of every cell. Two photos with the
 *    same label stay distinct: the caption adds an ordinal, which is never truncated, is computed from position at render
 *    time and is never used to find anything.
 *  - No photo, or the one active photo, renders nothing; two or more photos, or one with nothing active (it has no other
 *    control), render the carousel, sized for one to thirty photos: fixed square cells, a horizontal scroller (wheel,
 *    scrollbar, chevron buttons) and the active photo scrolled into view.
 *  - Thumbnails are optional caller-supplied `thumbnailUrl` values. The carousel never reads pixels, allocates a canvas
 *    or decodes anything; a cell without a thumbnail shows a neutral placeholder under its caption.
 *  - Closing calls `onRequestClose(id)` for exactly that photo and never activates it. It is a REQUEST: the carousel
 *    removes nothing, and the caller decides whether a dirty photo goes through its Save/Discard flow before it leaves
 *    the list. A dirty photo's close control explicitly names the discard; the unsaved state is announced on
 *    the cell. The close control appears on hover and on focus and does not take pointer events before then, so a tap
 *    on the corner of a cell that shows no close control activates the cell instead of closing it unseen.
 *  - Moving focus never activates or closes anything. Arrow keys, Home and End move focus (roving tabindex);
 *    Enter and Space activate the focused cell. The close control of the current stop is itself tabbable, so the
 *    keyboard can close a photo, but nothing closes on a single key press from a cell.
 *  - A close control does nothing on the second click of a multi-click, or if its wording changed during the press
 *    (see ./pressGuard.ts).
 *  - Keyboard handling ignores events whose target is an editable element.
 *  - Magnification (see ./magnification.ts) starts only after the pointer rests on a cell for 700 ms, then follows the
 *    pointer; it is off for touch and for keyboard focus, and has no reduced-motion branch by owner decision.
 *  - The magnified cells overlap the canvas and reserve no space. The row scrolls, so it must clip, and a clipping
 *    box also clips anything that grows out of it; the magnified cells are therefore drawn by a second, unclipped
 *    layer (the lens) laid over the row, one aria-hidden twin per cell, invisible at scale 1. Twins mirror the
 *    pointer behaviour (enter, click, close) of the real cells; the real cells keep all the accessibility. The lens
 *    paints above its siblings (z-index 50), so the canvas above the row must not use a higher one.
 *  - The wheel scrolls the row sideways wherever it is over the carousel, lens twins included (see ./wheelScroll.ts).
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ANIMATION_MS, scaleAt, SIDE_ROOM_PX, THUMB_SIZE, useMagnification } from './magnification.ts';
import { stripWheelDelta } from './wheelScroll.ts';
import { displayLabels } from './photoLabels.ts';
import { usePressGuard } from './pressGuard.ts';

/** `thumbnailUrl` is optional, caller-made and already small; the carousel only displays it. */
export type PhotoCarouselPhoto = Readonly<{
  id: string;
  label: string;
  dirty: boolean;
  thumbnailUrl?: string;
  /** A close that failed part way: the photo is listed but cannot be opened. */
  unfinished?: boolean;
}>;

export type PhotoCarouselProps = Readonly<{
  photos: readonly PhotoCarouselPhoto[];
  activeId: string | null;
  onActivate: (id: string) => void;
  /** The user asked to close this photo. The caller decides what that means for unsaved changes. */
  onRequestClose: (id: string) => void;
  /** False while the caller shows something above the row that the magnified cells must not cover. */
  magnify?: boolean;
}>;

/** True for text-entry targets, where arrow, Home, End, Space and Delete belong to the field. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.isContentEditable ||
    target.getAttribute('contenteditable') === '' ||
    target.getAttribute('contenteditable') === 'true'
  ) {
    return true;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

const CELL_BASE =
  'absolute inset-0 flex items-center justify-center overflow-hidden rounded-sm border-2 bg-gray-400 text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:bg-gray-600';
const CELL_ACTIVE = 'border-white shadow-[0_0_0_1px_rgba(0,0,0,0.6)]';
const CELL_IDLE = 'border-transparent';
const CLOSE_BUTTON =
  'absolute right-0.5 top-0.5 flex h-6 w-6 items-center justify-center before:absolute before:-inset-2 rounded-full bg-black/70 text-xs leading-none text-white opacity-0 pointer-events-none hover:bg-black focus:outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-blue-500 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100';
const CHEVRON_BUTTON =
  'flex w-5 shrink-0 items-center justify-center self-end bg-gray-700 text-gray-200 hover:bg-gray-600 focus:outline-none';
/** How far a chevron button scrolls: a few cells. */
const CHEVRON_STEP = THUMB_SIZE * 3;

/** What a cell shows: its thumbnail, or a neutral placeholder until the caller has one. */
const CellFace = ({ photo, name }: { photo: PhotoCarouselPhoto; name: string }) =>
  photo.thumbnailUrl ? (
    <img
      src={photo.thumbnailUrl}
      alt=""
      draggable={false}
      data-testid="photo-carousel-thumb"
      className="max-h-full max-w-full object-contain"
    />
  ) : (
    <span
      aria-hidden="true"
      data-testid="photo-carousel-placeholder"
      title={name}
      className="h-full w-full animate-pulse bg-gray-500/40"
    />
  );

/**
 * The title painted over the bottom of a cell and of its magnified twin. Only the base name is truncated. It is hidden
 * from assistive technology because the tab already carries the full name, and it lets every press through to the cell.
 */
const CellCaption = ({ title, ordinal }: { title: string; ordinal?: number }) => (
  <span
    aria-hidden="true"
    data-testid="photo-carousel-caption"
    className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center bg-black/80 px-1 text-[11px] font-medium leading-4 text-white"
  >
    <span dir="auto" className="min-w-0 truncate">
      {title}
    </span>
    {ordinal !== undefined ? (
      <span data-testid="photo-carousel-ordinal" className="shrink-0 whitespace-pre">{` (${ordinal})`}</span>
    ) : null}
  </span>
);

const DirtyDot = () => (
  <span
    aria-hidden="true"
    data-testid="photo-carousel-dirty"
    className="absolute left-1 top-1 h-2.5 w-2.5 rounded-full bg-amber-500 ring-1 ring-black/60"
  />
);

const PhotoCarousel = ({ photos, activeId, onActivate, onRequestClose, magnify = true }: PhotoCarouselProps) => {
  const closing = usePressGuard();
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const [focusId, setFocusId] = useState<string | null>(null);
  const [inside, setInside] = useState(false);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  // Where the row is scrolled to, so the lens can follow it.
  const [scrollLeft, setScrollLeft] = useState(0);
  const magnification = useMagnification(photos.length);

  // If the focused tab left the list, the browser drops focus to the body. Give it to the new tab stop, but only when
  // focus was inside the strip and has not landed on another element of it.
  useEffect(() => {
    const el = stripRef.current;
    if (!inside || !el || el.contains(document.activeElement)) return;
    const live = photos.some((p) => p.id === focusId);
    if (live) return;
    const next = activeId !== null && photos.some((p) => p.id === activeId) ? activeId : photos[0]?.id;
    if (next !== undefined) tabRefs.current.get(next)?.focus();
  }, [photos, focusId, activeId, inside]);

  // Scroll the active tab into view; the guard keeps jsdom, which has no scrollIntoView, from throwing.
  useEffect(() => {
    if (activeId === null) return;
    const el = tabRefs.current.get(activeId);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId, photos.length]);

  // Which chevrons to offer: only while there is more strip to scroll to in that direction.
  const stripVisible = photos.length >= (activeId === null ? 1 : 2);
  useEffect(() => {
    const el = stripRef.current;
    if (!stripVisible || !el) return;
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth;
      setScrollLeft(el.scrollLeft);
      setOverflow((prev) => {
        const next = { left: max > 1 && el.scrollLeft > 1, right: max > 1 && el.scrollLeft < max - 1 };
        return prev.left === next.left && prev.right === next.right ? prev : next;
      });
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, [stripVisible, photos.length]);

  // The wheel scrolls the strip sideways. The listener sits on the root, not the strip: a magnified twin is a sibling
  // of the strip and is what lies under the pointer once the magnification has started. It must be non-passive so the
  // page does not scroll as well, and `stripWheelDelta` leaves everything else to the browser.
  useEffect(() => {
    const root = rootRef.current;
    if (!stripVisible || !root) return;
    const onWheel = (event: WheelEvent) => {
      const strip = stripRef.current;
      if (!strip) return;
      const delta = stripWheelDelta(event, strip);
      if (delta === 0) return;
      event.preventDefault();
      strip.scrollLeft += delta;
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [stripVisible]);

  if (!stripVisible) return null;

  const labels = displayLabels(photos);
  const ids = photos.map((p) => p.id);
  // The one tab stop: the last focused tab, else the active one, else the first. Ids that vanished fall through.
  const stopId = [inside ? focusId : null, activeId].find((c): c is string => c !== null && ids.includes(c)) ?? ids[0];

  const moveFocus = (id: string) => {
    setFocusId(id);
    tabRefs.current.get(id)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isEditableTarget(event.target)) return;
    const target = event.target as HTMLElement;
    const id = target.closest('[role="tab"]')?.getAttribute('data-photo-id');
    if (!id || event.ctrlKey || event.metaKey || event.altKey) return;
    const index = ids.indexOf(id);
    if (index < 0) return;
    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault();
        moveFocus(ids[(index + 1) % ids.length]);
        break;
      case 'ArrowLeft':
        event.preventDefault();
        moveFocus(ids[(index - 1 + ids.length) % ids.length]);
        break;
      case 'Home':
        event.preventDefault();
        moveFocus(ids[0]);
        break;
      case 'End':
        event.preventDefault();
        moveFocus(ids[ids.length - 1]);
        break;
      case 'Enter':
      case ' ':
        // preventDefault stops the browser's synthesized click from activating a second time.
        event.preventDefault();
        onActivate(id);
        break;
      default:
    }
  };

  const scrollBy = (left: number) => {
    const el = stripRef.current;
    if (el && typeof el.scrollBy === 'function') el.scrollBy({ left, behavior: 'smooth' });
    else if (el) el.scrollLeft += left;
  };

  return (
    <div
      className="relative flex min-w-0 items-end"
      data-testid="photo-carousel-root"
      ref={rootRef}
      onPointerLeave={magnification.leave}
    >
      {overflow.left ? (
        <button
          type="button"
          tabIndex={-1}
          data-testid="photo-carousel-scroll-left"
          aria-label="Scroll photos left"
          className={CHEVRON_BUTTON}
          style={{ height: THUMB_SIZE }}
          onClick={() => scrollBy(-CHEVRON_STEP)}
        >
          <span aria-hidden="true">{'◀'}</span>
        </button>
      ) : null}
      <div className="relative min-w-0 flex-1">
        <div
          role="tablist"
          aria-label="Open photos"
          aria-orientation="horizontal"
          data-testid="photo-carousel"
          className="flex min-w-0 items-end overflow-x-auto overflow-y-hidden bg-transparent"
          style={{ paddingLeft: SIDE_ROOM_PX, paddingRight: SIDE_ROOM_PX }}
          ref={stripRef}
          onKeyDown={onKeyDown}
          onFocus={() => setInside(true)}
          onBlur={() => setInside(false)}
        >
          {photos.map((photo, i) => {
            const label = labels[i];
            const name = label.text;
            const active = photo.id === activeId;
            const closeLabel = photo.dirty ? `Close ${name} and discard unsaved changes` : `Close ${name}`;
            return (
              <div
                key={photo.id}
                className="group relative shrink-0 bg-gray-300 dark:bg-gray-700"
                data-testid="photo-carousel-item"
                style={{ width: THUMB_SIZE, height: THUMB_SIZE }}
                onPointerEnter={(event) => magnification.enter(i, event.pointerType)}
              >
                <button
                  type="button"
                  role="tab"
                  data-photo-id={photo.id}
                  aria-selected={active}
                  aria-disabled={photo.unfinished || undefined}
                  tabIndex={photo.id === stopId ? 0 : -1}
                  title={name}
                  ref={(el) => {
                    if (el) tabRefs.current.set(photo.id, el);
                    else tabRefs.current.delete(photo.id);
                  }}
                  className={`${CELL_BASE} ${active ? CELL_ACTIVE : CELL_IDLE} ${photo.unfinished ? 'opacity-60' : ''}`}
                  onFocus={() => setFocusId(photo.id)}
                  onClick={() => onActivate(photo.id)}
                >
                  <CellFace photo={photo} name={name} />
                  <CellCaption title={photo.label} ordinal={label.ordinal} />
                  <span className="sr-only">{name}</span>
                  {photo.dirty ? (
                    <>
                      <DirtyDot />
                      <span className="sr-only">unsaved changes</span>
                    </>
                  ) : null}
                  {photo.unfinished ? <span className="sr-only">could not finish closing</span> : null}
                </button>
                <button
                  type="button"
                  tabIndex={photo.id === stopId ? 0 : -1}
                  data-testid="photo-carousel-close"
                  aria-label={closeLabel}
                  title={closeLabel}
                  className={`${CLOSE_BUTTON} ${photo.dirty ? 'w-auto px-2' : ''}`}
                  onFocus={() => setFocusId(photo.id)}
                  {...closing.begins(photo.id, closeLabel)}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (closing.counts(event, photo.id, closeLabel)) onRequestClose(photo.id);
                  }}
                >
                  <span aria-hidden="true">{photo.dirty ? 'Discard' : '×'}</span>
                </button>
              </div>
            );
          })}
        </div>
        {/* The lens: magnified twins of the cells, drawn over the row and the canvas above it. It is as wide as the
            row and clips only sideways (a negative top inset lets the twins rise out of it). */}
        <div
          aria-hidden="true"
          data-testid="photo-carousel-lens"
          className="pointer-events-none absolute left-0 top-0 z-50 w-full"
          style={{ height: THUMB_SIZE, clipPath: 'inset(-1000px 0 0 0)' }}
        >
          {(magnify ? photos : []).map((photo, i) => {
            const label = labels[i];
            const name = label.text;
            const active = photo.id === activeId;
            const scale = scaleAt(magnification.center, i);
            const shown = scale > 1;
            return (
              <div
                key={photo.id}
                data-testid="photo-carousel-lens-item"
                data-scale={scale}
                className="group absolute bottom-0 bg-gray-300 shadow-lg shadow-black/40 dark:bg-gray-700"
                style={{
                  width: THUMB_SIZE,
                  height: THUMB_SIZE,
                  left: SIDE_ROOM_PX + i * THUMB_SIZE - scrollLeft,
                  transform: `scale(${scale})`,
                  transformOrigin: '50% 100%',
                  zIndex: Math.round(scale * 10),
                  visibility: shown ? 'visible' : 'hidden',
                  pointerEvents: shown ? 'auto' : 'none',
                  // Visible at once when it grows, hidden only after it has shrunk back.
                  transition: `transform ${ANIMATION_MS}ms ease-out, visibility 0s linear ${shown ? 0 : ANIMATION_MS}ms`,
                }}
                onPointerEnter={(event) => magnification.enter(i, event.pointerType)}
                onClick={() => onActivate(photo.id)}
              >
                <div className={`${CELL_BASE} ${active ? CELL_ACTIVE : CELL_IDLE}`}>
                  <CellFace photo={photo} name={name} />
                  <CellCaption title={photo.label} ordinal={label.ordinal} />
                  {photo.dirty ? <DirtyDot /> : null}
                </div>
                <div
                  data-testid="photo-carousel-lens-close"
                  className={`${CLOSE_BUTTON} cursor-pointer ${photo.dirty ? 'w-auto px-2' : ''}`}
                  {...closing.begins(photo.id, photo.dirty ? 'discard' : 'close')}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (closing.counts(event, photo.id, photo.dirty ? 'discard' : 'close')) onRequestClose(photo.id);
                  }}
                >
                  <span aria-hidden="true">{photo.dirty ? 'Discard' : '×'}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {overflow.right ? (
        <button
          type="button"
          tabIndex={-1}
          data-testid="photo-carousel-scroll-right"
          aria-label="Scroll photos right"
          className={CHEVRON_BUTTON}
          style={{ height: THUMB_SIZE }}
          onClick={() => scrollBy(CHEVRON_STEP)}
        >
          <span aria-hidden="true">{'▶'}</span>
        </button>
      ) : null}
    </div>
  );
};

export default PhotoCarousel;
