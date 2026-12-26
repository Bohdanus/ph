// Pins scripts/lib/agent-board/identity.mjs: safe names stay as they are, every other name keeps its
// own identity through a digest of the raw name, and an identity shown by the board comes back
// unchanged. Names are passed as the explicit agent or in the environment, so no repository is
// needed: the cwd is a directory that does not exist, which makes every git probe report nothing
// without starting a process.
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveIdentity } from '../lib/agent-board/identity.mjs';

const NO_SUCH_DIRECTORY = join(tmpdir(), 'ph-agent-board-identity-test-no-such-directory');
const named = (agent, env = {}) => resolveIdentity({ agent, cwd: NO_SUCH_DIRECTORY, env }).agentId;
const fromEnv = (value) => resolveIdentity({ cwd: NO_SUCH_DIRECTORY, env: { AGENT_BOARD_AGENT: value } }).agentId;
const digest = (raw) => createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
const SAFE_CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/@+-';

// Fixed-seed generator: the same names on every machine.
function mulberry32(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('board agent identity', () => {
  it('leaves a name made only of letters, digits and ._/@+- exactly as given', () => {
    const fixed = [
      'a',
      'task/review_a',
      'detached@1a2b3c4',
      'a.b+c-d',
      'Feature/X',
      '..',
      '.hidden',
      'a.',
      '0',
      '-',
      '+x',
      '@',
      'x_0123456789ab',
    ];
    const random = mulberry32(1295);
    const generated = Array.from({ length: 40 }, () => {
      let name = '';
      for (let index = 0, length = 1 + Math.floor(random() * 40); index < length; index += 1) {
        name += SAFE_CHARACTERS[Math.floor(random() * SAFE_CHARACTERS.length)];
      }
      return name;
    });
    for (const name of [...fixed, ...generated]) expect(named(name)).toBe(name);
    for (const name of fixed) expect(fromEnv(name)).toBe(name);
  });

  it('names every other agent as the underscored name, "~" and the first 12 hex digits of SHA-256 of the raw name', () => {
    // Known answers: identities are stored in the board, so the algorithm and the digest input must not drift.
    expect(named('task/review%a')).toBe('task/review_a~1b509aa0a1e3');
    expect(named('task/review a')).toBe('task/review_a~5e5bf5f3bc68');
    expect(named('task/review#a')).toBe('task/review_a~b042d4507914');
    expect(named('task/r\u00e9view')).toBe('task/r_view~fb849ab8f323');
    expect(named('Feature/X y')).toBe('Feature/X_y~ab4f815c6569');
    for (const raw of [
      'x%',
      'a b',
      'tab\there',
      'line\nbreak',
      'back\\slash',
      'x!y',
      'a$b',
      'q"uote',
      'i~j',
      ' lead',
      'trail ',
    ]) {
      expect(named(raw)).toBe(`${raw.replace(/[^A-Za-z0-9._/@+-]/g, '_')}~${digest(raw)}`);
    }
  });

  it('keeps names that differ only in the characters that were replaced as different agents', () => {
    const names = [
      'task/review_a',
      'task/review%a',
      'task/review a',
      'task/review#a',
      'task/review\ta',
      'task/review\na',
      'task/review\\a',
      'task/review!a',
      'task/r\u00e9view',
      'task/r\u00e8view',
      'task/re\u0301view',
      'task/r\u00c5view',
      'task/r\u212bview',
      'task/review_a ',
      ' task/review_a',
      'Task/review_a',
      'task/review_a.',
      'task/review.a',
      'task/review-a',
    ];
    const identities = names.map((name) => named(name));
    expect(new Set(identities).size).toBe(names.length);
    // Same name, same agent, whichever way it arrives and however often it is asked for.
    for (const [index, name] of names.entries()) {
      expect(named(name)).toBe(identities[index]);
      expect(fromEnv(name)).toBe(identities[index]);
    }
  });

  it('does not let a name that looks like a safe name plus 12 hex digits share an identity with a lossy name', () => {
    const lossy = named('x%0123456789ab');
    expect(named('x_0123456789ab')).toBe('x_0123456789ab');
    expect(lossy).toBe(`x_0123456789ab~${digest('x%0123456789ab')}`);
    expect(lossy).not.toBe('x_0123456789ab');
  });

  it('gives very long names their full length plus the suffix, and keeps names that differ only at the end apart', () => {
    const head = 'a'.repeat(5000);
    const percent = named(`${head}%`);
    const space = named(`${head} `);
    const underscore = named(`${head}_`);
    expect(percent).toBe(`${head}_~${digest(`${head}%`)}`);
    expect(percent).toHaveLength(5000 + 1 + 13);
    expect(new Set([percent, space, underscore]).size).toBe(3);
  });

  it('accepts an identity shown by the board back unchanged, so holder recovery by id keeps working', () => {
    const shown = [
      named('task/review%a'),
      named('Feature/X y'),
      named('r\u00e9'),
      // upper-case letters and every safe punctuation character in the prefix survive the round trip
      `Feature/X_y.z+w@v-u~${digest('anything')}`,
      // an empty prefix is still the exact shown form
      `~${digest('anything')}`,
    ];
    for (const id of shown) {
      expect(named(id)).toBe(id);
      expect(fromEnv(id)).toBe(id);
      expect(named(named(id))).toBe(id);
    }
  });

  it.each([
    ['upper-case hex digits', 'a~0123456789AB'],
    ['13 hex digits', 'a~0123456789abc'],
    ['11 hex digits', 'a~0123456789a'],
    ['non-hex digits', 'a~0123456789ag'],
    ['a trailing line break', 'a~0123456789ab\n'],
    ['text after the digits', 'a~0123456789ab/x'],
    ['text before an unsafe character', 'a b~0123456789ab'],
    ['a second tilde in the prefix', 'a~b~0123456789ab'],
    ['a leading space', ' a~0123456789ab'],
  ])('sanitises a lookalike of the shown form: %s', (_label, raw) => {
    const id = named(raw);
    expect(id).not.toBe(raw);
    expect(id).toBe(`${raw.replace(/[^A-Za-z0-9._/@+-]/g, '_')}~${digest(raw)}`);
  });

  it('keeps names that differ only in an unpaired surrogate or U+FFFD as different agents', () => {
    const names = ['a\ud800', 'a\udc00', 'a\ufffd', 'a\ud800\ud800', '\udc00\ud800', '\ufffd\ufffd'];
    const identities = names.map((name) => named(name));
    expect(new Set(identities).size).toBe(names.length);
    for (const [index, name] of names.entries()) {
      expect(fromEnv(name)).toBe(identities[index]);
      expect(named(identities[index])).toBe(identities[index]);
    }
    // Only ill-formed names are digested differently: well-formed ones, paired surrogates included,
    // keep the identity the board already stores.
    expect(named('a\ufffd')).toBe(`a_~${digest('a\ufffd')}`);
    expect(named('a\ud83d\ude00')).toBe(`a__~${digest('a\ud83d\ude00')}`);
  });

  it('stringifies a non-string name before judging it, and treats empty and missing names as absent', () => {
    expect(named(123)).toBe('123');
    expect(named('', { AGENT_BOARD_AGENT: 'from-env' })).toBe('from-env');
    expect(named(null, { AGENT_BOARD_AGENT: '' })).not.toBe('null');
  });

  it('prefers the explicit agent over AGENT_BOARD_AGENT, and sanitises each source on its own', () => {
    expect(named('task/review%a', { AGENT_BOARD_AGENT: 'other' })).toBe('task/review_a~1b509aa0a1e3');
    expect(named(undefined, { AGENT_BOARD_AGENT: 'task/review%a' })).toBe('task/review_a~1b509aa0a1e3');
    expect(named('plain', { AGENT_BOARD_AGENT: 'task/review%a' })).toBe('plain');
  });

  it('falls back to the first eight characters of a sanitised session id, never to raw unsafe characters', () => {
    const identity = (runId) => resolveIdentity({ cwd: NO_SUCH_DIRECTORY, env: { KILO_RUN_ID: runId } }).agentId;
    expect(identity('720a1945-a960-4ddc-ab57-5a5bc1b92960')).toBe('session-720a1945');
    expect(identity('ab cd%ef-1')).toBe('session-ab_cd_ef');
    expect(identity('ab cd%ef-1')).toMatch(/^session-[A-Za-z0-9._/@+-]{8}$/);
  });
});
