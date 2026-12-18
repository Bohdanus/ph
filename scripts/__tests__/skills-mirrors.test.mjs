import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/skill-sync-manifest.json'), 'utf8'));
const projectRoots = ['.agents/skills', '.github/skills', '.kilo/skills'];

function canonicalFiles(name, assets = []) {
  return [
    { path: 'SKILL.md', source: join(REPO_ROOT, '.skills', `${name}.md`) },
    ...assets.map((asset) => ({
      path: asset,
      source: join(REPO_ROOT, '.skills', name, ...asset.split('/')),
    })),
  ];
}

describe('tracked runtime skill mirrors', () => {
  it('uses the documented host-specific skill groups and destination matrix', () => {
    const groups = Object.fromEntries(
      ['codexOnly', 'codexKiloNative', 'copilotNative', 'kiloOnly', 'retired', 'shared'].map((group) => [
        group,
        manifest.skills
          .filter((entry) => entry.group === group)
          .map((entry) => entry.name)
          .sort(),
      ])
    );
    expect(groups).toEqual({
      codexOnly: [],
      codexKiloNative: ['photoshop-tool-creation'],
      copilotNative: ['copilot-subagent-launch'],
      kiloOnly: [
        'e2e-hardening-cron',
        'free-model-chat-sweep',
        'overnight-sweep',
        'parallel-test-hardening',
        'pipeline-health',
      ],
      shared: [
        'adr-tracking',
        'agent-chat-archaeology',
        'broad-test-improvement',
        'chat-history-query',
        'chat-loose-end-scan',
        'ci-failure-mitigation',
        'claude-code-chat-history',
        'claude-desktop',
        'codex-chat-history',
        'copilot-chat-history',
        'e2e-hardening-overnight',
        'free-model-agent-rotation',
        'hard-merge',
        'kilo-chat-history',
        'main-branch-sync',
        'merge-preparation-research',
        'root-checkout-cleanup',
        'stale-worktree-reclaim',
        'worktree-merge-harvest',
      ],
      retired: ['notion-pool-work'],
    });
    expect(manifest.groups).toEqual({
      shared: { project: ['.agents/skills'], user: ['.agents/skills'] },
      copilotNative: { project: ['.github/skills'], user: ['.copilot/skills'] },
      kiloOnly: { project: ['.kilo/skills'], user: ['.kilo/skills'] },
      codexOnly: { project: [], user: ['.codex/skills'] },
      codexKiloNative: {
        project: ['.kilo/skills'],
        user: ['.codex/skills', '.kilo/skills'],
      },
      retired: { project: [], user: [] },
    });
  });

  it('classifies every canonical skill in the manifest', () => {
    const sources = readdirSync(join(REPO_ROOT, '.skills'), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -'.md'.length))
      .sort();
    expect(manifest.skills.map((entry) => entry.name).sort()).toEqual(sources);
    for (const entry of manifest.skills) {
      expect(entry.rationale, `${entry.name} needs a host-group rationale`).toMatch(/\S/);
    }
  });

  it('keeps canonical skill links portable across flat and nested runtime locations', () => {
    for (const entry of manifest.skills) {
      const source = readFileSync(join(REPO_ROOT, '.skills', `${entry.name}.md`), 'utf8');
      const lines = source.split(/\r?\n/);
      let fence = null;
      const body = [];
      for (const line of lines) {
        const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
        if (marker) {
          const [char, length] = [marker[1][0], marker[1].length];
          if (fence === null) fence = { char, length };
          else if (char === fence.char && length >= fence.length) fence = null;
          continue;
        }
        if (fence === null) body.push(line.replace(/`+[^`]*`+/g, ''));
      }
      const relativeLinks = [...body.join('\n').matchAll(/\]\(([^)]+)\)/g)]
        .map((match) => match[1].trim().replace(/^<|>$/g, ''))
        .filter((target) => !target.startsWith('#') && !target.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(target));
      expect(relativeLinks, `${entry.name} has runtime-relative Markdown links`).toEqual([]);
    }
  });

  it.each(manifest.skills)('$name appears only in its declared project roots', (entry) => {
    const expected = manifest.groups[entry.group].project;
    for (const root of projectRoots) {
      const target = join(REPO_ROOT, root, entry.name, 'SKILL.md');
      if (!expected.includes(root)) {
        expect(existsSync(target), `${target} must not expose ${entry.group} skills`).toBe(false);
        continue;
      }
      for (const file of canonicalFiles(entry.name, entry.assets ?? [])) {
        expect(readFileSync(join(REPO_ROOT, root, entry.name, ...file.path.split('/')))).toEqual(
          readFileSync(file.source)
        );
      }
    }
  });

  it('tracks the Kilo copies and assets permitted by the host manifest', () => {
    for (const entry of manifest.skills) {
      if (!manifest.groups[entry.group].project.includes('.kilo/skills')) continue;
      for (const file of canonicalFiles(entry.name, entry.assets ?? [])) {
        const path = `.kilo/skills/${entry.name}/${file.path}`;
        const result = isIgnoredByGit(path);
        expect(result, `${path} is ignored by .gitignore`).toBe(false);
      }
    }
  });
});

function isIgnoredByGit(path) {
  const result = spawnSync('git', ['check-ignore', '--no-index', '--quiet', path], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(result.stderr || `git check-ignore exited ${result.status}`);
  }
  return result.status === 0;
}
