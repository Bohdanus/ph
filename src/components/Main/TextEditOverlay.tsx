import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { domOverlayStyle, resolveTextKind, resolveTextStyle } from '../../tools/text.ts';
import { caretAfterConversion } from '../../tools/textConvert.ts';
import { isTextOriginPinned } from '../../contexts/text-layer-edit.ts';
import { calculateNewRect } from '../../util/rect.ts';
import { containFit, type ContainDimensions } from '../../util/contain-fit.ts';
import { readClientViewportRect } from '../../util/client-viewport.ts';
import { documentFrameFromSize, documentToCanvasPos } from '../../contexts/document-frame.ts';
import type { Ctx2D } from '../../contexts/general-types.ts';
import { useResizeObserverRAF } from '../../hooks/useResizeObserver.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { refuseWhilePageOperationHeld } from '../../contexts/foreground-authority.ts';
import { refuseWhileDocumentGestureOpen } from '../../hooks/document-gesture.ts';
import { isTextToolArgs } from '../../util/typeGuards.ts';
import {
  insertPlainTextAtCaret,
  selectAllIn,
  setTextSelectionOffsets,
  textOffsetAt,
} from '../../util/contenteditable-text.ts';
import { wordBoundaryOffset } from '../../util/string.ts';
import {
  getLayerAffineTransform,
  IDENTITY_AFFINE_TRANSFORM,
  isIdentityAffineTransform,
  multiplyAffineTransforms,
  rotationAffineAroundPoint,
  type AffineTransform,
} from '../../contexts/affine-transform.ts';

type CaretPositionDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/**
 * The browser's own undo and redo of what was typed in the element. They rewrite the element behind the draft's back, with no History
 * row: while a gesture holds the document (a Text drag, for one), or a foreground command holds the page, the page's Undo and Redo are
 * refused, so a key that falls through to the browser would undo the typing here instead. They are refused here too, by the same
 * question the page's own controls ask; every other input is asked only whether a command holds the page.
 */
const isNativeHistoryInput = (inputType: string | undefined) =>
  inputType === 'historyUndo' || inputType === 'historyRedo';

/** Whether the page refuses this input to the element: the question differs for the browser's own undo and redo only. */
const pageRefusesNativeInput = (inputType: string | undefined) =>
  isNativeHistoryInput(inputType) ? refuseWhileDocumentGestureOpen() : refuseWhilePageOperationHeld();

/** Place the contenteditable caret at a viewport point, falling back to its end if the browser misses. */
function placeCaretAtClientPoint(host: HTMLElement, clientX: number, clientY: number): void {
  const caretDocument = document as CaretPositionDocument;
  const position = caretDocument.caretPositionFromPoint?.(clientX, clientY);
  let range: Range | null = null;

  if (position && host.contains(position.offsetNode)) {
    range = document.createRange();
    range.setStart(position.offsetNode, position.offset);
    range.collapse(true);
  } else {
    const pointRange = caretDocument.caretRangeFromPoint?.(clientX, clientY);
    if (pointRange && host.contains(pointRange.startContainer)) {
      range = pointRange;
      range.collapse(true);
    }
  }

  if (!range) {
    range = document.createRange();
    range.selectNodeContents(host);
    range.collapse(false);
  }

  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function textOffsetAtClientPoint(host: HTMLElement, clientX: number, clientY: number): number | null {
  const caretDocument = document as CaretPositionDocument;
  const position = caretDocument.caretPositionFromPoint?.(clientX, clientY);
  if (position && host.contains(position.offsetNode)) return textOffsetAt(host, position.offsetNode, position.offset);

  const range = caretDocument.caretRangeFromPoint?.(clientX, clientY);
  if (range && host.contains(range.startContainer)) return textOffsetAt(host, range.startContainer, range.startOffset);
  return null;
}

function textPointAtOffset(host: HTMLElement, offset: number): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  let node = walker.nextNode();
  while (node) {
    const length = node.textContent?.length ?? 0;
    if (remaining < length && node instanceof Text) return { node, offset: remaining };
    remaining -= length;
    node = walker.nextNode();
  }
  return null;
}

/** Select the visual line under a triple-click, rather than Chromium's paragraph default. */
function selectVisualLineAtClientY(host: HTMLElement, clientY: number): boolean {
  const text = host.textContent ?? '';
  const characters: { offset: number; top: number; centerY: number }[] = [];

  for (let offset = 0; offset < text.length; offset += 1) {
    if (text[offset] === '\n') continue;
    const point = textPointAtOffset(host, offset);
    if (!point) continue;
    const range = document.createRange();
    range.setStart(point.node, point.offset);
    range.setEnd(point.node, point.offset + 1);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    characters.push({ offset, top: Math.round(rect.top), centerY: rect.top + rect.height / 2 });
  }

  let targetTop: number | null = null;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const character of characters) {
    const distance = Math.abs(character.centerY - clientY);
    if (distance < closestDistance) {
      closestDistance = distance;
      targetTop = character.top;
    }
  }
  if (targetTop === null) return false;

  const onLine = characters.filter((character) => character.top === targetTop).map((character) => character.offset);
  if (onLine.length === 0) return false;
  return setTextSelectionOffsets(host, Math.min(...onLine), Math.max(...onLine) + 1);
}

/** Select the hard-break paragraph under a quadruple-click; wrapped visual lines remain one paragraph. */
function selectParagraphAtClientPoint(host: HTMLElement, clientX: number, clientY: number): boolean {
  const text = host.textContent ?? '';
  const caretOffset = textOffsetAtClientPoint(host, clientX, clientY);
  if (!text || caretOffset === null) return false;
  const start = text.lastIndexOf('\n', Math.max(0, caretOffset - 1)) + 1;
  const breakAt = text.indexOf('\n', caretOffset);
  const end = breakAt < 0 ? text.length : breakAt;
  return end > start && setTextSelectionOffsets(host, start, end);
}

/**
 * Photoshop's in-place type editor: a transparent DOM element laid exactly over the type box.
 *
 * **Why an overlay at all.** Clicking inside a text layer to place a caret is not something a
 * `<canvas>` can do. Canvas has no caret, no selection highlight, no character-range hit testing,
 * no IME composition, no clipboard and no native context menu — Adobe's Type tool has all six, and
 * every one of them is a browser primitive. A focusable DOM element over the canvas delegates all
 * of them to the engine that already implements them, and the canvas keeps the one thing only it
 * can do: put the glyphs into the layer.
 *
 * **How the preview shares rendering with commit.** Ordinary text uses the DOM element's glyphs.
 * Small Caps uses the Canvas renderer for visible glyphs, and makes the DOM glyphs transparent,
 * because system-specific DOM synthesis can otherwise diverge from Canvas fallback rendering.
 * The contenteditable still supplies the caret, selection, hit testing, IME composition and
 * clipboard behavior in either mode.
 *
 * **Why this is a `div[contenteditable]` and not a `<textarea>`.** A textarea's value ignores the
 * element's `white-space` entirely and no author declaration escapes it: MEASURED, headless Chromium
 * 153, `pre-wrap`, `pre-line` and `normal` all rendered the same four lines, `getComputedStyle`
 * reported `pre-line` while the value rendered `pre-wrap`, and the value charges three spaces for a
 * three-space run and `tab-size: 8` for a tab where the canvas charges one space for both. The caret
 * would then land on the DOM's line breaks, which are not the canvas's — wrong by up to a line. A
 * plain `div` under `pre-line` reproduces the canvas rule break-for-break, and
 * `contenteditable="true"` keeps it editable. `contenteditable="plaintext-only"` was measured too
 * and does NOT work: it pins the value to `pre-wrap` internally, so it behaves like a textarea.
 *
 * **What the overlay deliberately does not do.** It does not commit on `blur`. Adobe commits when
 * focus moves to another application and when a panel is clicked, but committing on every blur
 * would end the edit the moment the user reached for the Font Size field, which Adobe lets them do
 * mid-edit. Commit is on: the Commit button, `Ctrl/Cmd+Return`, the keypad `Enter`, `Esc`, a tool
 * switch (through `commitDirtyTool`), and a click elsewhere on the canvas.
 */
export const TextEditOverlay = () => {
  const [{ containerRef, toolOverlayRef, totalSize, documentFrame, toolName, layers }] = useStore();
  const { toolArgs, setToolArgs, textEditFocusRequest, consumeTextEditFocusRequest } = useCurrentTool();
  const { commitDirtyTool } = useLayers();

  const hostRef = useRef<HTMLDivElement>(null);
  const caretOffsetRef = useRef<number | null>(null);
  /**
   * A composition one of whose updates was refused while a command held the page. What it finally spells is not an edit the user was
   * allowed to make, so it is not adopted when it ends, even when the page is free by then.
   */
  const refusedCompositionRef = useRef(false);
  const handledFocusRequestIdRef = useRef(0);

  /**
   * The measuring context, in STATE rather than read from the ref during render.
   *
   * `domOverlayStyle` needs a context to read the font's own ascent and descent off, and the only
   * one there is the live tool overlay. Reading `toolOverlayRef.current` in the render body is the
   * React Compiler's `react-hooks/refs` error — a ref is not render state, and a render that depends
   * on one will not update when it changes. So the context is published into state by the same
   * layout effect that measures the fit, which is the frame in which the canvas is guaranteed to be
   * attached.
   */
  const [measureCtx, setMeasureCtx] = useState<Ctx2D | null>(null);
  useLayoutEffect(() => {
    setMeasureCtx(toolOverlayRef.current?.getContext('2d') ?? null);
  }, [toolOverlayRef]);
  /**
   * Edit mode is DERIVED, and there is no flag anywhere to set.
   *
   * A text tool argument with a box is exactly what "the user is typing into a type layer" means.
   * The string may be empty while the caret remains active, so the box is the edit-mode signal.
   */
  const args = toolName === 'text' && isTextToolArgs(toolArgs) ? toolArgs : null;
  // A draft remains editable after the user deletes every character. The rectangle, not the
  // current string length, is the durable signal that an editor is open.
  const editing = Boolean(args?.rect);
  const draftKind = args ? resolveTextKind(args) : null;
  /** The kind of the draft this editor was last seeded with; `null` while there is no editor. */
  const seededKindRef = useRef<typeof draftKind>(null);

  /**
   * The workspace's contain fit, as state rather than a ref, because the overlay's position IS its
   * style: `useContainScale` publishes a ref because painters read it inside a per-frame loop, and
   * this is not that — a resized workspace has to move the overlay, and a ref cannot schedule the
   * render that moves it.
   *
   * `containFit` is measured against `totalSize`, the DOCUMENT, which is what the workspace canvas
   * is sized in and what the browser letterboxes with `object-contain`. Its `offsetX`/`offsetY` are
   * the letterbox gaps inside the canvas element, and `getLocalCoords` subtracts exactly these two
   * numbers before dividing by `scale`, so the inverse mapping here is the same arithmetic read the
   * other way round.
   */
  const [fit, setFit] = useState<ContainDimensions | null>(null);
  const measure = useCallback(() => {
    const rect = containerRef.current ? readClientViewportRect(containerRef.current) : null;
    if (!rect || !rect.width || !rect.height || !totalSize.width || !totalSize.height) return;
    const next = containFit({ width: rect.width, height: rect.height }, totalSize);
    // Compare before publishing, because `containFit` returns a NEW object every call and this
    // runs from a layout effect whose deps include `totalSize`. Publishing unconditionally would
    // re-render on every measurement; if `totalSize` ever arrived as a fresh identity per render —
    // which is exactly what an inline literal in a `useStore` mock does — that re-render would
    // change the dep, re-run the effect, and spin. Four numbers is the whole state.
    setFit((previous) =>
      previous &&
      previous.scale === next.scale &&
      previous.offsetX === next.offsetX &&
      previous.offsetY === next.offsetY
        ? previous
        : next
    );
  }, [containerRef, totalSize]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);
  // ResizeObserver is a trigger; its border-box size is not the text overlay's client viewport.
  useResizeObserverRAF(containerRef, () => measure());

  /**
   * Publish a new string, and re-measure the box it needs.
   *
   * `calculateNewRect` is the same call the options bar's every style control routes through, and
   * for the same reason: the box is the canvas's grow-to-fit box for point type and the user's
   * dragged box for paragraph type, and only this function knows which line breaks each produces.
   * A box left at its previous size would clip the ink the user just typed.
   */
  const publish = useCallback(
    (next: string) => {
      if (!args) return;
      const pinned = isTextOriginPinned(args.editingLayerId ? layers[args.editingLayerId] : undefined);
      const nextArgs = {
        ...args,
        text: next,
        rect: calculateNewRect({ ...args, text: next }, toolOverlayRef, totalSize, pinned),
      };
      if (args.placeholderUntouched) nextArgs.placeholderUntouched = false;
      setToolArgs(nextArgs);
    },
    [args, layers, setToolArgs, toolOverlayRef, totalSize]
  );

  const readCaretOffset = useCallback((host: HTMLElement): number | null => {
    const selection = typeof window === 'undefined' ? null : window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed || !host.contains(selection.anchorNode))
      return null;
    const before = document.createRange();
    before.selectNodeContents(host);
    before.setEnd(selection.anchorNode!, selection.anchorOffset);
    return before.toString().length;
  }, []);

  const restoreCaretOffset = useCallback((host: HTMLElement, offset: number) => {
    const node = host.firstChild;
    // A CHARACTER offset addresses a text node. Against an element it would be a child index, so
    // `<span>ab</span>` at offset 1 would land after `ab` in tree order — offset 2, not 1.
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const caret = document.createRange();
    caret.setStart(node, Math.min(node.textContent?.length ?? 0, offset));
    caret.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
  }, []);

  /**
   * Keep the element and the model in step, and treat DISAGREEMENT as a new entry.
   *
   * Every keystroke publishes `host.textContent` into the model, so after this component's own
   * effects the element and `args.text` are equal by construction. Disagreement therefore means the
   * model moved without this element — and the only thing that does that is a new placement, because
   * `TextToolArea` commits the open draft and publishes the next box in the SAME batched render, so
   * a naive edit-session flag would never go false and the element would not be unmounted between them. A "have I
   * entered yet" flag gets that wrong: it is already set, so the second box came up unseeded, unfocused
   * and unselected, and typing into it did nothing.
   *
   * So the test is the element's own text against the model's, and seeding is the RESPONSE to a
   * mismatch. That also covers an undo and any future path that re-seeds a draft.
   *
   * The seed is unconditional — this is the only way into edit mode today: the Type tool places a
   * box, the box arrives holding {@link PLACEHOLDER_TEXT}, and Photoshop's "pre-selected so typing
   * replaces it" is a statement about that arrival. Selecting on every entry rather than only on a
   * placeholder entry is also what Adobe does when a type layer is entered from its `T` thumbnail, so
   * the two entries will not want different code.
   *
   * The write is guarded on inequality for a second reason: it runs on EVERY `args.text` change,
   * including the ones this component itself publishes, and rewriting `textContent` moves the caret
   * to the end — which would make typing impossible from the second character onward.
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!editing || !host) {
      seededKindRef.current = null;
      return;
    }
    // A draft changes kind only through Convert to Point / Paragraph Text. That is not a new entry:
    // selecting everything would let the next keystroke replace the whole text.
    const converted = seededKindRef.current !== null && seededKindRef.current !== draftKind;
    seededKindRef.current = draftKind;
    const seed = args?.text ?? '';
    if (converted) {
      const caret = caretOffsetRef.current;
      const previous = host.textContent ?? '';
      if (previous !== seed) host.textContent = seed;
      host.focus();
      // A wrap can swallow several spaces into one break, which moves every offset after it.
      restoreCaretOffset(host, caret === null ? seed.length : caretAfterConversion(previous, seed, caret));
      caretOffsetRef.current = readCaretOffset(host);
      return;
    }
    if (host.textContent === seed) return;
    host.textContent = seed;
    caretOffsetRef.current = null;
    host.focus();
    selectAllIn(host);
  }, [args?.text, draftKind, editing, readCaretOffset, restoreCaretOffset]);

  /**
   * A canvas press may open a committed layer before this contenteditable exists. Carry the press
   * through context, then ask the browser for the caret in the newly mounted overlay. A layer-panel
   * entry uses the same one-shot channel to select all even when its text is unchanged.
   */
  useEffect(() => {
    const request = textEditFocusRequest;
    const host = hostRef.current;
    if (!editing || !host || !request || request.id === handledFocusRequestIdRef.current) return;

    handledFocusRequestIdRef.current = request.id;
    consumeTextEditFocusRequest(request.id);
    if (args?.editingLayerId !== request.target.layerId) return;

    host.focus();
    if (request.target.kind === 'select-all') {
      selectAllIn(host);
      caretOffsetRef.current = null;
      return;
    }

    placeCaretAtClientPoint(host, request.target.clientX, request.target.clientY);
    caretOffsetRef.current = readCaretOffset(host);
  }, [args?.editingLayerId, consumeTextEditFocusRequest, editing, readCaretOffset, textEditFocusRequest]);

  /**
   * Take the caret back when it falls off the world, and only then.
   *
   * The editor is the app's only input while a draft is open, and a `mousedown` on a non-focusable
   * element — `useRect`'s `absolute inset-0` surface, which is a plain `div` — moves focus to
   * `document.body`. From there `useKeyboardEvents`' `isEditableTarget` guard stops covering the
   * document, so the NEXT LETTER runs the single-character tool shortcuts: MEASURED, headless, a
   * draft with text open, one corner drag, then typing `Beta`, gave a committed layer and a switched
   * tool. The user is typing and gets a tool change, with nothing on screen to explain it.
   *
   * **`document.body` and nothing else.** Focus that moved to the options bar, to a panel or to
   * another surface is the user doing something deliberate, and Adobe lets the type edit continue
   * across all of them, so taking the focus back from those would be the bug rather than the fix.
   * A body is not a destination anybody aimed at.
   */
  useEffect(() => {
    if (!editing) return;
    const reclaim = () => {
      const host = hostRef.current;
      if (host && document.activeElement === document.body) host.focus();
    };
    document.addEventListener('focusin', reclaim);
    return () => document.removeEventListener('focusin', reclaim);
  }, [editing]);

  /**
   * Keep the caret offset honest, because `handleInput` TRUSTS it.
   *
   * The cached offset exists to repair Chromium's caret canonicalisation after a hard break, and it
   * is only ever correct for a caret the user positioned with the KEYBOARD. A mouse click inside the
   * box, a double-click word select and a drag selection all move the caret without firing a single
   * key event, so a cache written by `handleKeyUp` keeps the offset from the previous keystroke and
   * `handleInput` then rewrites the element from a position the user never chose: typing `X` after
   * clicking between `c` and `d` in `abcdef` appended it instead, and typing over a double-click
   * selection brought the selected characters BACK. The element is the authority on where a
   * character went; the cache is a repair, and a repair must never be the thing that decides.
   *
   * `selectionchange` is the one event that covers every caret move — click, word select, drag,
   * drop, and the keyboard paths already handled — and it is dispatched as its own task, so it lands
   * before the `input` of the keystroke that follows it. `readCaretOffset` returns `null` for a
   * non-collapsed selection, so a mouse selection leaves the cache null and the reconcile branch is
   * skipped, which is the behaviour Shift+arrow already had.
   */
  useEffect(() => {
    if (!editing) return;
    const sync = () => {
      const host = hostRef.current;
      if (host) caretOffsetRef.current = readCaretOffset(host);
    };
    document.addEventListener('selectionchange', sync);
    return () => document.removeEventListener('selectionchange', sync);
  }, [editing, readCaretOffset]);

  /**
   * The text the draft holds, put back in the element.
   *
   * A command that holds the page has frozen the draft at the text it had when it was asked for (PEWORK-1672, PEMSG-11342). The browser
   * cancels what it lets a page cancel (the `beforeinput` below); an IME composition it does not, so the candidate it has already
   * written stays in the element until the composition ends. Then the element is made to show the draft again, and nothing is queued
   * to be replayed into it: what was typed meanwhile is not kept.
   */
  const showAccepted = useCallback(
    (host: HTMLElement) => {
      const accepted = args?.text ?? '';
      if (host.textContent === accepted) return;
      const caret = caretOffsetRef.current;
      host.textContent = accepted;
      restoreCaretOffset(host, Math.min(caret ?? accepted.length, accepted.length));
    },
    [args?.text, restoreCaretOffset]
  );

  /**
   * While a command holds the page the element takes no input: it is refused before the browser changes the element, which is
   * before anything is measured or published, and the user is told once (the page's own notice). A composition's updates cannot be
   * cancelled, so those are left to `showAccepted` when the composition ends, and the composition is remembered as refused: one
   * that finishes after the command is over must not bring its refused candidate back.
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!editing || !host) return;
    const refuse = (event: Event) => {
      const { inputType, isComposing } = event as InputEvent;
      if (!pageRefusesNativeInput(inputType)) return;
      // The composition's own updates are what is remembered; a browser undo is not one of them.
      if (!isNativeHistoryInput(inputType) && (isComposing || inputType === 'insertCompositionText')) {
        refusedCompositionRef.current = true;
      }
      if (event.cancelable) event.preventDefault();
    };
    host.addEventListener('beforeinput', refuse);
    return () => host.removeEventListener('beforeinput', refuse);
  }, [editing]);

  /** The element's text with its markup discarded, and the caret where it was. */
  const flattenMarkup = useCallback(
    (host: HTMLElement) => {
      const caret = readCaretOffset(host);
      host.textContent = host.textContent ?? '';
      // Rewriting `textContent` throws the caret to the end of the string, so reading it AFTER the
      // write would cache the position the user did not ask for and every later keystroke would
      // land there. MEASURED consequence: a styled drop into the middle of a draft moved the caret
      // to the end for the rest of the session.
      if (caret !== null) restoreCaretOffset(host, caret);
      caretOffsetRef.current = readCaretOffset(host);
    },
    [readCaretOffset, restoreCaretOffset]
  );

  /**
   * Adopt whatever the browser put in the element, flattened.
   *
   * The element is `contenteditable="true"` and this is the only thing standing between the
   * user and a second source of truth, so it does two jobs: it publishes the text, and it DISCARDS
   * markup. An IME is the ordinary reason a text node becomes a `<span>`; rewriting `textContent`
   * throws the markup away and costs the caret, which is the right trade for a rare event against the
   * wrong one for a common one.
   *
   * `input` is the event that brought the browser's edit, when one did: a plain character is checked against the
   * element, which is how a character that the browser put in the wrong place is repaired. The end of a
   * composition brings none.
   */
  const adoptContent = useCallback(
    (host: HTMLElement, input?: InputEvent) => {
      const previous = args?.text ?? '';
      const expectedOffset = caretOffsetRef.current;
      if (input?.inputType === 'insertText' && input.data && expectedOffset !== null) {
        const expected = `${previous.slice(0, expectedOffset)}${input.data}${previous.slice(expectedOffset)}`;
        if (expected !== host.textContent) {
          host.textContent = expected;
          restoreCaretOffset(host, expectedOffset + input.data.length);
          publish(expected);
          caretOffsetRef.current = expectedOffset + input.data.length;
          return;
        }
      }
      if (host.children.length > 0) {
        const flat = host.textContent ?? '';
        flattenMarkup(host);
        publish(flat);
        return;
      }
      publish(host.textContent ?? '');
      caretOffsetRef.current = readCaretOffset(host);
    },
    [args?.text, flattenMarkup, publish, readCaretOffset, restoreCaretOffset]
  );

  const handleInput = useCallback(
    (event: FormEvent<HTMLDivElement>) => {
      if ((event.nativeEvent as InputEvent).isComposing) {
        if (refuseWhilePageOperationHeld()) refusedCompositionRef.current = true;
        return;
      }
      const host = hostRef.current;
      if (!host) return;
      // A command holds the page: the draft is frozen at the text it had, and what the browser has put in the element since is not kept.
      // A native undo or redo the browser did not let the page cancel is put back the same way while a gesture holds the document.
      if (pageRefusesNativeInput((event.nativeEvent as InputEvent).inputType)) {
        showAccepted(host);
        return;
      }
      adoptContent(host, event.nativeEvent as InputEvent);
    },
    [adoptContent, showAccepted]
  );

  /** A new composition starts clean: only its own updates decide whether it was refused. */
  const handleCompositionStart = useCallback(() => {
    refusedCompositionRef.current = false;
  }, []);

  /**
   * The end of an IME composition.
   *
   * Chrome sends the last `input` of a composition with `isComposing` still true, and only then `compositionend`, so `handleInput`
   * has ignored every update of it: the text that was composed is in the element and in no draft. It is adopted here, as an input
   * would have adopted it, unless the composition changed nothing (one that was cancelled is not an edit, and must not
   * turn an untouched placeholder into text the user typed, with or without markup left behind). While a command holds the page, and
   * after it when an update of the composition was refused meanwhile, the element is made to show the draft instead.
   */
  const handleCompositionEnd = useCallback(
    (event: React.CompositionEvent<HTMLDivElement>) => {
      const host = event.currentTarget;
      const refused = refusedCompositionRef.current;
      refusedCompositionRef.current = false;
      if (refused || refuseWhilePageOperationHeld()) {
        showAccepted(host);
        return;
      }
      if ((host.textContent ?? '') === (args?.text ?? '')) {
        // Nothing was composed. Markup the IME left is still discarded, but without a publication: that would take an untouched
        // placeholder for text the user typed.
        if (host.children.length > 0) flattenMarkup(host);
        return;
      }
      adoptContent(host);
    },
    [adoptContent, args?.text, flattenMarkup, showAccepted]
  );

  /**
   * Paste as plain text.
   *
   * `text/plain` is the whole of the contract. A type layer here has ONE font, ONE size and ONE
   * colour for every character — mixed inline formatting is explicitly out of scope
   * (`TEXT_TOOL_REQUIREMENTS.md` §2) — so honouring the clipboard's rich flavour would produce ink
   * the layer cannot represent and would then be silently flattened on the next input anyway.
   */
  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (refuseWhilePageOperationHeld()) return;
      const plain = event.clipboardData.getData('text/plain');
      if (!plain) return;
      publish(insertPlainTextAtCaret(event.currentTarget, plain));
      // A keyboard paste is repaired by the `Ctrl/Cmd+V` keyup; a paste from the native context menu
      // fires no key event at all, so without this the next typed character reconciles against the
      // offset from before the paste.
      caretOffsetRef.current = readCaretOffset(event.currentTarget);
    },
    [publish, readCaretOffset]
  );

  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.detail === 3 && selectVisualLineAtClientY(event.currentTarget, event.clientY)) {
      event.preventDefault();
      caretOffsetRef.current = null;
      return;
    }
    if (event.detail === 4 && selectParagraphAtClientPoint(event.currentTarget, event.clientX, event.clientY)) {
      event.preventDefault();
      caretOffsetRef.current = null;
      return;
    }
    if (event.detail >= 5) {
      event.preventDefault();
      selectAllIn(event.currentTarget);
      caretOffsetRef.current = null;
    }
  }, []);

  /**
   * Enter breaks the line; the other three commit.
   *
   * **The split is Adobe's and it is not a preference.** "To begin a new line, press Enter (Windows)
   * or Return (Mac OS)" and, in the same list, "Press Ctrl+Enter (Windows) or Command+Return (Mac
   * OS)" and "Press the Enter key on the numeric keypad"
   * (https://helpx.adobe.com/photoshop/using/creating-type.html). The keypad `Enter` has no
   * modifier and reports `code: 'NumpadEnter'`, which is the only thing that distinguishes it from
   * the main `Enter` that inserts a break.
   *
   * `Esc` COMMITS, which is Adobe's shipped default and not the historical folklore: "Note that the
   * Esc key is set to commit text by default. You can change this to cancel the changes by going to
   * Edit > Preferences > Type … Then uncheck Use Esc key to commit text"
   * (https://helpx.adobe.com/photoshop/using/editing-text.html). There is no preferences store here,
   * so the default is the behaviour.
   *
   * `isComposing` is checked first and NOTHING happens during composition: the IME owns every key
   * for the length of the composition, and committing out from under it would drop the candidate the
   * user was still choosing.
   */
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing) return;
      const extendsOneWord =
        event.shiftKey &&
        event.metaKey !== event.ctrlKey &&
        !event.altKey &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight');
      if (extendsOneWord) {
        const host = event.currentTarget;
        const selection = window.getSelection();
        if (!selection || !host.contains(selection.anchorNode) || !host.contains(selection.focusNode)) return;
        const anchorOffset = textOffsetAt(host, selection.anchorNode, selection.anchorOffset);
        const focusOffset = textOffsetAt(host, selection.focusNode, selection.focusOffset);
        if (anchorOffset === null || focusOffset === null) return;

        event.preventDefault();
        const nextFocus = wordBoundaryOffset(
          host.textContent ?? '',
          focusOffset,
          event.key === 'ArrowRight' ? 'forward' : 'backward'
        );
        if (nextFocus !== null && setTextSelectionOffsets(host, anchorOffset, nextFocus)) {
          caretOffsetRef.current = null;
        }
        return;
      }
      // The keys that break the line or commit are refused before they do either; the other keys are text, and `beforeinput` refuses that.
      if ((event.key === 'Enter' || event.key === 'Escape') && !event.altKey && refuseWhilePageOperationHeld()) {
        event.preventDefault();
        return;
      }
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.nativeEvent.code === 'NumpadEnter') {
          event.preventDefault();
          commitDirtyTool();
          return;
        }
        event.preventDefault();
        const before = caretOffsetRef.current ?? readCaretOffset(event.currentTarget);
        // A non-collapsed selection means there is no cached offset to restore, and restoring one
        // would clobber the very selection the break is meant to replace.
        if (before !== null) restoreCaretOffset(event.currentTarget, before);
        publish(insertPlainTextAtCaret(event.currentTarget, '\n'));
        // READ the post-insert caret rather than asserting it. With a selection over `cd` in
        // `abcdef` the break lands at 2 and the caret at 3, while `before + 1` from a null cache
        // would have claimed 1 and put the next character in the middle of the word.
        caretOffsetRef.current = readCaretOffset(event.currentTarget);
        return;
      }
      if ((event.key === 'Enter' && (event.metaKey || event.ctrlKey)) || event.key === 'Escape') {
        event.preventDefault();
        commitDirtyTool();
      }
    },
    [commitDirtyTool, publish, readCaretOffset, restoreCaretOffset]
  );

  const handleKeyUp = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      // Mid-composition the model still holds the pre-composition string while the element holds the
      // candidate, so a cached offset measured here would be measured against text the next `input`
      // reconciles against something else. `handleKeyDown` already refuses during composition; the
      // two handlers must agree about it.
      if (event.nativeEvent.isComposing) return;
      caretOffsetRef.current = readCaretOffset(event.currentTarget);
    },
    [readCaretOffset]
  );

  if (!editing) return null;

  // `editing` is a boolean stored in a variable, so the narrowing `isTextToolArgs` performed above
  // has to be re-established before reading the draft rectangle.
  if (!args?.rect) return null;
  const rect = args.rect;
  const style = resolveTextStyle(args);
  const canvasOwnsSmallCapsPreview = style.smallCaps && !style.allCaps;
  const scale = fit?.scale ?? 1;

  const editLayerId = args.editingLayerId;
  const editLayer = editLayerId ? layers[editLayerId] : undefined;
  const layerAffine = editLayer ? getLayerAffineTransform(editLayer) : IDENTITY_AFFINE_TRANSFORM;
  const hasNonIdentityAffine = !isIdentityAffineTransform(layerAffine);
  const hasAngle = args.angle !== undefined && args.angle !== 0;
  const editLayerCanvasPos = editLayer
    ? documentToCanvasPos(editLayer.pos, documentFrame ?? documentFrameFromSize(totalSize))
    : null;
  const localTextRect = editLayerCanvasPos
    ? {
        x1: rect.x1 - editLayerCanvasPos.x,
        y1: rect.y1 - editLayerCanvasPos.y,
        x2: rect.x2 - editLayerCanvasPos.x,
        y2: rect.y2 - editLayerCanvasPos.y,
      }
    : rect;

  // Compose the layer affine with the text's own angle into a single CSS matrix.
  // On canvas, `renderText` applies the angle around the rect centre, then
  // `drawEvaluatedPresentation` applies the layer affine on top. In CSS, the
  // rightmost function runs first, so angle (inner) is composed under the affine.
  // The affine acts in layer-local pixels; the element lives in CSS pixels scaled
  // by `fit.scale`, so its translation is converted after adjusting for the
  // element's current local origin.
  // The linear part (a,b,c,d) is dimensionless and needs no scaling.
  // `transformOrigin: '0 0'` keeps the matrix relative to the current text box.
  let transformStr: string | undefined;
  if (hasNonIdentityAffine) {
    let matrix: AffineTransform = layerAffine;
    if (hasAngle && args.angle !== undefined) {
      const centerX = (localTextRect.x1 + localTextRect.x2) / 2;
      const centerY = (localTextRect.y1 + localTextRect.y2) / 2;
      const angleRad = (args.angle * Math.PI) / 180;
      const angleMatrix = rotationAffineAroundPoint(angleRad, { x: centerX, y: centerY });
      matrix = multiplyAffineTransforms(layerAffine, angleMatrix);
    }
    const originX = localTextRect.x1;
    const originY = localTextRect.y1;
    const textBoxMatrix = {
      ...matrix,
      e: matrix.a * originX + matrix.c * originY + matrix.e - originX,
      f: matrix.b * originX + matrix.d * originY + matrix.f - originY,
    };
    transformStr = `matrix(${textBoxMatrix.a},${textBoxMatrix.b},${textBoxMatrix.c},${textBoxMatrix.d},${textBoxMatrix.e * scale},${textBoxMatrix.f * scale})`;
  } else if (hasAngle && args.angle !== undefined) {
    transformStr = `rotate(${args.angle}deg)`;
  }

  const css = domOverlayStyle(measureCtx, style, scale);
  // CSS refuses a negative padding, which a line step well above the ink asks for. An empty block before
  // the text takes the negative part, so the box, its hit area and its rotation stay put.
  const lift = Math.min(0, Number.parseFloat(css.paddingTop));
  if (lift < 0) css.paddingTop = '0px';

  return (
    <div
      ref={hostRef}
      id="text-edit-overlay"
      data-testid="text-edit-overlay"
      data-text-kind={resolveTextKind(args)}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label="Type layer text"
      spellCheck={false}
      className={lift < 0 ? "before:block before:content-[''] before:mb-[var(--text-lift)]" : undefined}
      onInput={handleInput}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onPaste={handlePaste}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onClick={handleClick}
      style={{
        ...(lift < 0 ? { ['--text-lift' as string]: `${lift}px` } : {}),
        pointerEvents: 'auto',
        position: 'absolute',
        left: `${(fit?.offsetX ?? 0) + rect.x1 * scale}px`,
        top: `${(fit?.offsetY ?? 0) + rect.y1 * scale}px`,
        width: `${(rect.x2 - rect.x1) * scale}px`,
        height: `${(rect.y2 - rect.y1) * scale}px`,
        transform: transformStr,
        transformOrigin: hasNonIdentityAffine ? '0 0' : 'center center',
        boxSizing: 'border-box',
        margin: 0,
        border: 'none',
        outline: 'none',
        boxShadow: 'none',
        background: 'transparent',
        // Visible, not hidden, and the asymmetry is the point: a box has to CONTAIN its ink, and a
        // box whose leading is under the font's own ascent puts the first line's ink above its own
        // top edge. Clipping it would show less type than Photoshop shows, and the paragraph box is
        // allowed to overflow in Adobe anyway — that is what the overflow icon reports.
        overflow: 'visible',
        ...css,
        ...(canvasOwnsSmallCapsPreview
          ? {
              color: 'transparent',
              textDecorationColor: 'transparent',
              textDecorationLine: 'none',
              WebkitTextFillColor: 'transparent',
            }
          : {}),
      }}
    />
  );
};
