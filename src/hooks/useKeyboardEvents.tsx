import { claimShortcut, keyboardContext, observeKeyboardOrigin } from './keyboard-ownership.ts';
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { announceForegroundRefusal, foregroundAdmits } from '../contexts/foreground-authority.ts';
import {
  cancelHeldDocumentOperation,
  isDocumentGestureOpen,
  refuseWhileOperationHeld,
  resetDocumentGestures,
} from './document-gesture.ts';

export type KeyboardShortcut = {
  key: string;
  onKeyDown: (event: KeyboardEvent) => void;
  enabled?: boolean;
  mutatesDocument?: boolean; // Default: true. A document-committing gesture is in progress, so this registration must not run. Set to `false` ONLY for a shortcut that is about the gesture itself — `Escape` cancelling the draft, `Enter` finishing it, `Backspace` removing the last anchor, a popup's own `Escape` — because refusing those would leave the gesture with no way out. A registration that defaults to `true` is safe without anyone having thought about it; the exemption has to be argued for.
  preventDefault?: boolean;
  stopPropagation?: boolean;
  // The default is canvas only. Editor chords also work on nonediting UI.
  // Tool selection is explicit on the few surfaces that share it. A
  // view control can select another view tool, never a document tool.
  scope?: 'editor' | 'tool' | 'view';
  // Auto-repeat belongs exclusively to the binding selected on keydown.
  repeat?: boolean;
  // When one registration serves several actions, name the live one.
  // Changing a value within that action (e.g. tip size) keeps the press.
  repeatTarget?: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
  mod?: boolean;
};

type KeyboardShortcutGetter = () => { shortcut: KeyboardShortcut; binding: symbol };

type KeyboardEventsContextState = {
  registerKeyDownShortcut: (shortcutGetter: KeyboardShortcutGetter) => () => void;
};

const KeyboardEventsContext = createContext<KeyboardEventsContextState | undefined>(undefined);

function normalizeKey(key: string) {
  return key.length === 1 ? key.toLowerCase() : key;
}

function matchesShortcut(event: KeyboardEvent, shortcut: KeyboardShortcut) {
  if (normalizeKey(event.key) !== normalizeKey(shortcut.key)) {
    return false;
  }

  if (shortcut.mod !== undefined && (event.metaKey || event.ctrlKey) !== shortcut.mod) {
    return false;
  }

  if (shortcut.ctrl !== undefined && event.ctrlKey !== shortcut.ctrl) {
    return false;
  }

  if (shortcut.shift !== undefined && event.shiftKey !== shortcut.shift) {
    return false;
  }

  if (shortcut.alt !== undefined && event.altKey !== shortcut.alt) {
    return false;
  }

  if (shortcut.meta !== undefined && event.metaKey !== shortcut.meta) {
    return false;
  }

  return true;
}

export const KeyboardEventsProvider = ({ children }: { children: React.ReactNode }) => {
  useLayoutEffect(observeKeyboardOrigin, []);
  const keyDownShortcutsRef = useRef<KeyboardShortcutGetter[]>([]);

  const registerKeyDownShortcut = useCallback((shortcutGetter: KeyboardShortcutGetter) => {
    keyDownShortcutsRef.current.push(shortcutGetter);

    return () => {
      keyDownShortcutsRef.current = keyDownShortcutsRef.current.filter((item) => item !== shortcutGetter);
    };
  }, []);

  useEffect(() => {
    // The gesture slot is module-level, so it outlives any one mount. A claim
    // leaked by a mount that is already gone — an unmount between claim and
    // commit, or a test case that never released — would otherwise gate every
    // later keystroke in the session. Clearing on mount and again on cleanup
    // bounds that leak to the mount that leaked it.
    resetDocumentGestures();

    const handleKeyDown = (event: KeyboardEvent) => {
      const { surface, composing, overlay, escapeTicket, blockedRepeat } = keyboardContext(event);
      if (event.defaultPrevented || composing || overlay || surface === 'drag' || surface === 'editable') return;
      const shortcuts = keyDownShortcutsRef.current;
      // A held edit takes the entire canvas Escape. A local dismissal, even
      // one handled later at window bubble, must never abort an operation.
      if (escapeTicket) {
        if (!event.repeat) cancelHeldDocumentOperation(escapeTicket);
        return;
      }

      // Keep PE1672 admission independent of keyboard ownership. The gate
      // is read once and only an eligible binding may announce a refusal.
      const gestureOpenAtKeyDown = isDocumentGestureOpen();
      const decodeHoldsPage = !foregroundAdmits();
      for (let i = shortcuts.length - 1; i >= 0; i--) {
        const { shortcut, binding } = shortcuts[i]();
        if (!shortcut || shortcut.enabled === false) continue;

        if (!matchesShortcut(event, shortcut)) continue;
        const chord = shortcut.scope === 'editor' && (shortcut.mod || shortcut.key === 'F7');
        if (blockedRepeat && !chord) continue;
        if (surface !== 'canvas') {
          const tool = surface === 'tools' && (shortcut.scope === 'tool' || shortcut.scope === 'view');
          const view = surface === 'view' && shortcut.scope === 'view';
          if (!chord && !tool && !view) continue;
        }

        // Only a shortcut owned by this surface can reach refusal reporting.
        if (shortcut.mutatesDocument !== false && (gestureOpenAtKeyDown || decodeHoldsPage)) {
          if (!event.repeat) {
            if (gestureOpenAtKeyDown) refuseWhileOperationHeld();
            else announceForegroundRefusal();
          }
          continue;
        }

        // A mismatched winner cannot pass the repeat to an older binding.
        // Keep reserved browser commands (e.g. Downloads) suppressed.
        if (!claimShortcut(event, binding)) {
          if (chord && shortcut.preventDefault) event.preventDefault();
          return;
        }

        if (shortcut.preventDefault) event.preventDefault();

        if (shortcut.stopPropagation) {
          event.stopPropagation();
        }

        // Claim the native default for the lifetime of a held shortcut.
        if (event.repeat && !shortcut.repeat) return;

        shortcut.onKeyDown(event);
        break;
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      // Paired with the mount-time clear: the provider going away must not leave
      // a claim behind for whatever mounts next, or the keyboard stays dead for
      // the rest of the session with nothing on screen to explain it.
      resetDocumentGestures();
    };
  }, []);

  const value = useMemo(
    () => ({
      registerKeyDownShortcut,
    }),
    [registerKeyDownShortcut]
  );

  return <KeyboardEventsContext.Provider value={value}>{children}</KeyboardEventsContext.Provider>;
};

function useKeyboardEvents() {
  const context = useContext(KeyboardEventsContext);
  if (!context) {
    throw new Error('useKeyboardEvents must be used within a KeyboardEventsProvider');
  }
  return context;
}

export function useKeyDownShortcut(shortcut: KeyboardShortcut) {
  const { registerKeyDownShortcut } = useKeyboardEvents();
  // The registration keeps its priority across renders. A callback can
  // read new values without transferring the press to a new command.
  const registration = useRef({ shortcut, binding: Symbol() });
  useLayoutEffect(() => {
    registration.current.shortcut = shortcut;
  }, [shortcut]);

  useLayoutEffect(() => {
    registration.current.binding = Symbol(shortcut.key);
  }, [
    shortcut.key,
    shortcut.scope,
    shortcut.enabled,
    shortcut.repeat,
    shortcut.repeatTarget,
    shortcut.mod,
    shortcut.ctrl,
    shortcut.meta,
    shortcut.alt,
    shortcut.shift,
    shortcut.mutatesDocument,
  ]);

  useLayoutEffect(() => {
    return registerKeyDownShortcut(() => registration.current);
  }, [registerKeyDownShortcut]);
}
