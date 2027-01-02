/**
 * Which repository plays which role, decided by exact repository identity (PEWORK-2241, PEDEC-55/56).
 *
 * DORMANT: nothing imports this yet. The publisher, the hooks and `king:landed` keep their own paired
 * logic, and the default mode is `legacy`. Wiring them to this module, and changing the mode, are
 * separate reviewed changes; the mode changes only once the PEDEC-56 readiness gates are proven.
 *
 * Pure: no Git, no filesystem, no environment. Callers pass the URLs they read, and only tests pass a
 * policy of their own. It says which role an endpoint claims; it grants no permission to write to it.
 * Messages name remotes and never URLs, because a URL can carry a credential.
 */

export const ROLE_POLICY = Object.freeze({
  version: 1,
  mode: 'legacy',
  primary: 'github.com/bohdanus/ph',
  release: 'github.com/drguz69/lightshopy.com',
});

/** The role name of each repository in each mode. */
const ROLE_NAMES = Object.freeze({
  legacy: Object.freeze({ primary: 'mirror', release: 'canonical' }),
  'single-primary': Object.freeze({ primary: 'primary', release: 'release' }),
});

const GITHUB_FORMS = [
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com(?::22)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
];

export class RepositoryRoleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RepositoryRoleError';
  }
}

/**
 * The repository a URL names: `github.com/owner/repo` for the standard HTTPS, SSH and scp forms,
 * `file:<path>` for an absolute path (disposable test repositories), otherwise null. A host alias,
 * a credential in the URL, a query or an extra path segment is not a standard form.
 */
export function repositoryIdentity(url) {
  if (typeof url !== 'string' || url !== url.trim()) return null;
  if (url.startsWith('/')) return `file:${url.replace(/\/+$/, '')}`;
  for (const form of GITHUB_FORMS) {
    const match = form.exec(url);
    if (!match) continue;
    const [, owner, repo] = match;
    // `ph.git.git` or `ph.` is not a standard form; left to the mention check below.
    if (owner === '.' || owner === '..' || /(?:\.|\.git)$/i.test(repo)) return null;
    return `github.com/${owner}/${repo}`.toLowerCase();
  }
  return null;
}

function checkPolicy(policy) {
  if (policy?.version !== 1) throw new RepositoryRoleError('unknown repository role policy version');
  if (!Object.hasOwn(ROLE_NAMES, policy.mode)) throw new RepositoryRoleError('unknown repository role mode');
  if (!policy.primary || !policy.release || policy.primary === policy.release) {
    throw new RepositoryRoleError('the role policy must name two different repositories');
  }
}

/** The URL as written, and as a server would read its path: percent-decoded, dot segments and `//` collapsed. */
function spellings(url) {
  const written = String(url).toLowerCase();
  let read = written.replace(/%([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).toLowerCase();
  let previous;
  do {
    previous = read;
    read = read.replace(/\/{2,}|\/(?:\.\/)+/g, '/').replace(/\/(?!\.\.\/)[^/]+\/\.\.\//, '/');
  } while (read !== previous);
  return [written, read];
}

/** Whether an unrecognized URL still spells a protected repository's `owner/repo`. */
function mentions(url, identity) {
  const path = identity.startsWith('github.com/') ? identity.slice('github.com/'.length) : null;
  if (path === null) return false;
  return spellings(url).some((text) => {
    for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
      const before = text[at - 1];
      const after = text.slice(at + path.length);
      if ((before === undefined || before === '/' || before === ':') && /^(?:\.git|\.)*(?:[/?#]|\s|$)/.test(after)) {
        return true;
      }
    }
    return false;
  });
}

/** `primary` or `release` for a recognized protected URL, `unverified` for an unrecognized spelling of one. */
function repositoryOf(url, policy) {
  const identity = repositoryIdentity(url);
  for (const key of ['primary', 'release']) {
    if (identity === policy[key]) return key;
  }
  if (identity === null && (mentions(url, policy.primary) || mentions(url, policy.release))) return 'unverified';
  return 'other';
}

/**
 * The role of one endpoint, whatever its remote is called: `canonical` or `mirror` in legacy mode,
 * `primary` or `release` in single-primary mode, else `other`. `unverified` means the URL spells a
 * protected repository in a form this module does not accept: a caller guarding a push must refuse it.
 */
export function classifyEndpoint(url, policy = ROLE_POLICY) {
  checkPolicy(policy);
  const repository = repositoryOf(url, policy);
  return ROLE_NAMES[policy.mode][repository] ?? repository;
}

/**
 * The one remote that may serve as the primary in single-primary mode, and what is wrong with the
 * release remotes if anything. A release problem never blocks the primary; any doubt about the primary
 * throws. `remotes` is `[{ name, fetchUrls, pushUrls }]`, as `git remote get-url --all` and
 * `git remote get-url --push --all` answer, so URL rewriting is already applied.
 */
export function resolvePrimaryRemote(remotes, policy = ROLE_POLICY) {
  checkPolicy(policy);
  if (policy.mode !== 'single-primary') {
    throw new RepositoryRoleError('legacy mode keeps the paired publisher path; there is no single primary');
  }
  const described = remotes.map(({ name, fetchUrls, pushUrls }) => ({
    name,
    fetchUrls,
    pushUrls,
    touches: new Set([...fetchUrls, ...pushUrls].map((url) => repositoryOf(url, policy))),
  }));
  const disguised = described.find((remote) =>
    [...remote.fetchUrls, ...remote.pushUrls].some(
      (url) => repositoryIdentity(url) === null && mentions(url, policy.primary)
    )
  );
  if (disguised) {
    throw new RepositoryRoleError(`remote ${disguised.name} spells the primary repository in an unverified form`);
  }

  const candidates = described.filter((remote) => remote.touches.has('primary'));
  if (candidates.length === 0) throw new RepositoryRoleError('no remote points at the primary repository');
  if (candidates.length > 1) {
    const names = candidates.map((remote) => remote.name).join(', ');
    throw new RepositoryRoleError(`more than one remote points at the primary repository: ${names}`);
  }
  const [primary] = candidates;
  if (primary.fetchUrls.length !== 1 || primary.pushUrls.length !== 1 || primary.touches.size !== 1) {
    throw new RepositoryRoleError(
      `remote ${primary.name} must have one fetch URL and one push URL, both of the primary repository`
    );
  }

  const releaseOnly = (remote) => remote.touches.size === 1 && remote.touches.has('release');
  const nearRelease = described.filter((remote) => remote.touches.has('release') || remote.touches.has('unverified'));
  return {
    version: policy.version,
    mode: policy.mode,
    primary: { name: primary.name, identity: policy.primary, pushUrl: primary.pushUrls[0] },
    release: {
      identity: policy.release,
      remotes: nearRelease.filter(releaseOnly).map((remote) => remote.name),
      blockers: nearRelease
        .filter((remote) => !releaseOnly(remote))
        .map((remote) => `remote ${remote.name} mixes the release repository with another or unverified URL`),
    },
  };
}
