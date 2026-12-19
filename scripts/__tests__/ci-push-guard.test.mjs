import { test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  readCi,
  createCiReader,
  waitForCiIdle,
  CiWaitBlocked,
  CiRateLimited,
  httpsTransport,
} from '../lib/ci-push-guard.mjs';

// ---- waitForCiIdle (unchanged behaviour from the candidate) ----
const idle = { registered: true, active: [] };
const busy = { registered: true, active: [{ id: 1 }] };
const missing = { registered: false, active: [] };
function harness(sequence, timeoutMs = 100) {
  let time = 0,
    calls = 0;
  return {
    calls: () => calls,
    run: () =>
      waitForCiIdle({
        read: async () => {
          const item = sequence[Math.min(calls++, sequence.length - 1)];
          if (item instanceof Error) throw item;
          return item;
        },
        timeoutMs,
        pollMs: 20,
        quietMs: 5,
        now: () => time,
        delay: async (ms) => {
          time += ms;
        },
        log: () => {},
      }),
  };
}
test('two quiet observations required', async () => {
  const h = harness([idle]);
  await h.run();
  assert.equal(h.calls(), 2);
});
test('active run and reappearance reset quiet interval', async () => {
  const h = harness([busy, idle, busy, idle, idle]);
  await h.run();
  assert.equal(h.calls(), 5);
});
test('registration gap blocks release', async () => {
  const h = harness([missing, missing, idle, idle]);
  await h.run();
  assert.equal(h.calls(), 4);
});
test('API failure resets idle proof', async () => {
  const h = harness([idle, new Error('401'), idle, idle]);
  await h.run();
  assert.equal(h.calls(), 4);
});
for (const x of [busy, missing, new Error('rate limit'), {}])
  test(`persistent uncertainty/busy blocks after timeout: ${JSON.stringify(x)}`, async () => {
    await assert.rejects(harness([x]).run(), /remains blocked/);
  });
test('timeout is a typed, retryable block that reports the last observation', async () => {
  await assert.rejects(
    harness([busy]).run(),
    (error) =>
      error instanceof CiWaitBlocked &&
      error.retryable === true &&
      error.details.last.state === 'busy' &&
      error.details.waitedMs >= 100
  );
  await assert.rejects(
    harness([new Error('rate limit')]).run(),
    (error) => error instanceof CiWaitBlocked && error.details.last.state === 'unavailable'
  );
});

// ---- readCi against a fake GitHub ----
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const run = (over) => ({
  id: 1,
  run_attempt: 1,
  head_sha: A,
  status: 'completed',
  event: 'push',
  head_branch: 'main',
  ...over,
});
const WORKFLOW = { id: 4242, path: '.github/workflows/ci.yml' };
// `runs` is the live list; `afterServe(index, runs)` may change it after request `index` was served (a worst-case interleaving).
function fakeGh(runs, { workflow = WORKFLOW, afterServe = () => {}, urls = [] } = {}) {
  let n = 0;
  return async (_cmd, args) => {
    const index = n++;
    const url = new URL(args.at(-1), 'https://api.github.com/');
    urls.push(url);
    if (!url.pathname.endsWith('/runs')) return { stdout: JSON.stringify(workflow) };
    const p = url.searchParams;
    const rows = runs.filter(
      (r) =>
        (!p.get('event') || r.event === p.get('event')) &&
        (!p.get('branch') || r.head_branch === p.get('branch')) &&
        (!p.get('head_sha') || r.head_sha === p.get('head_sha')) &&
        (!p.get('status') || r.status === p.get('status')) &&
        (!p.get('created') || !r.created_at || r.created_at >= p.get('created').slice(2))
    );
    const out = { stdout: JSON.stringify([{ total_count: rows.length, workflow_runs: rows }]) };
    afterServe(index, runs);
    return out;
  };
}
const read = (runs, options = {}, extra = {}) =>
  readCi({ workflow: 'ci.yml', priorHead: A, gh: fakeGh(runs, options), ...extra });

test('terminal red or cancelled main push run is registration, not a green assertion', async () => {
  assert.deepEqual(await read([run({ conclusion: 'failure' })]), idle);
  assert.deepEqual(await read([run({ conclusion: 'cancelled' })]), idle);
});
test('queued main push run at another sha blocks, and the prior sha is not registered', async () => {
  const r = await read([run({ id: 2, head_sha: B, status: 'queued' })]);
  assert.equal(r.registered, false);
  assert.deepEqual(
    r.active.map((x) => [x.id, x.status, x.event]),
    [[2, 'queued', 'push']]
  );
});
test('unknown run state rejects', async () => {
  await assert.rejects(read([run({ status: 'unknown' })]), /malformed/);
});
test('truncated pagination rejects', async () => {
  const gh = async (_c, args) => ({
    stdout: args.at(-1).includes('/runs') ? '[{"total_count":2,"workflow_runs":[]}]' : JSON.stringify(WORKFLOW),
  });
  await assert.rejects(readCi({ workflow: 'ci.yml', priorHead: A, gh }), /pagination/);
});

// ---- the gaps found in review (each fails on the original candidate; see demo-original-gaps.mjs) ----
test('a pull_request run at the prior sha is not registration', async () => {
  const r = await read([run({ event: 'pull_request', head_branch: 'candidate/x' })]);
  assert.equal(r.registered, false);
});
test('a repository_dispatch run whose head_sha equals the prior sha is not registration', async () => {
  const r = await read([run({ event: 'repository_dispatch' })]);
  assert.equal(r.registered, false);
});
test('a queued pull_request run does not block by default, and does when asked to', async () => {
  const runs = [run(), run({ id: 2, head_sha: B, status: 'queued', event: 'pull_request', head_branch: 'feature/y' })];
  assert.deepEqual(await read(runs), idle);
  const strict = await read(runs, {}, { blockEvents: ['push', 'repository_dispatch', 'pull_request'] });
  assert.deepEqual(
    strict.active.map((x) => x.id),
    [2]
  );
});
test('an active repository_dispatch run on main blocks by default', async () => {
  const r = await read([run(), run({ id: 3, head_sha: B, status: 'in_progress', event: 'repository_dispatch' })]);
  assert.deepEqual(
    r.active.map((x) => [x.id, x.event]),
    [[3, 'repository_dispatch']]
  );
});
test('a run that changes status between requests is still seen (requested -> queued -> in_progress)', async () => {
  const forward = ['requested', 'waiting', 'pending', 'queued', 'in_progress'];
  for (let start = 0; start < forward.length; start++) {
    for (let moveAfter = 0; moveAfter < 6; moveAfter++) {
      const runs = [run(), run({ id: 9, head_sha: B, status: forward[start] })];
      const r = await read(runs, {
        afterServe: (i, rs) => {
          if (i === moveAfter) rs[1].status = forward[Math.min(start + 1, forward.length - 1)];
        },
      });
      assert.deepEqual(
        r.active.map((x) => x.id),
        [9],
        `start=${forward[start]} moveAfter=${moveAfter}`
      );
    }
  }
});
test('a run that completes mid-read is not reported busy forever', async () => {
  const r = await read([run(), run({ id: 9, head_sha: B, status: 'in_progress' })], {
    afterServe: (i, rs) => {
      rs[1].status = 'completed';
    },
  });
  assert.ok(r.active.length <= 1);
  assert.deepEqual(await read([run(), run({ id: 9, head_sha: B, status: 'completed' })]), idle);
});
test('steady state is one runs request per poll, with no event or status filter and a created window', async () => {
  const urls = [];
  const reader = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: fakeGh([run()], { urls }) });
  for (let i = 0; i < 5; i++) assert.deepEqual(await reader(), idle);
  assert.equal(
    urls.filter((u) => !u.pathname.endsWith('/runs')).length,
    1,
    'workflow identity is fetched once per reader'
  );
  const runsUrls = urls.filter((u) => u.pathname.endsWith('/runs'));
  assert.equal(runsUrls.length, 5, 'one runs request per poll');
  for (const u of runsUrls) {
    assert.equal(u.searchParams.get('branch'), 'main');
    assert.equal(u.searchParams.get('event'), null);
    assert.equal(u.searchParams.get('status'), null);
    assert.match(u.searchParams.get('created'), /^>=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(u.pathname.includes('/workflows/4242/runs'));
  }
  assert.ok(urls[0].pathname.endsWith('/workflows/ci.yml'));
});
test('a prior push run older than the window is found by a head_sha fallback, only while unregistered', async () => {
  const urls = [];
  const old = run({ created_at: '2020-01-01T00:00:00Z' });
  const reader = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: fakeGh([old], { urls }) });
  assert.deepEqual(await reader(), idle);
  const runsUrls = urls.filter((u) => u.pathname.endsWith('/runs'));
  assert.equal(runsUrls.length, 2);
  assert.equal(runsUrls[1].searchParams.get('head_sha'), A);
  assert.equal(runsUrls[1].searchParams.get('event'), 'push');
  assert.equal(runsUrls[1].searchParams.get('branch'), 'main');
  const none = await read([run({ id: 2, head_sha: B, created_at: '2020-01-01T00:00:00Z', status: 'queued' })]);
  assert.equal(none.registered, false);
});
test('pull_request runs need their own request without a branch filter, and only when asked for', async () => {
  const urls = [];
  await read([run()], { urls }, { blockEvents: ['push', 'pull_request'] });
  const prUrls = urls.filter((u) => u.pathname.endsWith('/runs') && u.searchParams.get('event') === 'pull_request');
  assert.equal(prUrls.length, 1);
  assert.equal(prUrls[0].searchParams.get('branch'), null);
  const defaults = [];
  await read([run()], { urls: defaults });
  assert.equal(defaults.filter((u) => u.searchParams.get('event') === 'pull_request').length, 0);
});
test('a rate-limited or erroring request is never idle', async () => {
  const reader = createCiReader({
    workflow: 'ci.yml',
    priorHead: A,
    gh: async () => {
      throw Object.assign(new Error('HTTP 403'), { code: 1 });
    },
  });
  await assert.rejects(reader(), /403/);
});
test('workflow identity must match the expected file', async () => {
  await assert.rejects(read([run()], { workflow: { id: 4242, path: '.github/workflows/other.yml' } }), /identity/);
  await assert.rejects(read([run()], { workflow: { path: '.github/workflows/ci.yml' } }), /identity/);
});
test('invalid blocking events are rejected', async () => {
  for (const blockEvents of [[], 'push', ['push;rm'], undefined === 1])
    await assert.rejects(read([run()], {}, { blockEvents }), /blocking events/);
});
test('a run row without an event string rejects', async () => {
  const gh = async (_c, args) => ({
    stdout: args.at(-1).includes('/runs')
      ? JSON.stringify([
          {
            total_count: 1,
            workflow_runs: [{ id: 1, run_attempt: 1, head_sha: A, status: 'completed', head_branch: 'main' }],
          },
        ])
      : JSON.stringify(WORKFLOW),
  });
  await assert.rejects(readCi({ workflow: 'ci.yml', priorHead: A, gh }), /malformed/);
});

// ---- credential-free transport ----
function fakeFetch(handler, seen = []) {
  return async (url, init) => {
    seen.push({ url: String(url), init });
    const r = handler(String(url), seen.length);
    return { status: r.status ?? 200, headers: new Headers(r.headers ?? {}), json: async () => r.body };
  };
}
test('anonymous transport sends no credentials, follows Link pages and feeds readCi', async () => {
  const seen = [];
  const rows = [run(), run({ id: 2, head_sha: B, status: 'queued' })];
  const fetchImpl = fakeFetch((url) => {
    if (!url.includes('/runs')) return { body: WORKFLOW };
    if (!url.includes('page=2'))
      return {
        body: { total_count: 2, workflow_runs: [rows[0]] },
        headers: { link: '<https://api.github.com/repos/Bohdanus/ph/actions/workflows/4242/runs?page=2>; rel="next"' },
      };
    return { body: { total_count: 2, workflow_runs: [rows[1]] } };
  }, seen);
  const r = await readCi({ workflow: 'ci.yml', priorHead: A, gh: httpsTransport({ fetchImpl }) });
  assert.equal(r.registered, true);
  assert.deepEqual(
    r.active.map((x) => x.id),
    [2]
  );
  assert.equal(seen.length, 3);
  for (const { init } of seen) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(
      Object.keys(init.headers).some((h) => /^(authorization|cookie)$/i.test(h)),
      false
    );
  }
});
test('anonymous transport fails closed on rate limit, other statuses, foreign origins and endless paging', async () => {
  const limited = httpsTransport({
    fetchImpl: fakeFetch(() => ({ status: 403, headers: { 'x-ratelimit-remaining': '0' } })),
  });
  await assert.rejects(
    readCi({ workflow: 'ci.yml', priorHead: A, gh: limited }),
    (error) => error instanceof CiRateLimited && /HTTP 403/.test(error.message)
  );
  const server = httpsTransport({ fetchImpl: fakeFetch(() => ({ status: 502 })) });
  await assert.rejects(readCi({ workflow: 'ci.yml', priorHead: A, gh: server }), /HTTP 502/);
  const foreign = httpsTransport({
    fetchImpl: fakeFetch(() => ({
      body: { total_count: 0, workflow_runs: [] },
      headers: { link: '<https://evil.example/x>; rel="next"' },
    })),
  });
  await assert.rejects(
    foreign('gh', ['api', '--paginate', '--slurp', 'repos/Bohdanus/ph/actions/workflows/1/runs']),
    /non-GitHub/
  );
  const endless = httpsTransport({
    fetchImpl: fakeFetch(() => ({
      body: { total_count: 0, workflow_runs: [] },
      headers: { link: '<https://api.github.com/x?page=9>; rel="next"' },
    })),
  });
  await assert.rejects(
    endless('gh', ['api', '--paginate', '--slurp', 'repos/Bohdanus/ph/actions/workflows/1/runs']),
    /Too many pages/
  );
  await assert.rejects(
    httpsTransport({ fetchImpl: fakeFetch(() => ({ body: {} })) })('gh', ['api', 'https://evil.example/x']),
    /non-GitHub/
  );
});

// ---- CLI ----
test('CLI usage error exits 2 and prints no secret', () => {
  const file = path.resolve('scripts/lib/ci-push-guard.mjs');
  const r = spawnSync(process.execPath, [file, 'ci.yml'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage/);
});

test('a prior push run older than the lookback window costs ONE extra request, not one per poll (rate-limit budget)', async () => {
  const urls = [];
  const old = run({ id: 7, head_sha: A, created_at: '2000-01-01T00:00:00Z' });
  const reader = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: fakeGh([old], { urls }) });
  const first = await reader();
  assert.equal(first.registered, true);
  const afterFirst = urls.length; // identity + window + head_sha fallback
  await reader();
  await reader();
  assert.equal(urls.length - afterFirst, 2, 'one request per later poll');
});

// ---- registration is a per-reader latch (PEMSG-1971: the latch had no test of its own) ----
test('registration latches per reader: once the prior main push run was seen, a later poll that no longer lists it stays registered', async () => {
  const live = [run({ id: 7 })];
  const reader = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: fakeGh(live) });
  assert.equal((await reader()).registered, true);
  live.length = 0; // aged out of every listing, or deleted
  assert.equal((await reader()).registered, true, 'a registered push run cannot unregister');
  // The latch belongs to the reader: a new reader, or the same history seen for another prior SHA, starts unregistered.
  const fresh = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: fakeGh(live) });
  assert.equal((await fresh()).registered, false);
  const other = createCiReader({ workflow: 'ci.yml', priorHead: B, gh: fakeGh([run({ id: 7 })]) });
  assert.equal((await other()).registered, false, 'a push run of A does not register B');
});
test('the latch is set only by a main PUSH run at the prior SHA, never by a pull_request or dispatch run of that SHA', async () => {
  const live = [
    run({ id: 8, event: 'pull_request', head_branch: 'feature' }),
    run({ id: 9, event: 'repository_dispatch' }),
  ];
  const reader = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: fakeGh(live) });
  assert.equal((await reader()).registered, false);
  assert.equal((await reader()).registered, false, 'still not registered on the second poll');
  live.push(run({ id: 10 })); // the real push run appears
  assert.equal((await reader()).registered, true);
});
test('a server that ignores the branch filter cannot register the prior SHA with a push run of another branch', async () => {
  const unfiltered = async (_cmd, args) => {
    const url = new URL(args.at(-1), 'https://api.github.com/');
    if (!url.pathname.endsWith('/runs')) return { stdout: JSON.stringify(WORKFLOW) };
    const rows = [run({ id: 11, head_branch: 'feature' })]; // a push run at A, but of a feature branch, whatever was asked for
    return { stdout: JSON.stringify([{ total_count: rows.length, workflow_runs: rows }]) };
  };
  const reader = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: unfiltered });
  assert.equal((await reader()).registered, false);
  assert.equal((await reader()).registered, false);
});

test('anonymous reader consumes complete stable page sets at different sizes', async () => {
  for (const count of [1, 4, 10]) {
    const seen = [];
    const fetchImpl = fakeFetch((url) => {
      if (!url.includes('/runs')) return { body: WORKFLOW };
      const page = Number(new URL(url).searchParams.get('page') ?? 1);
      return {
        body: {
          total_count: count,
          workflow_runs: [run({ id: page, status: page === count && count > 1 ? 'queued' : 'completed' })],
        },
        headers:
          page < count
            ? {
                link: `<https://api.github.com/repos/Bohdanus/ph/actions/workflows/4242/runs?page=${page + 1}>; rel="next"`,
              }
            : {},
      };
    }, seen);
    const snapshot = await readCi({ workflow: 'ci.yml', priorHead: A, gh: httpsTransport({ fetchImpl }) });
    assert.equal(snapshot.registered, true);
    assert.deepEqual(
      snapshot.active.map((r) => r.id),
      count > 1 ? [count] : []
    );
    assert.equal(seen.length, count + 1);
  }
});

test('changing page counts and duplicate rows cannot establish a snapshot', async () => {
  for (const second of [
    { total_count: 3, workflow_runs: [run({ id: 2 })] },
    { total_count: 2, workflow_runs: [run()] },
  ]) {
    const fetchImpl = fakeFetch((url) => {
      if (!url.includes('/runs')) return { body: WORKFLOW };
      if (url.includes('page=2')) return { body: second };
      return {
        body: { total_count: 2, workflow_runs: [run()] },
        headers: { link: '<https://api.github.com/runs?page=2>; rel="next"' },
      };
    });
    await assert.rejects(readCi({ workflow: 'ci.yml', priorHead: A, gh: httpsTransport({ fetchImpl }) }), /pagination/);
  }
});

test('rate limit reset and retry-after delay a fresh full snapshot within budget', async () => {
  for (const response of [
    { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2' } },
    { status: 429, headers: { 'retry-after': '2' } },
    { status: 403, headers: { 'retry-after': '2' } },
  ]) {
    let time = 0;
    const seen = [];
    const waits = [];
    const fetchImpl = fakeFetch((url, n) => {
      if (n === 2) return response;
      if (!url.includes('/runs')) return { body: WORKFLOW };
      return { body: { total_count: 1, workflow_runs: [run()] } };
    }, seen);
    const read = createCiReader({
      workflow: 'ci.yml',
      priorHead: A,
      gh: httpsTransport({ fetchImpl, now: () => time }),
    });
    await waitForCiIdle({
      read,
      timeoutMs: 5000,
      pollMs: 100,
      quietMs: 10,
      now: () => time,
      delay: async (ms) => {
        waits.push(ms);
        time += ms;
      },
      log: () => {},
    });
    assert.deepEqual(waits, [2000, 10]);
    assert.equal(seen.length, 4);
  }
});

test('rate limit past deadline defers without retry, and ordinary 403 stays unavailable', async () => {
  for (const [headers, expected] of [
    [{ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '10' }, 'rate-limited'],
    [{}, 'unavailable'],
  ]) {
    let time = 0;
    const seen = [];
    const read = createCiReader({
      workflow: 'ci.yml',
      priorHead: A,
      gh: httpsTransport({
        now: () => time,
        fetchImpl: fakeFetch(() => ({ status: 403, headers }), seen),
      }),
    });
    await assert.rejects(
      waitForCiIdle({
        read,
        timeoutMs: 1000,
        pollMs: 100,
        quietMs: 10,
        now: () => time,
        delay: async (ms) => {
          time += ms;
        },
        log: () => {},
      }),
      (error) => error instanceof CiWaitBlocked && error.details.last.state === expected
    );
    if (expected === 'rate-limited') assert.equal(seen.length, 1);
    else assert.equal(seen.length, 10);
  }
});

test('a rate limit invalidates the first quiet observation', async () => {
  let time = 0,
    calls = 0;
  const read = async () => {
    if (++calls === 2) throw new CiRateLimited(429, 20);
    return idle;
  };
  await waitForCiIdle({
    read,
    timeoutMs: 100,
    pollMs: 10,
    quietMs: 5,
    now: () => time,
    delay: async (ms) => {
      time += ms;
    },
    log: () => {},
  });
  assert.equal(calls, 4);
  assert.equal(time, 30);
});

test('a timed-out page cannot yield a partial or ready snapshot', async () => {
  const seen = [];
  const fetchImpl = fakeFetch((url) => {
    if (!url.includes('/runs')) return { body: WORKFLOW };
    if (url.includes('page=2')) throw new DOMException('Timed out', 'TimeoutError');
    return {
      body: { total_count: 2, workflow_runs: [run()] },
      headers: { link: '<https://api.github.com/runs?page=2>; rel="next"' },
    };
  }, seen);
  const read = createCiReader({ workflow: 'ci.yml', priorHead: A, gh: httpsTransport({ fetchImpl }) });
  await assert.rejects(read(), /Timed out/);
  assert.equal(seen.length, 3);
});

test('retry-after HTTP dates and primary reset use the later limit', async () => {
  const transport = httpsTransport({
    now: () => 1000,
    fetchImpl: fakeFetch(() => ({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '4', 'retry-after': new Date(5000).toUTCString() },
    })),
  });
  await assert.rejects(
    transport('gh', ['api', 'repos/Bohdanus/ph']),
    (error) => error instanceof CiRateLimited && error.retryAfterMs === 4000
  );
});

test('repeated limits without usable timing back off and defer within the deadline', async () => {
  let time = 0,
    calls = 0;
  const waits = [];
  await assert.rejects(
    waitForCiIdle({
      read: async () => {
        calls++;
        throw new CiRateLimited(429, null);
      },
      timeoutMs: 200_000,
      pollMs: 10,
      quietMs: 5,
      now: () => time,
      delay: async (ms) => {
        waits.push(ms);
        time += ms;
      },
      log: () => {},
    }),
    (error) => error instanceof CiWaitBlocked && error.details.last.state === 'rate-limited'
  );
  assert.deepEqual(waits, [60_000, 120_000]);
  assert.equal(calls, 3);
});
