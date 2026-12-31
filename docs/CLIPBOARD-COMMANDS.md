# Clipboard commands

Record for PEWORK-1348, 31 December 2026: which command reads or writes which clipboard today, and what a test still has
to show. It is a static read of the source on that day. A behaviour is proved only where a test is named. What a paste or
a copy does to **layers** is in [`LAYER-CREATION-MATRIX.md`](LAYER-CREATION-MATRIX.md) (M-45 to M-50) and is not repeated
here. No Photoshop run was made and no Adobe page was fetched for this file.

## Two clipboards

- **App clipboard:** `selectionClipboard` in the Store: one bitmap with its position. It is not the operating system's.
- **System clipboard:** `navigator.clipboard`. The app **reads** images from it (`readImageFromClipboard`) and **never
  writes** to it: `copyRectToClipboard` (`util/clipboard.ts`) and `copyCanvasToClipboard` (`util/selection.ts`) write,
  but no production code calls either.

So what is copied here cannot be pasted into another program.

### How long the app clipboard lasts

| Event                                               | Effect                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Copy                                                | Replaces the entry. A refused copy leaves the previous one.                            |
| Paste, Layer via Copy                               | Leave the entry as it is.                                                              |
| Switching, adding or closing a photo in a workspace | Kept: it is not part of one photo's state (`document-slice.ts`).                       |
| New document, Open (the document is replaced)       | Cleared: the replacement sets `selectionClipboard: null` (`useLayer.ts`, `useApp.ts`). |

Nothing else clears it. With no open document (the workspace shell) the entry stays, and every paste is refused
(PEWORK-581).

## Commands

| Command                                | Source of pixels                                                   | Writes                    | With nothing to act on                        |
| -------------------------------------- | ------------------------------------------------------------------ | ------------------------- | --------------------------------------------- |
| `Ctrl/Cmd+C`                           | Active selection, from the composited canvas (`copySelection`)     | App clipboard, no History | No selection: logs `Failed to copy selection` |
| Copy button in a selection tool's bar  | The same, for the selection that tool names                        | App clipboard, no History | Button disabled or the handler returns        |
| `Ctrl/Cmd+V`                           | App clipboard; the system clipboard only if the app one is empty   | One new layer             | Nothing to read: no layer                     |
| Paste button in a selection tool's bar | App clipboard only                                                 | One new layer             | Button disabled                               |
| `Ctrl/Cmd+J` (Layer via Copy)          | Active selection, from the composited canvas, after Gallery drafts | One new layer             | No selection: nothing, and nothing logged     |
| Paste inside the text editor           | `text/plain` from the system clipboard (`TextEditOverlay`)         | The text being edited     | The editor's own handling                     |
| Cut, Copy Merged, Paste in Place/Into  | No such command (`Ctrl/Cmd+X` is unbound)                          |                           |                                               |

The keyboard commands are registered with `preventDefault` while a document has an image, and, like the other shortcuts,
do not fire in an editable field.

## Consequences worth a decision

1. **One in-app Copy hides the system clipboard from `Ctrl/Cmd+V` until the document is replaced.** A failed in-app paste must not
   fall back to an unrelated image (`AppKeyboardShortcuts.test.tsx`, "does not replace a failed in-app paste with an
   unrelated system clipboard image"), but the same rule also applies after a successful one, however long ago the copy
   was: an image copied afterwards in another program cannot be pasted.
2. **Copy does not reach other programs**, although the key and the label are the system's.
3. **Plain Copy takes what the canvas shows.** It copies the composite, not the active layer, and unlike Layer via Copy it
   does not discard a Filter Gallery draft first (PEWORK-261). With a draft on the canvas, Select All and Copy take the
   drafted pixels, and after Cancel, Paste adds them as a new layer (`e2e/filter-gallery-draft-commit.spec.ts`). To
   decide: copy the committed pixels, refuse, or offer "copy what is shown" as a command of its own.
4. **Copy reads pixels and selection at the moment of the call.** Whether a pending History replay can leave the canvas
   and the selection from different states at that moment was raised on the ticket (PH-HISTORY-ESCAPES-1740-1224) and has
   not been reproduced.

## Test plan

Each item is a new test file or new cases, with no change to runtime code. Items 1 to 3 state today's behaviour; 4 and 5
are questions whose answer is not known.

1. No command writes the system clipboard: with `navigator.clipboard.write` spied, run `Ctrl/Cmd+C` and each Copy button.
2. After a successful Copy and Paste, `Ctrl/Cmd+V` still does not read the system clipboard; after the document is
   replaced (New or Open today) it does.
3. Copy in one workspace photo, switch, paste in the other; replacing the document then clears it. A New or Open that
   adds a photo instead of replacing one should keep it.
4. Copy with a Filter Gallery draft on the canvas: covered for Select All (see above). The Copy button of a selection
   tool's bar with a draft is not covered.
5. Copy while a History replay is pending: refused, or pixels and selection from the same accepted state.

Not covered by any of these, and needing a real browser: the clipboard permission prompt, the lifetime of a system
clipboard image, pasting at a device pixel ratio of 2, and every comparison with Photoshop.
