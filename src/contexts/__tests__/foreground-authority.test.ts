import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { foregroundAdmits, foregroundHolds, StaleOwnerError } from '../foreground-authority.ts';
import {
  beginAcceptance,
  createOpenDecodeLane,
  isIssuedReceipt,
  type OpenClaim,
  type OpenDecodeLane,
} from '../open-decode-lane.ts';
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
/** The Store's acceptance in one step: open the publication, accept, close. */
const spend = (receipt: unknown): boolean => {
  const acceptance = beginAcceptance(receipt);
  if (!acceptance) return false;
  try {
    return acceptance.commit();
  } finally {
    acceptance.close();
  }
};

/** A custody the test took itself, as a lane does: the hold, then the decode. Returns the token only the test knows. */
function decoding(scope: OpenPhysicalScope, name: string): symbol {
  const token = Symbol(name);
  expect(scope.hold(token)).toBe(true);
  expect(scope.startDecoding(token, name)).toBe(true);
  return token;
}

describe('the decision', () => {
  it('admits everything while nothing decodes', () => {
    const scope = createOpenPhysicalScope();
    expect(foregroundHolds(scope)).toBe(false);
    expect(foregroundAdmits(scope)).toBe(true);
  });

  it('refuses while a custody decodes and nothing is delegated', () => {
    const scope = createOpenPhysicalScope();
    decoding(scope, 'a.png');
    expect(foregroundHolds(scope)).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('is a foreground owner from the reservation: no decode yet, but no independent write is admitted (PEMSG-7995)', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('asking');
    expect(scope.hold(token)).toBe(true);
    // The page is not decoding, so nothing is said to be opening a file; but the first admitted owner already owns the document.
    expect(foregroundHolds(scope)).toBe(false);
    expect(foregroundAdmits(scope)).toBe(false);
    scope.release(token);
    expect(foregroundAdmits(scope)).toBe(true);
  });

  it('admits inside the publication of the custody that decodes, and only while that function runs', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    let inside: boolean | undefined;
    const returned = scope.delegate(
      token,
      () => true,
      () => {
        inside = foregroundAdmits(scope);
        return 'done';
      }
    );
    expect(returned).toBe('done');
    expect(inside).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('ends the delegation when the function throws', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    expect(() =>
      scope.delegate(
        token,
        () => true,
        () => {
          throw new Error('the publication failed');
        }
      )
    ).toThrow('the publication failed');
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('admits nothing for a token that never was a decoding custody (forged)', () => {
    const scope = createOpenPhysicalScope();
    decoding(scope, 'a.png');
    expect(
      scope.delegate(
        Symbol('a'),
        () => true,
        () => foregroundAdmits(scope)
      )
    ).toBe(false);
  });

  it('admits nothing for a token whose custody has ended (stale)', () => {
    const scope = createOpenPhysicalScope();
    const ended = decoding(scope, 'a.png');
    scope.release(ended);
    decoding(scope, 'b.png');
    expect(
      scope.delegate(
        ended,
        () => true,
        () => foregroundAdmits(scope)
      )
    ).toBe(false);
  });

  it('stops admitting at the moment the custody ends in the middle of the section', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    const seen: boolean[] = [];
    scope.delegate(
      token,
      () => true,
      () => {
        seen.push(foregroundAdmits(scope));
        // The custody ends and another command's begins: the first no longer holds the page.
        scope.release(token);
        decoding(scope, 'b.png');
        seen.push(foregroundAdmits(scope));
      }
    );
    expect(seen).toEqual([true, false]);
  });

  it('takes a hold only while nothing else holds, and ends only the custody its own token names', () => {
    const scope = createOpenPhysicalScope();
    const first = decoding(scope, 'a.png');
    expect(scope.hold(Symbol('second'))).toBe(false);
    scope.release(Symbol('not the holder'));
    expect(scope.observe()).toMatchObject({ decoding: ['a.png'], reserved: 0 });
    scope.release(first);
    expect(scope.observe()).toMatchObject({ decoding: [], reserved: 0 });
    // A token that holds nothing cannot start a decode.
    expect(scope.startDecoding(first, 'again.png')).toBe(false);
    expect(scope.startDecoding(Symbol('never held'), 'x.png')).toBe(false);
    expect(scope.observe().decoding).toEqual([]);
  });

  it('admits for a nested section of the same custody, and refuses one that names another or a revoked grant (PEMSG-7900)', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    const seen: boolean[] = [];
    scope.delegate(
      token,
      () => true,
      () => {
        scope.delegate(
          token,
          () => true,
          () => seen.push(foregroundAdmits(scope))
        );
        scope.delegate(
          Symbol('forged'),
          () => true,
          () => seen.push(foregroundAdmits(scope))
        );
        scope.delegate(
          token,
          () => false,
          () => seen.push(foregroundAdmits(scope))
        );
        seen.push(foregroundAdmits(scope));
      }
    );
    expect(seen).toEqual([true, false, false, true]);
    expect(foregroundAdmits(scope)).toBe(false);
  });

  it('refuses writes after the custody ends inside its own section: nothing decoding is not a pass', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    const seen: boolean[] = [];
    scope.delegate(
      token,
      () => true,
      () => {
        seen.push(foregroundAdmits(scope));
        scope.release(token);
        seen.push(foregroundAdmits(scope));
      }
    );
    expect(seen).toEqual([true, false]);
    expect(foregroundAdmits(scope)).toBe(true);
  });

  it('admits nothing once the permission is revoked, though the custody still decodes: the logical and the physical end apart', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    let permitted = true;
    const seen: boolean[] = [];
    scope.delegate(
      token,
      () => permitted,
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
    const token = decoding(scope, 'a.png');
    expect(
      scope.delegate(
        token,
        () => {
          throw new Error('the question failed');
        },
        () => foregroundAdmits(scope)
      )
    ).toBe(false);
  });

  it('lets another live permission admit when an outer one is revoked, and admits nothing when none holds', () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    const seen: boolean[] = [];
    scope.delegate(
      token,
      () => false,
      () => {
        seen.push(foregroundAdmits(scope));
        scope.delegate(
          token,
          () => true,
          () => seen.push(foregroundAdmits(scope))
        );
      }
    );
    expect(seen).toEqual([false, true]);
  });

  it('does not carry across an await: only the synchronous part of the function is delegated', async () => {
    const scope = createOpenPhysicalScope();
    const token = decoding(scope, 'a.png');
    const seen: boolean[] = [];
    await scope.delegate(
      token,
      () => true,
      async () => {
        seen.push(foregroundAdmits(scope));
        await Promise.resolve();
        seen.push(foregroundAdmits(scope));
      }
    );
    expect(seen).toEqual([true, false]);
  });
});

describe('who can reach the delegation', () => {
  /** Every production module under src: a test directory or a `*.test.*` / `*.spec.*` file is not one. */
  function productionModules(directory = 'src'): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory())
        return entry.name === '__tests__' || entry.name === 'test' ? [] : productionModules(path);
      return /\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
    });
  }

  it('is entered by no production module but the lane that hands out the claim and the custody', () => {
    // A token is an unforgeable capability only as long as nothing shows one and nothing else pairs one with this function: the page
    // scope lists no key and the lane keeps its tokens to itself, so the one call of `delegate` is the whole of the guarantee.
    // Only a module that holds the page scope can call it (another module's own `delegate` is not this one).
    const users = productionModules()
      .filter((path) => !path.endsWith('open-physical-scope.ts'))
      .filter((path) => {
        const source = readFileSync(path, 'utf8');
        return source.includes('open-physical-scope') && /\.delegate\(/.test(source);
      })
      .sort();
    expect(users).toEqual([join('src', 'contexts', 'open-decode-lane.ts')]);
  });

  it('is imported by ambient modules only for its read-only view, never for the scope that can take or give back the page', () => {
    // Nothing is aliased or re-exported to reach the whole scope: a module outside the three that hold it may import only the read-only
    // view and the heavy-work types and ports, so a new importer of anything else is a decision, not an accident.
    const holders = [
      join('src', 'contexts', 'editor-authority.ts'),
      join('src', 'contexts', 'open-decode-lane.ts'),
      join('src', 'contexts', 'useFile.tsx'),
    ];
    const readOnly = new Set([
      'pageView',
      'PageView',
      'HeavyRelease',
      'HeavyResource',
      'beginHeavyResource',
      'isCurrentHeavyResource',
    ]);
    const stray: string[] = [];
    const seen: string[] = [];
    for (const path of productionModules()) {
      if (path.endsWith('open-physical-scope.ts') || holders.includes(path)) continue;
      const source = readFileSync(path, 'utf8');
      // A namespace, default or side-effect import names nothing a list could check, so it is refused outright.
      if (/from\s+['"][^'"]*open-physical-scope(?:\.ts)?['"]/.test(source)) {
        seen.push(path);
        const named = [
          ...source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"][^'"]*open-physical-scope(?:\.ts)?['"]/g),
        ];
        if (named.length === 0) stray.push(`${path}: not a named import`);
        for (const [, list] of named) {
          for (const entry of list!.split(',')) {
            const name = entry
              .trim()
              .replace(/^type\s+/, '')
              .split(/\s+as\s+/)[0]!
              .trim();
            if (name && !readOnly.has(name)) stray.push(`${path}: ${name}`);
          }
        }
      }
    }
    // The scan saw what it is about: the Store asks the page through its read-only view.
    expect(seen).toContain(join('src', 'contexts', 'StoreContext.tsx'));
    expect(stray).toEqual([]);
  });

  it('hands the whole page scope, with its custody and topology mutators, only to the lane and the authority that take it', () => {
    // Everyone else asks the page through its read-only view, so a hook or a component cannot take or give back the page.
    const users = productionModules()
      .filter((path) => !path.endsWith('open-physical-scope.ts'))
      .filter((path) => /\bopenPhysicalScope\b/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(users).toEqual(
      [
        join('src', 'contexts', 'editor-authority.ts'),
        join('src', 'contexts', 'open-decode-lane.ts'),
        join('src', 'contexts', 'useFile.tsx'),
      ].sort()
    );
  });

  it('opens a release phase that outlives a scope only in the Store, whose dispatch closes it in a finally', () => {
    // A phase only denies, but one that is never closed denies for good: every other module runs its callbacks inside `runRelease`,
    // which closes in a `finally`, so a new caller of `beginRelease` is a decision about who closes it, not an accident.
    const users = productionModules()
      .filter((path) => !path.endsWith('open-physical-scope.ts'))
      .filter((path) => /\bbeginRelease\(/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(users).toEqual([join('src', 'contexts', 'StoreContext.tsx')]);
  });

  it('takes the page for a semantic command only through the editor authority, and lets nothing call itself optional yet', () => {
    // An operation waits for heavy work that said it was optional, so who may say so is a decision, and each caller is a reviewed
    // one. The photo thumbnail holds the page only while its copy and encode start, so nothing ever waits on it (PEWORK-2228);
    // the Store's background presentation joins in the increment that gives it a reason to.
    const operations = productionModules()
      .filter((path) => !path.endsWith('open-physical-scope.ts'))
      .filter((path) => /\bholdOperation\(/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(operations).toEqual([join('src', 'contexts', 'editor-authority.ts')]);
    const optional = productionModules()
      .filter((path) => !path.endsWith('open-physical-scope.ts'))
      .filter((path) => /\boptional:\s*true\b/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(optional).toEqual([join('src', 'components', 'PhotoCarousel', 'photoThumbnail.ts')]);
  });

  it('lets a command write for itself only through a permit that the editor authority gives, and the Store alone takes it', () => {
    // A permit is the one exact write a command that holds the page may make while every other write is refused. Only the Store's
    // gate spends one, and nothing outside the authority gives one yet: the command object that will is a reviewed addition.
    const spenders = productionModules()
      .filter((path) => /\btakePermit\(/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(spenders).toEqual(
      [join('src', 'contexts', 'StoreContext.tsx'), join('src', 'contexts', 'editor-authority.ts')].sort()
    );
    const givers = productionModules()
      .filter((path) => !path.endsWith('editor-authority.ts'))
      .filter((path) => /(?<!take)\bpermit\(/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(givers).toEqual([]);
    // The authority's one giving function is exported for the writers, so it is named by those alone (the document writers of the
    // hooks, and the Store's own History command): a module that called it would be a second route to a permit, with no operation of
    // its own behind it.
    const callers = productionModules()
      .filter((path) => /\bsubmitOwnWrite\b/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(callers).toEqual(
      [
        join('src', 'contexts', 'StoreContext.tsx'),
        join('src', 'contexts', 'editor-authority.ts'),
        join('src', 'contexts', 'useLayer.ts'),
      ].sort()
    );
  });

  it('spends a result receipt only in the Store, at the commit that publishes the file', () => {
    // The import asks a receipt and carries it; nothing but the Store's replacement can accept a result. Any mention of the opener,
    // however it is imported or re-exported, is a use of it.
    const spenders = productionModules()
      .filter((path) => !path.endsWith('open-decode-lane.ts'))
      .filter((path) => /\bbeginAcceptance\b/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(spenders).toEqual([join('src', 'contexts', 'StoreContext.tsx')]);
    // A blanket re-export would hand the opener on without naming it, so no module re-exports the lane.
    const reExporters = productionModules().filter((path) =>
      /export\s*\*\s*(?:as\s+\w+\s*)?from\s*['"][^'"]*open-decode-lane/.test(readFileSync(path, 'utf8'))
    );
    expect(reExporters).toEqual([]);
  });

  it('proves an append backing only for the append that publishes it', () => {
    // `claimAppendBacking` is one-shot: any other holder of a charge, an owner and a bitmap that asked would spend it, and the real
    // publisher would then be refused. Only the append itself (and the module that issues the proof) names it.
    const claimers = productionModules()
      .filter((path) => /\bclaimAppendBacking\b/.test(readFileSync(path, 'utf8')))
      .sort();
    expect(claimers).toEqual([join('src', 'contexts', 'append-admission.ts'), join('src', 'contexts', 'useLayer.ts')]);
    // A blanket re-export would hand the claim on without naming it.
    const reExporters = productionModules().filter((path) =>
      /export\s*\*\s*(?:as\s+\w+\s*)?from\s*['"][^'"]*append-admission/.test(readFileSync(path, 'utf8'))
    );
    expect(reExporters).toEqual([]);
  });

  it('is never made by a helper that exists for tests, outside the tests', () => {
    // The helpers the scope itself exports for tests: any other module's own reset for its tests is its business, not the page's.
    const scopeSource = readFileSync(join('src', 'contexts', 'open-physical-scope.ts'), 'utf8');
    const helpers = [...scopeSource.matchAll(/export\s+(?:function|const)\s+(\w*ForTests)\b/g)].map(
      (match) => match[1]!
    );
    expect(helpers.length).toBeGreaterThan(0);
    const users = productionModules()
      .filter((path) => !path.endsWith('open-physical-scope.ts'))
      .filter((path) => {
        const source = readFileSync(path, 'utf8');
        return helpers.some((name) => new RegExp(`\\b${name}\\b`).test(source));
      })
      .sort();
    expect(users).toEqual([]);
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

  it("a result receipt is its claim's alone, admits while that claim lives, and is spent only by the Store's commit", async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    const { receipt } = claim;
    expect(isIssuedReceipt(receipt)).toBe(true);
    expect(receipt.data).toBe(claim.data);
    expect(Object.keys(receipt).sort()).toEqual(['accepted', 'admits', 'bound', 'data']);
    // The delegation of the claim runs under its receipt, and nothing else's.
    expect(claim.runAsOwner(() => scope.runningResult())).toBe(receipt);
    expect(scope.runningResult()).toBeNull();
    // Asking spends nothing; a look-alike has no spender.
    expect(receipt.admits()).toBe(true);
    expect(receipt.admits()).toBe(true);
    expect(isIssuedReceipt({ ...receipt })).toBe(false);
    expect(spend({ ...receipt })).toBe(false);
    expect(spend(undefined)).toBe(false);
    expect(receipt.accepted()).toBe(false);
    // The Store's commit: once.
    expect(spend(receipt)).toBe(true);
    expect(receipt.accepted()).toBe(true);
    expect(receipt.admits()).toBe(false);
    expect(spend(receipt)).toBe(false);
    expect(receipt.bound()).toBe(true);
    claim.release('accepted');
    expect(receipt.bound()).toBe(false);
  });

  it('a result accepted by the Store is never freed by a release that says it was refused, and an unaccepted one is freed once', async () => {
    const scope = createOpenPhysicalScope();
    const accepted = await claimFirst(scope);
    const kept = vi.fn();
    (accepted.data as { image: unknown }).image = { removeAttribute: kept, width: 1, height: 1 };
    expect(spend(accepted.receipt)).toBe(true);
    accepted.release('refused');
    expect(kept).not.toHaveBeenCalled();
    expect(scope.observe().decoding).toEqual([]);

    const refused = await claimFirst(scope);
    const freed = vi.fn();
    (refused.data as { image: unknown }).image = { removeAttribute: freed, width: 1, height: 1 };
    refused.release('refused');
    refused.release('refused');
    expect(freed).toHaveBeenCalledTimes(1);
  });

  it('a receipt of a claim that ended before the commit admits nothing and is not spent by it', async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    const { receipt } = claim;
    claim.release('refused');
    expect(receipt.admits()).toBe(false);
    expect(receipt.bound()).toBe(false);
    expect(spend(receipt)).toBe(false);
    expect(receipt.accepted()).toBe(false);
  });

  it('opens one publication at a time, and a closed one accepts nothing', async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    const first = beginAcceptance(claim.receipt);
    expect(first).not.toBeNull();
    expect(beginAcceptance(claim.receipt)).toBeNull();
    first?.close();
    first?.close();
    expect(claim.receipt.accepted()).toBe(false);
    expect(first?.commit()).toBe(false);
    // A publication that accepted nothing leaves the claim as it was: another may open and accept.
    expect(spend(claim.receipt)).toBe(true);
    claim.release('accepted');
  });

  it('makes a release asked during the publication once, when it closes, and the first one asked counts', async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    const freed = vi.fn();
    (claim.data as { image: unknown }).image = { removeAttribute: freed, width: 1, height: 1 };
    const acceptance = beginAcceptance(claim.receipt);
    claim.release('refused');
    claim.release('accepted');
    expect(claim.isLive()).toBe(true);
    expect(freed).not.toHaveBeenCalled();
    acceptance?.close();
    expect(claim.isLive()).toBe(false);
    expect(freed).toHaveBeenCalledTimes(1);
    expect(scope.observe().decoding).toEqual([]);
  });

  it('accepts at the commit even when a release was asked inside the publication, and then frees nothing', async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    const freed = vi.fn();
    (claim.data as { image: unknown }).image = { removeAttribute: freed, width: 1, height: 1 };
    const acceptance = beginAcceptance(claim.receipt);
    claim.release('refused');
    expect(acceptance?.commit()).toBe(true);
    acceptance?.close();
    expect(claim.receipt.accepted()).toBe(true);
    expect(freed).not.toHaveBeenCalled();
    expect(claim.isLive()).toBe(false);
  });

  it('a reservation writes as its own owner while it holds, nobody else does, and a given-back hold runs nothing (a New decodes nothing)', () => {
    const scope = createOpenPhysicalScope();
    const { lane: made } = rig(scope);
    const reservation = made.reserve()!;
    expect(foregroundAdmits(scope)).toBe(false);
    let inside: boolean | undefined;
    expect(reservation.runAsOwner(() => (inside = foregroundAdmits(scope)))).toBe(true);
    expect(inside).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
    reservation.release();
    const run = vi.fn();
    expect(() => reservation.runAsOwner(run)).toThrow(StaleOwnerError);
    expect(run).not.toHaveBeenCalled();
    expect(foregroundAdmits(scope)).toBe(true);
  });

  it("a live claim's owner scope admits, and its custody is still decoding outside the scope", async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    expect(foregroundAdmits(scope)).toBe(false);
    expect(claim.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);
    claim.release('refused');
  });

  it('a claim that is no longer live runs nothing, whether a decode holds the page or the editor is idle', async () => {
    const scope = createOpenPhysicalScope();
    const first = await claimFirst(scope);
    first.release('refused');
    expect(scope.observe().decoding.length).toBe(0);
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
    expect(scope.observe().decoding).toEqual(['b.png']);

    const ran = vi.fn(() => foregroundAdmits(scope));
    expect(() => first.runAsOwner(ran)).toThrow(StaleOwnerError);
    expect(ran).not.toHaveBeenCalled();
    // Idle, a stale claim is not admitted as anyone would be: its publication is not made at all (PEMSG-7819).
    second.unmount();
    expect(() => first.runAsOwner(ran)).toThrow(StaleOwnerError);
    expect(ran).not.toHaveBeenCalled();
  });

  it('a claim of a lane that was torn down no longer admits', async () => {
    const scope = createOpenPhysicalScope();
    const claim = await claimFirst(scope);
    lane!.unmount();
    // The decode is still physically running, and the claim is not live.
    expect(scope.observe().decoding.length).toBe(1);
    expect(claim.isLive()).toBe(false);
    const ran = vi.fn(() => foregroundAdmits(scope));
    expect(() => claim.runAsOwner(ran)).toThrow(StaleOwnerError);
    expect(ran).not.toHaveBeenCalled();
  });

  it('a custody taken by `begin` admits its own publication, and a stale one does not', async () => {
    const scope = createOpenPhysicalScope();
    const { lane: made } = rig(scope);
    const hold = made.reserve()!;
    const custody = made.begin(hold, 'photo.png')!;
    expect(custody.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    expect(foregroundAdmits(scope)).toBe(false);

    custody();
    expect(scope.observe().decoding.length).toBe(0);
    const next = made.reserve()!;
    const nextCustody = made.begin(next, 'other.png')!;
    const ran = vi.fn(() => foregroundAdmits(scope));
    expect(() => custody.runAsOwner(ran)).toThrow(StaleOwnerError);
    expect(ran).not.toHaveBeenCalled();
    expect(nextCustody.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    nextCustody();
  });
});
