/**
 * PEWORK-1504, PEWORK-1642: seeded sequences through the real File > Open, drop and discard-question routes, judged by
 * rules that hold whatever the order of the user's choices.
 *
 * The real FileProvider, StoreProvider, UnsavedChangesProvider, useApp, DesktopHeader and Main run. Only the decoder (a
 * promise the test settles), `createImageBitmap` (which a step may hold), the theme, the autosave status and the fit scale
 * are stood in. A step is one thing a user or a decoder does: drop a file, open the picker, choose a file in it, cancel
 * it, answer a discard question, edit the document, make a new document, overtake every import in flight (what a photo
 * switch, close or Add Photo does to the import counter), settle or fail a decode, hold or release the publication, let
 * a minute pass, dismiss the notice.
 *
 * The first command to take the custody wins. A command is judged on what can be seen: it is refused when a decode is
 * running, a publication is held, a native picker is up or a discard question is open, and then it must change nothing (no
 * request counted, no question, no chooser, no decode, no change to the document); on a free lane it must be admitted.
 *
 * Fails if: a decode starts while an earlier decode is unsettled or an earlier file is still being published; a file that
 * was refused is decoded or published, or a file is published after the document changed since it was chosen; a command is
 * refused on a free lane or changes something on a busy one; the document is replaced without a publication or a new
 * document, or a declined question changes it; a notice says a file that did open was not opened; a decoded raster that no
 * document holds is left open (or the live one is closed); a discard question or a decode is left pending once every step
 * has been undone; or the lane still refuses the next file after everything ended.
 *
 * OPEN_ROUTE_SWEEP_SEEDS (default 6) sets how many seeded sequences run in each mode (a clean document, and one with
 * unsaved work that is asked about), OPEN_ROUTE_SWEEP_SEED_BASE (default 1) the first seed and OPEN_ROUTE_SWEEP_LENGTH
 * (default 14) the steps in each. A failing sequence is shrunk and printed with its seed. More than about 200 seeds in
 * one run exhaust the worker's memory; run larger sweeps in chunks with different seed bases.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Main from '../../components/Main/Main.tsx';
import { resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { FileProvider } from '../useFile.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { PanelLayoutProvider } from '../PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../RightPanelVisibility.tsx';
import { documentImportRevision, overtakeDocumentImports, useApp } from '../../hooks/useApp.ts';
import { documentRequestCount } from '../../hooks/document-requests.ts';
import { useLayers } from '../useLayer.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { OPEN_STUCK_AFTER_MS } from '../open-decode-lane.ts';

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: () => undefined }) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  app: ReturnType<typeof useApp>;
  layers: ReturnType<typeof useLayers>;
};
const probe = {} as Probe;
function Probe() {
  const [store] = useStore();
  const app = useApp();
  const layers = useLayers();
  useLayoutEffect(() => {
    Object.assign(probe, { store, app, layers });
  });
  return null;
}

const tree = (
  <FileProvider>
    <StoreProvider>
      <SaveDialogLiveStoreBridge />
      <UnsavedChangesProvider>
        <CurrentToolProvider>
          <PanelLayoutProvider>
            <RightPanelVisibilityProvider>
              <Probe />
              <DesktopHeader />
              <Main />
            </RightPanelVisibilityProvider>
          </PanelLayoutProvider>
        </CurrentToolProvider>
      </UnsavedChangesProvider>
    </StoreProvider>
  </FileProvider>
);

type Step =
  | { t: 'drop' }
  | { t: 'openMenu' }
  | { t: 'choose' }
  | { t: 'cancelPicker' }
  | { t: 'confirm' }
  | { t: 'cancel' }
  | { t: 'edit' }
  | { t: 'newBlank' }
  | { t: 'overtake' }
  | { t: 'finish' }
  | { t: 'fail' }
  | { t: 'hold' }
  | { t: 'releaseHold' }
  | { t: 'time' }
  | { t: 'dismiss' };

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: Array<[Step['t'], number]> = [
  ['drop', 5],
  ['openMenu', 3],
  ['choose', 3],
  ['cancelPicker', 1],
  ['confirm', 3],
  ['cancel', 2],
  ['edit', 2],
  ['newBlank', 1],
  ['overtake', 1],
  ['finish', 5],
  ['fail', 1],
  ['hold', 2],
  ['releaseHold', 2],
  ['time', 1],
  ['dismiss', 1],
];
function generate(seed: number, length: number): Step[] {
  const random = mulberry32(seed * 104729 + 7);
  const total = KINDS.reduce((sum, [, weight]) => sum + weight, 0);
  return Array.from({ length }, () => {
    let roll = random() * total;
    for (const [kind, weight] of KINDS) {
      roll -= weight;
      if (roll < 0) return { t: kind } as Step;
    }
    return { t: 'finish' } as Step;
  });
}

interface Decode {
  name: string;
  settled: boolean;
  resolve: () => void;
  reject: () => void;
}
interface Bitmap {
  tag?: string;
  close: ReturnType<typeof vi.fn>;
}

class Violation extends Error {}

const file = (name: string) => new File(['x'], name, { type: 'image/png' });
const live = () => probe.store.getCurrentState();

const tally: Record<string, number> = {};
const count = (kind: string) => {
  tally[kind] = (tally[kind] ?? 0) + 1;
};

async function execute(steps: readonly Step[], dirty: boolean): Promise<{ failure: string | null; log: string[] }> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const log: string[] = [];
  const decodes: Decode[] = [];
  const bitmaps: Bitmap[] = [];
  const violations: string[] = [];
  let materialising = 0;
  let hold: { promise: Promise<void>; open: () => void } | null = null;
  let counter = 0;
  // The files whose command was admitted: only these may be decoded or published.
  const admitted = new Set<string>();
  // Bumped by everything that replaces or overtakes the document: a file chosen before that must never be published.
  let generation = 0;
  const chosenAt = new Map<string, number>();
  const published: string[] = [];
  let seenName = '';
  // A native picker is up for an admitted command: it holds the custody until a file is chosen or it is cancelled.
  let pickerWaiting = false;
  let seenClicks = 0;
  let pickerClickGeneration = 0;

  loadDocumentFile.mockReset().mockImplementation((chosen: File) => {
    if (!admitted.has(chosen.name)) violations.push(`${chosen.name} was decoded though its command was refused`);
    if (decodes.some((decode) => !decode.settled))
      violations.push(`a decode of ${chosen.name} started beside an unsettled one`);
    if (materialising > 0)
      violations.push(`a decode of ${chosen.name} started while an earlier file was being published`);
    const image = {
      tag: chosen.name,
      complete: true,
      width: 30,
      height: 20,
      naturalWidth: 30,
      naturalHeight: 20,
      removeAttribute: vi.fn(),
    };
    return new Promise((resolve, reject) => {
      decodes.push({
        name: chosen.name,
        settled: false,
        resolve: () => resolve({ fileName: chosen.name, image }),
        reject: () => reject(new Error('bad file')),
      });
    });
  });
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: { tag?: string; width?: number; height?: number }) => {
      if (source.tag) {
        materialising++;
        try {
          if (hold) await hold.promise;
        } finally {
          materialising--;
        }
      }
      const bitmap = { tag: source.tag, close: vi.fn(), width: source.width ?? 10, height: source.height ?? 10 };
      bitmaps.push(bitmap);
      return bitmap as unknown as ImageBitmap;
    })
  );
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const chooser = vi.spyOn(HTMLInputElement.prototype, 'click');

  const flush = async () => {
    for (let i = 0; i < 3; i++) await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  };
  const dialog = () => screen.queryByTestId('confirm-dialog');
  const pickerInput = () => screen.queryByTestId('file-open-input');
  /** What holds the custody, judged from what can be seen of it. */
  const busy = () =>
    decodes.some((decode) => !decode.settled) || materialising > 0 || pickerWaiting || dialog() !== null;
  const notice = () => screen.queryByTestId('file-open-notice')?.textContent ?? '';
  const watchPublication = () => {
    const name = live().fileName ?? '';
    if (name === seenName) return;
    seenName = name;
    if (!name.startsWith('f')) return;
    published.push(name);
    count('published');
    if (chosenAt.get(name) !== generation) {
      violations.push(`${name} was published after the document changed since it was chosen`);
    }
    generation++; // an import that applies overtakes every file chosen before it
    if (!admitted.has(name)) violations.push(`${name} was published though its command was refused`);
  };

  try {
    render(tree);
    await flush();
    act(() => {
      probe.app.setBlankImage(
        { color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true },
        dirty ? {} : { hasUnsavedChanges: false }
      );
    });
    await flush();
    seenName = live().fileName ?? '';

    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      log.push(`step ${index} ${step.t}`);
      const before = { id: live().documentId, history: live().history, fileName: live().fileName };
      const wasBusy = busy();
      const seen = {
        decodes: decodes.length,
        requests: documentRequestCount(),
        clicks: chooser.mock.calls.length,
        question: dialog() !== null,
      };
      switch (step.t) {
        case 'drop': {
          const name = `f${++counter}.png`;
          chosenAt.set(name, generation);
          if (!wasBusy) admitted.add(name);
          fireEvent.drop(screen.getByRole('main'), { dataTransfer: { types: ['Files'], files: [file(name)] } });
          break;
        }
        case 'openMenu':
          pickerClickGeneration = generation;
          fireEvent.click(screen.getByTestId('header-file-menu-button'));
          fireEvent.click(screen.getByTestId('header-file-open-button'));
          break;
        case 'choose': {
          const name = `f${++counter}.png`;
          chosenAt.set(name, pickerClickGeneration);
          // The picker belongs to an admitted command, so its file is admitted; an input that nobody is waiting on is ignored.
          if (pickerWaiting) admitted.add(name);
          pickerWaiting = false;
          const input = pickerInput();
          if (input) fireEvent.change(input, { target: { files: [file(name)] } });
          break;
        }
        case 'cancelPicker': {
          pickerWaiting = false;
          const input = pickerInput();
          if (input) fireEvent(input, new Event('cancel'));
          break;
        }
        case 'confirm':
        case 'cancel': {
          if (!dialog()) break;
          fireEvent.click(screen.getByTestId(`confirm-dialog-${step.t}-button`));
          break;
        }
        case 'edit':
          // A clean document stays clean: an edit would make the next choice ask first.
          if (dirty && live().hasImage) {
            act(() => {
              probe.layers.createBlankLayer(
                { color: '#00ff00', opacity: 1, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false },
                false
              );
            });
          }
          break;
        case 'overtake':
          act(() => overtakeDocumentImports());
          generation++;
          break;
        case 'newBlank': {
          // A New made while a file decodes is refused by the Store (PEWORK-1749) and overtakes nothing: only an admitted one does.
          const revision = documentImportRevision();
          act(() => {
            probe.app.setBlankImage(
              { color: '#0000ff', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true },
              dirty ? {} : { hasUnsavedChanges: false }
            );
          });
          if (documentImportRevision() !== revision) generation++;
          break;
        }
        case 'finish': {
          const decode = decodes.find((candidate) => !candidate.settled);
          if (!decode) break;
          decode.settled = true;
          decode.resolve();
          break;
        }
        case 'fail': {
          const decode = decodes.find((candidate) => !candidate.settled);
          if (!decode) break;
          decode.settled = true;
          decode.reject();
          break;
        }
        case 'hold': {
          if (hold) break;
          let open!: () => void;
          const promise = new Promise<void>((resolve) => {
            open = resolve;
          });
          hold = { promise, open };
          break;
        }
        case 'releaseHold':
          hold?.open();
          hold = null;
          break;
        case 'time':
          await act(async () => void (await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS)));
          break;
        case 'dismiss': {
          const button = screen.queryByRole('button', { name: 'Dismiss message' });
          if (button) fireEvent.click(button);
          break;
        }
      }
      await flush();
      if (chooser.mock.calls.length > seenClicks) {
        seenClicks = chooser.mock.calls.length;
        pickerWaiting = true;
      }
      if (step.t === 'drop' || step.t === 'openMenu') {
        const requests = documentRequestCount() - seen.requests;
        if (wasBusy) {
          count('refused');
          const changed =
            decodes.length !== seen.decodes ||
            requests !== 0 ||
            chooser.mock.calls.length !== seen.clicks ||
            (dialog() !== null) !== seen.question ||
            live().documentId !== before.id ||
            live().history !== before.history;
          if (changed) violations.push(`a ${step.t} refused for a busy lane changed something`);
        } else {
          count('admitted');
          if (requests !== 1) violations.push(`a ${step.t} on a free lane was refused`);
        }
      }
      watchPublication();
      const after = live();
      if (after.documentId !== before.id && step.t !== 'newBlank' && after.fileName === before.fileName) {
        violations.push('the document was replaced without a publication or a new document');
      }
      if (step.t === 'cancel' && (after.documentId !== before.id || after.history !== before.history)) {
        violations.push('a declined question changed the document');
      }
      if (dialog()) count('question');
      if (notice().includes('still being opened')) count('busyNotice');
      if (notice().includes('still opening')) count('stuck');
      if (notice().includes('was not opened')) count('named');
      if (violations.length > 0) throw new Violation(`step ${index} ${step.t}: ${violations[0]}`);
    }

    // Undo every step: nothing held, nothing asked, every decode settled, the clock past the bound.
    log.push('drain');
    for (let round = 0; round < 30; round++) {
      hold?.open();
      hold = null;
      if (dialog()) fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
      const decode = decodes.find((candidate) => !candidate.settled);
      if (decode) {
        decode.settled = true;
        decode.resolve();
      }
      const input = pickerInput();
      if (input) fireEvent(input, new Event('cancel'));
      pickerWaiting = false;
      await flush();
      watchPublication();
    }
    if (violations.length > 0) throw new Violation(`drain: ${violations[0]}`);
    if (dialog()) throw new Violation('a discard question is still open after every step was undone');
    if (decodes.some((decode) => !decode.settled)) throw new Violation('a decode never settled');
    if (materialising !== 0) throw new Violation('a publication is still waiting after every step was undone');

    // A notice never says a file that did open was not opened.
    for (const name of published) {
      if (notice().includes(`"${name}" was not opened`))
        throw new Violation(`the notice says ${name} was not opened, but it was`);
    }

    // Every decoded raster is either the live document's or closed exactly once.
    const keptBitmaps = new Set<unknown>(Object.values(live().layers).map((layer) => layer.bitmap));
    for (const bitmap of bitmaps.filter((candidate) => candidate.tag)) {
      const kept = keptBitmaps.has(bitmap);
      const closed = bitmap.close.mock.calls.length;
      if (kept && closed !== 0) throw new Violation(`the live raster of ${bitmap.tag} was closed`);
      if (!kept && closed !== 1)
        throw new Violation(`the raster of ${bitmap.tag} was closed ${closed} times and no document holds it`);
    }

    // The lane is idle: the next file decodes at once (after its discard question, if the document has unsaved work).
    const before = decodes.length;
    const last = `f${++counter}.png`;
    fireEvent.drop(screen.getByRole('main'), { dataTransfer: { types: ['Files'], files: [file(last)] } });
    await flush();
    if (dialog()) {
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
      await flush();
    }
    if (decodes.length !== before + 1)
      throw new Violation('the lane still refuses the next file after every step ended');
    return { failure: null, log };
  } catch (error) {
    if (error instanceof Violation) return { failure: error.message, log };
    throw error;
  } finally {
    consoleError.mockRestore();
    chooser.mockRestore();
    cleanup();
    // Each sequence is its own page: the decode its last check left running is not the next sequence's custody (PEMSG-7517).
    resetOpenPhysicalScopeForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

async function shrink(steps: readonly Step[], reproduces: (candidate: readonly Step[]) => Promise<boolean>) {
  let current = [...steps];
  let changed = true;
  while (changed) {
    changed = false;
    for (let index = current.length - 1; index >= 0; index--) {
      const candidate = [...current.slice(0, index), ...current.slice(index + 1)];
      if (await reproduces(candidate)) {
        current = candidate;
        changed = true;
      }
    }
  }
  return current;
}

const SEEDS = Number(process.env.OPEN_ROUTE_SWEEP_SEEDS ?? 6);
const BASE = Number(process.env.OPEN_ROUTE_SWEEP_SEED_BASE ?? 1);
const LENGTH = Number(process.env.OPEN_ROUTE_SWEEP_LENGTH ?? 14);

describe('File > Open and drop through the real providers, whatever the order of choices', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['a clean document', false],
    ['a document with unsaved work', true],
  ])(
    `keeps its rules on ${SEEDS} seeded sequences over %s`,
    async (_, dirty) => {
      const failures: string[] = [];
      for (let seed = BASE; seed < BASE + SEEDS; seed++) {
        const steps = generate(seed, LENGTH);
        const result = await execute(steps, dirty);
        if (result.failure === null) continue;
        const small = await shrink(steps, async (candidate) => (await execute(candidate, dirty)).failure !== null);
        const final = await execute(small, dirty);
        failures.push(`seed ${seed}: ${final.failure}\n  ${final.log.join('\n  ')}`);
        if (failures.length >= 3) break;
      }
      if (process.env.OPEN_ROUTE_SWEEP_STATS) process.stdout.write(`${JSON.stringify(tally)}\n`);
      expect(failures).toEqual([]);
      // The sequences really exercise the lane: commands are admitted, refused while it is busy, and files are published.
      if (SEEDS >= 6) {
        for (const kind of ['admitted', 'refused', 'published']) expect(tally[kind] ?? 0, kind).toBeGreaterThan(0);
      }
    },
    900_000
  );
});
