import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { insertPlainTextAtCaret } from '../contenteditable-text.ts';

/**
 * PEWORK-382: `insertPlainTextAtCaret` may only delete what lies inside the editing host. A DOM `Range` can start
 * inside the host and end in a sibling (or the reverse, or contain the host), and `Range.deleteContents()` then
 * deletes the outside content too. The fixture is a real DOM (jsdom): a wrapper with a sibling before and after
 * the host, so every external node is checkable by identity as well as by text.
 */
describe('insertPlainTextAtCaret stays inside its host', () => {
  let wrap: HTMLDivElement;
  let before: HTMLParagraphElement;
  let host: HTMLDivElement;
  let after: HTMLParagraphElement;
  let beforeText: Node;
  let afterText: Node;

  const selection = (): Selection => {
    const s = window.getSelection();
    if (!s) throw new Error('no selection in this environment');
    return s;
  };

  beforeEach(() => {
    wrap = document.createElement('div');
    before = document.createElement('p');
    before.textContent = 'BEFORE';
    host = document.createElement('div');
    host.contentEditable = 'true';
    host.textContent = 'hello world';
    after = document.createElement('p');
    after.textContent = 'AFTER';
    wrap.append(before, host, after);
    document.body.appendChild(wrap);
    beforeText = before.firstChild as Node;
    afterText = after.firstChild as Node;
    selection().removeAllRanges();
  });

  afterEach(() => {
    selection().removeAllRanges();
    wrap.remove();
  });

  /** Everything outside the host is exactly as it was, node for node. */
  const expectOutsideUntouched = (): void => {
    expect(Array.from(wrap.childNodes)).toEqual([before, host, after]);
    expect(Array.from(wrap.childNodes).map((n) => n)).toHaveLength(3);
    expect(before.childNodes).toHaveLength(1);
    expect(before.firstChild).toBe(beforeText);
    expect(before.textContent).toBe('BEFORE');
    expect(after.childNodes).toHaveLength(1);
    expect(after.firstChild).toBe(afterText);
    expect(after.textContent).toBe('AFTER');
    expect(host.parentNode).toBe(wrap);
  };

  /** The caret is collapsed inside the host, at `offset` of its single text node. */
  const expectCaretInHost = (offset: number): void => {
    const s = selection();
    expect(s.rangeCount).toBe(1);
    expect(s.isCollapsed).toBe(true);
    expect(host.contains(s.anchorNode)).toBe(true);
    expect(s.anchorNode).toBe(host.firstChild);
    expect(s.anchorOffset).toBe(offset);
  };

  describe('a range that leaves the host', () => {
    // Each case builds a selection with the named endpoints. None of them may delete or move anything outside.
    const cases: Array<[string, () => void]> = [
      [
        'starts in the host and ends in the following sibling',
        () => selection().setBaseAndExtent(host.firstChild as Node, 6, afterText, 2),
      ],
      [
        'starts in the preceding sibling and ends in the host',
        () => selection().setBaseAndExtent(beforeText, 3, host.firstChild as Node, 5),
      ],
      [
        'is made backwards, from the following sibling into the host',
        () => selection().setBaseAndExtent(afterText, 2, host.firstChild as Node, 3),
      ],
      [
        'is made backwards, from the host into the preceding sibling',
        () => selection().setBaseAndExtent(host.firstChild as Node, 4, beforeText, 1),
      ],
      ['contains the whole host and both siblings', () => selection().setBaseAndExtent(beforeText, 0, afterText, 5)],
      [
        'ends at the parent boundary just after the host',
        () => selection().setBaseAndExtent(host.firstChild as Node, 6, wrap, 2),
      ],
      [
        'starts at the parent boundary just before the host',
        () => selection().setBaseAndExtent(wrap, 1, host.firstChild as Node, 5),
      ],
      ['is the parent boundary around the host', () => selection().setBaseAndExtent(wrap, 1, wrap, 2)],
      [
        'starts in the host element boundary and ends in the following sibling',
        () => selection().setBaseAndExtent(host, 0, afterText, 5),
      ],
    ];

    it.each(cases)('a selection that %s deletes nothing outside and appends to the host', (_name, select) => {
      select();
      expect(selection().rangeCount).toBe(1);
      const result = insertPlainTextAtCaret(host, '!');
      expect(result).toBe('hello world!');
      expect(host.textContent).toBe('hello world!');
      expectOutsideUntouched();
      expectCaretInHost('hello world!'.length);
    });

    it('also holds for a multiline and a surrogate-pair insertion', () => {
      selection().setBaseAndExtent(host.firstChild as Node, 6, afterText, 2);
      expect(insertPlainTextAtCaret(host, 'a\n\u{1F600}')).toBe('hello worlda\n\u{1F600}');
      expectOutsideUntouched();
      expectCaretInHost('hello worlda\n\u{1F600}'.length);
    });

    it('an element sibling with markup keeps its subtree', () => {
      after.innerHTML = '<b>AF</b><i>TER</i>';
      const subtree = Array.from(after.childNodes);
      const html = after.innerHTML;
      selection().setBaseAndExtent(host.firstChild as Node, 2, (after.lastChild as Node).firstChild as Node, 1);
      insertPlainTextAtCaret(host, '#');
      expect(after.innerHTML).toBe(html);
      expect(Array.from(after.childNodes)).toEqual(subtree);
      expect(host.textContent).toBe('hello world#');
    });
  });

  describe('a range that stays inside the host', () => {
    it('inserts at a collapsed caret and puts the caret after the new text', () => {
      selection().setBaseAndExtent(host.firstChild as Node, 5, host.firstChild as Node, 5);
      expect(insertPlainTextAtCaret(host, ',')).toBe('hello, world');
      expectOutsideUntouched();
      expectCaretInHost(6);
    });

    it('replaces a selection inside one text node', () => {
      selection().setBaseAndExtent(host.firstChild as Node, 6, host.firstChild as Node, 11);
      expect(insertPlainTextAtCaret(host, 'there')).toBe('hello there');
      expectOutsideUntouched();
      expectCaretInHost(11);
    });

    it('replaces a selection that spans several nodes inside the host', () => {
      host.innerHTML = '<span>ab</span>cd<b>ef</b>';
      const spanText = (host.firstChild as Node).firstChild as Node;
      const boldText = (host.lastChild as Node).firstChild as Node;
      selection().setBaseAndExtent(spanText, 1, boldText, 1);
      expect(insertPlainTextAtCaret(host, 'X')).toBe('aXf');
      expect(host.childNodes).toHaveLength(1);
      expectOutsideUntouched();
      expectCaretInHost(2);
    });

    it('treats the host element itself as inside: start and end at its own boundaries', () => {
      selection().setBaseAndExtent(host, 0, host, host.childNodes.length);
      expect(insertPlainTextAtCaret(host, 'all')).toBe('all');
      expectOutsideUntouched();
      expectCaretInHost(3);
    });

    it('start at the host boundary and end inside its text', () => {
      selection().setBaseAndExtent(host, 0, host.firstChild as Node, 6);
      expect(insertPlainTextAtCaret(host, '>')).toBe('>world');
      expectOutsideUntouched();
      expectCaretInHost(1);
    });

    it('start inside its text and end at the host boundary', () => {
      selection().setBaseAndExtent(host.firstChild as Node, 5, host, host.childNodes.length);
      expect(insertPlainTextAtCaret(host, '.')).toBe('hello.');
      expectOutsideUntouched();
      expectCaretInHost(6);
    });

    it('a backwards selection inside the host is replaced like a forward one', () => {
      selection().setBaseAndExtent(host.firstChild as Node, 8, host.firstChild as Node, 2);
      expect(insertPlainTextAtCaret(host, '-')).toBe('he-rld');
      expectOutsideUntouched();
      expectCaretInHost(3);
    });

    it('counts a surrogate pair as two UTF-16 units for the caret', () => {
      host.textContent = 'a\u{1F600}b';
      selection().setBaseAndExtent(host.firstChild as Node, 3, host.firstChild as Node, 3);
      expect(insertPlainTextAtCaret(host, '\u{1F600}')).toBe('a\u{1F600}\u{1F600}b');
      expectCaretInHost(5);
    });

    it('replaces a selected surrogate pair as a whole', () => {
      host.textContent = 'a\u{1F600}b';
      selection().setBaseAndExtent(host.firstChild as Node, 1, host.firstChild as Node, 3);
      expect(insertPlainTextAtCaret(host, 'X')).toBe('aXb');
      expectCaretInHost(2);
    });

    it('inserts multiline text as one text node with the caret after it', () => {
      selection().setBaseAndExtent(host.firstChild as Node, 5, host.firstChild as Node, 5);
      expect(insertPlainTextAtCaret(host, '\nI\n')).toBe('hello\nI\n world');
      expect(host.childNodes).toHaveLength(1);
      expectOutsideUntouched();
      expectCaretInHost(8);
    });
  });

  describe('no usable range', () => {
    it('appends when there is no range at all', () => {
      expect(selection().rangeCount).toBe(0);
      expect(insertPlainTextAtCaret(host, '!')).toBe('hello world!');
      expectOutsideUntouched();
      expectCaretInHost(12);
    });

    it('appends to an empty host', () => {
      host.textContent = '';
      expect(insertPlainTextAtCaret(host, 'x')).toBe('x');
      expectOutsideUntouched();
      expectCaretInHost(1);
    });

    it('appends when the whole range is outside the host', () => {
      selection().setBaseAndExtent(beforeText, 1, beforeText, 4);
      expect(insertPlainTextAtCaret(host, '!')).toBe('hello world!');
      expectOutsideUntouched();
      expectCaretInHost(12);
    });
  });

  describe('a host in another document', () => {
    it('builds its ranges and selection in the host document and leaves the main selection alone', () => {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      try {
        const doc = frame.contentDocument as Document;
        const win = frame.contentWindow as Window;
        const inner = doc.createElement('div');
        inner.contentEditable = 'true';
        inner.textContent = 'abcdef';
        const sibling = doc.createElement('p');
        sibling.textContent = 'SIBLING';
        doc.body.append(inner, sibling);
        const own = win.getSelection() as Selection;
        own.setBaseAndExtent(inner.firstChild as Node, 2, sibling.firstChild as Node, 3);
        selection().setBaseAndExtent(afterText, 1, afterText, 3);

        expect(insertPlainTextAtCaret(inner, '!')).toBe('abcdef!');
        expect(sibling.textContent).toBe('SIBLING');
        expect(own.rangeCount).toBe(1);
        expect(own.isCollapsed).toBe(true);
        expect(inner.contains(own.anchorNode)).toBe(true);
        expect(own.anchorOffset).toBe(7);
        // The main window's selection and nodes were not touched.
        expect(selection().anchorNode).toBe(afterText);
        expectOutsideUntouched();
        expect(host.textContent).toBe('hello world');
      } finally {
        frame.remove();
      }
    });

    it('replaces a selection inside a host that lives in another document', () => {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      try {
        const doc = frame.contentDocument as Document;
        const win = frame.contentWindow as Window;
        const inner = doc.createElement('div');
        inner.contentEditable = 'true';
        inner.textContent = 'abcdef';
        doc.body.appendChild(inner);
        const own = win.getSelection() as Selection;
        own.setBaseAndExtent(inner.firstChild as Node, 1, inner.firstChild as Node, 4);
        selection().setBaseAndExtent(afterText, 1, afterText, 3);

        expect(insertPlainTextAtCaret(inner, 'XY')).toBe('aXYef');
        expect(own.isCollapsed).toBe(true);
        expect(own.anchorNode).toBe(inner.firstChild);
        expect(own.anchorOffset).toBe(3);
        expect(selection().anchorNode).toBe(afterText);
        expectOutsideUntouched();
      } finally {
        frame.remove();
      }
    });
  });
});
