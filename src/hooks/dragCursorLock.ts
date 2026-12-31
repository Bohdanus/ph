/**
 * The grabbing cursor and the selection lock, counted.
 *
 * Both live on `document.body` because they are global by nature: a drag that leaves an 8px
 * handle must keep its cursor, and only a rule that reaches the whole tree does that. That makes
 * the unlock a shared resource, and every writer has to share the count — a second writer that
 * adds and removes the class directly will take the lock away from a gesture it never knew about.
 *
 * There are two writers and both go through here: `useDockDrag` (the dock gestures) and
 * `LayersTab` (the layer-row reorder, which predates this). They used to be independent, and a
 * layer drag that ended while a dock divider was still being dragged removed the class from under
 * the dock gesture.
 */

let liveLocks: { count: number; previousUserSelect: { value: string; priority: string } | null } = {
  count: 0,
  previousUserSelect: null,
};

export const isDraggingChrome = () => liveLocks.count > 0;

export const lockDragCursor = () => {
  if (liveLocks.count > 0) {
    liveLocks = { ...liveLocks, count: liveLocks.count + 1 };
    return;
  }
  // `cursor-grabbing` is already a rule in `index.scss:69-71` and is applied to the whole tree
  // by `*`, which is what keeps the cursor steady once the pointer is off the handle.
  document.body.classList.add('cursor-grabbing');
  const style = document.body.style;
  liveLocks = {
    count: 1,
    previousUserSelect: {
      value: style.getPropertyValue('user-select'),
      priority: style.getPropertyPriority('user-select'),
    },
  };
  style.setProperty('user-select', 'none');
};

export const unlockDragCursor = () => {
  // An unmatched release does not own any DOM changes.
  if (liveLocks.count === 0) return;
  if (liveLocks.count > 1) {
    liveLocks = { ...liveLocks, count: liveLocks.count - 1 };
    return;
  }
  const { previousUserSelect } = liveLocks;
  document.body.classList.remove('cursor-grabbing');
  const style = document.body.style;
  // Preserve a distinguishable change made by another writer during the drag.
  if (
    previousUserSelect &&
    style.getPropertyValue('user-select') === 'none' &&
    style.getPropertyPriority('user-select') === ''
  ) {
    if (previousUserSelect.value) {
      style.setProperty('user-select', previousUserSelect.value, previousUserSelect.priority);
    } else {
      style.removeProperty('user-select');
    }
  }
  liveLocks = { count: 0, previousUserSelect: null };
};

/** The lock's live depth. Exported for the tests that pin the counting, not for callers. */
export const liveDragCursorCount = () => liveLocks.count;
