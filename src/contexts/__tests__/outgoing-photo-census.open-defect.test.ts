import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';

/**
 * PEWORK-577 slice 1: two defects the independent check found, now fixed. An open one belongs here as `it.fails`.
 */

function sources(): PhotoCensusSources {
  const state = {
    documentId: 'doc',
    documentRevision: 1,
    selections: [],
    activeSelectionId: null,
    selectionDraft: { status: 'idle' },
    toolName: 'draw',
    durableRenderProjection: null,
    selectionClipboard: null,
  };
  const store = {
    getCurrentState: () => state,
    replayAnchor: { current: null },
    previewLayers: { current: {} },
    currentArgs: { current: { toolName: 'draw' } },
    currentArgsForCommit: { current: { toolName: 'draw' } },
    transientToolPreview: { current: false },
    hasPendingHistoryReplayPresentation: () => false,
    canvasRef: { current: null },
    toolOverlayRef: { current: null },
    rectOverlayRef: { current: null },
    selectionAntsOverlayRef: { current: null },
    censusPresentationHoldings: () => [],
  };
  return { store: store as never, registry: new AssetRegistry(), openDocumentIds: () => ['doc'] };
}

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('fixed defects', () => {
  // The catch block turns what was thrown into text for the refusal's detail, and that can throw in its turn.
  it('a source that throws something with no text form is a refusal, not a throw', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const hostile: [string, () => unknown][] = [
      ['an object with no prototype', () => Object.create(null)],
      ['a revoked proxy', () => revoked.proxy],
      [
        'an object whose toString throws',
        () => ({
          toString() {
            throw new Error('no text');
          },
        }),
      ],
      [
        'an error whose message throws',
        () =>
          Object.defineProperty(new Error('x'), 'message', {
            get() {
              throw new Error('no message');
            },
          }),
      ],
    ];
    const outcomes = hostile.map(([label, make]) => {
      const probe = sources();
      (probe.store as { canvasRef: unknown }).canvasRef = {
        get current(): never {
          throw make();
        },
      };
      try {
        const result = takeOutgoingPhotoCensus(probe);
        return `${label}: ${result.ok ? 'ok' : result.reason}`;
      } catch {
        return `${label}: threw`;
      }
    });
    expect(outcomes).toEqual(hostile.map(([label]) => `${label}: unreadable`));
  });

  // Main sizes three canvases to the document in one layout effect: the tool overlay, the rect overlay and the marching-ants
  // overlay. Each holds its backing store whether or not it is shown, about 48 MB for a 4000 x 3000 document.
  it('every canvas Main sizes to the document is one the census counts', () => {
    const main = withoutComments(source('../../components/Main/Main.tsx'));
    const census = withoutComments(source('../outgoing-photo-census.ts'));
    // Main hands the three to the one resize authority (display-backing.ts) in a single call.
    const call = /applyDisplayBacking\(\s*\[([^\]]*)\]\s*,\s*width\s*,\s*height\s*,\s*dpr\s*\)/.exec(main);
    const sized = (call?.[1] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    expect(sized.length).toBeGreaterThanOrEqual(3);
    const uncounted = sized.filter((name) => !census.includes(name));
    expect(uncounted).toEqual([]);
  });
});
