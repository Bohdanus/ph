/**
 * PEWORK-1672 (PEMSG-7517): two real providers, one after the other, on one page.
 *
 * The first provider's decode of a file is held by hand (the one thing a test can do to a native decode), the provider is
 * replaced by a new one, and the new provider's commands are refused with the notice that names the file until the old decode
 * has ended, whichever way it ends. The old provider's late result is never published, and nothing the old provider holds can end
 * the new one's custody. This is the mounted FileProvider and its lane; the native decode and a browser's remount stay with the
 * qualification.
 *
 * Fails if: a replaced provider's running decode lets the new provider start another beside it; the new provider stays refused
 * after the old decode ended; its late result reaches a document; or a stale release of the old provider ends the new custody.
 */
import { act, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadDocumentFile } from '../image-load-save-utils.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

type Imported = Awaited<ReturnType<typeof loadDocumentFile>>;
const handle = { current: null as FileContextType | null };
function Probe() {
  const files = useFile();
  useLayoutEffect(() => {
    handle.current = files;
  });
  return null;
}
const provider = (key: string) => (
  <FileProvider key={key}>
    <Probe />
  </FileProvider>
);

const decodes = new Map<File, { resolve: (value: Imported) => void; reject: (error: unknown) => void }>();
const image = () => {
  const removeAttribute = vi.fn();
  return { value: { fileName: 'a.png', image: { removeAttribute } } as unknown as Imported, removeAttribute };
};

/** Takes the custody the way a command does and gives it straight back: `true` when it was free. */
function isFree() {
  let taken: ReturnType<FileContextType['reserveOpen']> = null;
  act(() => {
    taken = handle.current!.reserveOpen();
  });
  (taken as ReturnType<FileContextType['reserveOpen']>)?.release();
  return taken !== null;
}

beforeEach(() => {
  vi.mocked(loadDocumentFile).mockImplementation(
    (file: File) =>
      new Promise<Imported>((resolve, reject) => {
        decodes.set(file, { resolve, reject });
      })
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  decodes.clear();
  vi.restoreAllMocks();
});

/** Starts the first provider's decode and returns what the test needs to end it. */
function startDecodeInFirstProvider() {
  const view = render(provider('first'));
  const first = handle.current!;
  const a = new File(['a'], 'a.png');
  let decoding!: Promise<unknown>;
  act(() => {
    decoding = first.decodeForOpen(a, () => true);
  });
  return { view, first, a, decoding };
}

describe('a replaced provider whose decode is still running', () => {
  it("refuses the new provider's commands with the file named, and serves them once a late success has been discarded", async () => {
    const { view, a, decoding } = startDecodeInFirstProvider();
    expect(decodes.has(a)).toBe(true);

    // The provider is replaced by a new identity, not an effect replay.
    view.unmount();
    render(provider('second'));
    expect(isFree()).toBe(false);
    expect(await screen.findByText(/a\.png/)).toBeInTheDocument();

    const late = image();
    await act(async () => {
      decodes.get(a)!.resolve(late.value);
      await decoding;
    });

    // The old provider published nothing: its result was freed, and the page is free for the new one.
    await expect(decoding).resolves.toBeNull();
    expect(late.removeAttribute).toHaveBeenCalledWith('src');
    expect(isFree()).toBe(true);
    expect(screen.queryByText(/a\.png/)).toBeNull();
  });

  it('keeps refusing after a late failure until it has ended, then serves the new provider', async () => {
    const { view, a, decoding } = startDecodeInFirstProvider();
    view.unmount();
    render(provider('second'));
    expect(isFree()).toBe(false);

    await act(async () => {
      decodes.get(a)!.reject(new Error('the decoder gave up'));
      await decoding.catch(() => undefined);
    });

    expect(isFree()).toBe(true);
  });

  it('is not free for a second provider that starts a decode of its own either: fresh work waits for the confirmed end', async () => {
    const { view, a, decoding } = startDecodeInFirstProvider();
    view.unmount();
    render(provider('second'));
    const b = new File(['b'], 'b.png');
    let refused: Promise<unknown> | undefined;
    act(() => {
      refused = handle.current!.decodeForOpen(b, () => true);
    });
    await expect(refused).resolves.toBeNull();
    expect(decodes.has(b)).toBe(false);

    await act(async () => {
      decodes.get(a)!.resolve(image().value);
      await decoding;
    });
    let served: Promise<unknown> | undefined;
    act(() => {
      served = handle.current!.decodeForOpen(b, () => true);
    });
    expect(decodes.has(b)).toBe(true);
    await act(async () => {
      decodes.get(b)!.resolve(image().value);
      await served;
    });
  });
});

describe('positive controls', () => {
  it('serves the first and every repeated Open of a page with nothing running', () => {
    render(provider('only'));
    expect(isFree()).toBe(true);
    expect(isFree()).toBe(true);
  });

  it('serves a new provider at once when the old one only held a promise to ask', () => {
    const view = render(provider('first'));
    act(() => {
      handle.current!.reserveOpen();
    });
    view.unmount();
    render(provider('second'));
    expect(isFree()).toBe(true);
  });
});

describe('two providers mounted at once on one page (PEMSG-7566, PEMSG-7569)', () => {
  function Second({ onApi }: { onApi: (api: FileContextType) => void }) {
    const files = useFile();
    useLayoutEffect(() => {
      onApi(files);
    });
    return null;
  }

  it("refuses the second provider's hold and its file, never asking the file's question or reaching the loader, while the first holds, and serves it once the first has ended", async () => {
    let second!: FileContextType;
    render(
      <>
        <FileProvider key="one">
          <Probe />
        </FileProvider>
        <FileProvider key="two">
          <Second
            onApi={(api) => {
              second = api;
            }}
          />
        </FileProvider>
      </>
    );
    const first = handle.current!;
    const taken: {
      first: ReturnType<FileContextType['reserveOpen']>;
      second: ReturnType<FileContextType['reserveOpen']>;
    } = {
      first: null,
      second: null,
    };
    act(() => {
      taken.first = first.reserveOpen();
    });
    expect(taken.first).not.toBeNull();

    act(() => {
      taken.second = second.reserveOpen();
    });
    expect(taken.second).toBeNull();
    const asked = vi.fn(() => true);
    const entering: { claim: Promise<unknown> | null } = { claim: null };
    act(() => {
      entering.claim = second.decodeForOpen(new File(['b'], 'b.psd'), asked);
    });
    await expect(entering.claim).resolves.toBeNull();
    expect(asked).not.toHaveBeenCalled();
    expect(loadDocumentFile).not.toHaveBeenCalled();

    act(() => {
      taken.first?.release();
    });
    act(() => {
      taken.second = second.reserveOpen();
    });
    expect(taken.second).not.toBeNull();
    taken.second?.release();
  });
});

describe('memory an earlier import left unconfirmed (PEMSG-7462)', () => {
  const gate = { held: true, asked: 0 };
  let unregisterQuestion = () => {};
  const question = () => {
    gate.asked += 1;
    return gate.held;
  };
  beforeEach(() => {
    gate.held = true;
    gate.asked = 0;
    unregisterQuestion = openPhysicalScope().registerQuestion('test question', question);
  });
  afterEach(() => {
    unregisterQuestion();
  });

  it('refuses a file before the loader is asked for it, tells the user to reload, and reads it once the memory is confirmed', async () => {
    render(provider('only'));
    const b = new File(['b'], 'b.psd');
    let refused: Promise<unknown> | undefined;
    act(() => {
      refused = handle.current!.decodeForOpen(b, () => true);
    });

    await expect(refused).resolves.toBeNull();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        /could not be confirmed freed, so saving and opening may be blocked\. If you have to reload the page, unsaved changes may be lost/
      )
    ).toBeInTheDocument();
    // The refusal kept nothing: another command is served as soon as the question says yes.
    gate.held = false;
    let served: Promise<unknown> | undefined;
    act(() => {
      served = handle.current!.decodeForOpen(b, () => true);
    });
    expect(decodes.has(b)).toBe(true);
    await act(async () => {
      decodes.get(b)!.resolve(image().value);
      await served;
    });
    expect(gate.asked).toBeGreaterThanOrEqual(2);
  });

  it('keeps the reload notice through an unrelated custody ending, and drops it once a command starts after the memory is confirmed', async () => {
    render(provider('only'));
    act(() => {
      void handle.current!.decodeForOpen(new File(['b'], 'b.psd'), () => true);
    });
    expect(await screen.findByText(/could not be confirmed freed/)).toBeInTheDocument();

    // A custody that has nothing to do with it ends (a bare hold given back): the notice is not the lane's to take down.
    let hold: ReturnType<FileContextType['reserveOpen']> = null;
    act(() => {
      hold = handle.current!.reserveOpen();
    });
    // Taking a command's hold is a command that starts, which does end it; the notice is said again by the next refused file.
    expect(screen.queryByText(/could not be confirmed freed/)).toBeNull();
    act(() => {
      (hold as ReturnType<FileContextType['reserveOpen']>)?.release();
    });
    act(() => {
      void handle.current!.decodeForOpen(new File(['b'], 'b.psd'), () => true);
    });
    expect(await screen.findByText(/could not be confirmed freed/)).toBeInTheDocument();
    // Another lane's custody ending reports idle here too, and does not take the notice down.
    act(() => {
      openPhysicalScope().notifyIdle({});
    });
    expect(screen.getByText(/could not be confirmed freed/)).toBeInTheDocument();
  });

  it('still grants a bare hold, which decodes nothing', () => {
    render(provider('only'));
    expect(isFree()).toBe(true);
  });
});
