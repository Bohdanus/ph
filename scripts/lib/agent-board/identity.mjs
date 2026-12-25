/**
 * Who is running a command.
 *
 * The default identity is the git branch, not a session id, and that is a
 * deliberate choice about the unit of work rather than about the tooling. This
 * repository's own rule is one task, one worktree, one branch: a branch is
 * unique per task, it is the same string across every command the task runs,
 * and it survives the session, the agent and the machine. A process id changes
 * on every invocation, so it cannot answer "is this the same agent as last
 * time"; a Kilo run id is inherited by every subagent the session spawns, so
 * it cannot distinguish two agents working at once. The branch can do both.
 *
 * The Kilo run id is still recorded, on the `agents` row, because correlating a
 * board entry with a session transcript is useful even though it is not an
 * identity. `--agent` overrides everything for the cases where one task really
 * does drive two identities — a review that claims nothing, or an operator
 * filing an issue by hand.
 */

import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';

function gitBytes(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function git(args, cwd) {
  return gitBytes(args, cwd)?.toString('utf8').trim() ?? null;
}

/** The output without its line break only: `trim()` would also eat a space that belongs to a name. */
function gitLine(args, cwd) {
  const output = gitBytes(args, cwd);
  if (!output) return null;
  let end = output.length;
  if (output[end - 1] === 0x0a) end -= 1;
  if (output[end - 1] === 0x0d) end -= 1;
  return output.subarray(0, end);
}

/**
 * What the digest is taken over. Hashing a string encodes every unpaired surrogate as U+FFFD, and
 * decoding Git's output does the same to every invalid byte, so such names are digested from their
 * code units or bytes. The leading 0xFF or 0xFE never occurs in UTF-8, so neither can meet the
 * digest of a well-formed name, which stays the digest of its UTF-8.
 */
function digestInput(raw, bytes) {
  if (bytes && !isUtf8(bytes)) return Buffer.concat([Buffer.from([0xfe]), bytes]);
  if (/\p{Surrogate}/u.test(raw)) return Buffer.concat([Buffer.from([0xff]), Buffer.from(raw, 'utf16le')]);
  return raw;
}

/**
 * A name made only of safe characters is the identity. Any other name gets its replaced characters
 * as `_` plus `~` and a digest of the original, so two names that differ only in those characters
 * stay two agents. `~` is neither a safe character nor legal in a git branch name.
 * A name already in that form is returned as it is, so the `AGENT_BOARD_AGENT=<holder>` recovery
 * path can pass back exactly what the board shows.
 */
function sanitize(value, bytes = null) {
  if (!value) return null;
  const raw = String(value);
  if (/^[A-Za-z0-9._/@+-]*~[0-9a-f]{12}$/.test(raw)) return raw;
  const safe = raw.replace(/[^A-Za-z0-9._/@+-]/g, '_');
  return safe === raw
    ? raw
    : `${safe}~${createHash('sha256').update(digestInput(raw, bytes)).digest('hex').slice(0, 12)}`;
}

export function resolveIdentity({ agent = null, cwd = process.cwd(), env = process.env } = {}) {
  const worktree = git(['rev-parse', '--show-toplevel'], cwd);
  let branchBytes = gitLine(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  let branch = branchBytes?.toString('utf8') ?? null;
  if (branch === 'HEAD' || branch === null) {
    branchBytes = null;
    const sha = git(['rev-parse', '--short', 'HEAD'], cwd);
    branch = sha ? `detached@${sha}` : null;
  }
  const sessionId = env.KILO_RUN_ID ?? null;
  const agentId =
    sanitize(agent) ||
    (env.AGENT_BOARD_AGENT ? sanitize(env.AGENT_BOARD_AGENT) : null) ||
    (branch ? sanitize(branch, branchBytes) : null) ||
    (sessionId ? `session-${sanitize(sessionId).slice(0, 8)}` : `pid-${process.pid}`);
  return {
    agentId,
    kind: env.KILOCODE_VERSION ? 'kilo' : 'agent',
    worktree,
    branch,
    sessionId,
    pid: process.pid,
    meta: {
      host: hostname(),
      kiloVersion: env.KILOCODE_VERSION ?? null,
      platform: env.KILO_PLATFORM ?? null,
    },
  };
}
