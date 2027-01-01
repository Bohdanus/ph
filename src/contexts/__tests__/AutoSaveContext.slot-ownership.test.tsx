import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Activity, StrictMode, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { AUTOSAVE_SLOT_LOCK_NAME, type SlotOwnership } from '../autosave-slot-ownership.ts';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import type { LayersRecord } from '../layer-types.ts';
import { StrictWebLocks, installWebLocks } from './fake-web-locks.ts';

// PEWORK-1651: the single recovery slot is read, offered, written and deleted only by the tab that holds its Web Lock.
// The real provider and the real ownership module run against a strict in-memory lock manager (one manager is one
// browser profile, one `render` is one tab); only the stored slot, the PSD codec and the store are doubles. The other
// suites get a tab that owns the slot at once from the global test setup.

const double = vi.hoisted(() => ({
  store: {
    hasImage: false,
    hasUnsavedChanges: false,
    fileName: 'none.psd',
    totalSize: { width: 800, height: 600 },
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    documentResolution: 300,
    documentId: 'doc-0',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 0,
    toolName: 'reposition',
    color: '#000000',
    backgroundColor: '#ffffff',
    layers: {} as Record<string, unknown>,
  },
  slot: null as null | { metadata: Record<string, unknown>; buffer: ArrayBuffer },
  loads: 0,
  encodes: 0,
  /** Encodes that got past the last look before the rasterization that allocates (PEMSG-7530). */
  rasterized: 0,
  /** A History navigation of the current document that has moved the state and not yet had its pixels accepted. */
  provisional: false,
  /** Run inside the capture, after the layers were taken and before the encode is scheduled. */
  afterCapture: null as null | (() => void),
  writes: [] as string[],
  clears: [] as string[],
  documents: 0,
  writeGate: null as null | Promise<void>,
  encodeGate: null as null | Promise<void>,
  compareGate: null as null | Promise<void>,
  approvalGate: null as null | Promise<void>,
  renewGate: null as null | Promise<void>,
  importGate: null as null | Promise<void>,
  holdReads: false,
  heldReads: [] as Array<(record: { metadata: Record<string, unknown>; buffer: ArrayBuffer } | null) => void>,
  renewAsks: 0,
  renewed: null as null | boolean,
  /** What the import saw when it asked whether the consent is still current at the commit point. */
  currentSeen: null as null | boolean,
  /** Held decode of the recovered PSD, and what the caller's own authority said when the import began and when it ended. */
  decodeGate: null as null | Promise<void>,
  liveAtStart: null as null | boolean,
  liveAtEnd: null as null | boolean,
  questions: 0,
  decodes: 0,
  imports: 0,
  failWrites: false,
  claimed: [] as unknown[],
  available: true,
}));

function encode(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}
function decode(buffer: ArrayBuffer | undefined): string {
  return buffer ? new TextDecoder().decode(buffer) : '';
}

vi.mock('../autosave-slot-ownership.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../autosave-slot-ownership.ts')>();
  return {
    ...actual,
    claimSlotOwnership: () => {
      const ownership = actual.claimSlotOwnership();
      double.claimed.push(ownership);
      return ownership;
    },
  };
});
vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...double.store,
      getCurrentState: () => double.store,
      isWorkspaceShell: () => false,
      hasPendingHistoryReplayPresentation: () => double.provisional,
    },
    vi.fn(),
  ],
}));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: () => ({}),
    getLayersForAutosave: () => {
      const layers = {
        [`k:${double.store.documentId}:${double.store.historyIndex}:${double.store.branchRevision}`]: {},
      };
      double.afterCapture?.();
      return layers;
    },
  }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({
    confirmDiscard: async () => true,
    isDocumentDirty: () => false,
    requestReplacement: async () => {
      double.questions += 1;
      if (double.approvalGate) await double.approvalGate;
      return {
        isCurrent: () => true,
        renew: async () => {
          double.renewAsks += 1;
          if (double.renewGate) await double.renewGate;
          return true;
        },
      };
    },
  }),
}));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'reposition' }, getToolArgsForCommit: () => undefined }),
}));
vi.mock('../../hooks/useApp.ts', () => ({
  useApp: () => ({
    setImageFromUpload: async (
      _data: unknown,
      options?: { approval?: { isCurrent: () => boolean; renew: () => Promise<boolean> }; callerIsLive?: () => boolean }
    ) => {
      double.imports += 1;
      double.liveAtStart = options?.callerIsLive?.() ?? null;
      if (double.importGate) await double.importGate;
      double.liveAtEnd = options?.callerIsLive?.() ?? null;
      if (options?.approval?.isCurrent) double.currentSeen = options.approval.isCurrent();
      // The import asks for its consent again where the document is replaced.
      if (double.renewGate || double.importGate) double.renewed = (await options?.approval?.renew()) ?? null;
      return true;
    },
  }),
  documentImportRevision: () => 0,
}));
vi.mock('../psd-utils.ts', () => ({
  savePsd: async (
    layers: LayersRecord,
    _size?: unknown,
    _frame?: unknown,
    beforeRasterize?: () => LayersRecord | undefined
  ) => {
    double.encodes += 1;
    // The codec is loaded after the gate; the caller's last look comes before anything is rasterized.
    if (double.encodeGate) await double.encodeGate;
    beforeRasterize?.();
    double.rasterized += 1;
    return encode(Object.keys(layers)[0] ?? 'none');
  },
  loadPsd: async () => {
    double.decodes += 1;
    if (double.decodeGate) await double.decodeGate;
    return { size: { width: 800, height: 600 }, layers: {}, warnings: [] };
  },
}));
vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => double.available,
  loadAutosave: vi.fn(async () => {
    double.loads += 1;
    if (double.holdReads) {
      return new Promise<{ metadata: Record<string, unknown>; buffer: ArrayBuffer } | null>((resolve) => {
        double.heldReads.push(resolve);
      });
    }
    return double.slot ? { metadata: double.slot.metadata, buffer: double.slot.buffer.slice(0) } : null;
  }),
  saveAutosave: vi.fn(async (record: { metadata: Record<string, unknown>; buffer: ArrayBuffer }) => {
    if (double.writeGate) await double.writeGate;
    if (double.failWrites) throw new Error('quota');
    double.writes.push(decode(record.buffer));
    double.slot = { metadata: record.metadata, buffer: record.buffer.slice(0) };
  }),
  clearAutosave: vi.fn(async () => {
    double.clears.push('clear');
    double.slot = null;
  }),
  clearAutosaveIfCurrent: vi.fn(async (accepts: (record: { metadata: unknown; buffer: ArrayBuffer }) => boolean) => {
    if (double.compareGate) await double.compareGate;
    const current = double.slot;
    if (!current) return { status: 'missing' };
    if (!accepts({ metadata: current.metadata, buffer: current.buffer.slice(0) })) {
      return { status: 'other-copy', current: current.metadata };
    }
    double.clears.push('compare-delete');
    double.slot = null;
    return { status: 'deleted', deleted: current.metadata };
  }),
}));
vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({
  default: ({ metadata, onDismiss }: { metadata: AutosaveMetadata; onDismiss: () => Promise<void> }) =>
    createElement(
      'div',
      { 'data-testid': 'mock-banner', 'data-file': metadata.fileName },
      createElement('button', { type: 'button', 'data-testid': 'mock-dismiss', onClick: () => void onDismiss() })
    ),
}));

const GRACE_MS = 1500;

function copyMetadata(name: string): Record<string, unknown> {
  return {
    fileName: name,
    documentId: `crashed-${name}`,
    documentRevision: 3,
    branchRevision: 0,
    historyIndex: 2,
    toolName: 'draw',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { width: 800, height: 600 },
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    savedAt: 1000,
  };
}

type Api = ReturnType<typeof useAutoSave>;

interface Tab {
  api: Api;
  view: ReturnType<typeof render>;
  tree: () => ReturnType<typeof createElement>;
}

const tabs: Tab[] = [];

async function openTab(strict = false): Promise<Tab> {
  const api = {} as Api;
  const Probe = () => {
    Object.assign(api, useAutoSave());
    return null;
  };
  const tree = () => {
    const provider = createElement(AutoSaveProvider, null, createElement(Probe));
    return strict ? createElement(StrictMode, null, provider) : provider;
  };
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(tree());
  });
  const tab = { api, view: view!, tree };
  tabs.push(tab);
  return tab;
}

async function closeTab(tab: Tab) {
  await act(async () => {
    tab.view.unmount();
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  });
}

/** Every open tab renders again with the double store as it is now. */
async function rerenderTabs() {
  for (const tab of tabs) {
    await act(async () => {
      tab.view.rerender(tab.tree());
    });
  }
}

async function startWork(historyIndex = 1) {
  Object.assign(double.store, {
    hasImage: true,
    hasUnsavedChanges: true,
    documentId: 'doc-1',
    fileName: 'work.psd',
    historyIndex,
  });
  await rerenderTabs();
}

/** The work is saved, then the document is replaced by another one that is clean. */
async function saveAndReplace() {
  Object.assign(double.store, { hasUnsavedChanges: false });
  await rerenderTabs();
  Object.assign(double.store, { hasUnsavedChanges: false, documentId: 'doc-2', historyIndex: 0 });
  await rerenderTabs();
}

let locks: StrictWebLocks;
let restoreLocks: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 11, 27, 9, 0, 0));
  Object.assign(double.store, {
    hasImage: false,
    hasUnsavedChanges: false,
    fileName: 'none.psd',
    documentId: 'doc-0',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 0,
  });
  double.slot = null;
  double.loads = 0;
  double.encodes = 0;
  double.rasterized = 0;
  double.provisional = false;
  double.afterCapture = null;
  double.writes.length = 0;
  double.clears.length = 0;
  double.claimed.length = 0;
  double.writeGate = null;
  double.encodeGate = null;
  double.compareGate = null;
  double.approvalGate = null;
  double.renewGate = null;
  double.importGate = null;
  double.holdReads = false;
  double.heldReads.length = 0;
  double.renewAsks = 0;
  double.renewed = null;
  double.currentSeen = null;
  double.decodeGate = null;
  double.liveAtStart = null;
  double.liveAtEnd = null;
  double.questions = 0;
  double.decodes = 0;
  double.imports = 0;
  double.failWrites = false;
  double.available = true;
  tabs.length = 0;
  locks = new StrictWebLocks();
  restoreLocks = installWebLocks(locks);
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  restoreLocks();
});

describe('AutoSaveProvider: the tab that owns the recovery slot (PEWORK-1651)', () => {
  it('holds the lock, reads the slot once and offers its copy', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();

    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
    expect(double.loads).toBe(1);
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();
  });
});

describe('AutoSaveProvider: a tab that does not own the recovery slot', () => {
  async function ownedElsewhere() {
    // Another tab of this profile: it holds the lock and never lets go until the test says so.
    let letGo: () => void = () => undefined;
    const holder = locks.request(
      AUTOSAVE_SLOT_LOCK_NAME,
      () =>
        new Promise<void>((resolve) => {
          letGo = resolve;
        })
    );
    await settle();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
    return { letGo: () => letGo(), holder };
  }

  it('does not read, offer, encode, write or delete, says so after a short grace, and does not hold the editor up', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    await ownedElsewhere();
    const tab = await openTab();
    await settle();

    expect(double.loads).toBe(0);
    expect(tab.api.autosaveMetadata).toBeNull();
    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();
    expect(tab.api.isCheckingAutosave).toBe(true);

    // A reload is granted the slot as soon as the page it replaces is gone: no notice before the grace is over.
    await advance(GRACE_MS - 100);
    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();
    expect(tab.api.isCheckingAutosave).toBe(true);
    await advance(110);
    expect(screen.getByTestId('autosave-slot-notice').textContent).toMatch(
      /Another editor tab keeps the recovery copy/
    );
    expect(screen.getByTestId('autosave-slot-notice')).toHaveAttribute('role', 'status');
    // A note, not a control: it never takes a click from what is under it.
    expect(screen.getByTestId('autosave-slot-notice')).toHaveClass('pointer-events-none');

    // The editor is not held up: the visible check ends with the notice, not after the whole usual wait.
    expect(tab.api.isCheckingAutosave).toBe(false);

    // Work in this tab, a Save, a replacement: nothing is encoded, written or deleted.
    await startWork();
    await advance(30_000);
    await saveAndReplace();
    await advance(30_000);
    expect(double.encodes).toBe(0);
    expect(double.writes).toEqual([]);
    expect(double.clears).toEqual([]);
    expect(double.loads).toBe(0);
    expect(decode(double.slot?.buffer)).toBe('copy-A');
  });

  it('is granted the slot when the owner lets go, and then reads and offers it', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const owner = await ownedElsewhere();
    const tab = await openTab();
    await advance(GRACE_MS + 10);
    expect(screen.getByTestId('autosave-slot-notice')).toBeInTheDocument();

    owner.letGo();
    await settle();

    expect(double.loads).toBe(1);
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();
  });

  const dismiss = () => fireEvent.click(screen.getByRole('button', { name: 'Dismiss autosave notice' }));

  it('can be put away for this warning, stays away through routine work, and can be read again (PEWORK-1775)', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    await ownedElsewhere();
    await openTab();
    await advance(GRACE_MS + 10);
    // The note still lets clicks through; only its close button takes them.
    expect(screen.getByTestId('autosave-slot-notice')).toHaveClass('pointer-events-none');
    expect(screen.getByRole('button', { name: 'Dismiss autosave notice' })).toHaveClass('pointer-events-auto');

    act(() => void dismiss());
    await startWork();
    await advance(30_000);
    await saveAndReplace();

    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();
    // Putting the notice away is about the notice only: the tab still waits for the slot and has touched nothing.
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(1);
    expect(double.loads).toBe(0);
    expect(double.writes).toEqual([]);
    expect(double.clears).toEqual([]);
    expect(decode(double.slot?.buffer)).toBe('copy-A');

    act(() => void fireEvent.click(screen.getByRole('button', { name: /^Autosave off in this tab/ })));

    expect(screen.getByTestId('autosave-slot-notice').textContent).toMatch(/Another editor tab keeps/);
    expect(screen.queryByTestId('autosave-slot-indicator')).toBeNull();
  });

  it('stacks under the phone options sheet, and above the editor on a wide screen (PEWORK-1775)', async () => {
    await ownedElsewhere();
    await openTab();
    await advance(GRACE_MS + 10);
    // The sheet is z-40 (MobileToolSheet).
    const stacked = ['z-[39]', 'md:z-[1040]'];
    const note = screen.getByTestId('autosave-slot-notice').parentElement!;
    for (const name of stacked) expect(note.classList.contains(name)).toBe(true);
    // Keyboard focus brings it forward: a focused control is not to sit behind the sheet.
    expect(note.classList.contains('has-[:focus-visible]:z-[1040]')).toBe(true);
    dismiss();
    const chip = screen.getByTestId('autosave-slot-indicator');
    for (const name of stacked) expect(chip.classList.contains(name)).toBe(true);
    expect(chip.classList.contains('focus-visible:z-[1040]')).toBe(true);
  });

  it('takes keyboard focus to the control that replaces the one pressed, and leaves a pointer press alone', async () => {
    await ownedElsewhere();
    await openTab();
    await advance(GRACE_MS + 10);
    const chip = () => screen.getByRole('button', { name: /^Autosave off in this tab/ });
    const close = () => screen.getByRole('button', { name: 'Dismiss autosave notice' });

    // A click event made by Enter or Space has no click count.
    act(() => void fireEvent.click(close(), { detail: 0 }));
    expect(document.activeElement).toBe(chip());
    act(() => void fireEvent.click(chip(), { detail: 0 }));
    expect(document.activeElement).toBe(close());

    act(() => void fireEvent.click(close(), { detail: 1 }));
    expect(document.activeElement).not.toBe(chip());
  });

  it('says a different warning after one was put away, and leaves no indicator once recovery works', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const owner = await ownedElsewhere();
    await openTab();
    await advance(GRACE_MS + 10);
    act(() => void dismiss());

    double.holdReads = true;
    owner.letGo();
    await settle();
    expect(screen.queryByTestId('autosave-slot-indicator')).toBeNull();
    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();

    await advance(10_010);
    expect(screen.getByTestId('autosave-slot-notice').textContent).toMatch(/Automatic recovery saving is paused/);

    act(() => void dismiss());
    expect(screen.getByRole('button', { name: /^Autosave paused in this tab/ })).toBeInTheDocument();
    await act(async () => {
      double.heldReads[0]!(null);
    });
    await settle();
    expect(screen.queryByTestId('autosave-slot-indicator')).toBeNull();
    expect(screen.queryByTestId('autosave-slot-notice')).toBeNull();
  });

  it('is granted the slot when the owner crashes, with nothing from the owner', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    await ownedElsewhere();
    const tab = await openTab();
    await advance(GRACE_MS + 10);
    expect(double.loads).toBe(0);

    locks.crash(AUTOSAVE_SLOT_LOCK_NAME);
    await settle();

    expect(double.loads).toBe(1);
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
  });

  it('leaves the queue when it is closed while waiting: it is never granted the slot afterwards', async () => {
    const owner = await ownedElsewhere();
    const tab = await openTab();
    await settle();
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(1);

    await closeTab(tab);
    await settle();
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(0);

    owner.letGo();
    await settle();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(false);
    expect(double.loads).toBe(0);
  });

  it('a tab of another profile is independent: it owns its own slot', async () => {
    await ownedElsewhere();
    const otherProfile = new StrictWebLocks();
    const restore = installWebLocks(otherProfile);
    try {
      double.slot = { metadata: copyMetadata('b.psd'), buffer: encode('copy-B') };
      const tab = await openTab();
      await settle();
      expect(otherProfile.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
      expect(tab.api.autosaveMetadata?.fileName).toBe('b.psd');
    } finally {
      restore();
    }
  });
});

describe('AutoSaveProvider: two tabs of one profile', () => {
  it('the first tab owns the slot and writes; the second queues behind it and writes nothing', async () => {
    const first = await openTab();
    await settle();
    const second = await openTab();
    await settle();
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(1);
    expect(double.loads).toBe(1);

    await startWork();
    await advance(15_000);

    // Both tabs see the same double store here, so the one encode and the one write are the owner's alone.
    expect(double.encodes).toBe(1);
    expect(double.writes).toHaveLength(1);
    expect(first.api.isCheckingAutosave).toBe(false);
    expect(second.api.autosaveMetadata).toBeNull();
  });

  it('the owner gives the slot back behind a write that is still in flight', async () => {
    const first = await openTab();
    await settle();
    await openTab();
    await settle();
    let finishWrite: () => void = () => undefined;
    double.writeGate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });

    await startWork();
    await advance(1100);
    expect(double.encodes).toBe(1);
    expect(double.writes).toEqual([]);

    await closeTab(first);
    await settle();
    // The write has not ended: the second tab is still not the owner, and has read nothing.
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(1);
    expect(double.loads).toBe(1);

    await act(async () => {
      finishWrite();
    });
    await settle();
    // Now it is, and the copy it reads is the one the first tab finished writing.
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(0);
    expect(double.writes).toHaveLength(1);
    expect(double.loads).toBe(2);
  });

  it('survives a development remount: the second claim is granted once the first has been given back', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab(true);
    await settle();
    await settle();

    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(0);
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
  });
});

describe('AutoSaveProvider: no proof of ownership, no write', () => {
  it.each([
    ['Web Locks are missing', () => installWebLocks(undefined)],
    [
      'the request is refused',
      () =>
        installWebLocks({
          request: () => Promise.reject(new DOMException('opaque origin', 'SecurityError')),
        }),
    ],
    [
      'the request throws',
      () =>
        installWebLocks({
          request: () => {
            throw new TypeError('not supported');
          },
        }),
    ],
  ])(
    'reads, offers, encodes, writes and deletes nothing when %s, says so, and does not hold the editor up',
    async (_label, arrange) => {
      restoreLocks();
      restoreLocks = arrange();
      double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
      const tab = await openTab();
      await settle();

      expect(screen.getByTestId('autosave-slot-notice').textContent).toMatch(/cannot give one tab the recovery copy/);
      expect(tab.api.isCheckingAutosave).toBe(false);
      await startWork();
      await advance(60_000);
      await saveAndReplace();
      await advance(30_000);

      expect(double.loads).toBe(0);
      expect(double.encodes).toBe(0);
      expect(double.writes).toEqual([]);
      expect(double.clears).toEqual([]);
      expect(tab.api.autosaveMetadata).toBeNull();
    }
  );

  it('is not asked for at all when there is no autosave storage', async () => {
    double.available = false;
    await openTab();
    await settle();
    expect(double.claimed).toHaveLength(0);
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(false);
  });
});

describe('AutoSaveProvider: acquiring the slot with work of its own', () => {
  it('reads the slot first, offers the other tab’s copy, and writes its own work only after an explicit answer', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    let letGo: () => void = () => undefined;
    void locks.request(
      AUTOSAVE_SLOT_LOCK_NAME,
      () =>
        new Promise<void>((resolve) => {
          letGo = resolve;
        })
    );
    await settle();
    const tab = await openTab();
    await startWork();
    await advance(30_000);
    expect(double.loads).toBe(0);
    expect(double.encodes).toBe(0);

    letGo();
    await settle();
    // Acquiring is not consent: the read comes first, the other tab’s copy is on offer, and nothing of this tab is written.
    expect(double.loads).toBe(1);
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
    await advance(30_000);
    expect(double.encodes).toBe(0);
    expect(double.writes).toEqual([]);
    expect(decode(double.slot?.buffer)).toBe('copy-A');

    await act(async () => {
      await tab.api.dismissAutosave();
    });
    await advance(30_000);
    expect(double.writes).toHaveLength(1);
  });

  it('a tab opened after the owner closed stays out until the owner’s write in flight has ended, then offers that write', async () => {
    const first = await openTab();
    await settle();
    let finishWrite: () => void = () => undefined;
    double.writeGate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    await startWork();
    await advance(1100);
    expect(double.encodes).toBe(1);
    await closeTab(first);
    await settle();

    const second = await openTab();
    await settle();
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(1);
    expect(double.loads).toBe(1);

    await act(async () => {
      finishWrite();
    });
    await settle();
    expect(double.loads).toBe(2);
    expect(second.api.autosaveMetadata?.fileName).toBe('work.psd');
  });

  it('gives the slot back after a write that failed, so the next tab is not locked out', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await openTab();
    await settle();
    await openTab();
    await settle();
    double.failWrites = true;
    await startWork();
    await advance(1100);
    expect(logged).toHaveBeenCalledWith('AutoSave: Failed to serialize or store document', expect.any(Error));

    await closeTab(first);
    await settle();
    expect(locks.waiting(AUTOSAVE_SLOT_LOCK_NAME)).toBe(0);
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
    expect(double.loads).toBe(2);
  });
});

describe('AutoSaveProvider: a write that waits its turn behind Dismiss', () => {
  async function dismissInFlightWithSaveQueued() {
    double.slot = { metadata: copyMetadata('x.psd'), buffer: encode('copy-X') };
    const tab = await openTab();
    await settle();
    // No work yet: the offer is on screen and the hold is lifted.
    expect(tab.api.autosaveMetadata?.fileName).toBe('x.psd');
    let openGate: () => void = () => undefined;
    double.compareGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let dismissed: Promise<void> = Promise.resolve();
    await act(async () => {
      dismissed = tab.api.dismissAutosave();
    });
    await startWork();
    await advance(1100);
    expect(double.encodes).toBe(1);
    expect(double.writes).toEqual([]);
    return {
      tab,
      finish: async () => {
        await act(async () => {
          openGate();
          await dismissed;
        });
        await settle();
      },
    };
  }

  it('is not written when that Dismiss finds another copy: the foreign copy is kept, offered, and nothing is acknowledged as saved', async () => {
    const { tab, finish } = await dismissInFlightWithSaveQueued();
    double.slot = { metadata: { ...copyMetadata('b.psd'), savedAt: 2000 }, buffer: encode('copy-B') };

    await finish();

    expect(double.writes).toEqual([]);
    expect(double.clears).toEqual([]);
    expect(decode(double.slot?.buffer)).toBe('copy-B');
    expect(tab.api.autosaveMetadata?.fileName).toBe('b.psd');
    // Held until the user answers for the copy that was never in view, however long it takes.
    await advance(60_000);
    expect(double.writes).toEqual([]);

    await act(async () => {
      await tab.api.dismissAutosave();
    });
    await advance(30_000);
    expect(double.clears).toEqual(['compare-delete']);
    expect(double.writes).toHaveLength(1);
  });

  it('is not written when the ownership is given back meanwhile, and that is not reported as a failure', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { finish } = await dismissInFlightWithSaveQueued();
    (double.claimed[0] as SlotOwnership).release();

    await finish();

    // The Dismiss had begun while this tab was the owner and ends its delete; the queued write is refused.
    expect(double.clears).toEqual(['compare-delete']);
    expect(double.writes).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });
});

describe('AutoSaveProvider: what began under a grant does not outlive the provider (PEMSG-7306, 7307)', () => {
  it('refuses a write that is queued behind another operation when the provider is torn down, and lets that operation settle', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tab = await openTab();
    await settle();
    // Document 1 is written and owned.
    await startWork();
    await advance(1100);
    expect(double.writes).toHaveLength(1);
    // Its replacement retires that copy; the retirement is held mid-transaction. Meanwhile the replacement is edited and its
    // encoded save queues behind the retirement.
    let finishRetire: () => void = () => undefined;
    double.compareGate = new Promise<void>((resolve) => {
      finishRetire = resolve;
    });
    Object.assign(double.store, { documentId: 'doc-2', historyIndex: 1, hasUnsavedChanges: true });
    await rerenderTabs();
    // Autosave keeps its minimum interval after a write.
    await advance(11_000);
    expect(double.encodes).toBe(2);
    expect(double.writes).toHaveLength(1);

    // The provider goes away with the retirement started and the write not.
    await closeTab(tab);
    await settle();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);

    await act(async () => {
      finishRetire();
    });
    await settle();

    // The started retirement ended; the write that had not started never does, and the lock goes only after both.
    expect(double.clears).toEqual(['compare-delete']);
    expect(double.writes).toHaveLength(1);
    expect(logged).not.toHaveBeenCalled();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(false);
  });

  it('a Recover whose consent is still open when the provider is torn down reads, decodes and publishes nothing', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    expect(double.loads).toBe(1);
    let approve: () => void = () => undefined;
    double.approvalGate = new Promise<void>((resolve) => {
      approve = resolve;
    });
    let recovering: Promise<void> = Promise.resolve();
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });

    await closeTab(tab);
    await settle();
    // A successor tab of the profile is granted the slot and holds it.
    const successor = await openTab();
    await settle();
    expect(double.loads).toBe(2);
    expect(successor.api.autosaveMetadata?.fileName).toBe('a.psd');

    await act(async () => {
      approve();
      await recovering;
    });
    await settle();

    // The old consent was answered after the grant ended: nothing was read, decoded or published for it.
    expect(double.loads).toBe(2);
    expect(double.decodes).toBe(0);
    expect(double.imports).toBe(0);
  });

  it('a Recover asked for after the provider was torn down asks nothing and reads nothing', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
    await closeTab(tab);
    await settle();

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(double.questions).toBe(0);
    expect(double.loads).toBe(1);
    expect(double.decodes).toBe(0);
  });

  it('a renewed consent that is answered after the grant ended is refused', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    let answer: () => void = () => undefined;
    double.renewGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let recovering: Promise<void> = Promise.resolve();
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    // The import has begun and asks again at the point where the document would be replaced.
    expect(double.imports).toBe(1);

    await closeTab(tab);
    await act(async () => {
      answer();
      await recovering;
    });

    expect(double.renewed).toBe(false);
  });

  it('a renewed consent that is first asked after the grant ended is not asked at all', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    let begin: () => void = () => undefined;
    double.importGate = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let recovering: Promise<void> = Promise.resolve();
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.imports).toBe(1);
    expect(double.questions).toBe(1);

    await closeTab(tab);
    await act(async () => {
      begin();
      await recovering;
    });

    expect(double.renewed).toBe(false);
    expect(double.renewAsks).toBe(0);
  });

  it('a Dismiss clicked after the provider was torn down deletes nothing and reports nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
    await closeTab(tab);
    await settle();

    await act(async () => {
      await tab.api.dismissAutosave();
    });

    expect(double.clears).toEqual([]);
    expect(decode(double.slot?.buffer)).toBe('copy-A');
    expect(logged).not.toHaveBeenCalled();
  });

  it('a startup read still pending at teardown is not waited for: the successor owner reads on its own and the old late answer is ignored', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    double.holdReads = true;
    const first = await openTab();
    await settle();
    expect(double.heldReads).toHaveLength(1);

    // The read is read-only and has no claim on the lock: the provider goes away with it pending, and the lock is free.
    await closeTab(first);
    await settle();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(false);

    const second = await openTab();
    await settle();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
    expect(double.heldReads).toHaveLength(2);

    // The legitimate owner is answered first and offers its own result.
    await act(async () => {
      double.heldReads[1]!({ metadata: copyMetadata('a.psd'), buffer: encode('copy-A') });
    });
    await settle();
    expect(second.api.autosaveMetadata?.fileName).toBe('a.psd');

    // The old read answers late with something else: nothing is offered, written or deleted for it, and nothing is reported.
    await act(async () => {
      double.heldReads[0]!({ metadata: copyMetadata('late.psd'), buffer: encode('copy-late') });
    });
    await settle();
    expect(second.api.autosaveMetadata?.fileName).toBe('a.psd');
    expect(first.api.autosaveMetadata).toBeNull();
    expect(double.writes).toEqual([]);
    expect(double.clears).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
    expect(locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME)).toBe(true);
  });

  it('a Recover whose read is still pending when the ownership ends decodes nothing and publishes nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    double.holdReads = true;
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.heldReads).toHaveLength(1);

    // The grant ends while the read is out (the provider itself is still mounted): the answer is read, and nothing more.
    await act(async () => {
      (double.claimed[0] as SlotOwnership).release();
    });
    await act(async () => {
      double.heldReads[0]!({ metadata: copyMetadata('a.psd'), buffer: encode('copy-A') });
      await recovering;
    });

    expect(double.decodes).toBe(0);
    expect(double.imports).toBe(0);
    expect(double.clears).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it('a Recover read across a replay of the provider effects (same refs, a new grant) decodes nothing for the old click', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const api = {} as Api;
    const Probe = () => {
      Object.assign(api, useAutoSave());
      return null;
    };
    let mode: 'visible' | 'hidden' = 'visible';
    const tree = () =>
      createElement(Activity, {
        mode,
        children: createElement(AutoSaveProvider, null, createElement(Probe)),
      });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(tree());
    });
    tabs.push({ api, view, tree });
    await settle();
    expect(api.autosaveMetadata?.fileName).toBe('a.psd');

    double.holdReads = true;
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = api.recoverFromAutosave();
    });
    await settle();
    expect(double.heldReads).toHaveLength(1);

    // The effects are torn down and replayed over the same state and refs: unmounted is false again and a new grant is taken.
    mode = 'hidden';
    await act(async () => {
      view.rerender(tree());
    });
    mode = 'visible';
    await act(async () => {
      view.rerender(tree());
    });
    await settle();
    expect(double.claimed).toHaveLength(2);

    await act(async () => {
      double.heldReads[0]!({ metadata: copyMetadata('a.psd'), buffer: encode('copy-A') });
      await recovering;
    });
    expect(double.decodes).toBe(0);
    expect(double.imports).toBe(0);
    expect(logged).not.toHaveBeenCalled();

    // The new grant's own check answers, and a Recover begun under it goes through as usual.
    await act(async () => {
      for (const resolve of double.heldReads.slice(1)) {
        resolve({ metadata: copyMetadata('a.psd'), buffer: encode('copy-A') });
      }
    });
    await settle();
    double.holdReads = false;
    await act(async () => {
      await api.recoverFromAutosave();
    });
    expect(double.decodes).toBe(1);
    expect(double.imports).toBe(1);
  });

  it('a replay of the provider effects over unsaved work, with a Recover read pending, keeps the copy on offer under the hold', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const api = {} as Api;
    const Probe = () => {
      Object.assign(api, useAutoSave());
      return null;
    };
    let mode: 'visible' | 'hidden' = 'visible';
    const tree = () =>
      createElement(Activity, {
        mode,
        children: createElement(AutoSaveProvider, null, createElement(Probe)),
      });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(tree());
    });
    tabs.push({ api, view, tree });
    await settle();
    expect(api.autosaveMetadata?.fileName).toBe('a.psd');

    double.holdReads = true;
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = api.recoverFromAutosave();
    });
    await settle();
    // Editing stays open while the copy is read: the offer goes down and the work is the tab's own.
    await startWork();
    await advance(1_000);
    expect(api.autosaveMetadata).toBeNull();
    const writesBefore = double.writes.length;

    mode = 'hidden';
    await act(async () => {
      view.rerender(tree());
    });
    mode = 'visible';
    await act(async () => {
      view.rerender(tree());
    });
    await settle();
    await act(async () => {
      for (const resolve of double.heldReads.splice(0)) {
        resolve({ metadata: copyMetadata('a.psd'), buffer: encode('copy-A') });
      }
      await recovering;
    });
    await settle();

    // The copy is on offer again for the new grant, and with unsaved work here nothing may write over it.
    expect(api.autosaveMetadata?.fileName).toBe('a.psd');
    await advance(30_000);
    expect(double.writes).toHaveLength(writesBefore);
    expect((double.slot?.metadata as { fileName?: string } | undefined)?.fileName).toBe('a.psd');
  });

  it('a Recover that an edit took the offer down for, ended by the grant, does not put the offer back', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    double.holdReads = true;
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    // Editing stays open while the copy is read: the edit takes the offer down.
    await startWork();
    await advance(1_000);
    expect(tab.api.autosaveMetadata).toBeNull();

    await act(async () => {
      (double.claimed[0] as SlotOwnership).release();
    });
    await act(async () => {
      double.heldReads[0]!({ metadata: copyMetadata('a.psd'), buffer: encode('copy-A') });
      await recovering;
    });

    // Whoever holds the slot now decides again what is on offer: this attempt puts nothing back.
    expect(tab.api.autosaveMetadata).toBeNull();
    expect(double.decodes).toBe(0);
  });

  it('a consent that is still answered yes is not current once the grant ended before the document is replaced', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    let openImport: () => void = () => undefined;
    double.importGate = new Promise<void>((resolve) => {
      openImport = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.imports).toBe(1);

    await act(async () => {
      (double.claimed[0] as SlotOwnership).release();
    });
    await act(async () => {
      openImport();
      await recovering;
    });

    // The import asks whether the answer is current where it replaces the document: it is not (this is the check that
    // distinguishes the wrapped answer), so it must ask again, and the ended grant refuses without asking the user.
    expect(double.currentSeen).toBe(false);
    expect(double.renewed).toBe(false);
    expect(double.renewAsks).toBe(0);
  });

  it('a Recover whose decode is still held when the grant ends asks the import for nothing', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    let finishDecode: () => void = () => undefined;
    double.decodeGate = new Promise<void>((resolve) => {
      finishDecode = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.decodes).toBe(1);

    await act(async () => {
      (double.claimed[0] as SlotOwnership).release();
    });
    await act(async () => {
      finishDecode();
      await recovering;
    });

    // No warning, no revision, no conversion can have started: the import was never asked.
    expect(double.imports).toBe(0);
  });

  it('a Recover hands the import its grant as the caller authority, live while it holds and ended when it does not', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    let openImport: () => void = () => undefined;
    double.importGate = new Promise<void>((resolve) => {
      openImport = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.liveAtStart).toBe(true);

    await act(async () => {
      (double.claimed[0] as SlotOwnership).release();
    });
    await act(async () => {
      openImport();
      await recovering;
    });

    expect(double.liveAtEnd).toBe(false);
  });

  it('a Recover under a live grant reads, decodes and publishes as usual', async () => {
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(double.loads).toBe(2);
    expect(double.decodes).toBe(1);
    expect(double.imports).toBe(1);
  });
});

describe('AutoSaveProvider: every write asks for the ownership, not only the hold', () => {
  /** The ownership object of the first claim: the test takes the lock away behind the provider's back. */
  const ownership = () => double.claimed[0] as SlotOwnership;

  it('encodes nothing and writes nothing once the ownership is gone, with the hold lifted by an empty read', async () => {
    const tab = await openTab();
    await settle();
    expect(tab.api.isCheckingAutosave).toBe(false);
    ownership().release();
    await settle();

    await startWork();
    await advance(30_000);

    expect(double.encodes).toBe(0);
    expect(double.writes).toEqual([]);
  });

  it('drops a PSD that was encoded while it was still the owner, and reports no failure', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await openTab();
    await settle();
    let finishEncode: () => void = () => undefined;
    double.encodeGate = new Promise<void>((resolve) => {
      finishEncode = resolve;
    });
    await startWork();
    await advance(1100);
    expect(double.encodes).toBe(1);

    // The ownership goes while the encode is still running; the write is queued only after it.
    ownership().release();
    await act(async () => {
      finishEncode();
    });
    await settle();

    expect(double.writes).toEqual([]);
    expect(double.slot).toBeNull();
    // Giving the slot back mid-save is not a failure, so nothing is reported.
    expect(logged).not.toHaveBeenCalled();
  });

  it('starts no encode when the ownership went between the capture and the first step of the encode (PEMSG-7530)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await openTab();
    await settle();
    double.afterCapture = () => {
      double.afterCapture = null;
      ownership().release();
    };
    await startWork();
    await advance(1100);
    await settle();

    expect(double.encodes).toBe(0);
    expect(double.writes).toEqual([]);
    // Not a failure, and nothing is left in flight: the lock is the proof, and a tab that never regains it stays quiet.
    expect(logged).not.toHaveBeenCalled();
    await advance(30_000);
    expect(double.encodes).toBe(0);
  });

  it('rasterizes nothing when the ownership goes while the codec is being loaded, and reports no failure (PEMSG-7530)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await openTab();
    await settle();
    let finishCodec: () => void = () => undefined;
    double.encodeGate = new Promise<void>((resolve) => {
      finishCodec = resolve;
    });
    await startWork();
    await advance(1100);
    expect(double.encodes).toBe(1);

    ownership().release();
    await act(async () => {
      finishCodec();
    });
    await settle();

    expect(double.rasterized).toBe(0);
    expect(double.writes).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it('rasterizes nothing for a state that moved on while the codec was loading, and saves the state that is current (PEMSG-7530)', async () => {
    await openTab();
    await settle();
    let finishCodec: () => void = () => undefined;
    double.encodeGate = new Promise<void>((resolve) => {
      finishCodec = resolve;
    });
    await startWork(1);
    await advance(1100);
    expect(double.encodes).toBe(1);

    await startWork(2);
    await act(async () => {
      finishCodec();
    });
    await settle();
    await advance(1100);
    await settle();

    // The first encode stopped before it rasterized; the second is the state that is current, and it is what was written.
    expect(double.encodes).toBe(2);
    expect(double.rasterized).toBe(1);
    expect(double.writes).toEqual(['k:doc-1:2:0']);
  });

  it('starts no encode for a state that turned provisional after the capture, and encodes it once the navigation has ended (PEMSG-7530)', async () => {
    await openTab();
    await settle();
    double.afterCapture = () => {
      double.afterCapture = null;
      double.provisional = true;
    };
    await startWork();
    await advance(1100);
    await settle();
    expect(double.encodes).toBe(0);

    double.provisional = false;
    await advance(1100);
    await settle();
    expect(double.encodes).toBe(1);
    expect(double.writes).toEqual(['k:doc-1:1:0']);
  });

  it('rasterizes nothing for an encode whose grant a replay retired when the state has not moved on, and the new grant saves it once (PEMSG-7530)', async () => {
    const api = {} as Api;
    const Probe = () => {
      Object.assign(api, useAutoSave());
      return null;
    };
    let mode: 'visible' | 'hidden' = 'visible';
    const tree = () =>
      createElement(Activity, { mode, children: createElement(AutoSaveProvider, null, createElement(Probe)) });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(tree());
    });
    tabs.push({ api, view, tree });
    await settle();

    let finishCodec: () => void = () => undefined;
    double.encodeGate = new Promise<void>((resolve) => {
      finishCodec = resolve;
    });
    await startWork(1);
    await advance(1100);
    expect(double.encodes).toBe(1);

    mode = 'hidden';
    await act(async () => {
      view.rerender(tree());
    });
    mode = 'visible';
    await act(async () => {
      view.rerender(tree());
    });
    await settle();
    expect(double.claimed).toHaveLength(2);

    await act(async () => {
      finishCodec();
    });
    await settle();
    // Only the grant that was retired is isolated here: the state did not move.
    expect(double.rasterized).toBeLessThanOrEqual(1);
    await advance(5000);
    await settle();
    expect(double.writes).toEqual(['k:doc-1:1:0']);
    expect(double.rasterized).toBe(1);
  });

  it('rasterizes nothing for an encode begun under a grant that a replay retired, and carries out once the request made under the new grant (PEMSG-7530)', async () => {
    const api = {} as Api;
    const Probe = () => {
      Object.assign(api, useAutoSave());
      return null;
    };
    let mode: 'visible' | 'hidden' = 'visible';
    const tree = () =>
      createElement(Activity, { mode, children: createElement(AutoSaveProvider, null, createElement(Probe)) });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(tree());
    });
    tabs.push({ api, view, tree });
    await settle();

    let finishCodec: () => void = () => undefined;
    double.encodeGate = new Promise<void>((resolve) => {
      finishCodec = resolve;
    });
    await startWork(1);
    await advance(1100);
    expect(double.encodes).toBe(1);

    // The effects are replayed over the same refs: the old attempt's grant is retired and a new one is taken.
    mode = 'hidden';
    await act(async () => {
      view.rerender(tree());
    });
    mode = 'visible';
    await act(async () => {
      view.rerender(tree());
    });
    await settle();
    expect(double.claimed).toHaveLength(2);

    // New work under the new grant, asked for while the old encode still runs.
    await startWork(2);
    await advance(1100);
    await act(async () => {
      finishCodec();
    });
    await settle();
    await advance(1100);
    await settle();

    // The old attempt rasterized nothing and wrote nothing; the new grant's request was carried out once.
    expect(double.writes).toEqual(['k:doc-1:2:0']);
    expect(double.rasterized).toBe(1);
  });

  it('deletes nothing on a Save or a replacement once the ownership is gone', async () => {
    const tab = await openTab();
    await settle();
    await startWork();
    await advance(1100);
    expect(double.writes).toHaveLength(1);
    ownership().release();
    await settle();

    await saveAndReplace();
    await advance(5000);

    expect(double.clears).toEqual([]);
    expect(double.slot).not.toBeNull();
    expect(tab.api.autosaveMetadata).toBeNull();
  });

  it('deletes nothing on Dismiss once the ownership is gone, and keeps the offer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    double.slot = { metadata: copyMetadata('a.psd'), buffer: encode('copy-A') };
    const tab = await openTab();
    await settle();
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
    ownership().release();
    await settle();

    await act(async () => {
      await tab.api.dismissAutosave();
    });

    expect(double.clears).toEqual([]);
    expect(double.slot).not.toBeNull();
    expect(tab.api.autosaveMetadata?.fileName).toBe('a.psd');
  });
});
