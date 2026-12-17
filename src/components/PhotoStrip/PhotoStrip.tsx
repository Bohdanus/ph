/**
 * PEWORK-583 (R1B-TABS): a presentational photo strip. It is exported only; nothing mounts it and no flag reads it.
 *
 * PROVENANCE. The ticket names an archived carousel candidate (feature/multi-photo-carousel-sessions-latest-20261203).
 * That candidate does not exist in this repository: there is no branch, tag, doc or remote ref for it. This component is
 * built fresh from the ticket and docs/MULTI-DOCUMENT-SESSION.md.
 *
 * CONTRACT.
 *  - Plain props only: no store, registry or context. The caller owns every decision.
 *  - Identity is `id`. A label is display text. Two photos with the same label stay distinct, and the visible
 *    disambiguating ordinal is computed from position at render time and never used to find anything.
 *  - Zero or one photo renders nothing; two or more render a tablist.
 *  - Closing calls `onClose(id)` for exactly that photo and never activates it. There is no confirm UI here: a dirty
 *    photo's close control is named as a discard so the caller can close without a Save/Discard dialog.
 *  - Moving focus never activates or closes anything. Arrow keys, Home and End move focus (roving tabindex);
 *    Enter and Space activate the focused tab. The close control of the
 *    current tab stop is itself tabbable, so the keyboard can close a photo, but nothing closes on a single key press
 *    from a tab.
 *  - Keyboard handling ignores events whose target is an editable element.
 *  - There are deliberately no thumbnails. If they are added later they must be bounded derived data, ignored after a
 *    close or activation, and never allocated while a pressure close is running.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

export type PhotoStripPhoto = Readonly<{ id: string; label: string; dirty: boolean }>;

export type PhotoStripProps = Readonly<{
  photos: readonly PhotoStripPhoto[];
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
function displayLabels(photos: readonly PhotoStripPhoto[]): string[] {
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

const TAB_BASE =
  'flex min-w-0 max-w-[14rem] items-center gap-1 rounded-t border border-b-0 px-3 h-10 text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500';
const TAB_ACTIVE =
  'border-gray-300 bg-white font-semibold text-gray-900 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100';
const TAB_IDLE =
  'border-transparent bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-900 dark:text-gray-300 dark:hover:bg-gray-700';
const CLOSE_BUTTON =
  'ml-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded text-gray-500 hover:bg-gray-300 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-400 dark:hover:bg-gray-600 dark:hover:text-white';

const PhotoStrip = ({ photos, activeId, onActivate, onClose }: PhotoStripProps) => {
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const [focusId, setFocusId] = useState<string | null>(null);
  const [inside, setInside] = useState(false);
  const stripRef = useRef<HTMLDivElement | null>(null);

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

  if (photos.length < 2) return null;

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

  return (
    <div
      role="tablist"
      aria-label="Open photos"
      aria-orientation="horizontal"
      data-testid="photo-strip"
      className="flex min-w-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden border-b border-gray-300 bg-gray-200 px-1 pt-1 dark:border-gray-600 dark:bg-gray-950"
      ref={stripRef}
      onKeyDown={onKeyDown}
      onFocus={() => setInside(true)}
      onBlur={() => setInside(false)}
    >
      {photos.map((photo, i) => {
        const name = labels[i];
        const active = photo.id === activeId;
        const handleClose = (event: MouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          onClose(photo.id);
        };
        return (
          <div key={photo.id} className="flex shrink-0 items-center" data-testid="photo-strip-item">
            <button
              type="button"
              role="tab"
              data-photo-id={photo.id}
              aria-selected={active}
              tabIndex={photo.id === stopId ? 0 : -1}
              ref={(el) => {
                if (el) tabRefs.current.set(photo.id, el);
                else tabRefs.current.delete(photo.id);
              }}
              className={`${TAB_BASE} ${active ? TAB_ACTIVE : TAB_IDLE}`}
              onFocus={() => setFocusId(photo.id)}
              onClick={() => onActivate(photo.id)}
            >
              <span className="truncate">{name}</span>
              {photo.dirty ? (
                <>
                  <span
                    aria-hidden="true"
                    data-testid="photo-strip-dirty"
                    className="text-amber-600 dark:text-amber-400"
                  >
                    {'●'}
                  </span>
                  <span className="sr-only">unsaved changes</span>
                </>
              ) : null}
            </button>
            <button
              type="button"
              tabIndex={photo.id === stopId ? 0 : -1}
              data-testid="photo-strip-close"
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
  );
};

export default PhotoStrip;
