// PEWORK-268 hardening of the standalone candidate in King document 38.
// Read-only wait helper, NOT a push/lock implementation. scripts/lib/publication-guard.mjs calls it before any main ref write.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
const exec = promisify(execFile);
const ACTIVE = new Set(['queued', 'requested', 'waiting', 'pending', 'in_progress']);
const REPO = 'Bohdanus/ph';
const SHA = /^[a-f0-9]{40}$/i;
// Runs a new main push can cancel (push) or that validate the mirror tip (repository_dispatch).
// pull_request runs are not blocked by default; pass blockEvents to change that (owner decision, see review notes).
export const DEFAULT_BLOCK_EVENTS = Object.freeze(['push', 'repository_dispatch']);
// Runs created before this window are not listed by the window query (registration falls back to a head_sha query).
// GitHub also caps a list at 1000 rows. 12 h keeps the steady-state poll to one response page.
const LOOKBACK_MS = 12 * 60 * 60_000;

const ISOLATED_PUSH_GROUP = `  group: ci-\${{ github.workflow }}-\${{ github.ref }}-\${{ github.event_name == 'push' && github.sha || github.event_name == 'repository_dispatch' && github.event.client_payload.request_id || 'automatic' }}`;

/**
 * Whether a main push of a commit with this `ci.yml` starts a run in a group of its own, so that it cannot cancel an
 * earlier push's run. It matches the exact line under the top-level key and allows no second `concurrency` key, which could cancel a job
 * of an earlier run: after anything else the publisher waits as before.
 */
export function givesEveryMainPushItsOwnRun(workflow) {
  const lines = workflow.split(/\r?\n/);
  const keys = lines.filter((line) => /^\s*["']?concurrency["']?\s*:/.test(line));
  const at = lines.indexOf('concurrency:');
  return keys.length === 1 && at >= 0 && lines[at + 1] === ISOLATED_PUSH_GROUP;
}

/** The wait ended without proof that CI is idle. Retryable: the publication must stay blocked. */
export class CiWaitBlocked extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'CiWaitBlocked';
    this.retryable = true;
    this.details = details;
  }
}

/** An anonymous API limit. Only timing metadata is retained. */
export class CiRateLimited extends Error {
  constructor(status, retryAfterMs) {
    super(`GitHub API HTTP ${status} (rate limited)`);
    this.name = 'CiRateLimited';
    this.retryAfterMs = retryAfterMs;
  }
}

function rateLimitDelay(response, now) {
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retry = response.headers.get('retry-after');
  const reset = response.headers.get('x-ratelimit-reset');
  if (response.status !== 429 && !(response.status === 403 && (remaining === '0' || retry !== null))) return null;
  const delays = [];
  if (retry !== null) {
    const seconds = /^\d+$/.test(retry.trim()) ? Number(retry) * 1000 : Date.parse(retry) - now;
    if (Number.isFinite(seconds)) delays.push(Math.max(0, seconds));
  }
  if (remaining === '0' && reset !== null && /^\d+$/.test(reset.trim())) {
    const ms = Number(reset) * 1000 - now;
    if (Number.isFinite(ms)) delays.push(Math.max(0, ms));
  }
  return new CiRateLimited(response.status, delays.length ? Math.max(...delays) : null);
}

// Credential-free transport with the same call shape as `gh` (cmd, args, opts) => { stdout }: the public workflow-runs endpoints are
// readable anonymously, but `gh api` itself refuses to run without a login (gh 2.89.0: "please run gh auth login").
// Sends NO Authorization header. Anonymous requests are limited to 60 per hour per IP, and a 304 does not avoid that limit.
export function httpsTransport({ fetchImpl = globalThis.fetch, base = 'https://api.github.com', now = Date.now } = {}) {
  return async (_cmd, args, { timeout = 15_000, signal } = {}) => {
    const paginate = args.includes('--paginate');
    let url = new URL(args.at(-1), `${base}/`);
    if (url.origin !== new URL(base).origin) throw new Error('Refusing a non-GitHub API origin');
    const pages = [];
    for (let n = 0; n < 20 && url; n++) {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'ci-push-guard',
        },
      });
      if (response.status !== 200) {
        const limited = rateLimitDelay(response, now());
        if (limited) throw limited;
        throw new Error(
          `GitHub API HTTP ${response.status} (rate limit remaining ${response.headers.get('x-ratelimit-remaining') ?? 'unknown'})`
        );
      }
      pages.push(await response.json());
      const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
      url = paginate && next ? new URL(next) : null;
      if (url && url.origin !== new URL(base).origin) throw new Error('Refusing a non-GitHub API origin');
    }
    if (url) throw new Error('Too many pages');
    return { stdout: JSON.stringify(paginate ? pages : pages[0]) };
  };
}

// Steady state is ONE request per poll (workflow identity is resolved once per reader), because the unauthenticated REST limit is
// 60 requests per hour per IP and a 304 only avoids the limit when the request carries credentials (GitHub REST docs).
export function createCiReader({
  workflow,
  priorHead,
  gh = exec,
  blockEvents = DEFAULT_BLOCK_EVENTS,
  now = () => Date.now(),
  lookbackMs = LOOKBACK_MS,
}) {
  if (!/^[\w.-]+$/.test(workflow) || !SHA.test(priorHead)) throw new Error('Invalid workflow or prior mirror SHA');
  if (!Array.isArray(blockEvents) || !blockEvents.length || !blockEvents.every((e) => /^[a-z_]+$/.test(e)))
    throw new Error('Invalid blocking events');
  if (!Number.isFinite(lookbackMs) || lookbackMs <= 0) throw new Error('Invalid lookback');
  const head = priorHead.toLowerCase();
  let endpoint = null;
  // Once the prior push run is seen it stays registered for this reader: it keeps the steady state at one request per poll
  // even when that run is older than the lookback window.
  let everRegistered = false;
  return async function read(signal) {
    async function call(args) {
      const { stdout } = await gh('gh', ['api', '--method', 'GET', ...args], {
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
        signal,
      });
      return JSON.parse(stdout);
    }
    if (endpoint === null) {
      // Verify the workflow identity instead of trusting a file name (same check as ci-reconcile.mjs getWorkflowId).
      const identity = await call([`repos/${REPO}/actions/workflows/${encodeURIComponent(workflow)}`]);
      if (!Number.isSafeInteger(identity?.id) || identity.id < 1 || identity.path !== `.github/workflows/${workflow}`)
        throw new Error('Unexpected workflow identity');
      endpoint = `repos/${REPO}/actions/workflows/${identity.id}/runs`;
    }
    async function get(params) {
      const query = new URLSearchParams({ per_page: '100', ...params });
      const pages = await call(['--paginate', '--slurp', `${endpoint}?${query}`]);
      if (!Array.isArray(pages) || !pages.length) throw new Error('Missing workflow response');
      const rows = [];
      for (const page of pages) {
        if (
          !Array.isArray(page.workflow_runs) ||
          !Number.isSafeInteger(page.total_count) ||
          page.total_count < 0 ||
          page.total_count >= 1000
        )
          throw new Error('Unverifiable workflow pagination');
        for (const run of page.workflow_runs) {
          if (
            !Number.isSafeInteger(run.id) ||
            !Number.isSafeInteger(run.run_attempt) ||
            run.run_attempt < 1 ||
            !SHA.test(run.head_sha) ||
            typeof run.event !== 'string' ||
            !(ACTIVE.has(run.status) || run.status === 'completed')
          )
            throw new Error('Unknown or malformed workflow run');
          rows.push(run);
        }
      }
      // Any missing page or changing result count is uncertainty, not idle.
      if (
        pages.some((p) => p.total_count !== pages[0].total_count) ||
        rows.length !== pages[0].total_count ||
        new Set(rows.map((r) => r.id)).size !== rows.length
      )
        throw new Error('Unstable workflow pagination');
      return rows;
    }
    const isPriorPush = (r) => r.event === 'push' && r.head_branch === 'main' && r.head_sha.toLowerCase() === head;
    const since = new Date(now() - lookbackMs).toISOString().replace(/\.\d+Z$/, 'Z');
    // One request lists every run on main in the window with every status: a run that changes status between requests is still listed.
    const rows = await get({ branch: 'main', created: `>=${since}` });
    const seen = [...rows];
    // Registration means a MAIN PUSH run exists for the prior mirror SHA. A pull_request or dispatch run at the same SHA does not count.
    let registered = everRegistered || rows.some(isPriorPush);
    if (!registered) {
      // The prior push may be older than the window: ask for it directly (only while unregistered).
      const prior = await get({ event: 'push', branch: 'main', head_sha: head });
      registered = prior.some(isPriorPush);
      seen.push(...prior);
    }
    everRegistered = registered;
    // Pull request runs have no main head branch (head_branch is the PR branch), so they need their own, unfiltered-by-branch query.
    if (blockEvents.includes('pull_request'))
      seen.push(...(await get({ event: 'pull_request', created: `>=${since}` })));
    const active = new Map();
    for (const r of seen)
      if (
        r.status !== 'completed' &&
        (r.event === 'pull_request' || r.head_branch === 'main') &&
        blockEvents.includes(r.event)
      )
        active.set(r.id, r);
    return {
      registered,
      active: [...active.values()].map((r) => ({
        id: r.id,
        attempt: r.run_attempt,
        sha: r.head_sha,
        status: r.status,
        event: r.event,
      })),
    };
  };
}

export const readCi = async ({ signal, ...options }) => createCiReader(options)(signal);

// Two quiet snapshots reduce API propagation/status-transition races; the caller
// still owns the global publisher reservation and immediate pre-push recheck.
export async function waitForCiIdle({
  read,
  timeoutMs = 30 * 60_000,
  pollMs = 60_000,
  quietMs = 15_000,
  now = () => performance.now(),
  delay = sleep,
  log = console.error,
  signal,
}) {
  if (![timeoutMs, pollMs, quietMs].every((x) => Number.isFinite(x) && x > 0)) throw new Error('Invalid wait settings');
  const started = now();
  let quietSince = null;
  let rateLimitAttempts = 0;
  let last = { state: 'none' };
  while (now() - started < timeoutMs) {
    signal?.throwIfAborted();
    let retryDelay = null;
    try {
      const remaining = Math.max(1, Math.ceil(timeoutMs - (now() - started)));
      const snapshot = await read(AbortSignal.any([AbortSignal.timeout(remaining), ...(signal ? [signal] : [])]));
      signal?.throwIfAborted();
      if (now() - started >= timeoutMs) break;
      rateLimitAttempts = 0;
      if (typeof snapshot?.registered !== 'boolean' || !Array.isArray(snapshot.active))
        throw new Error('Invalid CI snapshot');
      if (snapshot.registered && snapshot.active.length === 0) {
        if (quietSince !== null && now() - quietSince >= quietMs) return;
        quietSince ??= now();
        last = { state: 'quiet' };
        log('CI quiet; confirming before release');
      } else {
        quietSince = null;
        last = snapshot.registered
          ? { state: 'busy', active: snapshot.active }
          : { state: 'unregistered', active: snapshot.active };
        log(
          snapshot.registered
            ? `CI busy: ${JSON.stringify(snapshot.active)}`
            : 'Prior mirror revision has no verified CI registration yet'
        );
      }
    } catch (error) {
      signal?.throwIfAborted();
      quietSince = null;
      if (error instanceof CiRateLimited) {
        last = { state: 'rate-limited', retryAfterMs: error.retryAfterMs };
        // A fresh snapshot cannot be obtained before the deadline. Defer immediately.
        const remaining = timeoutMs - (now() - started);
        rateLimitAttempts += 1;
        const minimum = error.retryAfterMs > 0 ? error.retryAfterMs : 60_000;
        retryDelay = minimum * 2 ** Math.min(rateLimitAttempts - 1, 10);
        if (retryDelay >= remaining) break;
        log('CI API rate limited; holding publication until retry is permitted');
      } else {
        last = { state: 'unavailable' };
        // Do not log raw CLI errors: auth context may contain credentials.
        log('CI status unavailable; holding publication');
      }
    }
    const remaining = timeoutMs - (now() - started);
    if (remaining <= 0) break;
    await delay(Math.min(remaining, retryDelay ?? (quietSince === null ? pollMs : quietMs)), undefined, { signal });
  }
  throw new CiWaitBlocked('CI wait expired; publication remains blocked (no automatic bypass)', {
    waitedMs: Math.round(now() - started),
    last,
  });
}

// Exit codes: 0 idle proven, 75 blocked (retryable; never push), 2 usage, 1 any other failure.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [workflow, priorHead, flag] = process.argv.slice(2);
  const anonymous = flag === '--anonymous';
  if (
    !(process.argv.length === 4 || (process.argv.length === 5 && anonymous)) ||
    !/^[\w.-]+$/.test(workflow ?? '') ||
    !SHA.test(priorHead ?? '')
  ) {
    console.error(
      'Usage: node ci-push-guard.mjs <verified-workflow-id-or-file> <previous-mirror-head-sha> [--anonymous]'
    );
    process.exitCode = 2;
  } else {
    try {
      await waitForCiIdle({
        read: createCiReader({ workflow, priorHead, ...(anonymous ? { gh: httpsTransport() } : {}) }),
      });
    } catch (error) {
      console.error(error.message);
      if (error instanceof CiWaitBlocked)
        console.error(
          `blocked after ${error.details.waitedMs} ms; last observation: ${JSON.stringify(error.details.last)}`
        );
      process.exitCode = error instanceof CiWaitBlocked ? 75 : 1;
    }
  }
}
