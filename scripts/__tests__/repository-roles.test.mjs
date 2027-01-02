import { describe, expect, it } from 'vitest';
import { mainRemotes } from '../king-landed.mjs';
import { classifyEndpoint, repositoryIdentity, resolvePrimaryRemote, ROLE_POLICY } from '../lib/repository-roles.mjs';

const PRIMARY = 'git@github.com:Bohdanus/ph.git';
const RELEASE = 'git@github.com:drguz69/lightshopy.com.git';
const SINGLE = Object.freeze({ ...ROLE_POLICY, mode: 'single-primary' });
const remote = (name, url, pushUrls = [url]) => ({ name, fetchUrls: [url], pushUrls });
const resolve = (...remotes) => resolvePrimaryRemote(remotes, SINGLE);

describe('repositoryIdentity', () => {
  it.each([
    PRIMARY,
    'git@github.com:Bohdanus/ph',
    'https://github.com/Bohdanus/ph',
    'https://github.com/bohdanus/PH.git/',
    'ssh://git@github.com/Bohdanus/ph.git',
    'ssh://git@github.com:22/Bohdanus/ph',
  ])('names the repository of the standard form %s', (url) => {
    expect(repositoryIdentity(url)).toBe('github.com/bohdanus/ph');
  });

  it.each([
    'https://token@github.com/Bohdanus/ph.git',
    'https://github.com.example.org/Bohdanus/ph',
    'git@github-work:Bohdanus/ph.git',
    'https://github.com/Bohdanus/ph?ref=main',
    'https://github.com/Bohdanus/ph/tree/main',
    'https://github.com/../ph',
    'ext::sh -c true github.com/Bohdanus/ph',
    ' git@github.com:Bohdanus/ph.git',
    '../ph',
    '',
    undefined,
  ])('does not accept %s', (url) => {
    expect(repositoryIdentity(url)).toBeNull();
  });

  it('names an absolute path by itself, which no shipped policy does', () => {
    expect(repositoryIdentity('/tmp/x/primary.git/')).toBe('file:/tmp/x/primary.git');
    expect(classifyEndpoint('/work/Bohdanus/ph')).toBe('other');
  });
});

describe('the default policy', () => {
  it('is legacy and cannot be changed in place', () => {
    expect(ROLE_POLICY).toMatchObject({ version: 1, mode: 'legacy' });
    expect(Object.isFrozen(ROLE_POLICY)).toBe(true);
    expect(classifyEndpoint(RELEASE)).toBe('canonical');
    expect(classifyEndpoint(PRIMARY)).toBe('mirror');
  });

  it('agrees with king:landed on which remote is canonical and which is the mirror', () => {
    const listing = `origin\t${RELEASE} (fetch)\nmirror\t${PRIMARY} (fetch)\n`;
    expect(mainRemotes(listing)).toEqual({ canonical: 'origin', mirror: 'mirror' });
    expect([classifyEndpoint(RELEASE), classifyEndpoint(PRIMARY)]).toEqual(['canonical', 'mirror']);
  });

  it('has no single primary', () => {
    expect(() => resolvePrimaryRemote([remote('mirror', PRIMARY)])).toThrow('legacy mode');
  });
});

describe('classifyEndpoint', () => {
  it('goes by the repository and not by the remote name or the URL form', () => {
    expect(classifyEndpoint('https://github.com/Bohdanus/ph', SINGLE)).toBe('primary');
    expect(classifyEndpoint('ssh://git@github.com/drguz69/lightshopy.com', SINGLE)).toBe('release');
    expect(classifyEndpoint('git@github.com:someone/else.git', SINGLE)).toBe('other');
  });

  it.each([
    'git@gh-alias:drguz69/lightshopy.com.git',
    'https://user:secret@github.com/drguz69/lightshopy.com',
    'https://github.com/drguz69/lightshopy.com?x=1',
    'ssh://git@github.com/drguz69%2Flightshopy.com',
    'ssh://git@github.com/drguz69/lightshopy.co%6D',
    'https://github.com/drguz69/x/../lightshopy.com',
    'https://github.com/drguz69/x/y/../../lightshopy.com',
    'https://github.com/drguz69//./lightshopy.com',
    'git@github.com:drguz69/lightshopy.com.git.git',
    'https://github.com/drguz69/lightshopy.com.',
    'https://github.com/drguz69/lightshopy.com.git.',
  ])('does not let an unaccepted spelling of a protected repository pass as other: %s', (url) => {
    expect(classifyEndpoint(url, SINGLE)).toBe('unverified');
    expect(classifyEndpoint(url)).toBe('unverified');
  });

  it.each([{ version: 2 }, { mode: 'primary' }, { release: ROLE_POLICY.primary }, { primary: '' }])(
    'refuses the policy %o',
    (change) => {
      expect(() => classifyEndpoint(PRIMARY, { ...ROLE_POLICY, ...change })).toThrow(/role/);
    }
  );
});

describe('resolvePrimaryRemote', () => {
  it('finds the primary whatever the remotes are called', () => {
    expect(resolve(remote('origin', RELEASE), remote('upstream', RELEASE), remote('mirror', PRIMARY))).toEqual({
      version: 1,
      mode: 'single-primary',
      primary: { name: 'mirror', identity: 'github.com/bohdanus/ph', pushUrl: PRIMARY },
      release: { identity: 'github.com/drguz69/lightshopy.com', remotes: ['origin', 'upstream'], blockers: [] },
    });
  });

  it('serves a primary-only clone', () => {
    expect(resolve(remote('origin', PRIMARY)).release).toMatchObject({ remotes: [], blockers: [] });
  });

  it.each([
    ['no primary', [remote('origin', RELEASE)], 'no remote'],
    ['two primary remotes', [remote('origin', PRIMARY), remote('mirror', PRIMARY)], 'origin, mirror'],
    ['a push URL elsewhere', [remote('origin', PRIMARY, [RELEASE])], 'both of the primary'],
    ['a second push URL', [remote('origin', PRIMARY, [PRIMARY, RELEASE])], 'both of the primary'],
    [
      'a second remote that only pushes to it',
      [remote('origin', PRIMARY), remote('old', RELEASE, [PRIMARY])],
      'more than one',
    ],
    [
      'a disguised second remote',
      [remote('origin', PRIMARY), remote('alias', 'git@gh-alias:Bohdanus/ph.git')],
      'unverified form',
    ],
  ])('refuses %s', (_, remotes, message) => {
    expect(() => resolve(...remotes)).toThrow(message);
  });

  it('keeps the primary usable and reports the release when a release remote is doubtful', () => {
    const mixed = resolve(remote('mirror', PRIMARY), remote('origin', RELEASE, ['git@github.com:someone/else.git']));
    expect(mixed.primary.name).toBe('mirror');
    expect(mixed.release.remotes).toEqual([]);
    expect(mixed.release.blockers).toEqual([expect.stringContaining('remote origin')]);
  });

  it('never repeats a URL, which could carry a credential', () => {
    const leaky = 'https://user:s3cret@github.com/Bohdanus/ph';
    let refusal;
    try {
      resolve(remote('origin', leaky));
    } catch (error) {
      refusal = error.message;
    }
    expect(refusal).toContain('remote origin');
    expect(refusal).not.toContain('s3cret');
    const release = resolve(
      remote('mirror', PRIMARY),
      remote('origin', 'https://user:s3cret@github.com/drguz69/lightshopy.com')
    );
    expect(JSON.stringify(release)).not.toContain('s3cret');
  });
});
