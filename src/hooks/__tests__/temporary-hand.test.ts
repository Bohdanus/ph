import { describe, expect, it } from 'vitest';

import { beginTemporaryHandFromSpace, setTemporaryHandActive, isTemporaryHandActive } from '../temporary-hand.ts';

describe('temporary-hand', () => {
  function dispatchSpace(target: Element, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space', ...init });
    target.dispatchEvent(event);
    return event;
  }

  it('activates Hand and prevents page scrolling from the canvas surface', () => {
    const canvasSurface = document.createElement('div');
    canvasSurface.setAttribute('role', 'application');
    canvasSurface.tabIndex = 0;
    const event = dispatchSpace(canvasSurface);

    expect(beginTemporaryHandFromSpace(event, true, 'brush')).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(isTemporaryHandActive()).toBe(true);
  });

  it('leaves editable text and native Space controls to the browser', () => {
    const editable = document.createElement('span');
    editable.setAttribute('contenteditable', 'true');
    const nestedText = document.createElement('b');
    editable.append(nestedText);
    const roleTarget = (role: string) => {
      const element = document.createElement('div');
      element.setAttribute('role', role);
      return element;
    };
    const link = document.createElement('a');
    link.href = '#settings';
    const targets = [
      nestedText,
      document.createElement('input'),
      document.createElement('textarea'),
      document.createElement('select'),
      document.createElement('button'),
      roleTarget('button'),
      roleTarget('slider'),
      roleTarget('textbox'),
      link,
    ];

    for (const target of targets) {
      setTemporaryHandActive(false);
      const event = dispatchSpace(target);
      expect(beginTemporaryHandFromSpace(event, true, 'brush')).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(isTemporaryHandActive()).toBe(false);
    }
  });

  it('does not claim Space during IME composition or a modified shortcut', () => {
    const surface = document.createElement('div');

    for (const init of [{ isComposing: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      const event = dispatchSpace(surface, init);
      expect(beginTemporaryHandFromSpace(event, true, 'brush')).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(isTemporaryHandActive()).toBe(false);
    }
  });

  it('does not claim a Space event another handler already handled', () => {
    const surface = document.createElement('div');
    surface.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    const event = dispatchSpace(surface);

    expect(beginTemporaryHandFromSpace(event, true, 'brush')).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(isTemporaryHandActive()).toBe(false);
  });

  it('requires an image, a non-text tool, and the Space key', () => {
    const surface = document.createElement('div');

    for (const [hasImage, toolName, code] of [
      [false, 'brush', 'Space'],
      [true, 'text', 'Space'],
      [true, 'brush', 'KeyA'],
    ] as const) {
      const event = new KeyboardEvent('keydown', { code, cancelable: true });
      surface.dispatchEvent(event);
      expect(beginTemporaryHandFromSpace(event, hasImage, toolName)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(isTemporaryHandActive()).toBe(false);
    }
  });

  beforeEach(() => {
    // Reset to default state before each test
    setTemporaryHandActive(false);
  });

  it('isTemporaryHandActive returns false by default', () => {
    expect(isTemporaryHandActive()).toBe(false);
  });

  it('setTemporaryHandActive sets the state', () => {
    setTemporaryHandActive(true);
    expect(isTemporaryHandActive()).toBe(true);

    setTemporaryHandActive(false);
    expect(isTemporaryHandActive()).toBe(false);
  });

  it('can be toggled multiple times', () => {
    expect(isTemporaryHandActive()).toBe(false);
    setTemporaryHandActive(true);
    expect(isTemporaryHandActive()).toBe(true);
    setTemporaryHandActive(false);
    expect(isTemporaryHandActive()).toBe(false);
    setTemporaryHandActive(true);
    expect(isTemporaryHandActive()).toBe(true);
  });
});
