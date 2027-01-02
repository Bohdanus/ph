/**
 * What the GPU questions of a filter run do to the real runner and lifecycle on a held page (PEWORK-2306): only the WebGL2 context is
 * faked, and the native work is counted. They must create or rebuild nothing while an Open decodes, and must not be refused where
 * they cannot create anything.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { gpuProbeOnAdmittedPage } from '../filter-run-admission.ts';

const LABEL = 'Gaussian Blur';
/** The policy's first wait after a loss. */
const FIRST_BACKOFF = 2_000;

let time = 0;
let gl: FakeGl;
let canvases: ReturnType<typeof installCanvas>;
let release: (() => void) | null;

const contextRequests = () => canvases.reduce((sum, canvas) => sum + canvas.getContextCalls, 0);
const vertexArrays = () => gl.calls.createVertexArray;

/** A filter run's question, as the hooks ask it: through the page, with the lifecycle as they read it. */
const ask = () => gpuProbeOnAdmittedPage(LABEL, getGpuState(), () => getWebGL2FilterRunner() !== null);

function openDecoding() {
  const token = Symbol('open');
  expect(openPhysicalScope().hold(token)).toBe(true);
  expect(openPhysicalScope().startDecoding(token, 'next.png')).toBe(true);
  release = () => openPhysicalScope().release(token);
}

function endOpen() {
  release?.();
  release = null;
}

beforeEach(() => {
  time = 0;
  release = null;
  gl = fakeGl({ maxTextureSize: 4096 });
  canvases = installCanvas(() => gl);
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests({ now: () => time });
});

afterEach(() => {
  endOpen();
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests();
});

/** A runner that worked, then its context lost from outside and found so: the state a lost runner retries from. */
function loseRunner() {
  expect(getWebGL2FilterRunner()).not.toBeNull();
  gl.options.lost = true;
  void canvases[0]!.fire('webglcontextlost');
  expect(getGpuState().state).toBe('lost');
}

describe('the GPU questions of a filter run on a held page, with the real runner', () => {
  it('creates nothing from a cold lifecycle while an Open decodes, and creates once after it', () => {
    expect(getGpuState().state).toBe('unknown');
    openDecoding();
    const refused = ask();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.refusal.code).toBe('busy');
    expect([contextRequests(), vertexArrays()]).toEqual([0, 0]);
    expect(getGpuState().state).toBe('unknown');

    endOpen();
    expect(ask()).toEqual({ ok: true, value: true });
    expect([contextRequests(), vertexArrays()]).toEqual([1, 1]);
    expect(getGpuState().state).toBe('available');
  });

  it('creates nothing when a runner in hand is found lost at the question, and is not refused for it', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    expect(getGpuState().state).toBe('available');
    gl.options.lost = true;
    openDecoding();

    // The lifecycle still says available: the question reads, finds the context lost, and the backoff that follows forbids a rebuild.
    expect(ask()).toEqual({ ok: true, value: false });
    expect(getGpuState().state).toBe('lost');
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('only reads a lost runner that waits out its backoff, so the refusal on screen stays a GPU one', () => {
    loseRunner();
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    openDecoding();
    time += FIRST_BACKOFF - 1;

    expect(ask()).toEqual({ ok: true, value: false });
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('rebuilds nothing for a lost runner whose backoff is over while an Open decodes, and rebuilds once after it', () => {
    loseRunner();
    gl = fakeGl({ maxTextureSize: 4096 });
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    openDecoding();
    time += FIRST_BACKOFF + 100;

    const refused = ask();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.refusal.code).toBe('busy');
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
    expect(getGpuState().state).toBe('lost');

    endOpen();
    expect(ask()).toEqual({ ok: true, value: true });
    expect(contextRequests()).toBe(contexts + 1);
    expect(getGpuState().state).toBe('available');
  });

  it('rebuilds nothing for a restored context while an Open decodes, and rebuilds once after it', () => {
    loseRunner();
    gl.options.lost = false;
    void canvases[0]!.fire('webglcontextrestored');
    expect(getGpuState().state).toBe('restoring');
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    openDecoding();

    const refused = ask();
    expect(refused.ok).toBe(false);
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
    expect(getGpuState().state).toBe('restoring');

    endOpen();
    expect(ask()).toEqual({ ok: true, value: true });
    expect(getGpuState().state).toBe('available');
  });
});
