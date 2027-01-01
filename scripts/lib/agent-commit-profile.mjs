import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readProfile } from './protection-profile.mjs';
import { readOwnerRecord } from './ownership/index.mjs';
import { resolveWorktree } from '../main-worktree-guard.mjs';
import { hasChatTrailer } from './landing/message.mjs';
import { isEntryPoint } from './entrypoint.mjs';

const git = (cwd, args, input) =>
  execFileSync('git', args, { cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

// An explicit agent profile alone is insufficient: bind it to this linked task
// checkout and the host identity recorded when the task was provisioned.
export function agentCommitIdentity(cwd = process.cwd(), env = process.env) {
  try {
    const worktree = resolveWorktree(cwd);
    if (!worktree || worktree.isPrimaryWorktree || worktree.isProtectedWorktree) return null;
    const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!branch.startsWith('task/')) return null;
    const profile = readProfile(cwd);
    if (profile.inheritedHuman || !['strict', 'agent'].includes(profile.mode)) return null;
    // Honor command-line and worktree configuration as seen by this hook.
    let configured = null;
    try {
      configured = git(cwd, ['config', '--get', 'ph.protectionProfile']);
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    if (configured !== null && configured !== 'agent') return null;
    if (Object.keys(env).some((key) => /^(KILO_EXPECTED_|KILO_MAIN_LANDING_)/.test(key))) return null;
    const root = git(cwd, ['rev-parse', '--show-toplevel']);
    const owner = readOwnerRecord(worktree.gitDir, { worktreePath: root, branch });
    if (!owner?.nativeChatId) return null;
    // Codex exposes its current thread ID directly. Other hosts must use the
    // strict path until their current session identity can be verified here.
    const native = owner.host === 'codex' ? env.CODEX_THREAD_ID : null;
    if (!native || native !== owner.nativeChatId) return null;
    return native;
  } catch {
    return null;
  }
}

// A trailer block ends in a newline. Some Git versions join a trailer to a last line that has none (a merge message taken from
// `-m merge` is one), with no blank line between them, and the result is no trailer at all: the final guard then refuses the commit.
export const withTerminalNewline = (message) => (message.endsWith('\n') ? message : message + '\n');

export function addAgentChat(path, { cwd = process.cwd(), env = process.env } = {}) {
  const identity = agentCommitIdentity(cwd, env);
  if (!identity) return;
  const messagePath = resolve(cwd, path);
  const message = withTerminalNewline(readFileSync(messagePath, 'utf8'));
  const trailers = git(cwd, ['interpret-trailers', '--parse'], message);
  if (/^chat\s*:/im.test(trailers)) {
    if (!hasChatTrailer(message, { cwd, env, expectedChat: identity }))
      throw new Error('Chat trailer must match the verified task owner');
    return;
  }
  // Pinned landings never enter this path; the final guard checks their trailers.
  const updated = git(cwd, ['interpret-trailers', '--trailer', `Chat: ${identity}`], message) + '\n';
  // Read back by the parser the final guard uses: a message that carries no exactly-one, exactly-this Chat trailer is never written,
  // so the refusal names the cause here and not at the end of the commit.
  if (!hasChatTrailer(updated, { cwd, env, expectedChat: identity }))
    throw new Error('Chat trailer could not be inserted as a valid trailer');
  writeFileSync(messagePath, updated);
}

if (isEntryPoint(import.meta.url)) {
  const [action, path] = process.argv.slice(2);
  if (action === 'enabled') process.exitCode = agentCommitIdentity() ? 0 : 1;
  else if (action === 'message' && path) {
    try {
      addAgentChat(path);
    } catch (error) {
      console.error('agent-commit-profile: ' + error.message);
      process.exitCode = 1;
    }
  } else process.exitCode = 2;
}
