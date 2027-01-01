import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAgentChat, withTerminalNewline } from '../lib/agent-commit-profile.mjs';
import { dispatcher } from '../lib/hook-dispatcher.mjs';
import { HOOK_NAMES } from '../lib/protection-profile.mjs';

// Real Git hooks on Windows can take over 20 seconds before the final guard checks.
vi.setConfig({ testTimeout: 60_000 });

const source = join(import.meta.dirname, '..', '..');
const roots = [];
const chat = '01234567-89ab-4def-8123-456789abcdef';
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ph-agent-commit-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const task = join(root, 'task');
  const log = join(root, 'gates');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    CODEX_THREAD_ID: chat,
    GATE_LOG: log,
  };
  const run = (cwd, command, args, extra = {}) =>
    spawnSync(command, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  const ok = (cwd, command, args, extra) => {
    const r = run(cwd, command, args, extra);
    if (r.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${r.stderr} ${r.stdout}`);
    return r.stdout.trim();
  };
  mkdirSync(repo);
  ok(repo, 'git', ['init', '-b', 'main']);
  ok(repo, 'git', ['config', 'user.name', 'Fixture']);
  ok(repo, 'git', ['config', 'user.email', 'fixture@example.invalid']);
  cpSync(join(source, 'scripts'), join(repo, 'scripts'), { recursive: true });
  cpSync(join(source, '.husky'), join(repo, '.husky'), { recursive: true });
  mkdirSync(join(repo, '.kilo'));
  writeFileSync(join(repo, 'AGENTS.md'), 'fixture');
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: {
        'gate:commit:light': 'node scripts/fixture-gate.mjs light',
        'gate:commit': 'node scripts/fixture-gate.mjs strict',
      },
    })
  );
  writeFileSync(
    join(repo, 'scripts/fixture-gate.mjs'),
    "import {appendFileSync} from 'node:fs'; appendFileSync(process.env.GATE_LOG, process.argv[2]+'\\n');"
  );
  writeFileSync(join(repo, 'file.txt'), 'base\n');
  ok(repo, 'git', ['add', '.']);
  ok(repo, 'git', ['commit', '-m', 'base']);
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  for (const name of HOOK_NAMES) {
    writeFileSync(join(hooks, name), dispatcher(name));
    chmodSync(join(hooks, name), 0o755);
  }
  ok(repo, 'git', ['config', 'core.hooksPath', hooks]);
  ok(repo, 'git', ['worktree', 'add', '-b', 'task/test', task]);
  symlinkSync(join(source, 'node_modules'), join(task, 'node_modules'), 'junction');
  ok(task, 'node', [
    '--input-type=module',
    '-e',
    `import {ensureOwnerRecord} from './scripts/lib/ownership/index.mjs'; ensureOwnerRecord({worktreePath:process.cwd(),host:'codex',nativeChatId:process.env.CODEX_THREAD_ID})`,
  ]);
  return { repo, task, log, run, ok, env };
}

// A Git whose `interpret-trailers --trailer` joins the trailer to a last line that has no newline, with no blank line between them
// (PEWORK-2099): emulated, so the test does not depend on the Git that runs it. Everything else goes to the real Git. With
// SHIM_BREAK=always it breaks on every input, to show that a message the final guard would refuse is never written.
function brokenTrailerGit(root) {
  const dir = join(root, 'broken-git');
  mkdirSync(dir);
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/sh
if [ "$1" = interpret-trailers ] && [ "$2" = --trailer ]; then
  input=$(cat; printf x)
  input=\${input%x}
  if [ "$SHIM_BREAK" = other ]; then printf '%s\\n\\nChat: other\\n' "$(printf '%s' "$input")"; exit 0; fi
  case "$input" in
    *'
') if [ "$SHIM_BREAK" != always ]; then printf '%s' "$input" | '${real}' "$@"; exit $?; fi ;;
  esac
  printf '%s\\n%s\\n' "$(printf '%s' "$input")" "$3"
  exit 0
fi
exec '${real}' "$@"
`
  );
  chmodSync(join(dir, 'git'), 0o755);
  return dir;
}

const posixIt = process.platform === 'win32' ? it.skip : it;
const GIT_ROUTING = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

describe('a Chat trailer added to a message without a final newline (PEWORK-2099)', () => {
  it('ends every message in the newline that a trailer block needs, and changes nothing else', () => {
    expect(withTerminalNewline('merge')).toBe('merge\n');
    expect(withTerminalNewline('merge\n')).toBe('merge\n');
    expect(withTerminalNewline('merge\n\nbody')).toBe('merge\n\nbody\n');
    expect(withTerminalNewline('merge\n\n')).toBe('merge\n\n');
    expect(withTerminalNewline('')).toBe('\n');
  });

  /**
   * The hook's own call, in this process: a hook's `git` is found in Git's exec path before any directory of ours, so a substitute for
   * Git cannot stand in front of it, and the verified identity is the fixture's own (the task checkout's owner record).
   */
  const addChat = (f, text, { broken = false, rewrites = false } = {}) => {
    const shim = brokenTrailerGit(join(f.repo, '..'));
    const env = {
      ...f.env,
      PATH: `${shim}:${process.env.PATH}`,
      SHIM_BREAK: broken ? 'always' : rewrites ? 'other' : '',
    };
    const path = join(f.repo, '..', 'COMMIT_EDITMSG');
    try {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      // Git exports these to the hooks of a linked worktree (this suite runs from the push gate); left set, they would route the
      // fixture's git calls to the repository that is pushing.
      for (const key of GIT_ROUTING) vi.stubEnv(key, undefined);
      writeFileSync(path, text);
      addAgentChat(path, { cwd: f.task, env });
      return { error: null, written: readFileSync(path, 'utf8') };
    } catch (error) {
      return { error, written: readFileSync(path, 'utf8') };
    } finally {
      vi.unstubAllEnvs();
    }
  };
  const chatsOf = (text) =>
    spawnSync('git', ['interpret-trailers', '--parse'], { input: text, encoding: 'utf8' })
      .stdout.split('\n')
      .filter((line) => /^chat:/i.test(line));

  posixIt.each([
    ['a bare subject', 'merge', []],
    ['a subject and a body without a final newline', 'merge\n\nwhy the branch is merged', ['why the branch is merged']],
    ['a subject that already ends in its newline', 'merge\n', []],
    [
      'a message that has another trailer',
      'merge\n\nSigned-off-by: Someone <someone@example.invalid>',
      ['Signed-off-by: Someone <someone@example.invalid>'],
    ],
    ['a line that only looks like the Chat trailer', 'merge\n\nChatter: not the trailer', ['Chatter: not the trailer']],
  ])('writes exactly one valid trailer and keeps the rest of the message for %s', (_name, text, kept) => {
    const f = fixture();

    const { error, written } = addChat(f, text);

    expect(error).toBeNull();
    expect(chatsOf(written)).toEqual([`Chat: ${chat}`]);
    expect(written.startsWith('merge')).toBe(true);
    for (const line of kept) expect(written).toContain(line);
  });

  posixIt('leaves a message that already carries the right Chat as it is', () => {
    const f = fixture();

    const { error, written } = addChat(f, `merge\n\nChat: ${chat}`);

    expect(error).toBeNull();
    expect(written).toBe(`merge\n\nChat: ${chat}`);
  });

  posixIt.each([
    ['a wrong Chat', 'merge\n\nChat: wrong'],
    ['a duplicated Chat', `merge\n\nChat: ${chat}\nChat: ${chat}`],
  ])('refuses %s instead of replacing or guessing it, and leaves the message as it was', (_name, text) => {
    const f = fixture();

    const { error, written } = addChat(f, text);

    expect(error?.message).toMatch(/Chat trailer must match the verified task owner/);
    expect(written).toBe(text);
  });

  posixIt('fails closed when the inserted trailer does not read back, and writes no message', () => {
    const f = fixture();

    const { error, written } = addChat(f, 'merge', { broken: true });

    expect(error?.message).toMatch(/Chat trailer could not be inserted as a valid trailer/);
    expect(written, 'the message file is untouched').toBe('merge');
  });

  posixIt('fails closed when what reads back is a Chat that is not the verified one', () => {
    const f = fixture();

    const { error, written } = addChat(f, 'merge', { rewrites: true });

    expect(error?.message).toMatch(/Chat trailer could not be inserted as a valid trailer/);
    expect(written).toBe('merge');
  });
});

describe('agent commit profile in real Git hooks', () => {
  it('uses the light gate and adds the verified chat, while strict and mismatched identities retain the full gate', () => {
    const f = fixture();
    // Windows cannot verify POSIX private permissions, so the strict profile applies.
    if (process.platform === 'win32') {
      const rejected = f.run(f.task, 'git', ['commit', '--allow-empty', '-m', 'agent']);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toMatch(/Chat/);
      f.ok(f.task, 'git', ['commit', '--allow-empty', '-m', `strict\n\nChat: ${chat}`]);
      expect(readFileSync(f.log, 'utf8')).toBe('strict\nstrict\n');
      return;
    }
    f.ok(f.task, 'git', ['commit', '--allow-empty', '-m', 'agent']);
    expect(readFileSync(f.log, 'utf8')).toBe('light\n');
    expect(f.ok(f.task, 'git', ['log', '-1', '--format=%B'])).toContain(`Chat: ${chat}`);
    f.ok(f.task, 'git', ['commit', '--allow-empty', '-m', `strict\n\nChat: ${chat}`], { CODEX_THREAD_ID: 'different' });
    expect(readFileSync(f.log, 'utf8')).toBe('light\nstrict\n');
    f.ok(f.task, 'git', [
      '-c',
      'ph.protectionProfile=strict',
      'commit',
      '--allow-empty',
      '-m',
      `explicit\n\nChat: ${chat}`,
    ]);
    // The configuration override must also reach the Git hook.
    expect(readFileSync(f.log, 'utf8')).toBe('light\nstrict\nstrict\n');
  });

  it('allows ordinary feature merges and refuses mismatched chat and protected main commits', () => {
    const f = fixture();
    f.ok(f.task, 'git', ['switch', '-c', 'task/incoming']);
    writeFileSync(join(f.task, 'incoming.txt'), 'incoming');
    f.ok(f.task, 'git', ['add', 'incoming.txt']);
    f.ok(f.task, 'git', ['commit', '-m', 'incoming', '-m', `Chat: ${chat}`], { CODEX_THREAD_ID: 'different' });
    f.ok(f.task, 'git', ['switch', 'task/test']);
    if (process.platform === 'win32') {
      const direct = f.run(f.task, 'git', ['merge', '--no-ff', 'task/incoming', '-m', `merge\n\nChat: ${chat}`]);
      expect(direct.status).not.toBe(0);
      expect(direct.stderr).toMatch(/direct self-committing merges/);
      if (f.run(f.task, 'git', ['rev-parse', '--verify', 'MERGE_HEAD']).status === 0) {
        f.ok(f.task, 'git', ['merge', '--abort']);
      }
      f.ok(f.task, 'git', ['merge', '--no-commit', '--no-ff', 'task/incoming']);
      f.ok(f.task, 'git', ['commit', '-m', `merge\n\nChat: ${chat}`]);
    } else f.ok(f.task, 'git', ['merge', '--no-ff', 'task/incoming', '-m', 'merge']);
    expect(f.ok(f.task, 'git', ['log', '-1', '--format=%B'])).toContain(`Chat: ${chat}`);
    expect(
      f.run(f.task, 'git', [
        'commit',
        '--allow-empty',
        '-m',
        'bad',
        '-m',
        process.platform === 'win32' ? 'Chat:' : 'Chat: wrong',
      ]).status
    ).not.toBe(0);
    expect(f.run(f.repo, 'git', ['commit', '--allow-empty', '-m', `main\n\nChat: ${chat}`]).status).not.toBe(0);
    expect(f.run(f.repo, 'git', ['merge', '--no-ff', 'task/test', '-m', 'unsafe']).status).not.toBe(0);
    expect(f.run(f.task, 'git', ['update-ref', 'refs/heads/main', 'HEAD']).status).not.toBe(0);
    expect(f.ok(f.repo, 'git', ['rev-parse', 'main'])).not.toBe(f.ok(f.task, 'git', ['rev-parse', 'HEAD']));
  });

  it('completes a resolved conflict through the light gate', () => {
    const f = fixture();
    f.ok(f.task, 'git', ['switch', '-c', 'task/incoming']);
    writeFileSync(join(f.task, 'file.txt'), 'incoming\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', `incoming\n\nChat: ${chat}`]);
    f.ok(f.task, 'git', ['switch', 'task/test']);
    writeFileSync(join(f.task, 'file.txt'), 'local\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', process.platform === 'win32' ? `local\n\nChat: ${chat}` : 'local']);
    expect(f.run(f.task, 'git', ['merge', '--no-ff', 'task/incoming']).status).not.toBe(0);
    writeFileSync(join(f.task, 'file.txt'), 'local and incoming\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', process.platform === 'win32' ? `resolved\n\nChat: ${chat}` : 'resolved']);
    // The incoming branch does not match the recorded owner, so its commit
    // uses the strict fallback; the task branch uses the light gate twice.
    expect(readFileSync(f.log, 'utf8')).toBe(
      process.platform === 'win32' ? 'strict\nstrict\nstrict\n' : 'strict\nlight\nlight\n'
    );
    expect(f.ok(f.task, 'git', ['log', '-1', '--format=%B'])).toContain(`Chat: ${chat}`);
  });

  it('warns on a feature merge that discards incoming work and blocks the same loss in strict mode', () => {
    const f = fixture();
    f.ok(f.task, 'git', ['switch', '-c', 'task/incoming']);
    writeFileSync(join(f.task, 'file.txt'), 'incoming\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', `incoming\n\nChat: ${chat}`]);
    f.ok(f.task, 'git', ['switch', 'task/test']);
    writeFileSync(join(f.task, 'file.txt'), 'local\n');
    f.ok(f.task, 'git', ['add', 'file.txt']);
    f.ok(f.task, 'git', ['commit', '-m', process.platform === 'win32' ? `local\n\nChat: ${chat}` : 'local']);
    const strict = f.run(f.task, 'git', [
      '-c',
      'ph.protectionProfile=strict',
      'merge',
      '-X',
      'ours',
      '--no-ff',
      'task/incoming',
      '-m',
      `merge\n\nChat: ${chat}`,
    ]);
    expect(strict.status).not.toBe(0);
    expect(strict.stderr).toMatch(/direct self-committing merges|drop committed work/);
    f.ok(f.task, 'git', ['merge', '--abort']);
    if (process.platform === 'win32') {
      f.ok(f.task, 'git', ['merge', '--no-commit', '--no-ff', '-X', 'ours', 'task/incoming']);
      const rejected = f.run(f.task, 'git', ['commit', '-m', `merge\n\nChat: ${chat}`]);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toMatch(/would drop committed work|discarded-incoming-change/);
      f.ok(f.task, 'git', ['merge', '--abort']);
      return;
    }
    const merge = f.run(f.task, 'git', [
      'merge',
      '-X',
      'ours',
      '--no-ff',
      'task/incoming',
      '-m',
      `merge\n\nChat: ${chat}`,
    ]);
    expect(merge.status, merge.stderr).toBe(0);
    expect(merge.stderr).toMatch(/would drop committed work|discarded-incoming-change/);
    expect(readFileSync(join(f.task, 'file.txt'), 'utf8')).toBe('local\n');
  });
});
