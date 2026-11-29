import { spawnSync } from 'node:child_process';

function git(args, { cwd = process.cwd(), env = process.env, input } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  }
  return result.stdout.trim();
}

function readTrailers(message, { cwd, env } = {}) {
  const parsed = git(['interpret-trailers', '--parse'], { cwd, env, input: message });
  const values = new Map();
  for (const trailer of parsed.split('\n').filter(Boolean)) {
    const split = trailer.indexOf(':');
    if (split < 0) continue;
    const key = trailer.slice(0, split).trim().toLowerCase();
    const value = trailer.slice(split + 1).trim();
    if (!values.has(key)) values.set(key, []);
    values.get(key).push(value);
  }
  return values;
}

export function hasChatTrailer(message, { cwd, env, expectedChat } = {}) {
  const chats = readTrailers(message, { cwd, env }).get('chat');
  return chats?.length === 1 && Boolean(chats[0]) && (expectedChat === undefined || chats[0] === expectedChat);
}

export function hasRequiredTrailers(message, { cwd, env, expectedBranch, expectedChat } = {}) {
  const values = readTrailers(message, { cwd, env });
  const chats = values.get('chat');
  return (
    values.get('branch')?.length === 1 &&
    values.get('branch')[0] === expectedBranch &&
    chats?.length === 1 &&
    Boolean(chats[0]) &&
    chats[0] === expectedChat
  );
}

export function buildLandingMessage(branch, chatId) {
  return [
    'Merge ' + branch + ' into main',
    '',
    'Branch: ' + branch,
    'Chat: ' + chatId,
    'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>',
  ].join('\n');
}
