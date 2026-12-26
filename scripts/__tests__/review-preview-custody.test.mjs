import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewPreviewCustody, untrackedDigest } from '../lib/review-preview-custody.mjs';

vi.setConfig({ testTimeout: 30_000 });

const roots = [];
function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        GIT_CONFIG_NOSYSTEM: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  ).trim();
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'review-custody-'));
  roots.push(root);
  const repo = join(root, 'repo');
  git(root, 'init', '-b', 'main', repo);
  writeFileSync(join(repo, 'base.txt'), 'base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  const mainSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-c', 'source');
  writeFileSync(join(repo, 'source.txt'), 'source');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'source');
  const sourceSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', 'main');
  const checkout = join(root, 'review');
  git(repo, 'worktree', 'add', '--detach', checkout, mainSha);
  git(checkout, 'merge', '--no-ff', '--no-commit', 'source');
  return { owner: 'fixture-owner', repo, checkout, sourceRef: 'refs/heads/source', sourceSha, mainSha };
}
function snapshot(f) {
  const dir = git(f.checkout, 'rev-parse', '--absolute-git-dir');
  return ['index', 'MERGE_HEAD', 'HEAD'].map((name) => readFileSync(join(dir, name)).toString('hex'));
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('read-only review preview custody', () => {
  it('receipts a prepared merge without changing its index or markers', () => {
    const f = fixture();
    const before = snapshot(f);
    const receipt = reviewPreviewCustody(f);
    expect(receipt.status).toBe('receipt-complete');
    expect(receipt.merge.heads).toEqual([f.sourceSha]);
    expect(receipt.indexTree).toBe(git(f.checkout, 'write-tree'));
    expect(receipt.inventory).toContainEqual({ kind: 'tracked', xy: 'A.', path: 'source.txt' });
    expect(snapshot(f)).toEqual(before);
  });

  it('flags dirty and untracked entries without returning their contents', () => {
    const f = fixture();
    writeFileSync(join(f.checkout, 'base.txt'), 'private changed content');
    writeFileSync(join(f.checkout, 'extra.txt'), 'private untracked content');
    const before = snapshot(f);
    const receipt = reviewPreviewCustody(f);
    expect(receipt.status).toBe('owner-intervention');
    expect(receipt.issues).toContain('worktree-not-clean');
    expect(receipt.untrackedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(receipt)).not.toContain('private untracked content');
    expect(snapshot(f)).toEqual(before);
  });

  it.each(['--assume-unchanged', '--skip-worktree'])(
    'refuses a hidden modified file with %s without touching the index',
    (flag) => {
      const f = fixture();
      git(f.checkout, 'update-index', flag, 'base.txt');
      writeFileSync(join(f.checkout, 'base.txt'), 'hidden private change');
      const before = snapshot(f);
      const receipt = reviewPreviewCustody(f);
      expect(receipt.status).toBe('owner-intervention');
      expect(receipt.issues).toContain('index-visibility-unsupported');
      expect(readFileSync(join(f.checkout, 'base.txt'), 'utf8')).toBe('hidden private change');
      expect(snapshot(f)).toEqual(before);
    }
  );

  it('rejects moved pins, unregistered paths and missing merge markers', () => {
    const f = fixture();
    const wrongPin = reviewPreviewCustody({ ...f, sourceSha: f.mainSha }).issues;
    expect(wrongPin).toEqual(['source-ref-mismatch', 'merge-target-mismatch']);
    expect(reviewPreviewCustody({ ...f, checkout: join(f.checkout, 'missing') }).status).toBe('unknown');
    expect(reviewPreviewCustody({ ...f, checkout: f.repo }).issues).toContain('merge-head-absent');
  });

  it('does not certify a conflicted index', () => {
    const f = fixture();
    git(f.checkout, 'merge', '--abort');
    writeFileSync(join(f.checkout, 'base.txt'), 'other');
    git(f.checkout, 'add', '.');
    git(f.checkout, 'commit', '-m', 'diverge');
    git(f.repo, 'switch', 'source');
    writeFileSync(join(f.repo, 'base.txt'), 'source change');
    git(f.repo, 'add', '.');
    git(f.repo, 'commit', '-m', 'conflicting source');
    const sourceSha = git(f.repo, 'rev-parse', 'source');
    expect(() => git(f.checkout, 'merge', '--no-ff', '--no-commit', 'source')).toThrow();
    const receipt = reviewPreviewCustody({ ...f, sourceSha });
    expect(receipt.indexTree).toBeNull();
    expect(receipt.issues).toContain('index-conflicted');
  });

  const OLD = 1_000_000_000;
  const gitDir = (f) => git(f.checkout, 'rev-parse', '--absolute-git-dir');
  const localInfo = (f, name, text) => {
    mkdirSync(join(f.repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(f.repo, '.git', 'info', name), text);
  };

  it('does not refresh the index when only a timestamp changed', () => {
    const f = fixture();
    utimesSync(join(f.checkout, 'base.txt'), OLD, OLD);
    const before = snapshot(f);
    expect(reviewPreviewCustody(f).status).toBe('receipt-complete');
    expect(snapshot(f)).toEqual(before);
  });

  it('never runs a configured clean filter and still sees the edit it would hide', () => {
    const f = fixture();
    const ran = join(f.repo, '..', 'filter-ran');
    git(f.repo, 'config', 'filter.x=y.clean', `touch '${ran}'; printf base`);
    localInfo(f, 'attributes', 'base.txt filter=x=y\n');
    writeFileSync(join(f.checkout, 'base.txt'), 'edit');
    expect(reviewPreviewCustody(f).issues).toContain('worktree-not-clean');
    expect(existsSync(ran)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('sees a mode change hidden by core.fileMode', () => {
    const f = fixture();
    git(f.repo, 'config', 'core.fileMode', 'false');
    chmodSync(join(f.checkout, 'base.txt'), 0o755);
    expect(reviewPreviewCustody(f).issues).toContain('worktree-not-clean');
  });

  it.skipIf(process.platform === 'win32')('sees a same-size edit hidden by core.trustctime', async () => {
    const f = fixture();
    const path = join(f.checkout, 'base.txt');
    utimesSync(path, OLD, OLD);
    git(f.checkout, 'update-index', '--refresh');
    git(f.repo, 'config', 'core.trustctime', 'false');
    // Some Git builds compare ctime in whole seconds.
    await new Promise((done) => setTimeout(done, 1_100));
    writeFileSync(path, 'evil');
    utimesSync(path, OLD, OLD);
    expect(reviewPreviewCustody(f).issues).toContain('worktree-not-clean');
  });

  it('blocks on files hidden by local rules and discloses other ignored files', () => {
    const f = fixture();
    writeFileSync(join(f.checkout, '.gitignore'), 'shared.txt\n');
    git(f.checkout, 'add', '.gitignore');
    writeFileSync(join(f.checkout, 'shared.txt'), 'x');
    const shared = reviewPreviewCustody(f);
    expect(shared.status).toBe('receipt-complete');
    expect(shared.ignored).toEqual(['shared.txt']);
    localInfo(f, 'exclude', 'local.txt\n');
    writeFileSync(join(f.checkout, 'local.txt'), 'x');
    const local = reviewPreviewCustody(f);
    expect(local.issues).toContain('locally-hidden-files');
    expect(local.ignored).toEqual(['local.txt', 'shared.txt']);
  });

  it('refuses a split index before Git can touch its shared file', () => {
    const f = fixture();
    git(f.checkout, 'update-index', '--split-index');
    const shared = join(
      gitDir(f),
      readdirSync(gitDir(f)).find((name) => name.startsWith('sharedindex.'))
    );
    utimesSync(shared, OLD, OLD);
    expect(reviewPreviewCustody(f).issues).toEqual(['split-index-unsupported']);
    expect(statSync(shared).mtimeMs).toBe(OLD * 1000);
  });

  it('refuses gitlinks, whose dirt can be hidden and whose filters are not controlled', () => {
    const f = fixture();
    git(f.checkout, 'update-index', '--add', '--cacheinfo', `160000,${f.mainSha},sub`);
    expect(reviewPreviewCustody(f).issues).toEqual(['gitlink-unsupported']);
  });

  it('flags another operation marker and a held index lock', () => {
    const f = fixture();
    writeFileSync(join(gitDir(f), 'CHERRY_PICK_HEAD'), f.sourceSha + '\n');
    writeFileSync(join(gitDir(f), 'index.lock'), '');
    expect(reviewPreviewCustody(f).issues).toEqual(expect.arrayContaining(['other-operation-present', 'index-locked']));
  });

  it('does not fetch missing objects in a partial clone', () => {
    const f = fixture();
    git(f.repo, 'config', 'uploadpack.allowFilter', 'true');
    git(f.repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const clone = join(f.repo, '..', 'partial');
    git(f.repo, 'clone', '--filter=blob:none', '--no-checkout', pathToFileURL(f.repo).href, clone);
    git(clone, 'branch', 'source', 'origin/source');
    git(clone, 'read-tree', f.sourceSha);
    writeFileSync(join(clone, '.git', 'MERGE_HEAD'), f.sourceSha + '\n');
    const before = git(clone, 'count-objects', '-v');
    expect(reviewPreviewCustody({ ...f, checkout: clone }).status).toBe('unknown');
    expect(git(clone, 'count-objects', '-v')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('never hashes through a symlinked parent directory', () => {
    const f = fixture();
    symlinkSync(f.repo, join(f.checkout, 'link'));
    expect(untrackedDigest(f.checkout, [{ kind: 'untracked', path: 'link/base.txt' }])).toBeNull();
  });

  it('names an owner action for every issue and never vouches for the merge result', () => {
    const f = fixture();
    expect(reviewPreviewCustody(f)).toMatchObject({ mergeResult: 'not-verified', checklist: [] });
    expect(reviewPreviewCustody({ ...f, owner: undefined }).issues).toEqual(['owner-not-named']);
    writeFileSync(join(f.checkout, 'extra.txt'), 'x');
    const receipt = reviewPreviewCustody(f);
    expect(receipt.checklist).toEqual([
      { owner: 'fixture-owner', issue: 'worktree-not-clean', action: expect.stringMatching(/\w/) },
    ]);
  });

  it('refuses a filter whose name cannot be disabled exactly', () => {
    const f = fixture();
    const ran = join(f.repo, '..', 'filter-ran');
    const config = join(f.repo, '.git', 'config');
    const raw = (text) => Buffer.from(text, 'latin1');
    const section = raw(`[filter "\xffx"]\n\tclean = "touch '${ran}'; printf base"\n`);
    writeFileSync(config, Buffer.concat([readFileSync(config), section]));
    localInfo(f, 'attributes', raw('base.txt filter=\xffx\n'));
    writeFileSync(join(f.checkout, 'base.txt'), 'evil');
    // Git on Windows fails to read the undecodable name at all, which is refused one step earlier.
    const refusal = process.platform === 'win32' ? 'unreadable-git-state' : 'filter-name-unsupported';
    expect(reviewPreviewCustody(f).issues).toEqual([refusal]);
    expect(existsSync(ran)).toBe(false);
  });

  it('blocks when the owner edit survives only in the merge autostash', () => {
    const f = fixture();
    git(f.checkout, 'merge', '--abort');
    writeFileSync(join(f.checkout, 'base.txt'), 'owner edit');
    git(f.checkout, 'merge', '--autostash', '--no-ff', '--no-commit', 'source');
    expect(existsSync(join(gitDir(f), 'MERGE_AUTOSTASH'))).toBe(true);
    expect(reviewPreviewCustody(f).issues).toEqual(['merge-autostash-present']);
  });

  it.skipIf(process.platform === 'win32')('sees a symlink replaced by a file under core.symlinks=false', () => {
    const f = fixture();
    const link = join(f.checkout, 'link');
    symlinkSync('base.txt', link);
    git(f.checkout, 'add', 'link');
    git(f.repo, 'config', 'core.symlinks', 'false');
    rmSync(link);
    writeFileSync(link, 'base.txt');
    expect(reviewPreviewCustody(f).issues).toContain('worktree-not-clean');
  });

  it.each(['ident', 'working-tree-encoding=UTF-16'])('refuses content converted by %s', (attribute) => {
    const f = fixture();
    localInfo(f, 'attributes', `id.txt ${attribute}\n`);
    const path = join(f.checkout, 'id.txt');
    const encoding = attribute === 'ident' ? 'utf8' : 'utf16le';
    writeFileSync(path, Buffer.from('\ufeff$Id: aaaa $\n', encoding));
    git(f.checkout, 'add', 'id.txt');
    writeFileSync(path, Buffer.from('\ufeff$Id: evil $\n', encoding));
    expect(reviewPreviewCustody(f).issues).toContain('content-conversion-unsupported');
  });

  it.skipIf(process.platform === 'win32')('inventories special files that Git status omits', () => {
    const f = fixture();
    mkdirSync(join(f.checkout, 'dir'));
    execFileSync('mkfifo', [join(f.checkout, 'dir', 'pipe')]);
    const receipt = reviewPreviewCustody(f);
    expect(receipt.issues).toEqual(['worktree-not-clean']);
    expect(receipt.inventory).toContainEqual({ kind: 'special', path: 'dir/pipe' });
  });
});
