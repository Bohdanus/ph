/**
 * Workspace session contract (PEWORK-278, ARCH-12-M01): an executable MODEL of what a multi-document
 * workspace must guarantee, and a CENSUS of what the current store would have to change to give it.
 * This is a model test, not product integration: nothing here imports a provider, a hook or the
 * store, and no existing code is written. It says what a future `DocumentSession` boundary (ADR
 * 0001) has to satisfy, in literal expected values, so an implementation can be checked against it.
 *
 * WHAT THE MODEL PINS
 *  - A session has a lifetime (open, then closed for good) and an id that is never reused, while
 *    file names, layer ids and history row ids are deliberately reused across sessions: nothing may
 *    be looked up by them alone.
 *  - Every session owns its history rows and cursor, branch revision, document revision, active
 *    layer, selection, and dirty version. Activation, a failed activation and close never change
 *    another session, never close anything implicitly and never truncate history. Only an edit made
 *    after an undo truncates, and only the active session's own redo rows.
 *  - Two kinds of token. A PRESENTATION token (publishing to the canvas) carries the activation
 *    epoch, so a callback begun in A before A -> B -> A is refused after the round trip even though A's
 *    document revision never changed; the negative control shows the identity the store uses today
 *    (document id plus revisions) ACCEPTS it. A DATA token (an import or a save acknowledgement) needs
 *    only the session and its revisions, and survives activation changes.
 *  - Dirty state is per session and per version: an acknowledgement discards exactly the version it
 *    was given, and goes stale if the session changed since.
 *  - A pinned export keeps its view while the session is edited, and blocks close and replace.
 *  - A document-committing gesture blocks activation and close of the active session (the store's
 *    `document-gesture` already allows one open gesture at a time).
 *
 * WHAT THE CENSUS PINS (read from the source files at test time, so it fails when the code moves):
 *  - every reducer action in `StoreContext.tsx` and every field of `StoreData` is classified as
 *    session-owned, app-owned or surface-bound, so a new one cannot arrive unclassified;
 *  - every module-level `let` in `src/contexts` and `src/hooks` has a verdict.
 *
 * OWNERSHIP MAP (the classification tables below are the literal map): 32 reducer actions and about
 * thirty `StoreData` fields are session-owned; palette, tool name and the selection clipboard are
 * app-owned; the four canvas refs are surface-bound and re-bound on activation.
 *
 * REUSE VERDICT: `AssetRegistry` is already keyed by document id (generation, transactions,
 * `disposeDocument`, `reconcileDocumentAssets`), so a session id used as the document id reuses it
 * unchanged. The `(documentId, documentRevision, branchRevision)` identity and the replay presentation
 * attempts are reusable for DATA tokens but not for presentation tokens, per the negative control.
 * `imageImportRevision` in `document-import-revision.ts` is one global counter that makes any import overtake every
 * other, so it must become a per-session revision. No prior candidate for this deliverable exists in
 * the repository or its branches.
 *
 * PROPOSED FUTURE WRITE SET (exact files, in dependency order; asserted to exist so the list cannot
 * rot): `src/contexts/StoreContext.tsx` (split `StoreData` into session and app state, route the 27
 * session actions by session id), `src/contexts/useHistory.ts` and `useSelectionHistory.ts` (take a
 * session), `src/contexts/useFile.tsx` and `src/hooks/useApp.ts` (open, replace and import against a
 * data token; replace the global import revision), `src/contexts/UnsavedChangesContext.tsx` and
 * `AutoSaveContext.tsx` (per-session dirty versions and save acknowledgements),
 * `src/contexts/view-state.ts` (per-session view), `src/hooks/document-gesture.ts` (refuse activation
 * while a gesture is open). Not proposed: any rendering, tile or raster module.
 *
 * NOT DECIDED HERE: what closing the active session activates next (the model activates nothing, so
 * the caller does, explicitly); whether the product limits the number of open sessions; autosave slots.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

type Frame = Readonly<{ w: number; h: number }>;
type RowKind = 'import' | 'crop' | 'brush' | 'adjust';
type Row = Readonly<{ id: string; kind: RowKind; frame?: Frame }>;

type SessionSpec = Readonly<{ fileName: string; frame: Frame; layers: readonly string[] }>;

type SessionSnapshot = Readonly<{
  id: string;
  fileName: string;
  frame: Frame;
  layers: readonly string[];
  activeLayerId: string | null;
  selection: string | null;
  history: readonly string[];
  cursor: number;
  revision: number;
  branchRevision: number;
  version: number;
  savedVersion: number;
  dirty: boolean;
  pins: number;
}>;

type Outcome = { ok: true } | { ok: false; reason: string };

type PresentationToken = Readonly<{
  kind: 'presentation';
  session: string;
  epoch: number;
  /** Monotonic across every document change, a replace and a branch cut included, so it subsumes both. */
  version: number;
}>;
type DataToken = Readonly<{ kind: 'data'; session: string; revision: number; branch: number }>;

type ExportPin = Readonly<{
  pin: number;
  session: string;
  view: Readonly<{ history: readonly string[]; frame: Frame; version: number }>;
}>;

class Session {
  readonly id: string;
  fileName: string;
  frame0: Frame;
  layers: readonly string[];
  activeLayerId: string | null;
  selection: string | null = null;
  rows: Row[];
  cursor = 0;
  nextRow = 2;
  revision = 0;
  branchRevision = 0;
  version = 0;
  savedVersion = 0;
  pins = new Set<number>();

  constructor(id: string, spec: SessionSpec) {
    this.id = id;
    this.fileName = spec.fileName;
    this.frame0 = spec.frame;
    this.layers = spec.layers;
    this.activeLayerId = spec.layers[0] ?? null;
    this.rows = [{ id: 'row-1', kind: 'import' }];
  }

  frame(): Frame {
    for (let i = this.cursor; i >= 0; i--) {
      const row = this.rows[i]!;
      if (row.frame) return row.frame;
    }
    return this.frame0;
  }

  snapshot(): SessionSnapshot {
    return {
      id: this.id,
      fileName: this.fileName,
      frame: this.frame(),
      layers: this.layers,
      activeLayerId: this.activeLayerId,
      selection: this.selection,
      history: this.rows.map((r) => `${r.id}:${r.kind}`),
      cursor: this.cursor,
      revision: this.revision,
      branchRevision: this.branchRevision,
      version: this.version,
      savedVersion: this.savedVersion,
      dirty: this.version !== this.savedVersion,
      pins: this.pins.size,
    };
  }
}

class Workspace {
  private readonly sessions = new Map<string, Session>();
  private readonly closedIds = new Set<string>();
  private serial = 0;
  private epoch = 0;
  private active: string | null = null;
  private gesture = false;
  private pinSerial = 0;
  /** Test injection: activating one of these fails after its resources were requested. */
  readonly failActivation = new Set<string>();

  open(spec: SessionSpec): string {
    const id = `session-${++this.serial}`;
    this.sessions.set(id, new Session(id, spec));
    return id;
  }

  get activeId(): string | null {
    return this.active;
  }
  get activationEpoch(): number {
    return this.epoch;
  }
  openIds(): string[] {
    return [...this.sessions.keys()];
  }
  isClosed(id: string): boolean {
    return this.closedIds.has(id);
  }
  snapshot(id: string): SessionSnapshot {
    return this.must(id).snapshot();
  }
  snapshots(): SessionSnapshot[] {
    return [...this.sessions.values()].map((s) => s.snapshot());
  }

  private must(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`no open session ${id}`);
    return session;
  }

  /** Activation is always explicit. It changes nothing in any session; it only moves the epoch. */
  activate(id: string): Outcome {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, reason: this.closedIds.has(id) ? 'closed' : 'unknown' };
    if (this.active === id) return { ok: true };
    if (this.gesture) return { ok: false, reason: 'gesture-open' };
    if (this.failActivation.has(id)) return { ok: false, reason: 'activation-failed' };
    this.active = id;
    this.epoch += 1;
    return { ok: true };
  }

  beginGesture(): boolean {
    if (this.active === null || this.gesture) return false;
    this.gesture = true;
    return true;
  }
  endGesture(): void {
    this.gesture = false;
  }

  private target(): Session | null {
    return this.active === null ? null : (this.sessions.get(this.active) ?? null);
  }

  /** A document-changing command on the ACTIVE session. Returns what it did to the redo branch. */
  edit(kind: Exclude<RowKind, 'import'>, frame?: Frame): { truncated: number } | null {
    const s = this.target();
    if (!s) return null;
    const truncated = s.rows.length - 1 - s.cursor;
    if (truncated > 0) {
      s.rows.length = s.cursor + 1;
      s.branchRevision += 1;
    }
    s.rows.push(frame ? { id: `row-${s.nextRow++}`, kind, frame } : { id: `row-${s.nextRow++}`, kind });
    s.cursor = s.rows.length - 1;
    s.version += 1;
    return { truncated };
  }
  crop(frame: Frame) {
    return this.edit('crop', frame);
  }
  undo(): boolean {
    const s = this.target();
    if (!s || s.cursor === 0) return false;
    s.cursor -= 1;
    s.version += 1;
    return true;
  }
  redo(): boolean {
    const s = this.target();
    if (!s || s.cursor >= s.rows.length - 1) return false;
    s.cursor += 1;
    s.version += 1;
    return true;
  }
  select(selection: string | null): boolean {
    const s = this.target();
    if (!s) return false;
    s.selection = selection;
    return true;
  }
  setActiveLayer(layer: string): boolean {
    const s = this.target();
    if (!s || !s.layers.includes(layer)) return false;
    s.activeLayerId = layer;
    return true;
  }

  /** Opens new content into an existing session: a new document revision, history restarted, clean. */
  replace(id: string, fileName: string): Outcome {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, reason: 'unknown' };
    if (s.pins.size > 0) return { ok: false, reason: 'pinned' };
    if (this.gesture && this.active === id) return { ok: false, reason: 'gesture-open' };
    s.fileName = fileName;
    s.rows = [{ id: 'row-1', kind: 'import' }];
    s.cursor = 0;
    s.nextRow = 2;
    s.revision += 1;
    s.branchRevision = 0;
    s.selection = null;
    s.version += 1;
    s.savedVersion = s.version;
    return { ok: true };
  }

  /** A save that began at `atVersion` finished. Edits made since keep the session dirty. */
  save(id: string, atVersion: number): boolean {
    const s = this.sessions.get(id);
    if (!s || atVersion > s.version) return false;
    s.savedVersion = Math.max(s.savedVersion, atVersion);
    return true;
  }

  /** Closing never activates anything. A dirty session needs the acknowledgement of ITS version. */
  close(id: string, discardVersion?: number): Outcome {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, reason: this.closedIds.has(id) ? 'closed' : 'unknown' };
    if (s.pins.size > 0) return { ok: false, reason: 'pinned' };
    if (this.gesture && this.active === id) return { ok: false, reason: 'gesture-open' };
    if (s.version !== s.savedVersion) {
      if (discardVersion === undefined) return { ok: false, reason: 'dirty-unacknowledged' };
      if (discardVersion !== s.version) return { ok: false, reason: 'stale-dirty-acknowledgement' };
    }
    this.sessions.delete(id);
    this.closedIds.add(id);
    if (this.active === id) this.active = null;
    return { ok: true };
  }

  pinExport(id: string): ExportPin | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const pin = ++this.pinSerial;
    s.pins.add(pin);
    return {
      pin,
      session: id,
      view: Object.freeze({
        history: s.rows.slice(0, s.cursor + 1).map((r) => `${r.id}:${r.kind}`),
        frame: s.frame(),
        version: s.version,
      }),
    };
  }
  releaseExport(pin: ExportPin): boolean {
    return this.sessions.get(pin.session)?.pins.delete(pin.pin) ?? false;
  }

  presentationToken(): PresentationToken {
    const s = this.target();
    if (!s) throw new Error('no active session');
    return {
      kind: 'presentation',
      session: s.id,
      epoch: this.epoch,
      version: s.version,
    };
  }
  dataToken(id: string): DataToken {
    const s = this.must(id);
    return { kind: 'data', session: id, revision: s.revision, branch: s.branchRevision };
  }
  acceptPresentation(t: PresentationToken): boolean {
    const s = this.sessions.get(t.session);
    // The session being active follows from the epoch: only a successful activation changes the
    // active session, and it bumps the epoch; closing the active session removes it.
    return s !== undefined && this.epoch === t.epoch && s.version === t.version;
  }
  acceptData(t: DataToken): boolean {
    const s = this.sessions.get(t.session);
    return s !== undefined && s.revision === t.revision && s.branchRevision === t.branch;
  }
}

const PHOTO: SessionSpec = { fileName: 'photo.jpg', frame: { w: 400, h: 300 }, layers: ['layer-1', 'layer-2'] };

/** The identity the store uses today for a stale replay: document id and revisions, no activation. */
const todaysIdentity = (w: Workspace, id: string) => {
  const s = w.snapshot(id);
  return { id: s.id, revision: s.revision, branchRevision: s.branchRevision };
};

describe('A -> B -> A with reused file names, layer ids and row ids', () => {
  const scenario = () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO); // the same file name, the same layer ids, the same first row id
    w.activate(a);
    const staleA = w.presentationToken();
    const staleAData = w.dataToken(a);
    w.crop({ w: 200, h: 150 }); // A: row-2 crop
    w.activate(b);
    w.edit('brush'); // B: row-2 brush
    w.edit('adjust'); // B: row-3 adjust
    w.activate(a);
    w.undo(); // A back to the import row
    w.redo(); // and forward again to the crop
    return { w, a, b, staleA, staleAData };
  };

  it("keeps each session's snapshot literal, with the same ids in both", () => {
    const { w, a, b } = scenario();
    expect(w.snapshot(a)).toEqual({
      id: 'session-1',
      fileName: 'photo.jpg',
      frame: { w: 200, h: 150 },
      layers: ['layer-1', 'layer-2'],
      activeLayerId: 'layer-1',
      selection: null,
      history: ['row-1:import', 'row-2:crop'],
      cursor: 1,
      revision: 0,
      branchRevision: 0,
      version: 3, // crop, undo, redo
      savedVersion: 0,
      dirty: true,
      pins: 0,
    });
    expect(w.snapshot(b)).toEqual({
      id: 'session-2',
      fileName: 'photo.jpg',
      frame: { w: 400, h: 300 },
      layers: ['layer-1', 'layer-2'],
      activeLayerId: 'layer-1',
      selection: null,
      history: ['row-1:import', 'row-2:brush', 'row-3:adjust'],
      cursor: 2,
      revision: 0,
      branchRevision: 0,
      version: 2,
      savedVersion: 0,
      dirty: true,
      pins: 0,
    });
    expect(w.activeId).toBe(a);
    expect(w.activationEpoch).toBe(3);
  });

  it('undo and redo in A leave B exactly as it was', () => {
    const { w, a, b } = scenario();
    const before = w.snapshot(b);
    w.undo();
    w.undo();
    expect(w.snapshot(a).cursor).toBe(0);
    expect(w.snapshot(a).frame).toEqual({ w: 400, h: 300 });
    w.redo();
    expect(w.snapshot(b)).toEqual(before);
  });

  it("a stale presentation callback from A before the round trip fails, though A's revisions never moved", () => {
    const { w, a, staleA, staleAData } = scenario();
    expect(staleAData.revision).toBe(w.snapshot(a).revision);
    expect(staleAData.branch).toBe(w.snapshot(a).branchRevision);
    expect(w.acceptPresentation(staleA)).toBe(false);
  });

  it('negative control: the identity used today (document id plus revisions) accepts that stale callback', () => {
    const { w, a, staleA, staleAData } = scenario();
    // staleA was issued at A's revision 0 and branch 0; so is A now. Today's identity cannot tell.
    expect(todaysIdentity(w, a)).toEqual({
      id: staleA.session,
      revision: staleAData.revision,
      branchRevision: staleAData.branch,
    });
  });

  it('a fresh token after the round trip is accepted, and goes stale on the next activation', () => {
    const { w, b } = scenario();
    const fresh = w.presentationToken();
    expect(w.acceptPresentation(fresh)).toBe(true);
    w.activate(b);
    expect(w.acceptPresentation(fresh)).toBe(false);
  });

  it('a data token survives A -> B -> A: the import or save it carries still belongs to A', () => {
    const { w, staleAData } = scenario();
    expect(w.acceptData(staleAData)).toBe(true);
  });

  it('a presentation token also goes stale on any document change in its session', () => {
    const { w } = scenario();
    for (const change of [() => w.edit('brush'), () => w.undo(), () => w.redo(), () => w.crop({ w: 1, h: 1 })]) {
      const token = w.presentationToken();
      expect(w.acceptPresentation(token)).toBe(true);
      change();
      expect(w.acceptPresentation(token)).toBe(false);
    }
  });

  it('a data token goes stale when the session is replaced or its branch is cut, and not otherwise', () => {
    const { w, a } = scenario();
    const token = w.dataToken(a);
    w.edit('brush');
    w.undo();
    expect(w.acceptData(token)).toBe(true);
    w.edit('adjust'); // cuts the redo branch
    expect(w.snapshot(a).branchRevision).toBe(1);
    expect(w.acceptData(token)).toBe(false);
    const second = w.dataToken(a);
    expect(w.replace(a, 'other.png')).toEqual({ ok: true });
    expect(w.acceptData(second)).toBe(false);
  });
});

describe('the activation epoch is what refuses a round trip with no change', () => {
  it('A -> B -> A with no edit at all still stales a token begun in A (version alone would accept it)', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    const token = w.presentationToken();
    w.activate(b);
    w.activate(a);
    expect(w.snapshot(a).version).toBe(token.version); // nothing changed in A
    expect(w.snapshot(a).revision).toBe(0);
    expect(w.snapshot(a).branchRevision).toBe(0);
    expect(w.acceptPresentation(token)).toBe(false);
    expect(w.acceptPresentation(w.presentationToken())).toBe(true);
  });

  it('a data token for the same round trip is still good', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    const token = w.dataToken(a);
    w.activate(b);
    w.activate(a);
    expect(w.acceptData(token)).toBe(true);
  });

  it('closing the active session stales its presentation token without any epoch change', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    const token = w.presentationToken();
    expect(w.close(a)).toEqual({ ok: true });
    expect(w.acceptPresentation(token)).toBe(false);
  });
});

describe('lifetime and identity', () => {
  it("session ids are never reused, and a closed session's tokens fail forever", () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    const presentation = w.presentationToken();
    const data = w.dataToken(a);
    expect(w.close(a)).toEqual({ ok: true });
    const next = w.open(PHOTO);
    expect(next).toBe('session-2');
    expect(next).not.toBe(a);
    expect(w.acceptPresentation(presentation)).toBe(false);
    expect(w.acceptData(data)).toBe(false);
    expect(w.isClosed(a)).toBe(true);
    expect(w.activate(a)).toEqual({ ok: false, reason: 'closed' });
    expect(w.close(a)).toEqual({ ok: false, reason: 'closed' });
    expect(w.activate('session-99')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('opening a session activates nothing and closes nothing', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    const before = w.snapshot(a);
    w.open(PHOTO);
    w.open(PHOTO);
    expect(w.activeId).toBe(a);
    expect(w.openIds()).toEqual(['session-1', 'session-2', 'session-3']);
    expect(w.snapshot(a)).toEqual(before);
    expect(w.activationEpoch).toBe(1);
  });

  it('commands with no active session do nothing', () => {
    const w = new Workspace();
    w.open(PHOTO);
    expect(w.edit('brush')).toBeNull();
    expect(w.undo()).toBe(false);
    expect(w.redo()).toBe(false);
    expect(w.select('s')).toBe(false);
    expect(w.setActiveLayer('layer-2')).toBe(false);
    expect(() => w.presentationToken()).toThrow(/no active session/);
    expect(w.snapshot('session-1').history).toEqual(['row-1:import']);
  });

  it('closing the active session activates nothing: the caller activates explicitly', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    expect(w.close(a)).toEqual({ ok: true });
    expect(w.activeId).toBeNull();
    expect(w.activationEpoch).toBe(1);
    expect(w.edit('brush')).toBeNull();
    expect(w.activate(b)).toEqual({ ok: true });
    expect(w.activationEpoch).toBe(2);
  });

  it('closing an inactive session leaves the active one and every other session untouched', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    const c = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.activate(c);
    w.edit('adjust');
    const beforeA = w.snapshot(a);
    const beforeC = w.snapshot(c);
    const token = w.presentationToken();
    expect(w.close(b)).toEqual({ ok: true });
    expect(w.snapshot(a)).toEqual(beforeA);
    expect(w.snapshot(c)).toEqual(beforeC);
    expect(w.activeId).toBe(c);
    expect(w.acceptPresentation(token)).toBe(true);
  });

  it('re-activating the active session is a no-op and does not stale its tokens', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    const token = w.presentationToken();
    expect(w.activate(a)).toEqual({ ok: true });
    expect(w.activationEpoch).toBe(1);
    expect(w.acceptPresentation(token)).toBe(true);
  });
});

describe('failed activation', () => {
  it('leaves the world exactly as it was: same active session, same epoch, same snapshots, live tokens valid', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    const before = w.snapshots();
    const token = w.presentationToken();
    w.failActivation.add(b);
    expect(w.activate(b)).toEqual({ ok: false, reason: 'activation-failed' });
    expect(w.activeId).toBe(a);
    expect(w.activationEpoch).toBe(1);
    expect(w.snapshots()).toEqual(before);
    expect(w.acceptPresentation(token)).toBe(true);
  });

  it('a retry after the failure clears succeeds with the next epoch; the failure did not consume one', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.failActivation.add(b);
    w.activate(b);
    w.activate(b);
    w.failActivation.delete(b);
    expect(w.activate(b)).toEqual({ ok: true });
    expect(w.activationEpoch).toBe(2);
    expect(w.snapshot(b)).toMatchObject({ id: b, history: ['row-1:import'], cursor: 0 });
  });

  it('a failed activation does not change the redo stack of either session', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.edit('adjust');
    w.undo();
    w.failActivation.add(b);
    w.activate(b);
    expect(w.snapshot(a).history).toEqual(['row-1:import', 'row-2:brush', 'row-3:adjust']);
    expect(w.snapshot(a).cursor).toBe(1);
    w.redo();
    expect(w.snapshot(a).cursor).toBe(2);
  });
});

describe('no implicit close and no implicit history truncation', () => {
  it('activating never truncates the redo stack of any session', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.edit('adjust');
    w.undo();
    w.undo();
    w.activate(b);
    w.edit('crop', { w: 10, h: 10 });
    w.undo();
    w.activate(a);
    expect(w.snapshot(a).history).toEqual(['row-1:import', 'row-2:brush', 'row-3:adjust']);
    expect(w.snapshot(a).cursor).toBe(0);
    expect(w.snapshot(b).history).toEqual(['row-1:import', 'row-2:crop']);
    expect(w.snapshot(b).cursor).toBe(0);
    expect(w.snapshot(a).branchRevision).toBe(0);
    expect(w.snapshot(b).branchRevision).toBe(0);
  });

  it('only an edit after an undo truncates, only in the active session, and bumps only its branch revision', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(b);
    w.edit('brush');
    w.undo();
    w.activate(a);
    w.edit('brush');
    w.edit('adjust');
    w.undo();
    expect(w.edit('crop', { w: 5, h: 5 })).toEqual({ truncated: 1 });
    expect(w.snapshot(a).history).toEqual(['row-1:import', 'row-2:brush', 'row-4:crop']);
    expect(w.snapshot(a).branchRevision).toBe(1);
    expect(w.snapshot(b).history).toEqual(['row-1:import', 'row-2:brush']);
    expect(w.snapshot(b).branchRevision).toBe(0);
    expect(w.edit('brush')).toEqual({ truncated: 0 });
  });

  it('opening, activating and closing other sessions never closes a session', () => {
    const w = new Workspace();
    const ids = [w.open(PHOTO), w.open(PHOTO), w.open(PHOTO), w.open(PHOTO)];
    for (const id of ids) w.activate(id);
    expect(w.close(ids[1]!)).toEqual({ ok: true });
    expect(w.openIds()).toEqual([ids[0], ids[2], ids[3]]);
  });
});

describe('independent dirty acknowledgement', () => {
  it('each session is dirty on its own; saving A leaves B dirty', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.activate(b);
    w.edit('brush');
    expect(w.save(a, 1)).toBe(true);
    expect(w.snapshot(a)).toMatchObject({ dirty: false, version: 1, savedVersion: 1 });
    expect(w.snapshot(b)).toMatchObject({ dirty: true, version: 1, savedVersion: 0 });
  });

  it('closing a dirty session needs an acknowledgement of exactly its version', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    expect(w.close(a)).toEqual({ ok: false, reason: 'dirty-unacknowledged' });
    expect(w.close(a, 0)).toEqual({ ok: false, reason: 'stale-dirty-acknowledgement' });
    expect(w.close(a, 2)).toEqual({ ok: false, reason: 'stale-dirty-acknowledgement' });
    expect(w.openIds()).toEqual([a]);
    expect(w.close(a, 1)).toEqual({ ok: true });
  });

  it("acknowledging A's dirty version does not let B close, and an acknowledgement goes stale after another edit", () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.activate(b);
    w.edit('brush');
    const acknowledgedA = w.snapshot(a).version;
    expect(w.close(b, acknowledgedA - 1)).toEqual({ ok: false, reason: 'stale-dirty-acknowledgement' });
    w.edit('adjust'); // B changes after it was shown the dialog for version 1
    expect(w.close(b, 1)).toEqual({ ok: false, reason: 'stale-dirty-acknowledgement' });
    expect(w.close(b, 2)).toEqual({ ok: true });
    expect(w.snapshot(a).dirty).toBe(true);
  });

  it('a save that began before later edits leaves the session dirty, and a save for the future is refused', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    w.edit('brush'); // version 1: the save starts here
    w.edit('adjust'); // version 2: the user kept editing
    expect(w.save(a, 1)).toBe(true);
    expect(w.snapshot(a)).toMatchObject({ dirty: true, savedVersion: 1, version: 2 });
    expect(w.save(a, 3)).toBe(false);
    expect(w.save(a, 0)).toBe(true);
    expect(w.snapshot(a).savedVersion).toBe(1); // never moves backwards
    expect(w.save('session-9', 1)).toBe(false);
  });

  it('replacing a session resets its branch revision, selection and history, and counts as a new revision', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.undo();
    w.edit('adjust'); // cuts the redo branch: branch revision 1
    w.select('marching-ants');
    expect(w.snapshot(a)).toMatchObject({ branchRevision: 1, selection: 'marching-ants', revision: 0 });
    w.replace(a, 'fresh.png');
    expect(w.snapshot(a)).toMatchObject({
      branchRevision: 0,
      selection: null,
      revision: 1,
      history: ['row-1:import'],
      cursor: 0,
    });
  });

  it('a clean session closes without an acknowledgement; a replaced session is clean', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.replace(a, 'fresh.png');
    expect(w.snapshot(a)).toMatchObject({
      dirty: false,
      fileName: 'fresh.png',
      history: ['row-1:import'],
      revision: 1,
    });
    expect(w.close(a)).toEqual({ ok: true });
  });
});

describe('a pinned export', () => {
  it('keeps its view while the session is edited, and blocks close and replace until released', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    w.crop({ w: 200, h: 150 });
    const pin = w.pinExport(a)!;
    expect(pin.view).toEqual({ history: ['row-1:import', 'row-2:crop'], frame: { w: 200, h: 150 }, version: 1 });
    w.activate(b);
    w.activate(a);
    w.undo();
    w.edit('brush');
    expect(pin.view.history).toEqual(['row-1:import', 'row-2:crop']);
    expect(pin.view.frame).toEqual({ w: 200, h: 150 });
    // Row ids are never reused after a truncation: the cut crop was row-2, so the new row is row-3.
    expect(w.snapshot(a)).toMatchObject({ pins: 1, history: ['row-1:import', 'row-3:brush'] });
    expect(w.close(a, w.snapshot(a).version)).toEqual({ ok: false, reason: 'pinned' });
    expect(w.replace(a, 'x.png')).toEqual({ ok: false, reason: 'pinned' });
    expect(w.releaseExport(pin)).toBe(true);
    expect(w.releaseExport(pin)).toBe(false); // a second release does not unpin another export
    expect(w.close(a, w.snapshot(a).version)).toEqual({ ok: true });
  });

  it('pins the view at the cursor, not the redo rows beyond it', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    w.activate(a);
    w.edit('brush');
    w.edit('adjust');
    w.undo();
    expect(w.pinExport(a)!.view.history).toEqual(['row-1:import', 'row-2:brush']);
  });

  it('two pins hold the session until both are released', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const first = w.pinExport(a)!;
    const second = w.pinExport(a)!;
    expect(w.snapshot(a).pins).toBe(2);
    w.releaseExport(first);
    expect(w.close(a)).toEqual({ ok: false, reason: 'pinned' });
    w.releaseExport(second);
    expect(w.close(a)).toEqual({ ok: true });
  });

  it('a pin on an inactive session does not stop other sessions from closing or activating', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.pinExport(a);
    expect(w.activate(b)).toEqual({ ok: true });
    expect(w.close(b)).toEqual({ ok: true });
    expect(w.openIds()).toEqual([a]);
  });

  it('an unknown session cannot be pinned', () => {
    expect(new Workspace().pinExport('session-1')).toBeNull();
  });
});

describe('a document-committing gesture', () => {
  it('blocks activation and the close or replacement of the active session while it is open', () => {
    const w = new Workspace();
    const a = w.open(PHOTO);
    const b = w.open(PHOTO);
    w.activate(a);
    expect(w.beginGesture()).toBe(true);
    expect(w.beginGesture()).toBe(false); // one at a time, as document-gesture.ts allows
    expect(w.activate(b)).toEqual({ ok: false, reason: 'gesture-open' });
    expect(w.close(a)).toEqual({ ok: false, reason: 'gesture-open' });
    expect(w.replace(a, 'x.png')).toEqual({ ok: false, reason: 'gesture-open' });
    expect(w.close(b)).toEqual({ ok: true }); // another session is not involved
    expect(w.activeId).toBe(a);
    w.endGesture();
    expect(w.activate(w.open(PHOTO))).toEqual({ ok: true });
  });

  it('cannot begin with no active session', () => {
    expect(new Workspace().beginGesture()).toBe(false);
  });
});

/** The classification of the store's reducer actions. */
const ACTION_OWNERSHIP = {
  SET_HAS_IMAGE: 'session',
  SET_HAS_UNSAVED_CHANGES: 'session',
  SET_FILE_NAME: 'session',
  SET_ORIGINAL_IMAGE: 'no-op',
  SET_SIZE: 'session',
  SET_TOOL_NAME: 'app',
  SET_LAYERS: 'session',
  SET_ACTIVE_LAYER: 'session',
  ADD_LAYER: 'session',
  PUBLISH_RUNTIME_PRESENTATION: 'session',
  SET_DURABLE_PRESENTATION: 'session',
  COMMIT_HISTORY_PLAN: 'session',
  PROMOTE_LAYER_PRESENTATIONS: 'session',
  ADOPT_LAYER_BITMAPS: 'session',
  BATCH_UPDATES: 'session',
  APPLY_SAVE_RECEIPT: 'session',
  REORDER_LAYERS: 'session',
  COMMIT_DOCUMENT_EDIT: 'session',
  APPLY_HISTORY_REPLAY: 'session',
  REPLACE_DOCUMENT: 'session',
  SWITCH_DOCUMENT: 'session',
  RELEASE_PARKED_DOCUMENT: 'session',
  CLOSE_LIVE_DOCUMENT: 'session',
  PARK_LIVE_DOCUMENT: 'session',
  SET_COLOR: 'app',
  SET_BACKGROUND_COLOR: 'app',
  SWAP_COLORS: 'app',
  RESET_COLORS: 'app',
  SET_DURABLE_STATUS: 'session',
  SET_SELECTIONS: 'session',
  ADD_SELECTION: 'session',
  COMMIT_SELECTION: 'session',
  UPDATE_SELECTION: 'session',
  MOVE_SELECTION: 'session',
  SET_ACTIVE_SELECTION: 'session',
  START_SELECTION_DRAFT: 'session',
  CANCEL_SELECTION_DRAFT: 'session',
  SET_SELECTION_CLIPBOARD: 'app',
  MARK_SELECTION_COPIED: 'session',
  CLEAR_SELECTIONS: 'session',
} as const satisfies Record<string, 'session' | 'app' | 'no-op'>;

/** The classification of every `StoreData` field. */
const FIELD_OWNERSHIP = {
  canvasRef: 'surface',
  toolOverlayRef: 'surface',
  rectOverlayRef: 'surface',
  selectionAntsOverlayRef: 'surface',
  containerRef: 'surface',
  currentArgs: 'app',
  currentArgsForCommit: 'session',
  transientToolPreview: 'session',
  clearPreviewLayers: 'session-operation',
  promoteLayerPresentation: 'session-operation',
  publishRuntimePresentation: 'session-operation',
  adoptLayerBitmaps: 'session-operation',
  ownsReadyOperation: 'session-operation',
  publishHistoryPlan: 'session-operation',
  publishDurableNavigationPresentation: 'session-operation',
  beginHistoryReplayPresentation: 'session-operation',
  isHistoryReplayPresentationCurrent: 'session-operation',
  hasPendingHistoryReplayPresentation: 'session-operation',
  cancelHistoryReplayPresentation: 'session-operation',
  finalizeHistoryReplayPresentation: 'session-operation',
  previewLayers: 'session',
  hasImage: 'session',
  hasUnsavedChanges: 'session',
  fileName: 'session',
  totalSize: 'session',
  documentFrame: 'session',
  documentResolution: 'session',
  toolName: 'app',
  layers: 'session',
  deletedLayers: 'session',
  activeLayerId: 'session',
  selections: 'session',
  activeSelectionId: 'session',
  selectionDraft: 'session',
  selectionCleared: 'session',
  selectionClipboard: 'app',
  history: 'session',
  historyIndex: 'session',
  documentId: 'session',
  documentRevision: 'session',
  branchRevision: 'session',
  durableDocument: 'session',
  durableStatus: 'session',
  durableDiagnostics: 'session',
  durablePresentation: 'session',
  durableRenderProjection: 'session',
  renderSelector: 'session',
  viewStateRef: 'session',
  viewState: 'session',
  setViewState: 'session-operation',
  color: 'app',
  backgroundColor: 'app',
} as const satisfies Record<string, 'session' | 'session-operation' | 'app' | 'surface'>;

type ModuleStateVerdict = 'app-global' | 'session-scoped-required' | 'session-gated';

/** Every module-level `let` in src/contexts and src/hooks, with its verdict and the reason. */
const MODULE_STATE: Readonly<Record<string, readonly [ModuleStateVerdict, string]>> = {
  'src/contexts/avif-utils.ts encoderReady': [
    'app-global',
    'one cached encoder initialization promise for the codec, reset on failure',
  ],
  'src/contexts/open-physical-scope.ts clearScope': [
    'app-global',
    'a function reference the scope class body sets once, so the test reset reaches the private fields without being a member of the class; it holds no state (PEDEC-50)',
  ],
  'src/contexts/open-physical-scope.ts beginOwnedHeavyResource': [
    'app-global',
    'a function reference the scope class body sets once, so the module helper can reach the private heavy-resource method without holding scope state (PEDEC-50)',
  ],
  'src/contexts/open-physical-scope.ts isOwnedHeavyResourceCurrent': [
    'app-global',
    'a function reference the scope class body sets once, so the module helper can check exact heavy-resource identity without holding scope state (PEDEC-50)',
  ],
  'src/contexts/open-physical-scope.ts delegateAsDecoder': [
    'app-global',
    'a function reference the scope class body sets once, for the helper tests use to publish as the decoding custody; it holds no state (PEDEC-50)',
  ],
  'src/contexts/StoreContext.tsx forceLegacyMode': ['app-global', 'a dev and test switch for the whole app'],
  'src/contexts/asset-registry.ts defaultRegistry': [
    'app-global',
    'a singleton whose operations are keyed by document id, so a session id used as the document id reuses it unchanged',
  ],
  'src/contexts/autosave-storage.ts dbState': [
    'app-global',
    'one IndexedDB connection; per-session autosave slots are not decided here',
  ],
  'src/contexts/display-backing.ts revision': ['app-global', 'a count of retried overlay resizes on the one display'],
  'src/contexts/display-backing.ts keptScale': [
    'app-global',
    'the scale the one set of overlays was left at by a refused growth, whichever photo they show',
  ],
  'src/contexts/display-backing.ts stopWaiting': ['app-global', 'removes the listeners that retry a refused growth'],
  'src/contexts/export-memory-gate.ts activePolicy': [
    'app-global',
    'the one injected export-memory policy; off (null) by default and set by the owner, not per session',
  ],
  'src/contexts/layer-pixel-hit.ts probeContext': [
    'app-global',
    'one 1x1 scratch surface, cleared before every read and holding no document state between reads',
  ],
  'src/contexts/materialization.ts nextNestedKeyId': ['app-global', 'a monotonic key counter'],
  'src/contexts/multi-photo-preview.ts installed': [
    'app-global',
    "the development preview's own memory policy, installed once at startup and shared by every photo",
  ],
  'src/contexts/multi-photo-preview.ts notice': [
    'app-global',
    'what the preview says at startup: its risk, or why it stayed off',
  ],
  'src/contexts/painted-document.ts paints': [
    'app-global',
    'a monotonic count of marked canvas paints and explicit unavailable markings',
  ],
  'src/contexts/render-telemetry.ts lastNotificationAt': ['app-global', 'telemetry'],
  'src/contexts/autosave-activity.ts running': [
    'app-global',
    'how many autosaves are encoding or writing, whichever photo they were taken from',
  ],
  'src/contexts/second-photo-open-admission.ts installedEvidence': [
    'app-global',
    'the reviewed decoder evidence for this browser, shared by every photo',
  ],
  'src/contexts/second-photo-open-admission.ts installedObserver': [
    'app-global',
    'reads the live browser runtime, installed with the evidence it is compared to',
  ],
  'src/contexts/second-photo-open-admission.ts installedTestProfile': [
    'app-global',
    'bounds of the files a browser test may open, installed by the harness in a development build only',
  ],
  'src/contexts/render-telemetry.ts latestSummary': ['app-global', 'telemetry'],
  'src/contexts/render-telemetry.ts nextWriteIndex': ['app-global', 'telemetry'],
  'src/contexts/useLayer.ts snapshotsNumbered': [
    'app-global',
    'a monotonic counter ordering store snapshots; only renders of one store are compared, so sharing it is safe',
  ],
  'src/contexts/render-telemetry.ts pendingNotification': ['app-global', 'telemetry'],
  'src/contexts/render-telemetry.ts recordCount': ['app-global', 'telemetry'],
  'src/hooks/command-status-store.ts current': ['app-global', "the status line shows the active session's command"],
  'src/hooks/command-status-store.ts committedScope': [
    'app-global',
    "the status line's committed scope, which refuses late reports",
  ],
  'src/hooks/command-status-store.ts pendingCompletion': [
    'app-global',
    'the one command invocation still allowed to report to the status line',
  ],
  'src/hooks/command-status-store.ts listeners': ['app-global', 'subscribers to the status line'],
  'src/hooks/document-gesture.ts notificationQueued': ['app-global', 'notification batching'],
  'src/hooks/document-gesture.ts openGesture': [
    'session-gated',
    'one document-committing gesture at a time: the model refuses activation, close and replace of the active session while it is open',
  ],
  'src/hooks/document-requests.ts requestCount': ['app-global', 'a monotonic count of replacement requests'],
  'src/hooks/dragCursorLock.ts liveLocks': ['app-global', 'a cursor lock count'],
  'src/hooks/selection-drag-preview.ts preview': [
    'session-gated',
    'a preview of the gesture in flight, so it cannot outlive the gesture that blocks activation',
  ],
  'src/hooks/temporary-hand.ts temporaryHandActive': ['app-global', 'a modifier-key state'],
  'src/hooks/document-import-revision.ts imageImportRevision': [
    'session-scoped-required',
    'one global counter makes any import overtake every other import; it becomes the per-session document revision carried by a data token',
  ],
  'src/hooks/useSelectionAnts.ts selectionOutlineCacheBytes': [
    'app-global',
    'a cache keyed by mask data, which is content, not a session id',
  ],
  'src/hooks/useSelectionAnts.ts selectionOutlineCacheEntries': [
    'app-global',
    'a cache keyed by mask data, which is content, not a session id',
  ],
};

/**
 * Every module-level mutable container (an empty `new Map`, `new Set`, `new WeakMap`, `new WeakSet`, `new Array`,
 * `[]`, or a `{ current: ... }` box) in src/contexts, src/hooks, src/filters and src/tools, every column-0 `let` in
 * src/filters and src/tools (the let census covers only src/contexts and src/hooks), and the known mutable tables. The verdict vocabulary is the let census's: there is no
 * separate "content-addressed" or "weak by identity" verdict, so those are `app-global` and say so in the reason.
 * A populated literal table (`new Set([...])`) is a read-only lookup and is not a container here.
 */
const MODULE_CONTAINERS: Readonly<Record<string, readonly [ModuleStateVerdict, string]>> = {
  'src/contexts/StoreContext.tsx acceptedEditActions': [
    'app-global',
    'weak exact action identities accepted at the authoritative Store commit; no document or pixel is retained',
  ],
  'src/contexts/background-layer.ts opaqueRasters': [
    'app-global',
    'a WeakMap keyed by bitmap identity, memoizing whether an immutable creation raster is opaque',
  ],
  'src/contexts/owned-raster-scratch.ts exactScratch': [
    'app-global',
    'a WeakMap from exact private scratch canvas identity to its active native borrower; it retains no unreachable canvas',
  ],
  'src/contexts/display-backing.ts charges': [
    'app-global',
    'the ledger charges of the one set of overlay canvases, keyed by their surface refs and returned with the canvas',
  ],
  'src/contexts/display-backing.ts failedGrowth': [
    'app-global',
    'growth reservations tied to the exact overlay backing until it is restored or confirmed freed',
  ],
  'src/contexts/display-backing.ts retiredCharges': [
    'app-global',
    'retired overlay leases awaiting backing reset or with an uncertain release outcome, keyed by their exact charge',
  ],
  'src/contexts/display-backing.ts listeners': ['app-global', 'subscribers to the retry count'],
  'src/contexts/history-model.ts ownDeepFrozenCopies': [
    'app-global',
    'a WeakSet keyed by object identity: the proof that a document was frozen by this module, not session data',
  ],
  'src/contexts/editor-authority.ts issued': [
    'app-global',
    'a WeakSet of the operations the authority made, so only an issued operation can claim to be the command that holds the page; identity only, retains nothing once an operation is dropped (PEWORK-1672)',
  ],
  'src/contexts/autosave-storage.ts reopenFailures': [
    'app-global',
    'a WeakSet of the errors failed database reopens threw, keyed by object identity; not session data, retains nothing once an error is dropped (PEWORK-1955)',
  ],
  'src/contexts/paint-view.ts sourceKeys': [
    'app-global',
    'a WeakMap keyed by a source object or a detached view of it; an opaque frozen token, so the renderer\u2019s cache of a bitmap holding exactly that source reads one entry for the layer and for the view a paint was shown, and no helper leads back to the source; retains nothing once the source is dropped',
  ],
  'src/contexts/paint-view.ts detachedSources': [
    'app-global',
    'a WeakMap keyed by layer source object identity; the frozen detached form a paint callback is shown, so one source object has one detached source and the renderer\u2019s cache of a bitmap holding exactly that source still hits; retains nothing once the source is dropped',
  ],
  'src/contexts/layer-renderer.ts paintShown': [
    'app-global',
    'a WeakMap keyed by canvas element identity; the identity of the paint the canvas shows, so a receipt never puts an older presentation over a later paint',
  ],
  'src/contexts/layer-renderer.ts rasterPreviewCanvases': [
    'app-global',
    'a WeakSet keyed by canvas object identity, not by session',
  ],
  'src/contexts/layer-renderer.ts sourceOnlyShapeBitmapCache': [
    'app-global',
    'a WeakMap keyed by bitmap identity, memoizing a pure comparison',
  ],
  'src/contexts/workspace-memory-charge.ts owners': [
    'app-global',
    'a WeakMap keyed by a workspace canvas ref: one memory-charge holder for each workspace, shared by its photos',
  ],
  'src/contexts/materialization.ts nestedKeyIds': [
    'app-global',
    'a key-string to id intern table, content-addressed (nearest verdict: app-global) and bounded by eviction',
  ],
  'src/contexts/save-freshness.ts checks': [
    'app-global',
    'a WeakMap keyed by one Save result object; the check compares the document that result was written from',
  ],
  'src/contexts/save-freshness.ts receipts': [
    'app-global',
    'a WeakMap keyed by one Save result object, to the receipt the writer issued for it (none when the writer had no document); retains nothing once the result is dropped (PEWORK-1749)',
  ],
  'src/contexts/save-receipt.ts issued': [
    'app-global',
    'a WeakSet of the receipts the Save writer issued, so only an issued object is spendable; identity only, retains nothing once a receipt is dropped (PEWORK-1749)',
  ],
  'src/contexts/save-receipt.ts spent': [
    'app-global',
    'a WeakSet of the receipts the Store has spent, so one accepted Save applies once; identity only, retains nothing once a receipt is dropped (PEWORK-1749)',
  ],
  'src/contexts/parked-release-receipt.ts issued': [
    'app-global',
    'a WeakSet of the receipts the workspace close issued for an accepted parked-photo removal, so only an issued object is spendable; identity only, retains nothing once a receipt is dropped (PEWORK-1751)',
  ],
  'src/contexts/parked-release-receipt.ts spent': [
    'app-global',
    'a WeakSet of the receipts the Store has spent, so one accepted close retires its photo once; identity only, retains nothing once a receipt is dropped (PEWORK-1751)',
  ],
  'src/contexts/open-decode-lane.ts heldUploads': [
    'app-global',
    "a WeakMap keyed by one decoded upload object, ending that request's decode custody when it is published",
  ],
  'src/contexts/open-decode-lane.ts refusedBeforePublication': [
    'app-global',
    'a WeakMap from the decoded data an importer said it failed on before publishing to a weak reference to that failure, spent when read, so the lane frees data it never opened from and a long-lived error object cannot retain a decoded document (PEWORK-1672)',
  ],
  'src/contexts/open-decode-lane.ts receiptSpenders': [
    'app-global',
    "a WeakMap from each result receipt a claim issued to the one way to spend it (the Store's commit), so a structural look-alike has neither; identity only, retains nothing once a receipt is dropped (PEDEC-50)",
  ],
  'src/contexts/open-decode-lane.ts publishedUploads': [
    'app-global',
    'a WeakSet of decoded upload objects already handed to a publisher, so one file is never published twice',
  ],
  'src/contexts/useSelectionClipboard.ts stalledRetirements': [
    'app-global',
    'the exact close-and-credit cleanups of rejected clipboard bitmaps whose close threw; the next paste is refused until each is confirmed',
  ],
  'src/contexts/painted-document.ts painted': [
    'app-global',
    'a WeakMap keyed by canvas element identity; the value names the document drawn on it, or says explicitly that the canvas cannot be read as the accepted presentation',
  ],
  'src/contexts/render-telemetry.ts listeners': ['app-global', 'subscribers to render telemetry'],
  'src/contexts/render-telemetry.ts ring': ['app-global', 'a fixed-size telemetry ring buffer'],
  'src/contexts/useHistory.ts undoRedoTimings': [
    'app-global',
    'development-only undo and redo timing samples for replay budget measurement',
  ],
  'src/contexts/useLayer.ts smallCapsDraftOnLastPaintByCanvas': [
    'app-global',
    'a WeakMap keyed by canvas element identity, not by session',
  ],
  'src/contexts/useLayer.ts previewStagedFrom': [
    'app-global',
    'a WeakMap keyed by preview record identity, holding the snapshot number it was staged from',
  ],
  'src/contexts/useLayer.ts snapshotNumbers': [
    'app-global',
    'a WeakMap keyed by store snapshot identity, not by session',
  ],
  'src/contexts/view-state.ts viewStateRef': [
    'session-scoped-required',
    'one shared view-state box for whichever document is displayed; the workspace swaps its transform on activation and keeps a parked one per document',
  ],
  'src/filters/filter-admission.ts activeProfile': [
    'app-global',
    'the one injected, qualified filter budget profile of this hardware; off (null) by default, a device fact, not session data',
  ],
  'src/filters/filter-budget-profile.ts qualifiedProfiles': [
    'app-global',
    'a WeakSet keyed by object identity: the proof that the qualifier made a profile, not session data',
  ],
  'src/filters/filter-memory-plan.ts madeOutcomes': [
    'app-global',
    'a WeakSet keyed by object identity: the proof that the planner made a plan or a refusal, not session data',
  ],
  'src/filters/fade.ts CHANNELS': [
    'app-global',
    'a registry filled once at module load from the blend-mode registry, read-only afterwards',
  ],
  'src/filters/precomputed-filter-result.ts pending': [
    'app-global',
    'content-addressed: a hit needs byte-identical input',
  ],
  'src/filters/gpu-filter-dispatch.ts runScope': [
    'app-global',
    'the GPU failure of the synchronous filter run in progress, for the dialog that opened the scope; empty between runs',
  ],
  'src/filters/sliced-runner.ts channel': [
    'app-global',
    'a lazily created MessageChannel used only to yield to the event loop; it carries no document data',
  ],
  'src/filters/sliced-runner.ts waiting': [
    'app-global',
    'resolvers of callers waiting for the next macrotask; they carry no document data and are flushed together',
  ],
  'src/filters/webgl2-filter-runner.ts gpuStateListeners': [
    'app-global',
    'subscribers to the GPU lifecycle (dialogs and menus); a device state, not session data',
  ],
  'src/filters/webgl2-filter-runner.ts hadContext': [
    'app-global',
    'whether a WebGL2 context was ever created in this app run, so a later null context reads as a lost GPU',
  ],
  'src/filters/webgl2-filter-runner.ts instance': [
    'app-global',
    'the shared WebGL2 runner with its canvas and context listeners, created on first use and replaced within the lifecycle budget; a device resource, not session data',
  ],
  'src/filters/webgl2-filter-runner.ts liveRunResources': [
    'app-global',
    'how many GPU runs hold textures right now, read by the memory census; a device resource, not session data',
  ],
  'src/filters/webgl2-filter-runner.ts lifecycle': [
    'app-global',
    'the GPU lifecycle (available, lost, restoring, blocked) and its creation budget; a device state, not session data',
  ],
  'src/hooks/document-gesture.ts documentGestureListeners': [
    'app-global',
    'subscribers to the open-gesture state; the gesture itself is session-gated',
  ],
  'src/hooks/document-gesture.ts heldOperationRefusalListeners': [
    'app-global',
    'subscribers told that a command was refused for a pending edit, so the page can say so; they decide nothing',
  ],
  'src/hooks/filter-gallery-draft.ts draftOwners': [
    'session-gated',
    'the open galleries and filter dialogs of the active session only, consulted by commands that must not commit a draft',
  ],
  'src/hooks/layer-work.ts running': [
    'session-gated',
    'pastes, merges and conversions in flight, each with its document id: activation, close and add are refused while the live one has any',
  ],
  'src/hooks/useDialogFocusContainment.ts openPanels': [
    'app-global',
    'the mounted dialog panels, added and removed by each dialog layout effect: keyboard ownership belongs to the page, not to a document or session',
  ],
  'src/hooks/useFilterDialog.ts rememberedParams': [
    'app-global',
    "each filter's last OK values for the life of the app, never stored and not tied to a document",
  ],
  'src/hooks/usePaintStroke.ts IDLE_POINTS': ['app-global', 'a shared empty-array identity that is never mutated'],
  'src/hooks/useRect.ts ROTATION_CURSOR_CACHE': [
    'app-global',
    'a bounded cursor-image cache keyed by rotation angle, which is content',
  ],
  'src/hooks/useSelectionAnts.ts selectionOutlineCache': [
    'app-global',
    'a cache keyed by mask data, which is content, not a session id',
  ],
  'src/tools/color-sampler-store.ts current': [
    'session-scoped-required',
    'one sampler list for the displayed document, dropped when the frame identity changes; the workspace swaps it on activation',
  ],
  'src/tools/color-sampler-store.ts epoch': [
    'session-scoped-required',
    'bumps when the samplers are dropped or swapped; follows the sampler list',
  ],
  'src/tools/color-sampler-store.ts frameKey': [
    'session-scoped-required',
    'the frame identity the sampler list belongs to; swapped with the sampler list',
  ],
  'src/tools/color-sampler-store.ts listeners': ['app-global', 'subscribers to the sampler store'],
  'src/tools/filter.ts lastBackend': [
    'app-global',
    'telemetry: which backend ran the last filter, exposed for tests and diagnostics, never read to decide document content',
  ],
  'src/tools/processorVersions.ts testRegistry': [
    'app-global',
    'a test-only override of the processor table, installed and restored around a callback; empty in the app',
  ],
  'src/tools/crop-commit.ts listeners': ['app-global', 'subscribers to the crop refusal store'],
  'src/tools/crop-commit.ts refusal': [
    'app-global',
    'why the last pixel-deleting crop was refused, shown only while the document id, history position and draft it names are the current ones',
  ],
  'src/tools/ruler-measurement-store.ts current': [
    'session-scoped-required',
    'one measuring line for the displayed document, dropped when the document id or frame changes; the workspace swaps it on activation',
  ],
  'src/tools/ruler-measurement-store.ts epoch': [
    'session-scoped-required',
    'bumps when the line is dropped or swapped; follows the line',
  ],
  'src/tools/ruler-measurement-store.ts frameKey': [
    'session-scoped-required',
    'the document and frame identity the line belongs to; swapped with the line',
  ],
  'src/tools/ruler-measurement-store.ts listeners': ['app-global', 'subscribers to the ruler store'],
  'src/tools/settings.ts savedArgsPerFigure': [
    'app-global',
    'per-figure tool presets for the life of the app: written by the shape panel and by the settings storage load/reset, never document data',
  ],
  'src/tools/settings.ts lastSavedSettings': [
    'app-global',
    'the last saved tool settings for the life of the app: Object.assign-ed by the settings storage load/reset, never document data',
  ],
  'src/tools/settings.ts savedDrawPerPen': [
    'app-global',
    'per-pen tool presets for the life of the app: Object.assign-ed by the settings storage load/reset and read when the tool changes, never document data',
  ],
  'src/tools/smudgeV2.ts unsettled': [
    'app-global',
    'private Smudge canvases whose reset did not take, retried until given back (PEWORK-2188); a device resource, not session data',
  ],
  'src/tools/text.ts canvasCapsMode': ['app-global', 'a WeakMap keyed by canvas context identity, not by session'],
  'src/tools/text.ts nativeSmallCapsCache': [
    'app-global',
    'a WeakMap keyed by canvas context identity holding a font-capability probe',
  ],
  'src/tools/text.ts textRasterCache': [
    'app-global',
    'a bounded LRU of text rasters keyed by a content key (nearest verdict: app-global)',
  ],
};

/**
 * Filled tables the container scanner cannot see (a populated object literal is also a read-only lookup elsewhere),
 * mutated at runtime. Each key is `file name`; the test asserts the declaration still exists in source.
 */
const KNOWN_MUTABLE_TABLES: readonly (readonly [string, string])[] = [
  ['src/tools/settings.ts', 'savedDrawPerPen'],
  ['src/tools/settings.ts', 'savedArgsPerFigure'],
  ['src/tools/settings.ts', 'lastSavedSettings'],
];

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const read = (relative: string): string => readFileSync(join(repositoryRoot, relative), 'utf8');

const reducerActions = (): string[] => {
  const source = read('src/contexts/StoreContext.tsx');
  const start = source.indexOf('function reducer(state: StoreData, action: StoreAction): StoreData {');
  expect(start, 'the reducer moved').toBeGreaterThan(-1);
  const end = source.indexOf('\n}\n', start);
  return [...source.slice(start, end).matchAll(/^ {4}case '([A-Z_]+)':/gm)].map((m) => m[1]!);
};

const storeDataFields = (): string[] => {
  const source = read('src/contexts/StoreContext.tsx');
  const start = source.indexOf('export type StoreData = {');
  expect(start, 'StoreData moved').toBeGreaterThan(-1);
  const end = source.indexOf('\n};\n', start);
  return [...source.slice(start, end).matchAll(/^ {2}([A-Za-z]+)\??:/gm)].map((m) => m[1]!);
};

/** The names of the module-level `let` declarations in a source text: exported or not, never indented. */
const letNames = (source: string): string[] =>
  [...source.matchAll(/^(?:export )?let ([A-Za-z0-9_]+)/gm)].map((m) => m[1]!);

const moduleLevelLets = (): string[] => {
  const found: string[] = [];
  for (const directory of ['src/contexts', 'src/hooks']) {
    for (const name of readdirSync(join(repositoryRoot, directory))) {
      if (!/\.(ts|tsx)$/.test(name) || /\.test\./.test(name)) continue;
      for (const letName of letNames(read(`${directory}/${name}`))) found.push(`${directory}/${name} ${letName}`);
    }
  }
  return found.sort();
};

const CONTAINER_DIRECTORIES = ['src/contexts', 'src/hooks', 'src/filters', 'src/tools'] as const;

/**
 * Column-0 `const NAME` (exported or not) initialised with an empty Map, Set, WeakMap, WeakSet or Array, `[]`,
 * or a `{ current: ... }` box. Indented declarations are function locals and never match.
 */
const CONTAINER_DECLARATION =
  /^(?:export )?const ([A-Za-z0-9_]+)(?:\s*:\s*(?:[^=\n]|=>)+?)?\s*=\s*(?:new (?:Map|Set|WeakMap|WeakSet)(?:<.*>)?\(\)|new Array\(|\[\]|\{\s*current\s*:)/gm;

const containerNames = (source: string): string[] => [...source.matchAll(CONTAINER_DECLARATION)].map((m) => m[1]!);

const sourceFiles = (directory: string): string[] =>
  readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });

const moduleLevelContainers = (): string[] => {
  const found: string[] = [];
  for (const directory of CONTAINER_DIRECTORIES) {
    for (const path of sourceFiles(directory)) {
      for (const name of containerNames(read(path))) found.push(`${path} ${name}`);
    }
  }
  for (const directory of ['src/filters', 'src/tools']) {
    for (const path of sourceFiles(directory)) {
      for (const name of letNames(read(path))) found.push(`${path} ${name}`);
    }
  }
  for (const [path, name] of KNOWN_MUTABLE_TABLES) found.push(`${path} ${name}`);
  return found.sort();
};

describe('census: the store actions, fields and module state, classified', () => {
  it('every reducer action is classified, and nothing classified has gone', () => {
    const actions = reducerActions();
    expect(new Set(actions).size).toBe(actions.length);
    expect(actions.filter((a) => !Object.hasOwn(ACTION_OWNERSHIP, a))).toEqual([]);
    expect(Object.keys(ACTION_OWNERSHIP).filter((a) => !actions.includes(a))).toEqual([]);
    expect(actions.length).toBe(40);
  });

  it('33 actions are session-owned, six are app-owned, and one is a typed no-op', () => {
    const count = (kind: string) => Object.values(ACTION_OWNERSHIP).filter((v) => v === kind).length;
    expect(count('session')).toBe(33);
    expect(count('app')).toBe(6);
    expect(count('no-op')).toBe(1);
  });

  it('the app-owned actions are exactly the palette, the tool name and the selection clipboard', () => {
    expect(
      Object.entries(ACTION_OWNERSHIP)
        .filter(([, v]) => v === 'app')
        .map(([k]) => k)
        .sort()
    ).toEqual([
      'RESET_COLORS',
      'SET_BACKGROUND_COLOR',
      'SET_COLOR',
      'SET_SELECTION_CLIPBOARD',
      'SET_TOOL_NAME',
      'SWAP_COLORS',
    ]);
  });

  it('every StoreData field is classified, and nothing classified has gone', () => {
    const fields = storeDataFields();
    expect(new Set(fields).size).toBe(fields.length);
    expect(fields.filter((f) => !Object.hasOwn(FIELD_OWNERSHIP, f))).toEqual([]);
    expect(Object.keys(FIELD_OWNERSHIP).filter((f) => !fields.includes(f))).toEqual([]);
  });

  it('the identity the model needs already exists in the store: document id, document revision and branch revision', () => {
    for (const field of [
      'documentId',
      'documentRevision',
      'branchRevision',
      'historyIndex',
      'history',
      'currentArgsForCommit',
      'transientToolPreview',
    ]) {
      expect(FIELD_OWNERSHIP[field as keyof typeof FIELD_OWNERSHIP], field).toBe('session');
    }
  });

  it('the surface refs are surface-bound, re-bound on activation and never session state', () => {
    const surface = Object.entries(FIELD_OWNERSHIP)
      .filter(([, v]) => v === 'surface')
      .map(([k]) => k);
    expect(surface).toEqual([
      'canvasRef',
      'toolOverlayRef',
      'rectOverlayRef',
      'selectionAntsOverlayRef',
      'containerRef',
    ]);
  });

  it('the scanner finds exported and plain module-level lets and nothing indented', () => {
    const sample = [
      'let a = 1;',
      'export let b: number;',
      '  let c = 3;',
      'const d = 4;',
      'function f() {',
      '  let e = 5;',
      '}',
      'letter = 1;',
    ].join('\n');
    expect(letNames(sample)).toEqual(['a', 'b']);
  });

  it('every module-level let in src/contexts and src/hooks has a verdict, and none is stale', () => {
    const lets = moduleLevelLets();
    expect(lets.filter((l) => !Object.hasOwn(MODULE_STATE, l))).toEqual([]);
    expect(Object.keys(MODULE_STATE).filter((l) => !lets.includes(l))).toEqual([]);
    expect(lets.length).toBe(40);
    expect(read('src/contexts/useFile.tsx')).not.toMatch(/lastExportMarker|getLastExportMarker|exportMarkerSeq/);
  });

  it('the container scanner finds a Map container and a { current } box and ignores locals and populated tables', () => {
    const sample = [
      'const cache = new Map<string, number>();',
      'export const ref: { current: number | null } = { current: null };',
      'export const box = { current: 0 };',
      'const weak = new WeakMap<object, string>();',
      'const items: string[] = [];',
      'const table = new Set([1, 2]);',
      '  const local = new Map();',
      'function f() {',
      '  const inner = new Set();',
      '}',
      'const l: Set<() => void> = new Set();',
    ].join('\n');
    expect(containerNames(sample)).toEqual(['cache', 'ref', 'box', 'weak', 'items', 'l']);
  });

  it('every module-level container in src/contexts, src/hooks, src/filters and src/tools has a verdict, and none is stale', () => {
    const containers = moduleLevelContainers();
    expect(containers.filter((c) => !Object.hasOwn(MODULE_CONTAINERS, c))).toEqual([]);
    expect(Object.keys(MODULE_CONTAINERS).filter((c) => !containers.includes(c))).toEqual([]);
    expect(containers.length).toBe(Object.keys(MODULE_CONTAINERS).length);
  });

  it('the known mutable tables are still declared in source', () => {
    for (const [path, name] of KNOWN_MUTABLE_TABLES) {
      expect(read(path), `${path} ${name}`).toMatch(new RegExp(`^export const ${name}\\b`, 'm'));
    }
  });

  it('the named containers are in the container census', () => {
    for (const key of [
      'src/contexts/view-state.ts viewStateRef',
      'src/hooks/filter-gallery-draft.ts draftOwners',
      'src/hooks/useFilterDialog.ts rememberedParams',
      'src/hooks/document-gesture.ts documentGestureListeners',
      'src/filters/precomputed-filter-result.ts pending',
      'src/tools/color-sampler-store.ts current',
      'src/tools/ruler-measurement-store.ts current',
    ]) {
      expect(Object.hasOwn(MODULE_CONTAINERS, key), key).toBe(true);
    }
  });

  it('exactly one module-level counter must become per-session, and two are gated by the open gesture', () => {
    const by = (verdict: ModuleStateVerdict) =>
      Object.entries(MODULE_STATE)
        .filter(([, v]) => v[0] === verdict)
        .map(([k]) => k);
    expect(by('session-scoped-required')).toEqual(['src/hooks/document-import-revision.ts imageImportRevision']);
    expect(by('session-gated')).toEqual([
      'src/hooks/document-gesture.ts openGesture',
      'src/hooks/selection-drag-preview.ts preview',
    ]);
  });

  it('AssetRegistry is keyed by document id, which is what lets a session id reuse it', () => {
    const source = read('src/contexts/asset-registry.ts');
    for (const method of [
      'getDocumentGeneration(documentId: string)',
      'beginDocumentAssetTransaction(documentId: string)',
      'registerBorrowed(documentId: string',
      'disposeDocument(documentId: string)',
      'reconcileDocumentAssets(documentId: string',
    ]) {
      expect(source, method).toContain(method);
    }
  });

  it("the current global import counter is what the model's data token replaces", () => {
    const source = read('src/hooks/document-import-revision.ts');
    expect(source).toMatch(/^let imageImportRevision = 0;/m);
    expect(source).toContain('export function documentImportRevision()');
  });

  it('the proposed future write set exists', () => {
    for (const file of [
      'src/contexts/StoreContext.tsx',
      'src/contexts/useHistory.ts',
      'src/contexts/useSelectionHistory.ts',
      'src/contexts/useFile.tsx',
      'src/hooks/useApp.ts',
      'src/contexts/UnsavedChangesContext.tsx',
      'src/contexts/AutoSaveContext.tsx',
      'src/contexts/view-state.ts',
      'src/hooks/document-gesture.ts',
    ]) {
      expect(() => read(file), file).not.toThrow();
    }
  });
});

describe('the model holds under any interleaving (seeded)', () => {
  type Issued =
    | { kind: 'presentation'; token: PresentationToken; epochAtIssue: number; changes: number }
    | { kind: 'data'; token: DataToken; replaces: number; cuts: number };

  it('keeps sessions independent, never reuses an id, and accepts a token exactly when no event invalidated it', () => {
    let state = 424242;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const kinds = ['brush', 'adjust', 'crop'] as const;

    for (let round = 0; round < 40; round++) {
      const w = new Workspace();
      const everSeen = new Set<string>();
      const pins: ExportPin[] = [];
      // Harness-side event counters, independent of the model's own fields.
      let activations = 0;
      const changes = new Map<string, number>(); // document-changing commands and replaces, per session
      const replaces = new Map<string, number>();
      const cuts = new Map<string, number>();
      const bump = (m: Map<string, number>, id: string) => m.set(id, (m.get(id) ?? 0) + 1);
      const issued: Array<Issued & { id: string }> = [];
      let activeSince = 0;

      const open = () => {
        const id = w.open(PHOTO);
        expect(everSeen.has(id), `id ${id} reused`).toBe(false);
        everSeen.add(id);
      };
      open();
      open();

      for (let step = 0; step < 90; step++) {
        if (w.openIds().length === 0) open(); // a workspace with everything closed can open again
        const before = new Map(w.snapshots().map((s) => [s.id, s]));
        const active = w.activeId;
        const op = Math.floor(next() * 14);
        let touched: string | null = null; // the one session this step may change

        if (op === 0 && w.openIds().length < 6) open();
        else if (op === 1 || op === 2) {
          const id = pick(w.openIds());
          const ok = w.activate(id).ok;
          if (ok && id !== active) {
            activations++;
            activeSince = activations;
          }
          if (!ok) expect(w.snapshots()).toEqual([...before.values()]);
        } else if (op === 3) {
          const id = pick(w.openIds());
          w.failActivation.add(id);
          const epoch = w.activationEpoch;
          const result = w.activate(id);
          if (id !== active && !result.ok) {
            expect(w.activationEpoch).toBe(epoch);
            expect(w.activeId).toBe(active);
          }
          w.failActivation.delete(id);
        } else if ((op === 4 || op === 5) && active) {
          const r = w.edit(pick(kinds), { w: 1 + Math.floor(next() * 500), h: 1 + Math.floor(next() * 500) });
          if (r) {
            touched = active;
            bump(changes, active);
            if (r.truncated > 0) bump(cuts, active);
          }
        } else if (op === 6 && active) {
          if (w.undo()) {
            touched = active;
            bump(changes, active);
          }
        } else if (op === 7 && active) {
          if (w.redo()) {
            touched = active;
            bump(changes, active);
          }
        } else if (op === 8) {
          const id = pick(w.openIds());
          const version = w.snapshot(id).version;
          touched = id;
          w.save(id, Math.floor(next() * (version + 1)));
        } else if (op === 9) {
          const id = pick(w.openIds());
          const result = w.replace(id, 'new.png');
          if (result.ok) {
            touched = id;
            bump(changes, id);
            bump(replaces, id);
          }
        } else if (op === 10) {
          const id = pick(w.openIds());
          const dirty = w.snapshot(id).dirty;
          const result = w.close(id, next() < 0.5 ? w.snapshot(id).version : undefined);
          if (result.ok) {
            touched = id; // gone
            if (dirty) expect(result.ok).toBe(true);
          } else {
            expect(['pinned', 'dirty-unacknowledged', 'gesture-open']).toContain(result.reason);
          }
        } else if (op === 11) {
          if (next() < 0.5) {
            const id = pick(w.openIds());
            const pin = w.pinExport(id);
            if (pin) pins.push(pin);
            touched = id;
          } else if (pins.length > 0) {
            const pin = pins.splice(Math.floor(next() * pins.length), 1)[0]!;
            if (w.openIds().includes(pin.session)) touched = pin.session;
            w.releaseExport(pin);
          }
        } else if (op === 12) {
          if (next() < 0.5) w.beginGesture();
          else w.endGesture();
        } else if (op === 13 && active) {
          if (next() < 0.5) {
            const token = w.presentationToken();
            issued.push({
              id: `p${issued.length}`,
              kind: 'presentation',
              token,
              epochAtIssue: activeSince,
              changes: changes.get(active) ?? 0,
            });
          } else {
            const id = pick(w.openIds());
            issued.push({
              id: `d${issued.length}`,
              kind: 'data',
              token: w.dataToken(id),
              replaces: replaces.get(id) ?? 0,
              cuts: cuts.get(id) ?? 0,
            });
          }
        }

        // Independence: no step changes a session other than the one it addressed. A pin changes only `pins`.
        for (const s of w.snapshots()) {
          if (s.id === touched || !before.has(s.id)) continue;
          expect(s, `step ${step} changed ${s.id}`).toEqual(before.get(s.id));
        }
        // No session was closed except by an explicit, successful close.
        for (const id of before.keys()) {
          if (!w.openIds().includes(id)) expect(w.isClosed(id)).toBe(true);
        }
        // Token acceptance matches the events that happened since issue.
        for (const entry of issued) {
          const session = entry.token.session;
          const stillOpen = w.openIds().includes(session);
          if (entry.kind === 'presentation') {
            const expected =
              stillOpen &&
              w.activeId === session &&
              entry.epochAtIssue === activeSince &&
              entry.changes === (changes.get(session) ?? 0);
            expect(w.acceptPresentation(entry.token), `presentation ${entry.id} at step ${step}`).toBe(expected);
          } else {
            const expected =
              stillOpen && entry.replaces === (replaces.get(session) ?? 0) && entry.cuts === (cuts.get(session) ?? 0);
            expect(w.acceptData(entry.token), `data ${entry.id} at step ${step}`).toBe(expected);
          }
        }
      }
      // Each id seen was either still open or explicitly closed.
      for (const id of everSeen) expect(w.openIds().includes(id) !== w.isClosed(id)).toBe(true);
    }
  });
});
