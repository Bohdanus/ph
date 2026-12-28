import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  foregroundAdmits,
  foregroundHolds,
  runAsForegroundOwner,
  type OwnerPermission,
} from '../foreground-authority.ts';

/** The permission a command that holds `token` is granted, held until the test says otherwise. */
const grant = (token: symbol, permitted: () => boolean = () => true): OwnerPermission => ({ token, permitted });
import { createOpenDecodeLane, type OpenClaim, type OpenDecodeLane } from '../open-decode-lane.ts';
import { createOpenPhysicalScope, type OpenPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

/**
 * The Store's foreground gate (PEWORK-1749). `foregroundAdmits` answers whether an action of the class `owner` may be dispatched now:
 * nothing decodes on the page, or the publication that is running holds the custody that does. The owner-bound delegation is a
 * synchronous scope only a live claim or custody can enter, checked against the page scope when the action arrives.
 */

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });
const data = (name: string) => ({ fileName: name, image: document.createElement('img') }) as ImageUploadResponse;

describe('the decision', () => {
  it('admits everything while nothing decodes', () => {
    const scope = createOpenPhysicalScope();
    expect(foregroundHolds(scope)).toBe(false);
    expect(foregroundAdmits(scope)).toBe(true);
  });

  it('refuses while a custody decodes and nothing is delegated', () => {
    const scope = createOpenPhysicalScope();
    scope.decoding.set(Symbol('a'), 'a.png');
    expect(foregroundHolds(scope)).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('is not held by a hold that has not begun to decode', () => {
    const scope = createOpenPhysicalScope();
    scope.reserved.add(Symbol('asking'));
    expect(foregroundHolds(scope)).toBe(false);
    expect(foregroundAdmits(scope)).toBe(true);
  });

  it('admits inside the publication of the custody that decodes, and only while that function runs', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    let inside: boolean | undefined;
    const returned = runAsForegroundOwner(grant(token), () => {
      inside = foregroundAdmits(scope);
      return 'done';
    });
    expect(returned).toBe('done');
    expect(inside).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('ends the delegation when the function throws', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    expect(() =>
      runAsForegroundOwner(grant(token), () => {
        throw new Error('the publication failed');
      })
    ).toThrow('the publication failed');
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('admits nothing for a token that never was a decoding custody (forged)', () => {
    const scope = createOpenPhysicalScope();
    scope.decoding.set(Symbol('a'), 'a.png');
    const forged = Symbol('a');
    expect(runAsForegroundOwner(grant(forged), () => foregroundAdmits(scope))).toBe(false);
  });

  it('admits nothing for a token whose custody has ended (stale)', () => {
    const scope = createOpenPhysicalScope();
    const ended = Symbol('ended');
    const current = Symbol('current');
    scope.decoding.set(current, 'b.png');
    expect(runAsForegroundOwner(grant(ended), () => foregroundAdmits(scope))).toBe(false);
  });

  it('stops admitting at the moment the custody ends in the middle of the section', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    const other = Symbol('b');
    scope.decoding.set(token, 'a.png');
    scope.decoding.set(other, 'b.png');
    const seen: boolean[] = [];
    runAsForegroundOwner(grant(token), () => {
      seen.push(foregroundAdmits(scope));
      scope.decoding.delete(token);
      seen.push(foregroundAdmits(scope));
    });
    expect(seen).toEqual([true, false]);
  });

  it('admits for a nested section of the same custody, and when only the outer one is live', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    const seen: boolean[] = [];
    runAsForegroundOwner(grant(token), () => {
      runAsForegroundOwner(grant(token), () => seen.push(foregroundAdmits(scope)));
      runAsForegroundOwner(grant(Symbol('forged')), () => seen.push(foregroundAdmits(scope)));
      seen.push(foregroundAdmits(scope));
    });
    expect(seen).toEqual([true, true, true]);
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('admits nothing once the permission is revoked, though the custody still decodes: the logical and the physical end apart', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    let permitted = true;
    const seen: boolean[] = [];
    runAsForegroundOwner(
      grant(token, () => permitted),
      () => {
        seen.push(foregroundAdmits(scope));
        permitted = false;
        seen.push(foregroundAdmits(scope));
        seen.push(foregroundHolds(scope));
      }
    );
    // Asked when the action arrives, not when the section was entered; and the page is still held by the decode.
    expect(seen).toEqual([true, false, true]);
  });

  it('treats a permission whose question fails as one that does not hold', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    const failing = grant(token, () => {
      throw new Error('the question failed');
    });
    expect(runAsForegroundOwner(failing, () => foregroundAdmits(scope))).toBe(false);
  });

  it('lets another live permission admit when an outer one is revoked, and admits nothing when none holds', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    const seen: boolean[] = [];
    runAsForegroundOwner(
      grant(token, () => false),
      () => {
        seen.push(foregroundAdmits(scope));
        runAsForegroundOwner(grant(token), () => seen.push(foregroundAdmits(scope)));
      }
    );
    expect(seen).toEqual([false, true]);
  });

  it('does not carry across an await: only the synchronous part of the function is delegated', async () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('a');
    scope.decoding.set(token, 'a.png');
    const seen: boolean[] = [];
    await runAsForegroundOwner(grant(token), async () => {
      seen.push(foregroundAdmits(scope));
      await Promise.resolve();
      seen.push(foregroundAdmits(scope));
    });
    expect(seen).toEqual([true, false]);
  });
});

describe('who can reach the delegation', () => {
  /** Every production module under src: a test directory or a `*.test.*` / `*.spec.*` file is not one. */
  function productionModules(directory = 'src'): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productionModules(path);
      return /\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
    });
  }

  it('is entered by no production module but the lane that hands out the claim and the custody', () => {
    // A token is an unforgeable capability only as long as nothing else can pair one with this function: the page scope's
    // `decoding` map lists the live ones, so the one import of `runAsForegroundOwner` is the whole of the guarantee.
    const users = productionModules()
      .filter((path) => readFileSync(path, 'utf8').includes('runAsForegroundOwner'))
      .sort();
    expect(users).toEqual([
      join('src', 'contexts', 'foreground-authority.ts'),
      join('src', 'contexts', 'open-decode-lane.ts'),
    ]);
  });
});

describe('what a claim and a custody can enter', () => {
  let lane: OpenDecodeLane | undefined;
  afterEach(() => {
    lane?.unmount();
    lane = undefined;
  });

  /** A lane over `scope` whose decodes the test settles by hand. */
  function rig(scope: OpenPhysicalScope) {
    const results: Array<(value: ImageUploadResponse) => void> = [];
    lane = createOpenDecodeLane(
      () =>
        new Promise<ImageUploadResponse>((resolve) => {
          results.push(resolve);
        }),
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
      scope
    );
    return { lane, results };
  }

  async function claimFirst(scope: OpenPhysicalScope): Promise<OpenClaim> {
    const { lane: made, results } = rig(scope);
    let claim: OpenClaim | null = null;
    void made.enter(file('a.png'), () => true).then((granted) => (claim = granted));
    await flush();
    results[0](data('a.png'));
    await flush();
    expect(claim).not.toBeNull();
    return claim as unknown as OpenClaim;
  }

  it("a live claim's owner scope admits, and its custody is still decoding outside the scope", async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    expect(foregroundAdmits(scope)).toBe(false);
    expect(claim.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
    claim.release('refused');
  });

  it('a claim that is no longer live runs its function as anyone would, so a decode that holds the page refuses it', async () => {
    const scope = createOpenPhysicalScope();
    const first = await claimFirst(scope);
    first.release('refused');
    expect(scope.decoding.size).toBe(0);
    // Another command takes the custody and decodes.
    const results: Array<(value: ImageUploadResponse) => void> = [];
    const second = createOpenDecodeLane(
      () =>
        new Promise<ImageUploadResponse>((resolve) => {
          results.push(resolve);
        }),
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
      scope
    );
    void second.enter(file('b.png'), () => true);
    await flush();
    expect([...scope.decoding.values()]).toEqual(['b.png']);

    expect(first.runAsOwner(() => foregroundAdmits(scope))).toBe(false);
    second.unmount();
  });

  it('a claim of a lane that was torn down no longer admits', async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    lane!.unmount();
    // The decode is still physically running, and the claim is not live.
    expect(scope.decoding.size).toBe(1);
    expect(claim.isLive()).toBe(false);
    expect(claim.runAsOwner(() => foregroundAdmits(scope))).toBe(false);
  });

  it('a custody taken by `begin` admits its own publication, and a stale one does not', async () => {
    const scope = createOpenPhysicalScope();
    const { lane: made } = rig(scope);
    const hold = made.reserve()!;
    const custody = made.begin(hold, 'photo.png')!;
    expect(custody.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);

    custody();
    expect(scope.decoding.size).toBe(0);
    const next = made.reserve()!;
    const nextCustody = made.begin(next, 'other.png')!;
    expect(custody.runAsOwner(() => foregroundAdmits(scope))).toBe(false);
    expect(nextCustody.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    nextCustody();
  });
});
