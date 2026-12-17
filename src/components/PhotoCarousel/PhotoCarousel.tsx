/**
 * PEWORK-1024 (R1B-CAROUSEL): the photo carousel. It replaces the tab-style strip of PEWORK-583. Switching between open
 * photos uses a row of thumbnails along the bottom of the page, not tabs: one of the few deliberate differences from
 * Photoshop. It is exported only; nothing mounts it and no flag reads it.
 *
 * CONTRACT.
 *  - Plain props only: no store, registry or context. The caller owns every decision.
 *  - Identity is `id`. A label is display text. Two photos with the same label stay distinct, and the visible
 *    disambiguating ordinal is computed from position at render time and never used to find anything.
 *  - Zero or one photo renders nothing; two or more render the carousel, sized for one to thirty photos: fixed square
 *    cells, a horizontal scroller (wheel, scrollbar, chevron buttons) and the active photo scrolled into view.
 *  - Thumbnails are supplied by the caller as `thumbnailUrl`. The carousel never reads pixels, allocates a canvas or
 *    decodes anything; without a URL a cell shows the photo's name. Any thumbnail the caller makes must be bounded
 *    derived data, ignored after a close or activation, and never allocated while a pressure close is running.
 *  - Closing calls `onClose(id)` for exactly that photo and never activates it. The close control appears on hover and
 *    on focus. There is no confirm UI here: a dirty photo's close control is named as a discard so the caller can close
 *    without a Save/Discard dialog.
 *  - Moving focus never activates or closes anything. Arrow keys, Home and End move focus (roving tabindex);
 *    Enter and Space activate the focused cell. The close control of the current stop is itself tabbable, so the
 *    keyboard can close a photo, but nothing closes on a single key press from a cell.
 *  - Keyboard handling ignores events whose target is an editable element.
 *  - Magnification (see ./magnification.ts) starts only after the pointer rests on a cell for 700 ms, then follows the
 *    pointer; it is off for touch and for keyboard focus. Under prefers-reduced-motion it still happens, but instantly
 *    instead of animated (a size change is not motion, and an owner who has that setting must still see the feature).
 *  - Layout: the carousel is `THUMB_SIZE` tall plus `HEADROOM_PX` of transparent room above the cells. Magnified cells
 *    grow upward into that room, so the height of the carousel never changes while it animates. The caller may overlap
 *    the room with the canvas.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { ANIMATION_MS, HEADROOM_PX, scaleAt, SIDE_ROOM_PX, THUMB_SIZE, useMagnification } from './magnification.ts';

/** `thumbnailUrl` is optional, caller-made and already small; the carousel only displays it. */
export type PhotoCarouselPhoto = Readonly<{ id: string; label: string; dirty: boolean; thumbnailUrl?: string }>;

export type PhotoCarouselProps = Readonly<{
  photos: readonly PhotoCarouselPhoto[];
  activeId: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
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

/**
 * Display names by position: a label shared by several photos gets " (n)" in order of appearance. Generated names
 * skip any name already shown, so a photo literally called "IMG (2)" can never collide with the second "IMG".
 */
function displayLabels(photos: readonly PhotoCarouselPhoto[]): string[] {
  const totals = new Map<string, number>();
  for (const p of photos) totals.set(p.label, (totals.get(p.label) ?? 0) + 1);
  const used = new Set<string>();
  for (const [label, count] of totals) if (count < 2) used.add(label);
  const seen = new Map<string, number>();
  return photos.map((p) => {
    if ((totals.get(p.label) ?? 0) < 2) return p.label;
    let n = seen.get(p.label) ?? 0;
    let candidate: string;
    do {
      n += 1;
      candidate = `${p.label} (${n})`;
    } while (used.has(candidate));
    seen.set(p.label, n);
    used.add(candidate);
    return candidate;
  });
}

const CELL_BASE =
  'absolute inset-0 flex items-center justify-center overflow-hidden rounded-sm border-2 bg-gray-400 p-1 text-center text-[11px] leading-tight text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:bg-gray-600 dark:text-gray-100';
const CELL_ACTIVE = 'border-white shadow-[0_0_0_1px_rgba(0,0,0,0.6)]';
const CELL_IDLE = 'border-transparent';
const CLOSE_BUTTON =
  'absolute right-0.5 top-0.5 flex h-6 w-6 items-center justify-center before:absolute before:-inset-2 rounded-full bg-black/70 text-xs leading-none text-white opacity-0 hover:bg-black focus:outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-blue-500 group-focus-within:opacity-100 group-hover:opacity-100';
const CHEVRON_BUTTON =
  'flex w-5 shrink-0 items-center justify-center self-end bg-gray-700 text-gray-200 hover:bg-gray-600 focus:outline-none';
/** How far a chevron button scrolls: a few cells. */
const CHEVRON_STEP = THUMB_SIZE * 3;

/** Tracks prefers-reduced-motion; an environment with no matchMedia (jsdom) counts as no preference. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return reduced;
}

const PhotoCarousel = ({ photos, activeId, onActivate, onClose }: PhotoCarouselProps) => {
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const [focusId, setFocusId] = useState<string | null>(null);
  const [inside, setInside] = useState(false);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const reducedMotion = usePrefersReducedMotion();
  const magnification = useMagnification(photos.length, true);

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
  const stripVisible = photos.length >= 2;
  useEffect(() => {
    const el = stripRef.current;
    if (!stripVisible || !el) return;
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth;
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

  // The wheel scrolls the strip sideways. It needs a non-passive listener so the page does not scroll as well, and it
  // leaves a gesture that is already horizontal, or a strip with nothing to scroll, alone.
  useEffect(() => {
    const el = stripRef.current;
    if (!stripVisible || !el) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || el.scrollWidth <= el.clientWidth) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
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
    if (el && typeof el.scrollBy === 'function') el.scrollBy({ left, behavior: reducedMotion ? 'auto' : 'smooth' });
    else if (el) el.scrollLeft += left;
  };

  return (
    <div className="flex min-w-0 items-end" data-testid="photo-carousel-root" onPointerLeave={magnification.leave}>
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
      <div
        role="tablist"
        aria-label="Open photos"
        aria-orientation="horizontal"
        data-testid="photo-carousel"
        className="flex min-w-0 flex-1 items-end overflow-x-auto overflow-y-hidden bg-transparent"
        style={{ paddingTop: HEADROOM_PX, paddingLeft: SIDE_ROOM_PX, paddingRight: SIDE_ROOM_PX }}
        ref={stripRef}
        onKeyDown={onKeyDown}
        onFocus={() => setInside(true)}
        onBlur={() => setInside(false)}
      >
        {photos.map((photo, i) => {
          const name = labels[i];
          const active = photo.id === activeId;
          const scale = scaleAt(magnification.center, i);
          const handleClose = (event: MouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onClose(photo.id);
          };
          return (
            <div
              key={photo.id}
              className="group relative shrink-0 bg-gray-300 dark:bg-gray-700"
              data-testid="photo-carousel-item"
              data-scale={scale}
              style={{
                width: THUMB_SIZE,
                height: THUMB_SIZE,
                transform: scale === 1 ? undefined : `scale(${scale})`,
                transformOrigin: '50% 100%',
                transition: reducedMotion ? undefined : `transform ${ANIMATION_MS}ms ease-out`,
                zIndex: scale > 1 ? Math.round(scale * 10) : undefined,
              }}
              onPointerEnter={(event) => magnification.enter(i, event.pointerType)}
            >
              <button
                type="button"
                role="tab"
                data-photo-id={photo.id}
                aria-selected={active}
                tabIndex={photo.id === stopId ? 0 : -1}
                title={name}
                ref={(el) => {
                  if (el) tabRefs.current.set(photo.id, el);
                  else tabRefs.current.delete(photo.id);
                }}
                className={`${CELL_BASE} ${active ? CELL_ACTIVE : CELL_IDLE}`}
                onFocus={() => setFocusId(photo.id)}
                onClick={() => onActivate(photo.id)}
              >
                {photo.thumbnailUrl ? (
                  <>
                    <img
                      src={photo.thumbnailUrl}
                      alt=""
                      draggable={false}
                      data-testid="photo-carousel-thumb"
                      className="max-h-full max-w-full object-contain"
                    />
                    <span className="sr-only">{name}</span>
                  </>
                ) : (
                  <span className="line-clamp-3 break-all">{name}</span>
                )}
                {photo.dirty ? (
                  <>
                    <span
                      aria-hidden="true"
                      data-testid="photo-carousel-dirty"
                      className="absolute left-1 top-1 h-2.5 w-2.5 rounded-full bg-amber-500 ring-1 ring-black/60"
                    />
                    <span className="sr-only">unsaved changes</span>
                  </>
                ) : null}
              </button>
              <button
                type="button"
                tabIndex={photo.id === stopId ? 0 : -1}
                data-testid="photo-carousel-close"
                aria-label={photo.dirty ? `Discard unsaved changes and close ${name}` : `Close ${name}`}
                title={photo.dirty ? `Discard changes and close ${name}` : `Close ${name}`}
                className={CLOSE_BUTTON}
                onFocus={() => setFocusId(photo.id)}
                onClick={handleClose}
              >
                <span aria-hidden="true">{'×'}</span>
              </button>
            </div>
          );
        })}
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
