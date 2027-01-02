/**
 * What the GPU questions of a filter run do to the real runner and lifecycle on a held page (PEWORK-2306): only the WebGL2 context and
 * the lifecycle's clock are injected, and the creations are counted. They must create or rebuild nothing while an Open decodes, even
 * when a lost runner's backoff runs out between two reads of the clock, and must not be refused where they cannot create anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  peekWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import {
  gpuPeekOf,
  gpuProbeOnAdmittedPage,
  runnerGpuAvailable,
  runnerGpuMaxSide,
  runnerGpuPeek,
} from '../filter-run-admission.ts';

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
    gpuPeek: runnerGpuPeek,
  });

/**
 * A native context that answers each `isContextLost` from `answers` in turn and then keeps the last one, counting the reads. The
 * browser can lose a context between two reads of the same call, which the fake's one flag cannot do.
 */
function contextLostSequence(answers: boolean[]) {
  const reads = { count: 0 };
  gl.isContextLost = () => {
    const answer = answers[Math.min(reads.count, answers.length - 1)]!;
    reads.count += 1;
    return answer;
  };
  return reads;
}

function openDecoding() {
  const token = Symbol('open');
  expect(openPhysicalScope().hold(token)).toBe(true);
  expect(openPhysicalScope().startDecoding(token, 'next.png')).toBe(true);
  release = () => openPhysicalScope().release(token);
}

/** Whether the test's own memory debt is still owed; the scope retries it until this is false. */
const debt = { owed: false };

/** Each way the page can be held against a producer other than by the questions themselves, with the way it lets go. */
const HOLDS: ReadonlyArray<{ name: string; take: () => void }> = [
  { name: 'an Open decoding', take: openDecoding },
  {
    name: 'a semantic operation',
    take: () => {
      const result = openPhysicalScope().holdOperation('History');
      if (!('held' in result)) throw new Error(`setup: the operation was refused (${result.refused})`);
      release = () => result.held.release();
    },
  },
  {
    name: 'memory still owed',
    take: () => {
      debt.owed = true;
      expect(openPhysicalScope().retire({}, () => !debt.owed)).toBe(false);
      release = () => {
        debt.owed = false;
        openPhysicalScope().retryUnsettledMemory();
      };
    },
  },
];

function endOpen() {
  release?.();
  release = null;
}

beforeEach(() => {
  clock.queue = [];
  clock.value = 0;
  release = null;
  debt.owed = false;
  gl = fakeGl({ maxTextureSize: 4096 });
  canvases = installCanvas(() => gl);
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests({ now });
});

afterEach(() => {
  endOpen();
  debt.owed = false;
  expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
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

  // The creating getter reads the context twice (once to record a loss, once to return what it holds), so a context lost between the
  // two reads reaches the drop and the creation although the lifecycle still said `available`. The questions only look at what is in
  // hand while the runner is there, with one read, and create nothing on a page that an Open holds.
  it.each(HOLDS)(
    'looks once at a runner in hand whose context is lost between two reads, and creates nothing while $name',
    ({ take }) => {
      expect(getWebGL2FilterRunner()).not.toBeNull();
      const [contexts, arrays] = [contextRequests(), vertexArrays()];
      take();
      const reads = contextLostSequence([false, true]);

      // One read, and it found the context alive: the runner in hand is the answer.
      expect(ask()).toEqual({ ok: true, value: AVAILABLE });
      expect(reads.count).toBe(1);
      expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
      expect(getGpuState().state).toBe('available');

      // The next look finds it lost: recorded, no runner, nothing dropped or created.
      expect(ask()).toEqual({ ok: true, value: NO_RUNNER });
      expect(reads.count).toBe(2);
      expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
      expect(getGpuState().state).toBe('lost');
    }
  );

  it('recovers with one creation once the page allows it, after a loss that was only looked at', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const contexts = contextRequests();
    openDecoding();
    contextLostSequence([false, true]);
    expect(ask().ok).toBe(true);
    expect(ask()).toEqual({ ok: true, value: NO_RUNNER });
    const lostAt = getGpuState().lastAttemptAt!;

    endOpen();
    gl = fakeGl({ maxTextureSize: 4096 });
    clock.value = lostAt + FIRST_BACKOFF + 100;
    expect(ask()).toEqual({ ok: true, value: AVAILABLE });
    expect(contextRequests()).toBe(contexts + 1);
    expect(getGpuState().state).toBe('available');
  });

  it('looks at a healthy runner in hand with one read and no creation, on a free page too', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    const reads = contextLostSequence([false]);

    expect(ask()).toEqual({ ok: true, value: AVAILABLE });
    expect(reads.count).toBe(1);
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('looks at nothing for a blocked lifecycle: no runner, no creation', () => {
    const noWebgl = installCanvas(() => null as unknown as FakeGl);
    const requests = () => noWebgl.reduce((sum, canvas) => sum + canvas.getContextCalls, 0);
    expect(getWebGL2FilterRunner()).toBeNull();
    expect(getGpuState().state).toBe('blocked');
    const requested = requests();

    expect(ask()).toEqual({ ok: true, value: NO_RUNNER });
    expect(requests()).toBe(requested);
  });
});

describe('gpuPeekOf', () => {
  it("answers the runner's own questions from one look at the runner in hand, and creates nothing", () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    const reads = contextLostSequence([false, true]);

    expect(gpuPeekOf(runnerGpuAvailable, runnerGpuMaxSide)()).toEqual(AVAILABLE);
    expect(reads.count).toBe(1);
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('answers no runner, and no limit, from a cold lifecycle, without creating one', () => {
    expect(gpuPeekOf(runnerGpuAvailable, runnerGpuMaxSide)()).toEqual(NO_RUNNER);
    expect([contextRequests(), vertexArrays()]).toEqual([0, 0]);
  });

  it('calls an injected availability as it is and takes the limit from a look, when only the availability is injected', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    const reads = contextLostSequence([false, true]);
    const available = vi.fn(() => true);

    expect(gpuPeekOf(available, runnerGpuMaxSide)()).toEqual(AVAILABLE);
    expect(available).toHaveBeenCalledOnce();
    expect(reads.count, 'one look, not the creating getter').toBe(1);
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('gives an injected availability no limit where no runner is there, and creates nothing', () => {
    expect(gpuPeekOf(() => true, runnerGpuMaxSide)()).toEqual({ available: true, maxSide: null });
    expect([contextRequests(), vertexArrays()]).toEqual([0, 0]);
  });

  it('asks an injected limit only when the answer is available, and takes the availability from a look', () => {
    const limit = vi.fn(() => 512);
    expect(gpuPeekOf(runnerGpuAvailable, limit)()).toEqual(NO_RUNNER);
    expect(limit).not.toHaveBeenCalled();

    expect(getWebGL2FilterRunner()).not.toBeNull();
    const reads = contextLostSequence([false, true]);
    expect(gpuPeekOf(runnerGpuAvailable, limit)()).toEqual({ available: true, maxSide: 512 });
    expect(limit).toHaveBeenCalledOnce();
    expect(reads.count).toBe(1);
  });

  it('calls two injected questions as they are and does not look at the runner', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const reads = contextLostSequence([false]);
    expect(
      gpuPeekOf(
        () => false,
        () => 99
      )()
    ).toEqual(NO_RUNNER);
    expect(
      gpuPeekOf(
        () => true,
        () => 99
      )()
    ).toEqual({ available: true, maxSide: 99 });
    expect(reads.count).toBe(0);
  });
});

describe('peekWebGL2FilterRunner', () => {
  it('answers no runner from an unknown lifecycle, and creates nothing', () => {
    expect(peekWebGL2FilterRunner()).toBeNull();
    expect([contextRequests(), vertexArrays()]).toEqual([0, 0]);
    expect(getGpuState().state).toBe('unknown');
  });

  it('returns the runner in hand with one look at its context', () => {
    const runner = getWebGL2FilterRunner();
    expect(runner).not.toBeNull();
    const reads = contextLostSequence([false]);
    expect(peekWebGL2FilterRunner()).toBe(runner);
    expect(reads.count).toBe(1);
  });

  it('records a lost context and answers no runner at once, without dropping, creating or looking again', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    const [contexts, arrays] = [contextRequests(), vertexArrays()];
    const reads = contextLostSequence([true]);

    expect(peekWebGL2FilterRunner()).toBeNull();
    expect(reads.count).toBe(1);
    expect(getGpuState().state).toBe('lost');
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
  });

  it('answers no runner while the lifecycle is restoring, though the instance and its context are there', () => {
    expect(getWebGL2FilterRunner()).not.toBeNull();
    gl.options.lost = true;
    void canvases[0]!.fire('webglcontextlost');
    gl.options.lost = false;
    void canvases[0]!.fire('webglcontextrestored');
    expect(getGpuState().state).toBe('restoring');
    const [contexts, arrays] = [contextRequests(), vertexArrays()];

    expect(peekWebGL2FilterRunner()).toBeNull();
    expect([contextRequests(), vertexArrays()]).toEqual([contexts, arrays]);
    expect(getGpuState().state).toBe('restoring');
  });
});
