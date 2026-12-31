/**
 * PEWORK-1963: OPEN DEFECT. A memory policy can be installed while the editor still holds physical work: the setter looks
 * only at the numbers of the policy it replaces. The `it.fails` cases are expected to fail while that is so; drop `.fails`
 * as the repair lands (a repair that removes the live setter will rewrite them). From the draft PR 273, one claim a case.
 *
 * The setter, the page scope and the display backing are the real ones, on jsdom canvases. No code outside tests calls the
 * setter today, so nothing here says a shipped editor changes its policy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { applyDisplayBacking, chargedDisplayBytes, disposeDisplayBacking } from '../display-backing.ts';
import { getExportMemoryPolicy, setExportMemoryPolicy, type ExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  beginHeavyResource,
  openPhysicalScope,
  pageView,
  resetOpenPhysicalScopeForTests,
} from '../open-physical-scope.ts';

const policy = (budget = 1024): ExportMemoryPolicy => ({
  ledger: new WorkspaceMemoryLedger(budget),
  qualified: true,
  canvasCopies: 1,
  encoderCopies: 0,
});

/** Tries to install, and says whether the editor let it. A crash is not a refusal. */
function installs(next: ExportMemoryPolicy): boolean {
  try {
    setExportMemoryPolicy(next);
    return true;
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError) throw error;
    return false;
  }
}

const cleanUps: Array<() => void> = [];

afterEach(() => {
  try {
    for (const cleanUp of cleanUps.splice(0)) cleanUp();
  } finally {
    resetOpenPhysicalScopeForTests();
    setExportMemoryPolicy(null);
  }
});

/** A retirement that cannot finish until the test lets it: memory the page knows is still there. */
function waitingRetirement() {
  const receipt = {};
  let canSettle = false;
  const retire = vi.fn(() => canSettle);
  expect(pageView().retire(receipt, retire)).toBe(false);
  const settle = () => {
    canSettle = true;
    expect(pageView().retire(receipt, retire)).toBe(true);
  };
  return { settle };
}

/** A heavy hold given back while the child it started is still running. */
function runningChild() {
  const owner = pageView().holdHeavy('policy-lifetime fixture');
  const child = owner && beginHeavyResource(owner);
  if (!child) throw new Error('the fixture was not admitted');
  child.start();
  owner();
  expect(pageView().heavyHeld()).toBe(true);
  return child;
}

describe.each(['no policy', 'an empty old ledger'] as const)('with %s and a retirement still waiting', (profile) => {
  const arrange = () => {
    if (profile === 'an empty old ledger') setExportMemoryPolicy(policy());
    const before = getExportMemoryPolicy();
    const waiting = waitingRetirement();
    return { before, waiting };
  };

  it('installs a new policy once the retirement has finished', () => {
    const { waiting } = arrange();
    waiting.settle();
    expect(installs(policy())).toBe(true);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.fails('does not install a new policy before then', () => {
    const { before, waiting } = arrange();
    cleanUps.push(waiting.settle);
    installs(policy());
    expect(getExportMemoryPolicy()).toBe(before);
  });
});

describe('a parent that is released while its child still runs', () => {
  it('leaves the page to take a new policy once the child finishes', () => {
    runningChild().finish();
    expect(pageView().heavyHeld()).toBe(false);
    expect(installs(policy())).toBe(true);
  });

  it.fails('does not let a policy in while the child runs', () => {
    const child = runningChild();
    cleanUps.push(() => child.finish());
    expect(installs(policy())).toBe(false);
  });
});

/** A policy whose data, as it is read, takes the page: work that starts in the middle of an install. */
function policyThatStartsWork() {
  let release: (() => void) | null = null;
  const next = policy();
  const incoming = {
    ...next,
    get canvasCopies() {
      release ??= pageView().holdHeavy('policy data getter');
      return next.canvasCopies;
    },
  };
  cleanUps.push(() => release?.());
  return incoming;
}

describe('work that starts while the proposed policy is read', () => {
  it('does start: the page is held afterwards', () => {
    installs(policyThatStartsWork());
    expect(pageView().heavyHeld()).toBe(true);
  });

  it.fails('keeps that policy out', () => {
    expect(installs(policyThatStartsWork())).toBe(false);
  });
});

/** Asks to install from inside an admission that is still deciding, through the scope's question port. */
function installDuringAdmission() {
  const scope = openPhysicalScope();
  const answers: boolean[] = [];
  const unregister = scope.registerQuestion('policy admission probe', () => {
    answers.push(installs(policy()));
    return false;
  });
  cleanUps.push(unregister);
  const release = scope.holdHeavy('admission under test');
  release?.();
  return { admitted: release !== null, answers };
}

describe('an install asked for while an admission is still deciding', () => {
  it('is asked, and the admission is still granted', () => {
    const { admitted, answers } = installDuringAdmission();
    expect(admitted).toBe(true);
    expect(answers.length).toBeGreaterThan(0);
  });

  it.fails('is refused', () => {
    expect(installDuringAdmission().answers).not.toContain(true);
  });
});

describe('overlays that exist before a policy is installed', () => {
  const SIZE = { width: 800, height: 600 };
  // Above 1, so that sizing them is a growth: only a growth is charged.
  const RATIO = 1.5;
  const overlays = () => [0, 1, 2].map(() => ({ current: document.createElement('canvas') }));
  const apply = (surfaces: ReturnType<typeof overlays>) =>
    applyDisplayBacking(surfaces, SIZE.width, SIZE.height, RATIO);

  it('are charged when the policy was there first', () => {
    cleanUps.push(disposeDisplayBacking);
    setExportMemoryPolicy(policy(64 * 1024 * 1024));
    apply(overlays());
    expect(chargedDisplayBytes()).toBe(3 * SIZE.width * RATIO * SIZE.height * RATIO * 4);
  });

  // Either the late policy is refused or what already exists is charged to it.
  it.fails('are not left uncharged under it', () => {
    cleanUps.push(disposeDisplayBacking);
    const surfaces = overlays();
    apply(surfaces);
    const installed = installs(policy(64 * 1024 * 1024));
    apply(surfaces);
    expect(!installed || chargedDisplayBytes() > 0).toBe(true);
  });
});

it('refuses, as before, while the old ledger still counts something', () => {
  const old = policy();
  setExportMemoryPolicy(old);
  const before = getExportMemoryPolicy();
  const reservation = old.ledger.reserve(16, 0);
  cleanUps.push(() => reservation.fail());
  expect(() => setExportMemoryPolicy(policy())).toThrow(/still in use/);
  expect(getExportMemoryPolicy()).toBe(before);
});
