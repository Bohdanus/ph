// OPEN DEFECT, LOW SEVERITY: names that differ only in bytes that are not valid UTF-8 still share one
// board identity.
//
// scripts/lib/agent-board/identity.mjs hashes the raw name with sha256(...).update(String), which
// encodes an unpaired surrogate as U+FFFD, and its character replacement works per UTF-16 code unit.
// So 'a\ud800', 'a\udc00' and 'a\ufffd' all become 'a_~<same digest>'. The same collision is reachable
// from Git: a branch name is bytes, the helper that reads it decodes them as UTF-8, which turns every
// invalid byte into U+FFFD, and two real branches such as refs/heads/a<0xFF> and refs/heads/a<0xFE>
// (creatable on Linux with `git branch`) come back as the same branch string, hence the same agent.
//
// The test is wrapped in it.fails: it passes while the defect exists. When the name is hashed
// losslessly (for example over its UTF-16 code units, or over the raw bytes read from Git) the
// assertion holds, it.fails starts failing, and the fix owner changes it.fails to it and renames the
// file.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveIdentity } from '../lib/agent-board/identity.mjs';

const NO_SUCH_DIRECTORY = join(tmpdir(), 'ph-agent-board-identity-test-no-such-directory');
const named = (agent) => resolveIdentity({ agent, cwd: NO_SUCH_DIRECTORY, env: {} }).agentId;

describe('open defect: names that are not valid text can alias', () => {
  it.fails('keeps names that differ only in an unpaired surrogate or U+FFFD as different agents', () => {
    const names = ['a\ud800', 'a\udc00', 'a\ufffd'];
    expect(new Set(names.map(named)).size).toBe(names.length);
  });
});
