/**
 * What the GPU questions of a filter run do to the real runner and lifecycle on a held page (PEWORK-2306): only the WebGL2 context and
 * the lifecycle's clock are injected, and the creations are counted. They must create or rebuild nothing while an Open decodes, even
 * when a lost runner's backoff runs out between two reads of the clock, and must not be refused where they cannot create anything.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { gpuProbeOnAdmittedPage, runnerGpuAvailable, runnerGpuMaxSide } from '../filter-run-admission.ts';

const LABEL = 'Gaussian Blur';
/** The policy's first wait after a loss. */
const FIRST_BACKOFF = 2_000;
const AVAILABLE = { available: true, maxSide: 4096 };
const NO_RUNNER = { available: false, maxSide: null };

/** The lifecycle's clock: the readings queued for its next calls, then a steady value. */
const clock = { queue: [] as number[], value: 0 };
const now = () => (clock.queue.length > 0 ? clock.queue.shift()! : clock.value);

let gl: FakeGl;
let canvases: ReturnType<typeof installCanvas>;
let release: (() => void) | null;

const contextRequests = () => canvases.reduce((sum, canvas) => sum + canvas.getContextCalls, 0);
const vertexArrays = () => gl.calls.createVertexArray;

/** A filter run's questions, as the hooks ask them: through the page, with the runner and lifecycle they read. */
const ask = () =>
  gpuProbeOnAdmittedPage(LABEL, {
    gpuState: getGpuState,
    gpuAvailable: runnerGpuAvailable,
    gpuMaxSide: runnerGpuMaxSide,
  });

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
  clock.queue = [];
  clock.value = 0;
  release = null;
  gl = fakeGl({ maxTextureSize: 4096 });
  canvases = installCanvas(() => gl);
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests({ now });
});

afterEach(() => {
  endOpen();
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests();
});

/** A runner that worked, then its context lost from outside and found so: the state a lost runner retries from. */
function loseRunner(): number {
  expect(getWebGL2FilterRunner()).not.toBeNull();
  gl.options.lost = true;
  void canvases[0]!.fire('webglcontextlost');
  const lost = getGpuState();
  expect(lost.state).toBe('lost');
  expect(lost.lastAttemptAt).not.toBeNull();
  return lost.lastAttemptAt!;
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
    expect(ask()).toEqual({ ok: true, value: AVAILABLE });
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
    expect(ask()).toEqual({ ok: true, value: NO_RUNNER });
    expect(getGpuState().state).toBe('lost');
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('answers "no runner" for a lost one inside its backoff without asking it, so the refusal on screen stays a GPU one', () => {
    const lostAt = loseRunner();
    const [contexts, arrays, lost] = [contextRequests(), vertexArrays(), getGpuState()];
    openDecoding();
    clock.value = lostAt + FIRST_BACKOFF - 1;

    expect(ask()).toEqual({ ok: true, value: NO_RUNNER });
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
    expect(getGpuState()).toEqual(lost);
  });

  // The lifecycle decides twice whether a creation is allowed: once when the question is classified, once inside the runner. The
  // clock is read by both, and here it crosses the end of the backoff between them: 0.1 ms short at the first, due at the second.
  it.each([
    ['an Open decodes', true],
    ['the page is free', false],
  ])('creates nothing when the backoff runs out between the two reads of the clock while %s', (_name, held) => {
    const lostAt = loseRunner();
    const [contexts, arrays, lost] = [contextRequests(), vertexArrays(), getGpuState()];
    if (held) openDecoding();
    clock.queue = [lostAt + FIRST_BACKOFF - 0.1, lostAt + FIRST_BACKOFF];
    clock.value = lostAt + FIRST_BACKOFF;

    expect(ask()).toEqual({ ok: true, value: NO_RUNNER });

    // The second reading was never taken: the runner was not asked, so it could not create on it.
    expect(clock.queue).toEqual([lostAt + FIRST_BACKOFF]);
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
    expect(getGpuState()).toEqual(lost);

    // Once the page allows it, a fresh question creates once.
    clock.queue = [];
    endOpen();
    gl = fakeGl({ maxTextureSize: 4096 });
    expect(ask()).toEqual({ ok: true, value: AVAILABLE });
    expect(contextRequests()).toBe(contexts + 1);
    expect(getGpuState().state).toBe('available');
  });

  it('rebuilds nothing for a lost runner whose backoff is over while an Open decodes, and rebuilds once after it', () => {
    const lostAt = loseRunner();
    gl = fakeGl({ maxTextureSize: 4096 });
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    openDecoding();
    clock.value = lostAt + FIRST_BACKOFF + 100;

    const refused = ask();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.refusal.code).toBe('busy');
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
    expect(getGpuState().state).toBe('lost');

    endOpen();
    expect(ask()).toEqual({ ok: true, value: AVAILABLE });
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
    expect(ask().ok).toBe(true);
    expect(getGpuState().state).toBe('available');
  });
});
