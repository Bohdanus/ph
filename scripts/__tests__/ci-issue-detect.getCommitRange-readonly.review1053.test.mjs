/**
 * WHERE: scripts/__tests__/ci-issue-detect.getCommitRange-readonly.review1053.test.mjs (new file).
 * TOUCHES: git, and the filesystem, ONLY inside a fresh mkdtemp directory created by the existing fixture helper
 * (`makeRepo`, os.tmpdir()); it reads the files of that directory and removes it. No hooks, no network, no
 * repository checkout files.
 *
 * PEWORK-1053 independent review. PEWORK-1053 builds ONE five-commit repository in `beforeAll` and shares it between the
 * six `getCommitRange` tests, which is only sound while every one of those tests (and the code they call) only READS
 * the repository. Nothing in the suite states that property, so the first future test or helper change that writes
 * (a ref, the index, a bisect state, a gc) would silently leak into the five tests that run after it, in file order.
 * This file pins the property at its source: every operation the shared-fixture tests perform leaves the repository
 * byte-identical (paths, sizes, sha1 of every file under the directory, `.git` included), in either order and twice.
 *
 * Passes at HEAD 77b23dff8. Fails if `getCommitRangeMetadata` / `assertBisectRange` / `getCommitHistory` start to write to
 * the repository (proved with a mutant that adds `git update-ref` to `getCommitRangeMetadata`).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getCommitHistory, getCommitRange, getCommitRangeMetadata } from '../ci-issue-detect.mjs';
import { makeRepo, removeDir } from './fixtures/ci-temp-repo.mjs';

/** Every path under `root` with its size and content hash. Modification times are left out on purpose. */
function snapshot(root) {
  const rows = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const info = statSync(full);
      const rel = relative(root, full).split('\\').join('/');
      if (info.isDirectory()) {
        rows.push(`D ${rel}`);
        walk(full);
      } else {
        rows.push(`F ${rel} ${info.size} ${createHash('sha1').update(readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return rows;
}

describe('the commit-range fixture stays read-only under every getCommitRange operation (PEWORK-1053 review)', () => {
  let repo;
  beforeAll(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
  }, 120_000);
  afterAll(() => {
    if (repo) removeDir(repo.dir);
  });

  const refused = (fn) => () => {
    expect(fn).toThrow();
  };
  const operations = () => [
    () => getCommitRange(repo.shas[0], repo.shas[4], { cwd: repo.dir }),
    refused(() => getCommitRange('f'.repeat(40), repo.shas[4], { cwd: repo.dir })),
    refused(() => getCommitRange(repo.shas[0], 'f'.repeat(40), { cwd: repo.dir })),
    refused(() => getCommitRange(repo.shas[4], repo.shas[0], { cwd: repo.dir })),
    refused(() => getCommitRange(repo.shas[3], repo.shas[3], { cwd: repo.dir })),
    () => getCommitRangeMetadata(repo.shas[0], repo.shas[2], { cwd: repo.dir }),
    () => getCommitHistory(repo.shas[4], { cwd: repo.dir }),
  ];

  it.each([
    { order: 'in file order', reverse: false },
    { order: 'in reverse order', reverse: true },
  ])('leaves every file under the repository byte-identical $order, run twice', ({ reverse }) => {
    const before = snapshot(repo.dir);
    expect(before.some((row) => row.startsWith('F .git/HEAD '))).toBe(true); // the snapshot really covers .git
    const list = operations();
    for (let pass = 0; pass < 2; pass++) for (const operation of reverse ? [...list].reverse() : list) operation();
    expect(snapshot(repo.dir)).toEqual(before);
  });

  it('gives the same answers however often and in whatever order it is asked (no state carried between calls)', () => {
    const first = getCommitRangeMetadata(repo.shas[0], repo.shas[4], { cwd: repo.dir });
    getCommitHistory(repo.shas[4], { cwd: repo.dir });
    expect(() => getCommitRange(repo.shas[4], repo.shas[0], { cwd: repo.dir })).toThrow(/not an ancestor/);
    expect(getCommitRangeMetadata(repo.shas[0], repo.shas[4], { cwd: repo.dir })).toEqual(first);
    expect(first.map((commit) => commit.sha)).toEqual(repo.shas.slice(1));
  });
});
