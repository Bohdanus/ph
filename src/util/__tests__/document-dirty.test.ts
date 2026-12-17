import { describe, expect, it } from 'vitest';
import { hasDiscardableWork, workspaceHasDiscardableWork } from '../document-dirty.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import type { TextToolArgs } from '../../tools/text.ts';

const clean = {
  hasImage: true,
  hasUnsavedChanges: false,
  currentArgs: { toolName: 'draw' } as ToolArgs,
  pendingPreviewCount: 0,
};

/** A typed-but-unplaced text box: `hasPendingText`'s exact shape. */
const pendingText = {
  toolName: 'text',
  text: 'hello',
  rect: { x: 0, y: 0, width: 100, height: 20 },
} as unknown as TextToolArgs & { toolName: 'text' };

describe('hasDiscardableWork', () => {
  it('is false for a document with nothing in it', () => {
    expect(hasDiscardableWork(clean)).toBe(false);
  });

  it('is true once the document has committed work', () => {
    expect(hasDiscardableWork({ ...clean, hasUnsavedChanges: true })).toBe(true);
  });

  it('is true for a typed but unplaced text box, which has not been committed', () => {
    // The half of the predicate that `hasUnsavedChanges` alone cannot see: the text lives
    // only in `currentArgs` until a tool commit moves it onto the timeline.
    expect(hasDiscardableWork({ ...clean, currentArgs: pendingText })).toBe(true);
  });

  it('is true for an in-flight tool preview, which dispatches nothing at all', () => {
    // A brush stroke mid-drag and a Levels slider pulled halfway both live in
    // `previewLayers` and write no history, so `hasUnsavedChanges` is still false.
    expect(hasDiscardableWork({ ...clean, pendingPreviewCount: 1 })).toBe(true);
  });

  it('ignores every signal when there is no document to discard', () => {
    // Not a hypothetical: the startup blank document and `Main`'s empty-state buttons both
    // run with `hasImage` false, and a prompt there could only ever be answered "yes".
    expect(hasDiscardableWork({ ...clean, hasImage: false, hasUnsavedChanges: true })).toBe(false);
    expect(hasDiscardableWork({ ...clean, hasImage: false, currentArgs: pendingText })).toBe(false);
    expect(hasDiscardableWork({ ...clean, hasImage: false, pendingPreviewCount: 3 })).toBe(false);
  });

  it('ignores a text draft with no rectangle, which nothing would ever commit', () => {
    const { rect: _rect, ...withoutRect } = pendingText;
    expect(hasDiscardableWork({ ...clean, currentArgs: withoutRect as ToolArgs })).toBe(false);
  });

  it('ignores empty tool args, which is what every non-text tool carries', () => {
    expect(hasDiscardableWork({ ...clean, currentArgs: {} as ToolArgs })).toBe(false);
    expect(hasDiscardableWork({ ...clean, currentArgs: null as unknown as ToolArgs })).toBe(false);
  });
});

describe('workspaceHasDiscardableWork', () => {
  const photo = (id: string, hasUnsavedChanges: boolean, hasImage = true) => ({
    id,
    data: { hasImage, hasUnsavedChanges },
  });

  it('equals hasDiscardableWork(live) with no workspace', () => {
    expect(workspaceHasDiscardableWork({ live: clean })).toBe(false);
    expect(workspaceHasDiscardableWork({ live: clean, workspace: null })).toBe(false);
    expect(workspaceHasDiscardableWork({ live: { ...clean, hasUnsavedChanges: true } })).toBe(true);
  });

  it('is clean for an empty workspace and for clean photos', () => {
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: null, sessions: [] } })).toBe(false);
    const sessions = [photo('a', false), photo('b', false)];
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: 'b', sessions } })).toBe(false);
  });

  it('is dirty when the live photo is dirty, whatever is parked', () => {
    const sessions = [photo('a', false), photo('b', false)];
    expect(
      workspaceHasDiscardableWork({
        live: { ...clean, hasUnsavedChanges: true },
        workspace: { activeId: 'b', sessions },
      })
    ).toBe(true);
  });

  it('is dirty when only a parked photo is dirty', () => {
    const sessions = [photo('a', true), photo('b', false)];
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: 'b', sessions } })).toBe(true);
  });

  it('ignores the active session slice, which lags the live store', () => {
    const sessions = [photo('a', true), photo('b', false)];
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: 'a', sessions } })).toBe(false);
  });

  it('counts a dirty parked photo when no photo is active', () => {
    const sessions = [photo('a', true)];
    const live = { ...clean, hasImage: false };
    expect(workspaceHasDiscardableWork({ live, workspace: { activeId: null, sessions } })).toBe(true);
  });

  it('does not count a parked slice without an image', () => {
    const sessions = [photo('a', true, false), photo('b', false)];
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: 'b', sessions } })).toBe(false);
  });

  it('applies the live pending-text and preview terms to the live photo only', () => {
    const sessions = [photo('a', false), photo('b', false)];
    const workspace = { activeId: 'b', sessions };
    expect(workspaceHasDiscardableWork({ live: { ...clean, currentArgs: pendingText }, workspace })).toBe(true);
    expect(workspaceHasDiscardableWork({ live: { ...clean, pendingPreviewCount: 1 }, workspace })).toBe(true);
  });

  it('tells same-label photos apart by session id', () => {
    const sessions = [
      { id: 'a', label: 'photo.png', data: { hasImage: true, hasUnsavedChanges: true } },
      { id: 'b', label: 'photo.png', data: { hasImage: true, hasUnsavedChanges: false } },
    ];
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: 'b', sessions } })).toBe(true);
    expect(workspaceHasDiscardableWork({ live: clean, workspace: { activeId: 'a', sessions } })).toBe(false);
  });

  it('also judges the active slice when the live reading names another document', () => {
    const sessions = [
      { id: 'a', data: { hasImage: true, hasUnsavedChanges: false, documentId: 'doc-a' } },
      { id: 'b', data: { hasImage: true, hasUnsavedChanges: true, documentId: 'doc-b' } },
    ];
    const workspace = { activeId: 'b', sessions };
    expect(workspaceHasDiscardableWork({ live: clean, liveDocumentId: 'doc-a', workspace })).toBe(true);
    expect(workspaceHasDiscardableWork({ live: clean, liveDocumentId: 'doc-b', workspace })).toBe(false);
    expect(workspaceHasDiscardableWork({ live: clean, workspace })).toBe(false);
  });
});
