import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_COMMITS,
  MAX_FILES,
  MAX_MATERIAL_BYTES,
  authorFromTrailer,
  buildTicketSpec,
  gitRunner,
  ticketCommits,
  trailersOf,
} from '../lib/review-builder.mjs';
import { UsageError, runCli } from '../lib/review-cli.mjs';
import { PacketError, buildPacket } from '../lib/review-packet.mjs';

// each test makes a throwaway git repository and runs a few git commands, so the suite is bounded by spawn cost
vi.setConfig({ testTimeout: 30_000 });

const dirs = [];
const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-bld-'));
  dirs.push(dir);
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: dir,
        encoding: 'utf8',
      }
    );
  git('init', '-q', '-b', 'main');
  return { dir, git, run: gitRunner(dir) };
};
const commit = ({ dir, git }, file, text, message) => {
  writeFileSync(join(dir, file), text);
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('trailers', () => {
  it('maps co-author trailers to model families and unknown names to human:*', () => {
    expect(authorFromTrailer('Claude Sonnet 5.5')).toBe('claude-sonnet-5-5');
    expect(authorFromTrailer('GPT-5.2 Codex')).toBe('openai/gpt-5');
    expect(authorFromTrailer('Copilot')).toBe('human:copilot');
    expect(authorFromTrailer('')).toBe('human:unknown');
  });

  it('reads co-authors and chat ids from a message', () => {
    const t = trailersOf(
      'subject\n\nbody\n\nChat: 006B3CE6-FECC-4A35-A961-193E41A50225\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\nCo-Authored-By: Copilot <x@y>'
    );
    expect(t).toEqual({
      authors: ['claude-sonnet-5-5', 'human:copilot'],
      chats: ['chat:006b3ce6-fecc-4a35-a961-193e41a50225'],
    });
  });
});

describe('ticketCommits and buildTicketSpec', () => {
  it('finds commits by ticket number with a real boundary, so PEWORK-27 never matches PEWORK-274', () => {
    const r = repo();
    commit(r, 'a.txt', 'one\n', 'feat: first (PEWORK-27)');
    commit(r, 'b.txt', 'two\n', 'feat: second (PEWORK-274)');
    expect(ticketCommits(r.run, 'PEWORK-27').map((c) => c.subject)).toEqual(['feat: first (PEWORK-27)']);
    expect(ticketCommits(r.run, 'PEWORK-274').map((c) => c.subject)).toEqual(['feat: second (PEWORK-274)']);
    expect(() => ticketCommits(r.run, 'nope')).toThrow(PacketError);
  });

  it('builds a spec whose candidate is the newest commit, whose material is the net diff, and whose authors come from trailers', () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    commit(
      r,
      'lib.ts',
      'export const a = 1;\n',
      'feat: add a (PEWORK-9)\n\nChat: 11111111-2222-3333-4444-555555555555\nCo-Authored-By: Claude Sonnet 5.5 <n@a>'
    );
    const newest = commit(
      r,
      'lib.ts',
      'export const a = 2;\n',
      'fix: a is two (PEWORK-9)\n\nCo-Authored-By: Copilot <c@d>'
    );
    commit(r, 'other.txt', 'unrelated\n', 'feat: unrelated (PEWORK-10)');
    const spec = buildTicketSpec(r.run, 'PEWORK-9', { acceptance: 'a must be 2' });
    expect(spec.candidate).toBe(newest);
    expect(new Set(spec.authors)).toEqual(new Set(['claude-sonnet-5-5', 'human:copilot']));
    expect(spec.contributors).toEqual(['chat:11111111-2222-3333-4444-555555555555', 'git-author:t']);
    expect(spec.material).toContain('+export const a = 2;');
    expect(spec.material).not.toContain('unrelated');
    expect(spec.material).toContain('Commits that name the ticket, oldest first:');
    expect(spec.bounded).toBe(false);
    // the spec builds a real packet bound to that candidate
    const packet = buildPacket({ ...spec, slot: 'F1' });
    expect(packet.candidate).toBe(newest);
    expect(packet.slot).toBe('F1');
  });

  it('later commits to other files are folded into one net diff that shows every file', () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    commit(r, 'x.ts', 'export const x = 1;\n', 'feat: x (PEWORK-5)');
    commit(r, 'y.ts', 'export const y = 2;\n', 'feat: y (PEWORK-5)');
    const spec = buildTicketSpec(r.run, 'PEWORK-5');
    expect(spec.material).toContain('+export const x = 1;');
    expect(spec.material).toContain('+export const y = 2;');
  });

  it('refuses a ticket no commit names, and cuts material that is too large instead of passing it on whole', () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    expect(() => buildTicketSpec(r.run, 'PEWORK-99')).toThrow(/no commit/);
    commit(r, 'big.txt', `${'0123456789abcdef'.repeat(9000)}\n`, 'feat: big (PEWORK-77)');
    const spec = buildTicketSpec(r.run, 'PEWORK-77');
    expect(spec.bounded).toBe(true);
    expect(spec.material.length).toBeLessThan(MAX_MATERIAL_BYTES + 100);
    expect(spec.material).toMatch(/material cut at/);
    expect(buildPacket({ ...spec, slot: 'F1' }).truncated).toBe(true);
  });
});

describe('the builder never drops part of the change without saying so', () => {
  it('keeps a file with a non-ASCII name and a file named like pathspec magic in the material', () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    writeFileSync(join(r.dir, 'café.js'), 'eval(process.env.CAFE_SECRET);\n');
    // A file name with a colon cannot exist on Windows, so the pathspec-magic file is only created where it can.
    const magicName = process.platform !== 'win32';
    if (magicName) writeFileSync(join(r.dir, ':(exclude)danger.js'), 'export const shadow = 1;\n');
    writeFileSync(join(r.dir, 'danger.js'), 'eval(process.env.DANGER_SECRET);\n');
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'feat: odd names (PEWORK-30)');
    const spec = buildTicketSpec(r.run, 'PEWORK-30');
    expect(spec.material).toContain('CAFE_SECRET');
    expect(spec.material).toContain('DANGER_SECRET');
    if (magicName) expect(spec.material).toContain('export const shadow = 1;');
    expect(spec.bounded).toBe(false);
  });

  it('marks the material incomplete when there are too many files, and the packet is then truncated', () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    for (let i = 0; i < 8; i += 1) writeFileSync(join(r.dir, `f${i}.txt`), `${i}\n`);
    r.git('add', '-A');
    r.git('commit', '-q', '-m', 'feat: many (PEWORK-31)');
    const spec = buildTicketSpec(r.run, 'PEWORK-31', { maxFiles: 3 });
    expect(MAX_FILES).toBeGreaterThanOrEqual(100);
    expect(spec.bounded).toBe(true);
    expect(spec.boundedBecause.join(' ')).toMatch(/5 file\(s\) not read/);
    expect(spec.material).toMatch(/material INCOMPLETE/);
    expect(buildPacket({ ...spec, slot: 'F1' }).truncated).toBe(true);
  });

  it('marks the material incomplete when there are too many commits, and still reads every commit for authors', () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    r.git('commit', '-q', '--allow-empty', '-m', 'feat: first (PEWORK-32)\n\nCo-Authored-By: Qwen3 Coder <q@x>');
    for (let i = 0; i < 4; i += 1) r.git('commit', '-q', '--allow-empty', '-m', `feat: step ${i} (PEWORK-32)`);
    const spec = buildTicketSpec(r.run, 'PEWORK-32', { maxCommits: 3 });
    expect(MAX_COMMITS).toBeGreaterThanOrEqual(20);
    expect(spec.bounded).toBe(true);
    expect(spec.boundedBecause.join(' ')).toMatch(/older commit\(s\) not read/);
    expect(spec.authors).toContain('qwen3-coder'); // the oldest commit is beyond the cap but its author is still excluded
    expect(spec.commits).toHaveLength(5);
  });

  it('knows every model family the reviewer routes can have, from trailers and from the git account', () => {
    for (const name of [
      'Qwen3 Coder',
      'DeepSeek V3',
      'Kimi K2',
      'GLM 5',
      'Llama 4',
      'Mistral Large',
      'Grok 4',
      'Gemma 3',
    ])
      expect(authorFromTrailer(name)).not.toMatch(/^human:/);
    const r = repo();
    writeFileSync(join(r.dir, 'a.txt'), 'one\n');
    r.git('add', '-A');
    r.git('commit', '-q', '--author=Codex Agent <c@x>', '-m', 'feat: by an agent account (PEWORK-33)');
    const spec = buildTicketSpec(r.run, 'PEWORK-33');
    expect(spec.authors).toEqual(['openai/gpt-5']);
    expect(spec.contributors).toEqual(['git-author:codex-agent']);
  });

  it('counts a commit for the ticket only when its subject or a ticket trailer names it, not a passing mention', () => {
    const r = repo();
    commit(r, 'a.txt', 'one\n', 'feat: ten (PEWORK-10)');
    commit(r, 'b.txt', 'two\n', 'feat: twelve (PEWORK-12)\n\nDepends on PEWORK-10 and mentions it in prose');
    commit(r, 'c.txt', 'three\n', 'feat: via trailer\n\nTicket: PEWORK-10');
    expect(ticketCommits(r.run, 'PEWORK-10').map((c) => c.subject)).toEqual([
      'feat: via trailer',
      'feat: ten (PEWORK-10)',
    ]);
  });

  it('reads trailers after control characters in a message body, and the root commit of a repository', () => {
    const r = repo();
    commit(
      r,
      'a.txt',
      'one\n',
      'feat: first (PEWORK-34)\n\nbody with \u001f and \u001e inside\n\nChat: 11111111-2222-3333-4444-555555555555\nCo-Authored-By: Claude Sonnet 5.5 <n@a>'
    );
    const spec = buildTicketSpec(r.run, 'PEWORK-34');
    expect(spec.contributors).toContain('chat:11111111-2222-3333-4444-555555555555');
    expect(spec.authors).toEqual(['claude-sonnet-5-5']);
    expect(spec.material).toContain('+one');
  });

  it('refuses a ref that is an option, and creates no file through git log --output', () => {
    const r = repo();
    commit(r, 'a.txt', 'one\n', 'feat: a (PEWORK-13)');
    const target = join(r.dir, 'escaped.txt');
    expect(() => ticketCommits(r.run, 'PEWORK-13', `--output=${target}`)).toThrow(PacketError);
    expect(existsSync(target)).toBe(false);
  });
});

describe('collect command', () => {
  it('writes a ticket spec from git that enqueue-ticket can use, and needs no --dir', async () => {
    const r = repo();
    commit(r, 'base.txt', 'base\n', 'chore: base');
    const newest = commit(
      r,
      'lib.ts',
      'export const a = 1;\n',
      'feat: add a (PEWORK-9)\n\nCo-Authored-By: Claude Sonnet 5.5 <n@a>'
    );
    const out = join(r.dir, 'spec.json');
    const lines = [];
    expect(
      await runCli(['collect', '--code', 'PEWORK-9', '--repo', r.dir, '--out', out, '--attempt', '2'], {
        out: (t) => lines.push(t),
      })
    ).toBe(0);
    const printed = JSON.parse(lines.join(''));
    expect(printed).toMatchObject({ code: 'PEWORK-9', candidate: newest, bounded: false, commits: 1 });
    const spec = JSON.parse(readFileSync(out, 'utf8'));
    expect(spec).toMatchObject({ attempt: 2, candidate: newest, authors: ['claude-sonnet-5-5'] });
    await expect(runCli(['collect', '--repo', r.dir], { out: () => {} })).rejects.toThrow(UsageError);
    await expect(runCli(['status'], { out: () => {} })).rejects.toThrow(/needs --dir/);
  });
});
