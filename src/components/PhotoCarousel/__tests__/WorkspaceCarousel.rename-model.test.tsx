// Goes next to WorkspaceCarousel.test.tsx (src/components/PhotoCarousel/__tests__/). PEWORK-1454 review additions.
//
// Seeded random walks of "switch to a photo" and "a save was accepted under this name" through the real store, workspace and
// carousel, checked after every step against a model of the card's contract: an accepted save names the photo that was live
// when it settled, unless the document it saved is gone by then; nothing else renames a photo; photos that share a name stay
// separate tiles; and the live photo's file name and its tile's title never disagree. The model is a list of names and shares
// no code with the app.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { StoreProvider, useStore, type Action, type StoreData } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { acceptedSave } from '../../../__tests__/fixtures/accepted-save.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { useApp } from '../../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(documentId: string, fileName: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = {
    base: createMockLayer({ id: 'base', name: fileName, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
  };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName, hasImage: true },
  };
}

type Handle = {
  owner: EditorWorkspace;
  dispatch: ReturnType<typeof useStore>[1];
  acknowledge: ReturnType<typeof useApp>['handleImageSave'];
  live: () => StoreData;
};
const handle = {} as Handle;
function Harness() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const { handleImageSave } = useApp();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, dispatch, acknowledge: handleImageSave, live: () => store.getCurrentState() });
  });
  return (
    <>
      <output data-testid="live-document">{store.getCurrentState().documentId}</output>
      <output data-testid="live-name">{store.getCurrentState().fileName}</output>
      <WorkspaceCarousel />
    </>
  );
}

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** The card's contract for a row of names: a shared name gets " (n)", in order, skipping a name another tile already shows. */
function shown(names: readonly string[]): string[] {
  const count = new Map<string, number>();
  for (const name of names) count.set(name, (count.get(name) ?? 0) + 1);
  const taken = new Set(names.filter((name) => count.get(name) === 1));
  const twins = new Map<string, number>();
  return names.map((name) => {
    if (count.get(name) === 1) return name;
    let n = twins.get(name) ?? 0;
    let text: string;
    do {
      n += 1;
      text = `${name} (${n})`;
    } while (taken.has(text));
    twins.set(name, n);
    taken.add(text);
    return text;
  });
}

const NAMES = ['x.png', 'x.png', 'y.png', 'renamed', 'IMG_0001.jpg', 'x.png (2)', '写真.png', 'صورة.png'];
const captions = () =>
  screen.getAllByRole('tab').map((tab) => within(tab).getByTestId('photo-carousel-caption').textContent);

describe('the title of a tile through accepted saves and switches', () => {
  it('follows the model for 16 seeded walks of 10 steps over two to three photos, twins included', async () => {
    const tally = { renamed: 0, ignored: 0, switched: 0, twinRows: 0 };

    for (let seed = 1; seed <= 16; seed += 1) {
      const next = random(seed);
      const view = render(
        <StoreProvider>
          <WorkspaceProvider>
            <Harness />
          </WorkspaceProvider>
        </StoreProvider>
      );
      const count = 2 + Math.floor(next() * 2);
      const names = Array.from({ length: count }, () => NAMES[Math.floor(next() * NAMES.length)]!);
      const docs = names.map((_, i) => `d${seed}-${i}`);
      act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(docs[0]!, names[0]!) }));
      for (let i = 1; i < count; i += 1) {
        act(() => {
          handle.owner.addPhoto({ label: names[i]!, payload: payload(docs[i]!, names[i]!) });
        });
      }
      let active = count - 1;
      await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent(docs[active]!));

      const check = (where: string) => {
        expect(captions(), `${where}: titles`).toEqual(shown(names));
        expect(screen.getByTestId('live-document'), `${where}: live document`).toHaveTextContent(docs[active]!);
        expect(screen.getByTestId('live-name').textContent, `${where}: live name and its tile agree`).toBe(
          names[active]
        );
        if (new Set(names).size < names.length) tally.twinRows += 1;
      };
      check(`seed ${seed} start`);

      for (let step = 0; step < 10; step += 1) {
        if (next() < 0.5) {
          const target = Math.floor(next() * count);
          fireEvent.click(screen.getAllByRole('tab')[target]!);
          await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent(docs[target]!));
          active = target;
          tally.switched += 1;
          check(`seed ${seed} step ${step} switch to ${target}`);
        } else {
          const name = NAMES[Math.floor(next() * NAMES.length)]!;
          const since = [undefined, undefined, 'edited', 'replaced'][Math.floor(next() * 4)] as
            'edited' | 'replaced' | undefined;
          act(() =>
            handle.acknowledge(
              acceptedSave(handle.live(), {
                format: 'image/png',
                fileName: name,
                ...(since ? { documentSinceSave: since } : {}),
              })
            )
          );
          if (since === 'replaced') tally.ignored += 1;
          else {
            names[active] = name;
            tally.renamed += 1;
          }
          check(`seed ${seed} step ${step} save ${name} ${since ?? 'clean'}`);
        }
      }
      view.unmount();
    }

    expect(tally.renamed).toBeGreaterThan(30);
    expect(tally.ignored).toBeGreaterThan(8);
    expect(tally.switched).toBeGreaterThan(30);
    expect(tally.twinRows).toBeGreaterThan(40);
  }, 60_000);
});

describe('the step that follows a title, and what it leaves alone', () => {
  function mountTwo(firstName: string) {
    const view = render(
      <StoreProvider>
        <WorkspaceProvider>
          <Harness />
        </WorkspaceProvider>
      </StoreProvider>
    );
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('first', firstName) }));
    act(() => {
      handle.owner.addPhoto({ label: 'second.png', payload: payload('second', 'second.png') });
    });
    return view;
  }
  const snapshot = () => handle.owner.workspace.getSnapshot();
  const activeSession = () => snapshot().sessions.find((session) => session.id === snapshot().activeId)!;

  it('keeps the title a photo was opened under when its live file name is empty', async () => {
    mountTwo('first.png');
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('second'));
    fireEvent.click(screen.getAllByRole('tab')[0]!);
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('first'));
    const before = snapshot();
    act(() => handle.dispatch({ type: 'SET_FILE_NAME', payload: '' }));
    expect(captions()).toEqual(['first.png', 'second.png']);
    expect(snapshot()).toBe(before);
  });

  it('registers the replaced document of a live photo whole, with its title, in one step', async () => {
    mountTwo('first.png');
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('second'));
    // The legacy File > Open route: the live document is replaced inside the same session.
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('replacement', 'opened-later.png') }));
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('replacement'));
    expect(activeSession().label).toBe('opened-later.png');
    // The slot names the document that is live, so a switch or close made now starts from the right one.
    expect(activeSession().data.documentId).toBe('replacement');
    expect(captions()).toEqual(['first.png', 'opened-later.png']);
  });

  it('settles a name with outer spaces once, instead of rewriting the registry on every change', async () => {
    mountTwo('first.png');
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('second'));
    act(() => handle.acknowledge(acceptedSave(handle.live(), { format: 'image/png', fileName: ' spaced name ' })));
    expect(activeSession().label).toBe(' spaced name ');
    const before = snapshot();
    act(() => handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    act(() => handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
    expect(snapshot()).toBe(before);
  });
});
