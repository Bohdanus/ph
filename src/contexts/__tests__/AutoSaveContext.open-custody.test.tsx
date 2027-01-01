import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { foregroundAdmits } from '../foreground-authority.ts';
import { createOpenDecodeLane, markRefusedBeforePublication } from '../open-decode-lane.ts';
import { createOpenPhysicalScope, type OpenPhysicalScope } from '../open-physical-scope.ts';
import { clearAutosaveIfCurrent, loadAutosave } from '../autosave-storage.ts';
import type { ImageUploadResponse } from '../useFile.tsx';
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
  writes: [] as string[],
  clears: [] as string[],
  documents: 0,
  writeGate: null as null | Promise<void>,
  encodeGate: null as null | Promise<void>,
  compareGate: null as null | Promise<void>,
  approvalGate: null as null | Promise<void>,
  decline: false,
  questionFails: false,
  decodedLayers: {} as Record<string, unknown>,
  importReturns: true,
  importThrows: null as unknown,
  markThrown: false,
  publishThenRefuse: false,
  renewGate: null as null | Promise<void>,
  importGate: null as null | Promise<void>,
  holdReads: false,
  importRevision: 0,
  heldReads: [] as Array<(record: { metadata: Record<string, unknown>; buffer: ArrayBuffer } | null) => void>,
  renewAsks: 0,
  renewed: null as null | boolean,
  /** What the import saw when it asked whether the consent is still current at the commit point. */
  currentSeen: null as null | boolean,
  /** Held decode of the recovered PSD, and what the caller's own authority said when the import began and when it ended. */
  decodeGate: null as null | Promise<void>,
  liveAtStart: null as null | boolean,
  liveAtEnd: null as null | boolean,
  /** Whether the Store's foreground gate admits a write made inside the delegation the import was given, and outside it. */
  ownerAdmits: null as null | boolean,
  plainAdmits: null as null | boolean,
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

// The real Open lane stands in for the FileProvider's: Recover reserves and begins its custody exactly as File > Open does.
const lane = vi.hoisted(() => ({
  current: null as null | import('../open-decode-lane.ts').OpenDecodeLane,
  busy: [] as Array<[string | null, boolean]>,
  absent: false,
  /** What the lane's custodies are physically doing: the scope the Store's foreground gate reads. */
  scope: null as null | import('../open-physical-scope.ts').OpenPhysicalScope,
}));
vi.mock('../useFile.tsx', () => ({
  useOptionalFile: () =>
    lane.absent
      ? undefined
      : {
          reserveOpen: () => lane.current!.reserve(),
          beginOpen: (hold: unknown, name: string) => lane.current!.begin(hold as never, name),
        },
}));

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
  useStore: () => [{ ...double.store, getCurrentState: () => double.store, isWorkspaceShell: () => false }, vi.fn()],
}));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: () => ({}),
    getLayersForAutosave: () => ({
      [`k:${double.store.documentId}:${double.store.historyIndex}:${double.store.branchRevision}`]: {},
    }),
  }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({
    confirmDiscard: async () => true,
    isDocumentDirty: () => false,
    requestReplacement: async () => {
      double.questions += 1;
      if (double.approvalGate) await double.approvalGate;
      if (double.questionFails) throw new Error('question failed');
      if (double.decline) return null;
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
      data: unknown,
      options?: {
        approval?: { isCurrent: () => boolean; renew: () => Promise<boolean> };
        callerIsLive?: () => boolean;
        onPublished?: (published: { documentId: string }) => void;
        runAsOwner?: <T>(fn: () => T) => T;
      }
    ) => {
      double.imports += 1;
      double.plainAdmits = foregroundAdmits(lane.scope as OpenPhysicalScope);
      double.ownerAdmits = options?.runAsOwner
        ? options.runAsOwner(() => foregroundAdmits(lane.scope as OpenPhysicalScope))
        : null;
      double.liveAtStart = options?.callerIsLive?.() ?? null;
      if (double.importGate) await double.importGate;
      double.liveAtEnd = options?.callerIsLive?.() ?? null;
      if (options?.approval?.isCurrent) double.currentSeen = options.approval.isCurrent();
      // The import asks for its consent again where the document is replaced.
      if (double.renewGate || double.importGate) double.renewed = (await options?.approval?.renew()) ?? null;
      if (double.publishThenRefuse) options?.onPublished?.({ documentId: 'published-by-double' });
      if (double.importThrows !== null) {
        if (double.markThrown) markRefusedBeforePublication(double.importThrows, data as ImageUploadResponse);
        throw double.importThrows;
      }
      return double.importReturns;
    },
  }),
  documentImportRevision: () => double.importRevision,
}));
vi.mock('../psd-utils.ts', () => ({
  savePsd: async (layers: LayersRecord) => {
    double.encodes += 1;
    if (double.encodeGate) await double.encodeGate;
    return encode(Object.keys(layers)[0] ?? 'none');
  },
  loadPsd: async () => {
    double.decodes += 1;
    if (double.decodeGate) await double.decodeGate;
    return { size: { width: 800, height: 600 }, layers: double.decodedLayers, warnings: [] };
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

async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  });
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
  double.writes.length = 0;
  double.clears.length = 0;
  double.claimed.length = 0;
  double.writeGate = null;
  double.encodeGate = null;
  double.compareGate = null;
  double.approvalGate = null;
  double.decline = false;
  double.questionFails = false;
  double.decodedLayers = {};
  double.importReturns = true;
  double.importThrows = null;
  double.markThrown = false;
  double.publishThenRefuse = false;
  double.renewGate = null;
  double.importGate = null;
  double.holdReads = false;
  double.importRevision = 0;
  double.heldReads.length = 0;
  double.renewAsks = 0;
  double.renewed = null;
  double.currentSeen = null;
  double.decodeGate = null;
  double.liveAtStart = null;
  double.liveAtEnd = null;
  double.ownerAdmits = null;
  double.plainAdmits = null;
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

function freshLane() {
  lane.busy.length = 0;
  lane.absent = false;
  lane.scope = createOpenPhysicalScope();
  lane.current = createOpenDecodeLane(
    async () => ({ fileName: 'x', image: {} as never }),
    {
      dropped: vi.fn(),
      busy: (holder, stuck) => lane.busy.push([holder, stuck]),
      started: vi.fn(),
      idle: vi.fn(),
    },
    lane.scope
  );
  return lane.current;
}

/** The lane has the custody exactly when a new command is refused. */
const laneIsFree = () => {
  const hold = lane.current!.reserve();
  hold?.release();
  return hold !== null;
};

describe('Recover takes the one open custody before its first question (PEWORK-1672)', () => {
  beforeEach(() => {
    freshLane();
    double.slot = { metadata: copyMetadata('crashed.psd'), buffer: encode('copy-A') };
  });

  it('is refused with nothing asked, read, decoded or imported while an Open holds the custody, and works once it is released', async () => {
    const tab = await openTab();
    await settle();
    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    const loadsBefore = double.loads;
    const open = lane.current!.reserve()!;

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(lane.busy).toEqual([[null, false]]);
    expect(double.questions).toBe(0);
    expect(double.loads).toBe(loadsBefore);
    expect(double.decodes).toBe(0);
    expect(double.imports).toBe(0);
    // The offer and its copy are as they were, and the Open still holds the custody it took.
    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    expect(double.slot).not.toBeNull();
    expect(lane.current!.holds(open)).toBe(true);

    open.release();
    await act(async () => {
      await tab.api.recoverFromAutosave();
    });
    expect(double.questions).toBe(1);
    expect(double.decodes).toBe(1);
    expect(double.imports).toBe(1);
    expect(laneIsFree()).toBe(true);
  });

  it('holds the custody through the question, the read, the decode and the import, so an Open meanwhile is refused', async () => {
    const tab = await openTab();
    await settle();
    let answer!: () => void;
    double.approvalGate = new Promise<void>((resolve) => {
      answer = resolve;
    });

    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    // While the question is open the hold is Recover's.
    expect(lane.current!.reserve()).toBeNull();
    expect(double.questions).toBe(1);

    let finishDecode!: () => void;
    double.decodeGate = new Promise<void>((resolve) => {
      finishDecode = resolve;
    });
    await act(async () => answer());
    await settle();
    // Decoding: the custody is the decode's, and the refused command is told which file is opening.
    expect(double.decodes).toBe(1);
    expect(lane.current!.reserve()).toBeNull();
    expect(lane.busy.at(-1)).toEqual(['crashed.psd', false]);

    let finishImport!: () => void;
    double.importGate = new Promise<void>((resolve) => {
      finishImport = resolve;
    });
    await act(async () => finishDecode());
    await settle();
    expect(double.imports).toBe(1);
    expect(lane.current!.reserve()).toBeNull();
    // PEWORK-1749: the custody decodes, so the Store refuses any write but the import's own, which the recovery delegates to it.
    expect(double.plainAdmits).toBe(false);
    expect(double.ownerAdmits).toBe(true);

    await act(async () => {
      finishImport();
      await recovering;
    });
    expect(laneIsFree()).toBe(true);
  });

  it('gives the custody back when the question is declined, and nothing was read or decoded', async () => {
    const tab = await openTab();
    await settle();
    double.decline = true;
    const loadsBefore = double.loads;

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(double.questions).toBe(1);
    expect(double.loads).toBe(loadsBefore);
    expect(double.decodes).toBe(0);
    expect(laneIsFree()).toBe(true);
  });

  it('gives the custody back when the question itself fails, and the failure reaches the caller', async () => {
    const tab = await openTab();
    await settle();
    double.questionFails = true;

    await act(async () => {
      await expect(tab.api.recoverFromAutosave()).rejects.toThrow('question failed');
    });

    expect(double.decodes).toBe(0);
    expect(laneIsFree()).toBe(true);
  });

  it('gives the custody back when the slot holds nothing any more', async () => {
    const tab = await openTab();
    await settle();
    double.slot = null;

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(double.decodes).toBe(0);
    expect(laneIsFree()).toBe(true);
  });

  it('gives the custody back when the import throws', async () => {
    const tab = await openTab();
    await settle();
    double.importGate = Promise.reject(new Error('import failed'));
    double.importGate.catch(() => undefined);

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(laneIsFree()).toBe(true);
  });

  it('starts nothing when the lane went away while the question was open, and leaves the offer', async () => {
    const tab = await openTab();
    await settle();
    let answer!: () => void;
    double.approvalGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    expect(double.questions).toBe(1);

    // The provider's lane is torn down while the question is open: a hold with no decode ends with it.
    lane.current!.unmount();
    await act(async () => {
      answer();
      await recovering;
    });

    expect(double.loads).toBe(1);
    expect(double.decodes).toBe(0);
    expect(double.imports).toBe(0);
    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
  });

  it('stops at the next check when only the lane is torn down while the copy decodes, keeps the custody until the recovery ends, and is free after', async () => {
    const tab = await openTab();
    await settle();
    let finishDecode!: () => void;
    double.decodeGate = new Promise<void>((resolve) => {
      finishDecode = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.decodes).toBe(1);

    // The file provider's effects replay: the lane goes away while the store, the slot grant and the document are untouched.
    lane.current!.unmount();
    await act(async () => {
      finishDecode();
      await recovering;
    });

    // The decode ran to its end and stopped at the next guard: nothing was imported, and the offer and copy stay.
    expect(double.imports).toBe(0);
    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    expect(double.slot).not.toBeNull();
    // The custody ended with the recovery, not before: a remounted lane is free.
    lane.current!.mount();
    expect(laneIsFree()).toBe(true);
  });

  it('tells the import its caller and its approval are gone when only the lane is torn down while the import is held', async () => {
    const tab = await openTab();
    await settle();
    let finishImport!: () => void;
    double.importGate = new Promise<void>((resolve) => {
      finishImport = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    expect(double.imports).toBe(1);
    expect(double.liveAtStart).toBe(true);

    lane.current!.unmount();
    await act(async () => {
      finishImport();
      await recovering;
    });

    expect(double.liveAtEnd).toBe(false);
    expect(double.currentSeen).toBe(false);
    // Asked to renew, the approval refuses without asking again.
    expect(double.renewed).toBe(false);
    expect(double.renewAsks).toBe(0);
    lane.current!.mount();
    expect(laneIsFree()).toBe(true);
  });

  it('refuses the renewal when only the lane is torn down while the renewal question is open', async () => {
    const tab = await openTab();
    await settle();
    let answer!: () => void;
    double.renewGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let recovering!: Promise<void>;
    await act(async () => {
      recovering = tab.api.recoverFromAutosave();
    });
    await settle();
    // The import asked to renew while the custody was whole, and the question is open.
    expect(double.renewAsks).toBe(1);

    lane.current!.unmount();
    await act(async () => {
      answer();
      await recovering;
    });

    expect(double.renewed).toBe(false);
    lane.current!.mount();
    expect(laneIsFree()).toBe(true);
  });

  describe('the pixels Recover decoded are given back when its import opened nothing from them (PEWORK-1672)', () => {
    /** A decoded private canvas: its backing store counts the times it was given back. */
    function privateCanvas() {
      const state = { width: 800, height: 600, released: 0 };
      return Object.assign(
        {
          getContext: () => null,
          get width() {
            return state.width;
          },
          set width(value: number) {
            if (value === 0) state.released += 1;
            state.width = value;
          },
          get height() {
            return state.height;
          },
          set height(value: number) {
            state.height = value;
          },
        },
        { released: () => state.released }
      );
    }

    function decoded() {
      const canvases = [privateCanvas(), privateCanvas()];
      double.decodedLayers = Object.fromEntries(canvases.map((canvas, index) => [`l${index}`, { bitmap: canvas }]));
      return canvases.map((canvas) => () => canvas.released());
    }

    it('frees each canvas once when the import answers that it opened nothing, and keeps the offer', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      double.importReturns = false;

      await act(async () => {
        await tab.api.recoverFromAutosave();
      });

      expect(double.imports).toBe(1);
      expect(released.map((count) => count())).toEqual([1, 1]);
      expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
      expect(laneIsFree()).toBe(true);
    });

    it('frees each canvas once when only the lane is torn down while the copy decodes: no import, the offer and copy stay, a fresh recovery works', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      let finishDecode!: () => void;
      double.decodeGate = new Promise<void>((resolve) => {
        finishDecode = resolve;
      });
      let recovering!: Promise<void>;
      await act(async () => {
        recovering = tab.api.recoverFromAutosave();
      });
      await settle();
      expect(double.decodes).toBe(1);

      lane.current!.unmount();
      await act(async () => {
        finishDecode();
        await recovering;
      });

      expect(double.imports).toBe(0);
      expect(released.map((count) => count())).toEqual([1, 1]);
      expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
      expect(double.slot).not.toBeNull();
      lane.current!.mount();
      expect(laneIsFree()).toBe(true);

      // A fresh attempt is served on the same copy once the old one has settled.
      double.decodeGate = null;
      const next = decoded();
      await act(async () => {
        await tab.api.recoverFromAutosave();
      });
      expect(double.imports).toBe(1);
      expect(next.map((count) => count())).toEqual([0, 0]);
    });

    it('frees each canvas once when the provider is unmounted while the copy decodes (the lane stays mounted), and imports nothing', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      let finishDecode!: () => void;
      double.decodeGate = new Promise<void>((resolve) => {
        finishDecode = resolve;
      });
      let recovering!: Promise<void>;
      await act(async () => {
        recovering = tab.api.recoverFromAutosave();
      });
      await settle();
      expect(double.decodes).toBe(1);

      tab.view.unmount();
      await act(async () => {
        finishDecode();
        await recovering;
      });

      expect(double.imports).toBe(0);
      expect(released.map((count) => count())).toEqual([1, 1]);
      expect(double.slot).not.toBeNull();
      expect(laneIsFree()).toBe(true);
    });

    it('gives the custody back, and serves a fresh recovery, even when a layer cannot be read and the console itself throws', async () => {
      const tab = await openTab();
      await settle();
      const fine = privateCanvas();
      // Freeing is per layer: one that cannot be read is reported and does not stop the others (releasing a canvas never throws).
      double.decodedLayers = {
        l0: {
          get bitmap(): never {
            throw new Error('this layer will not give up its canvas');
          },
        },
        l1: { bitmap: fine },
      };
      double.importReturns = false;
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('the console is gone');
      });

      try {
        await act(async () => {
          await tab.api.recoverFromAutosave();
        });
      } finally {
        logged.mockRestore();
      }

      // The other canvas was still given back, and the custody and the recovery are free again.
      expect(fine.released()).toBe(1);
      expect(laneIsFree()).toBe(true);
      expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
      // The recovery itself was given back too: the same copy can be recovered again.
      double.decodedLayers = {};
      double.importReturns = true;
      await act(async () => {
        await tab.api.recoverFromAutosave();
      });
      expect(double.imports).toBe(2);
    });

    it('frees them when the import fails with an error it marked as before publication, and reports that error', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      const failure = new Error('second layer refused');
      double.importThrows = failure;
      double.markThrown = true;
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        await act(async () => {
          await tab.api.recoverFromAutosave();
        });
        expect(logged).toHaveBeenCalledWith('AutoSave: Failed to recover document', failure);
      } finally {
        logged.mockRestore();
      }

      expect(released.map((count) => count())).toEqual([1, 1]);
      expect(laneIsFree()).toBe(true);
    });

    it('leaves them alone when something was published from them, whatever the import then answers', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      double.importReturns = false;
      double.publishThenRefuse = true;

      await act(async () => {
        await tab.api.recoverFromAutosave();
      });

      expect(double.imports).toBe(1);
      expect(released.map((count) => count())).toEqual([0, 0]);
    });

    it('leaves them alone when the import fails with an error nobody marked, or opened the document', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      double.importThrows = new Error('failed somewhere');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await act(async () => {
          await tab.api.recoverFromAutosave();
        });
      } finally {
        logged.mockRestore();
      }
      expect(released.map((count) => count())).toEqual([0, 0]);

      double.importThrows = null;
      double.importReturns = true;
      await act(async () => {
        await tab.api.recoverFromAutosave();
      });
      expect(released.map((count) => count())).toEqual([0, 0]);
    });

    it('does not let an error marked for another import free these pixels', async () => {
      const tab = await openTab();
      await settle();
      const released = decoded();
      const elsewhere: ImageUploadResponse = { fileName: 'elsewhere.psd', image: {} as HTMLImageElement };
      const shared = new Error('a shared error object');
      markRefusedBeforePublication(shared, elsewhere);
      double.importThrows = shared;
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await act(async () => {
          await tab.api.recoverFromAutosave();
        });
      } finally {
        logged.mockRestore();
      }

      expect(released.map((count) => count())).toEqual([0, 0]);
    });
  });

  it('is unchanged with no FileProvider above: nothing is held and the recovery runs', async () => {
    lane.absent = true;
    const tab = await openTab();
    await settle();

    await act(async () => {
      await tab.api.recoverFromAutosave();
    });

    expect(double.questions).toBe(1);
    expect(double.imports).toBe(1);
  });
});

// PEWORK-95 follow-up (found reviewing the PEWORK-1955 reconnect): the copy on offer can be gone by the time Recover
// reads the slot, because site data was cleared or the browser evicted it.
describe('Recover when the offered copy is no longer stored', () => {
  beforeEach(() => {
    freshLane();
    double.slot = { metadata: copyMetadata('crashed.psd'), buffer: encode('copy-A') };
  });

  async function recoverAfterItVanished() {
    const tab = await openTab();
    await settle();
    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    double.slot = null;
    await act(async () => {
      await tab.api.recoverFromAutosave();
    });
    await settle();
    return tab;
  }

  /** Work the user does after that click, with every autosave timer given time to run. */
  async function workOn(tab: Tab) {
    Object.assign(double.store, { hasImage: true, hasUnsavedChanges: true, fileName: 'mine.psd', historyIndex: 1 });
    await act(async () => tab.view.rerender(tab.tree()));
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    await settle();
  }

  it('decodes and imports nothing, and gives the custody back', async () => {
    await recoverAfterItVanished();

    expect({ decodes: double.decodes, imports: double.imports, clears: double.clears }).toEqual({
      decodes: 0,
      imports: 0,
      clears: [],
    });
    expect(laneIsFree()).toBe(true);
  });

  it('takes the offer down at the click and says why, and later work is autosaved', async () => {
    const tab = await recoverAfterItVanished();
    expect(tab.api.autosaveMetadata).toBeNull();
    expect(goneNotice()).toBe('The recovery copy is no longer stored, so nothing was recovered.');

    await workOn(tab);

    expect(double.writes).not.toEqual([]);
  });

  // The offer a failed cleanup leaves has no hold under it, so nothing else would ask for the save again.
  it('saves work done while the read that found nothing was still out, over an offer with no hold', async () => {
    double.slot = null;
    const tab = await openTab();
    await settle();
    const work = async (changes: Record<string, unknown>) => {
      Object.assign(double.store, { hasImage: true, ...changes });
      await act(async () => tab.view.rerender(tab.tree()));
      await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
      await settle();
    };
    await work({ hasUnsavedChanges: true, fileName: 'old.psd', documentId: 'doc-A', historyIndex: 1 });
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(clearAutosaveIfCurrent).mockResolvedValueOnce({ status: 'error', cause: new Error('blocked') });
    await work({ hasUnsavedChanges: false, fileName: 'next.psd', documentId: 'doc-B', historyIndex: 0 });
    expect(tab.api.autosaveMetadata, 'the copy that could not be cleared is offered').not.toBeNull();
    reported.mockRestore();
    const before = double.writes.length;

    double.slot = null;
    double.holdReads = true;
    let recovered: Promise<void> | undefined;
    await act(async () => void (recovered = tab.api.recoverFromAutosave()));
    await settle();
    await work({ hasUnsavedChanges: true, historyIndex: 1 });
    expect(double.writes.length, 'nothing is written while the read is out').toBe(before);
    await act(async () => {
      double.heldReads.shift()!(null);
      await recovered;
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    await settle();

    expect(double.writes.slice(before), 'the later work, once').toEqual(['k:doc-B:1:0']);
    expect(double.slot!.metadata).toMatchObject({ documentId: 'doc-B', historyIndex: 1 });
  });

  it('puts the notice away when asked', async () => {
    await recoverAfterItVanished();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss recovery notice' }));

    expect(goneNotice()).toBeNull();
  });
});

const goneNotice = () => screen.queryByTestId('autosave-copy-gone-notice')?.textContent ?? null;

// PEWORK-2050: here the user's own work began while the start-up read was still out, so the copy is offered under the
// recovery hold. That hold is what turns a copy which has since vanished into unprotected work.
describe('Recover finds the offered copy gone while newer work is held back (PEWORK-2050)', () => {
  beforeEach(freshLane);

  const tick = async () => {
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    await settle();
  };

  async function offeredOverDirtyWork() {
    double.holdReads = true;
    const tab = await openTab();
    await settle();
    Object.assign(double.store, {
      hasImage: true,
      hasUnsavedChanges: true,
      fileName: 'mine.psd',
      documentId: 'doc-B',
      historyIndex: 1,
    });
    await act(async () => tab.view.rerender(tab.tree()));
    double.holdReads = false;
    double.slot = { metadata: copyMetadata('crashed.psd'), buffer: encode('copy-A') };
    const copy = double.slot;
    await act(async () => double.heldReads.shift()!({ metadata: copy.metadata, buffer: copy.buffer.slice(0) }));
    await tick();
    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    expect(double.writes, 'the offered copy is not overwritten').toEqual([]);
    return tab;
  }

  async function recover(tab: Tab) {
    await act(async () => {
      await tab.api.recoverFromAutosave();
    });
    await tick();
  }

  it('recovers nothing and deletes nothing, takes the gone offer down and autosaves the held work, with no further edit', async () => {
    const tab = await offeredOverDirtyWork();
    double.slot = null;

    await recover(tab);

    expect({ decodes: double.decodes, imports: double.imports, clears: double.clears }).toEqual({
      decodes: 0,
      imports: 0,
      clears: [],
    });
    expect(tab.api.autosaveMetadata).toBeNull();
    expect(goneNotice()).not.toBeNull();
    expect(double.writes, 'the held work itself, once').toEqual(['k:doc-B:1:0']);
    expect(double.slot!.metadata).toMatchObject({ fileName: 'mine.psd', documentId: 'doc-B', historyIndex: 1 });
    expect(laneIsFree()).toBe(true);
  });

  it('keeps the offer and its hold when a newer document request overtook the read that found nothing', async () => {
    const tab = await offeredOverDirtyWork();
    double.slot = null;
    double.holdReads = true;
    let recovered: Promise<void> | undefined;
    await act(async () => void (recovered = tab.api.recoverFromAutosave()));
    await settle();
    double.importRevision += 1;
    await act(async () => {
      double.heldReads.shift()!(null);
      await recovered;
    });
    await tick();

    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    expect(goneNotice()).toBeNull();
    expect(double.writes).toEqual([]);
  });

  it('keeps the offer and its hold when the read fails: a failure does not say the copy is gone', async () => {
    const tab = await offeredOverDirtyWork();
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(loadAutosave).mockRejectedValueOnce(new Error('transaction aborted'));

    await recover(tab);

    expect(tab.api.autosaveMetadata?.fileName).toBe('crashed.psd');
    expect(goneNotice()).toBeNull();
    expect(double.writes).toEqual([]);
    expect(reported).toHaveBeenCalledOnce();
    reported.mockRestore();
  });

  it('control: Dismiss lifts the hold and the held work is autosaved', async () => {
    const tab = await offeredOverDirtyWork();
    double.slot = null;

    await act(async () => {
      await tab.api.dismissAutosave();
    });
    await tick();

    expect(tab.api.autosaveMetadata).toBeNull();
    expect(double.writes).not.toEqual([]);
  });
});
