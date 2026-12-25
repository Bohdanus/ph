import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';

/**
 * PEWORK-577 slice 1: defects that are open. Each case is written as the behaviour that should hold and marked `it.fails`,
 * so this file passes while the defect stands and goes red the day it is fixed, at which point the case is to be turned
 * into a plain `it` and moved next to the other census tests.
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
    censusPresentationHoldings: () => [],
  };
  return { store: store as never, registry: new AssetRegistry(), openDocumentIds: () => ['doc'] };
}

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('open defects', () => {
  // The catch block turns what was thrown into text for the refusal's detail, and that can throw in its turn.
  it.fails('a source that throws something with no text form is a refusal, not a throw', () => {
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
  // overlay. The census counts the first two (through the store) and names the third only in a comment, so a photo with a
  // 4000 x 3000 document has about 48 MB of canvas backing store that no total includes, selection or not.
  it.fails('every canvas Main sizes to the document is one the census counts', () => {
    const main = withoutComments(source('../../components/Main/Main.tsx'));
    const census = withoutComments(source('../outgoing-photo-census.ts'));
    const sized = [...main.matchAll(/resizeCanvas\(\s*(\w+)\.current\s*,\s*width\s*,\s*height\s*,\s*dpr\s*\)/g)].map(
      (match) => match[1]!
    );
    expect(sized.length).toBeGreaterThanOrEqual(3);
    const uncounted = sized.filter((name) => !census.includes(name));
    expect(uncounted).toEqual([]);
  });
});
