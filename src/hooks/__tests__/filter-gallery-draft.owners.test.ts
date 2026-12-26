/**
 * Whether a registered draft owner counts as holding a draft decides whether a photo can be left, added to or closed.
 * An owner that says nothing (a Filter dialog, a held Smudge) holds one for as long as it is registered; an owner that
 * says it holds none (an open gallery with no filter in it) does not, and follows what it says from then on.
 *
 * Fails if: the default for an owner without an answer becomes "no draft", or an owner's own answer is ignored.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  hasFilterGalleryDraftOwners,
  registerFilterGalleryDraftOwner,
  type FilterGalleryDraftOwner,
} from '../filter-gallery-draft.ts';

const unregister: (() => void)[] = [];

function register(owner: Partial<FilterGalleryDraftOwner>) {
  const full: FilterGalleryDraftOwner = {
    discard: () => undefined,
    preview: () => null,
    ...owner,
  };
  const end = registerFilterGalleryDraftOwner(full);
  unregister.push(end);
  return end;
}

afterEach(() => {
  for (const end of unregister.splice(0)) end();
});

describe('hasFilterGalleryDraftOwners', () => {
  it('is false with nothing registered', () => {
    expect(hasFilterGalleryDraftOwners()).toBe(false);
  });

  it('is true for an owner that gives no answer, for as long as it is registered', () => {
    const end = register({});
    expect(hasFilterGalleryDraftOwners()).toBe(true);
    end();
    expect(hasFilterGalleryDraftOwners()).toBe(false);
  });

  it('follows the answer of an owner that gives one', () => {
    let holds = false;
    register({ holdsDraft: () => holds });
    expect(hasFilterGalleryDraftOwners()).toBe(false);
    holds = true;
    expect(hasFilterGalleryDraftOwners()).toBe(true);
    holds = false;
    expect(hasFilterGalleryDraftOwners()).toBe(false);
  });

  it('is true when any one of several owners holds a draft', () => {
    register({ holdsDraft: () => false });
    register({ holdsDraft: () => false });
    expect(hasFilterGalleryDraftOwners()).toBe(false);
    register({ holdsDraft: () => true });
    expect(hasFilterGalleryDraftOwners()).toBe(true);
  });
});
