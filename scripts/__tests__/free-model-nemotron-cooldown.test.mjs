import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completeWithFreeModel, orderFreeModelRoutes, quarantineFailedNemotronRoutes } from '../free-model-pool.mjs';
import {
  freeModelProfile,
  isDisabledFreeModel,
  modelStrengthRank,
  NEMOTRON_COOLDOWN_HOURS,
  SOLAR_MINI_4_5_MODEL,
} from '../lib/free-model-policy.mjs';
import {
  activeQuarantineKeys,
  quarantineKey,
  readQuarantineState,
  releaseQuarantine,
  upsertQuarantine,
  writeQuarantineState,
} from '../lib/free-model-quarantine.mjs';

const ULTRA = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const OPENCODE_ULTRA = 'nemotron-3-ultra-free';
const QUARTER_HOUR_MS = 15 * 60 * 1000;
const UPSTREAM = { provider_name: 'Nvidia' };
const ADAPTER_ROUTES = [
  ['kilo', ULTRA, 'runKilo', { kiloCommand: 'fake-kilo' }],
  ['opencode', OPENCODE_ULTRA, 'runOpenCode', { opencodeCommand: 'fake-opencode' }],
];

async function withTempDir(body) {
  const directory = await mkdtemp(join(tmpdir(), 'nemotron-cooldown-'));
  try {
    return await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const answer = () =>
  reply({
    model: ULTRA,
    choices: [{ message: { content: 'A complete answer.' }, finish_reason: 'stop' }],
    usage: { cost: 0 },
  });
const failure = (status, metadata) => reply({ error: { message: 'upstream failed', metadata } }, status);
const choice = (content, finishReason, error) =>
  reply({ model: ULTRA, choices: [{ message: { content }, finish_reason: finishReason, ...(error && { error }) }] });
/** A failure reported after HTTP 200 was committed: the status is only in the body. */
const inBody = (code, metadata) => reply({ error: { code, message: 'upstream failed', metadata } });
const quotaLeft = (remaining) =>
  reply({ data: { free_model_daily_requests: { remaining, limit: 50, used: 50 - remaining } } });
const timedOut = () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

/** Mocked catalogs, a positive OpenRouter quota and scripted completions. Nothing reaches the network. */
function mockProviders(completions = [], { pricing = { prompt: '0', completion: '0' }, laterQuota } = {}) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/key')) return requests.length > 0 && laterQuota ? laterQuota() : quotaLeft(40);
    if (url.endsWith('/chat/completions')) {
      requests.push({ body: JSON.parse(init.body), signal: init.signal });
      return (completions.length > 1 ? completions.shift() : completions[0])();
    }
    if (url.includes('opencode.ai')) return reply({ data: [{ id: OPENCODE_ULTRA, owned_by: 'opencode' }] });
    return reply({ data: [{ id: ULTRA, name: 'Nemotron 3 Ultra', pricing }] });
  };
  return { fetchImpl, requests };
}

function run(directory, options) {
  return completeWithFreeModel('review this', {
    provider: 'openrouter',
    openRouterKey: 'test-key',
    readWindowsUserOpenRouterKey: () => '',
    groqApiKey: '',
    groqApiKeys: [],
    kiloCommand: '',
    opencodeCommand: '',
    quarantineFile: join(directory, 'quarantine.json'),
    poolStateFile: join(directory, 'pool-state.json'),
    initializeLegacyQuarantine: false,
    waitForKiloBackoff: async () => {},
    waitForRetryAfter: async () => {},
    ...options,
  });
}

async function isHeld(directory, source = 'openrouter', model = ULTRA) {
  const state = await readQuarantineState(join(directory, 'quarantine.json'));
  return activeQuarantineKeys(state).has(quarantineKey(source, model));
}

describe('Nemotron: tried first, cooled down after a failure', () => {
  it('is no longer disabled outright, while the other Solar Mini routes stay disabled', () => {
    expect(isDisabledFreeModel(ULTRA, 'NVIDIA: Nemotron 3 Ultra (free)')).toBe(false);
    expect(isDisabledFreeModel('upstage/solar-mini-other')).toBe(true);
    expect(isDisabledFreeModel(SOLAR_MINI_4_5_MODEL)).toBe(false);
  });

  it('ranks Nemotron 3 Ultra ahead of every other route', () => {
    expect(modelStrengthRank(ULTRA)).toBeLessThan(modelStrengthRank(SOLAR_MINI_4_5_MODEL));
    const ordered = orderFreeModelRoutes([
      { source: 'kilo', model: SOLAR_MINI_4_5_MODEL, name: 'Solar' },
      { source: 'openrouter', model: ULTRA, name: 'Nemotron 3 Ultra' },
    ]);
    expect(ordered[0].model).toBe(ULTRA);
  });

  it('holds a failed Nemotron route for a few hours, so the next run skips it, and releases it afterwards', async () => {
    await withTempDir(async (directory) => {
      const file = join(directory, 'quarantine.json');
      const now = Date.UTC(2026, 11, 18, 12, 0, 0);
      const held = await quarantineFailedNemotronRoutes(
        [`openrouter/${ULTRA}: 503 overloaded`, 'kilo/other/model:free: 500', `openrouter/${ULTRA}: 429`],
        file,
        now
      );
      expect(held).toEqual([`openrouter/${ULTRA}`]);
      const state = await readQuarantineState(file);
      const key = quarantineKey('openrouter', ULTRA);
      expect(activeQuarantineKeys(state, now + 60_000).has(key)).toBe(true);
      expect(activeQuarantineKeys(state, now + (NEMOTRON_COOLDOWN_HOURS * 3600 + 60) * 1000).has(key)).toBe(false);
      expect(activeQuarantineKeys(state, now + 60_000).has(quarantineKey('kilo', 'other/model:free'))).toBe(false);
    });
  });

  it('records nothing when no Nemotron route failed', async () => {
    expect(
      await quarantineFailedNemotronRoutes(['kilo/other/model:free: 500'], '/nonexistent/never-written.json')
    ).toEqual([]);
  });
});

describe('Nemotron route profile', () => {
  it('asks the verified OpenRouter route for high reasoning and its whole output cap, even over a low request', () => {
    for (const requested of [undefined, 256, 65536]) {
      expect(freeModelProfile(ULTRA, requested, 'openrouter')).toEqual({
        maxTokens: 65536,
        timeoutMs: QUARTER_HOUR_MS,
        reasoningEffort: 'high',
      });
    }
  });

  it('invents no reasoning or output limit for a route whose limits were not verified', () => {
    for (const [source, model] of [
      ['kilo', ULTRA],
      ['opencode', OPENCODE_ULTRA],
      [undefined, ULTRA],
    ]) {
      expect(freeModelProfile(model, undefined, source)).toEqual({
        maxTokens: 1200,
        timeoutMs: QUARTER_HOUR_MS,
        reasoningEffort: null,
      });
      expect(freeModelProfile(model, 256, source).maxTokens).toBe(256);
    }
  });

  it('leaves the Solar Mini and ordinary profiles alone', () => {
    expect(freeModelProfile(SOLAR_MINI_4_5_MODEL, 256, 'openrouter')).toEqual({
      maxTokens: 4096,
      timeoutMs: 30 * 60 * 1000,
      reasoningEffort: 'high',
    });
    expect(freeModelProfile('nvidia/nemotron-3.5-lightning:free', undefined, 'openrouter')).toEqual({
      maxTokens: 1200,
      timeoutMs: 5 * 60 * 1000,
      reasoningEffort: null,
    });
  });
});

describe('Nemotron adapter payloads', () => {
  it('sends the profile to OpenRouter with a 15-minute abort signal', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await withTempDir(async (directory) => {
        const { fetchImpl, requests } = mockProviders([answer]);
        await run(directory, { fetchImpl, maxTokens: 256 });
        expect(requests[0].body).toEqual({
          model: ULTRA,
          messages: [{ role: 'user', content: 'review this' }],
          max_tokens: 65536,
          reasoning: { effort: 'high' },
        });
        const call = timeout.mock.results.findIndex((result) => result.value === requests[0].signal);
        expect(timeout.mock.calls[call]).toEqual([QUARTER_HOUR_MS]);
      });
    } finally {
      timeout.mockRestore();
    }
  });

  it.each(ADAPTER_ROUTES)(
    'hands the %s adapter a 15-minute limit and no unverified output cap',
    async (provider, model, name, extra) => {
      await withTempDir(async (directory) => {
        const adapter = vi.fn(async () => ({ model, content: 'A complete answer.', finishReason: 'stop' }));
        await run(directory, { fetchImpl: mockProviders().fetchImpl, provider, [name]: adapter, ...extra });
        expect(adapter).toHaveBeenCalledWith(
          expect.objectContaining({ model, maxTokens: 1200, timeoutMs: QUARTER_HOUR_MS })
        );
      });
    }
  );

  it('keeps the same profile after the route is disabled and then enabled again', async () => {
    await withTempDir(async (directory) => {
      const file = join(directory, 'quarantine.json');
      const state = await readQuarantineState(file);
      upsertQuarantine(state, { source: 'openrouter', model: ULTRA, reason: 'poor_performance' });
      await writeQuarantineState(state, file);
      const { fetchImpl, requests } = mockProviders([answer]);
      await expect(run(directory, { fetchImpl })).rejects.toThrow(/No verified free model route matches/);
      expect(requests).toEqual([]);

      releaseQuarantine(state, 'openrouter', ULTRA);
      await writeQuarantineState(state, file);
      await run(directory, { fetchImpl });
      expect(requests[0].body).toMatchObject({ max_tokens: 65536, reasoning: { effort: 'high' } });
    });
  });

  it('sends nothing when the Nemotron route is no longer exactly free', async () => {
    await withTempDir(async (directory) => {
      const { fetchImpl, requests } = mockProviders([answer], { pricing: { prompt: '0.0000001', completion: '0' } });
      await expect(run(directory, { fetchImpl })).rejects.toThrow(/No verified free model route matches/);
      expect(requests).toEqual([]);
    });
  });
});

describe('Nemotron cooldown is for outages only', () => {
  it.each([
    ['a length cutoff with no text', () => choice('', 'length')],
    ['a length cutoff with partial text', () => choice('partial', 'length')],
    ['an empty completion', () => choice('', 'stop')],
    ['an unfinished completion', () => choice('partial', null)],
    ['a request timeout', timedOut],
    ['a gateway timeout', () => failure(504, UPSTREAM)],
    ['a typed provider timeout', () => choice('', 'error', { metadata: { error_type: 'timeout' } })],
    ['a timeout behind a bad gateway', () => failure(502, { error_type: 'timeout' })],
    ['the account rate limit', () => failure(429, { limit_source: 'openrouter_free_tier_per_minute' })],
    ['a generic server error', () => failure(500)],
    ['a 404 that names no provider, as an account setting gives', () => failure(404)],
    ['a typed not-found that names no provider', () => failure(404, { error_type: 'not_found' })],
    ['a gateway timeout inside HTTP 200', () => inBody(504, UPSTREAM)],
    ['a generic server error inside HTTP 200', () => inBody(500)],
    ['an unattributed rate limit inside HTTP 200', () => inBody(429)],
    ['the account rate limit inside HTTP 200', () => inBody(429, { limit_source: 'openrouter_free_tier_per_minute' })],
    [
      'a platform limit that also names a provider',
      () => inBody(429, { limit_source: 'openrouter_free_tier_per_minute', ...UPSTREAM }),
    ],
  ])('does not hold the route after %s', async (_name, completion) => {
    await withTempDir(async (directory) => {
      const { fetchImpl } = mockProviders([completion]);
      await expect(run(directory, { fetchImpl })).rejects.toThrow(/No free model completed/);
      expect(await isHeld(directory)).toBe(false);
    });
  });

  it.each([
    ['is down', () => failure(502)],
    ['is unavailable', () => failure(503)],
    ['cannot find the model upstream', () => failure(404, UPSTREAM)],
    ['reports a bad gateway inside HTTP 200', () => inBody(502)],
    ['reports no capacity inside an HTTP 200 choice', () => choice('', 'error', { code: 503 })],
    ['drops an answer part-way with a bad gateway', () => choice('partial', 'error', { code: 502 })],
    ['is rate limited upstream inside HTTP 200', () => inBody(429, UPSTREAM)],
    ['fails upstream', () => failure(500, UPSTREAM)],
    ['is rate limited upstream', () => failure(429, UPSTREAM)],
    ['reports overload mid-answer', () => choice('', 'error', { metadata: { error_type: 'provider_overloaded' } })],
    ['rate limits mid-answer', () => choice('', 'error', { metadata: { error_type: 'rate_limit_exceeded' } })],
  ])('holds the route when the provider %s', async (_name, completion) => {
    await withTempDir(async (directory) => {
      const { fetchImpl } = mockProviders([completion]);
      await expect(run(directory, { fetchImpl })).rejects.toThrow(/No free model completed/);
      expect(await isHeld(directory)).toBe(true);
    });
  });

  it.each([
    ['cannot be read', () => reply({}, 500)],
    ['reports nothing left', () => quotaLeft(0)],
  ])('holds an upstream rate limit even when the quota afterwards %s', async (_name, laterQuota) => {
    await withTempDir(async (directory) => {
      const { fetchImpl } = mockProviders([() => failure(429, UPSTREAM)], { laterQuota });
      await expect(run(directory, { fetchImpl })).rejects.toThrow(/No free model completed/);
      expect(await isHeld(directory)).toBe(true);
    });
  });

  it('does not hold a route that answered on its retry', async () => {
    await withTempDir(async (directory) => {
      const { fetchImpl, requests } = mockProviders([() => failure(503, UPSTREAM), answer]);
      await run(directory, { fetchImpl });
      expect(requests).toHaveLength(2);
      expect(await isHeld(directory)).toBe(false);
    });
  });

  it.each(ADAPTER_ROUTES)(
    'holds the %s route for an outage and not for a cutoff or timeout',
    async (provider, model, name, extra) => {
      await withTempDir(async (directory) => {
        const attempt = async (adapter) => {
          const options = { fetchImpl: mockProviders().fetchImpl, provider, [name]: adapter, ...extra };
          await expect(run(directory, options)).rejects.toThrow(/No free model completed/);
          return isHeld(directory, provider, model);
        };
        expect(await attempt(async () => ({ finishReason: 'length', content: '' }))).toBe(false);
        expect(await attempt(async () => ({ error: 'completion exceeded 900000 ms' }))).toBe(false);
        expect(await attempt(async () => Promise.reject(new Error('timed out')))).toBe(false);
        expect(await attempt(async () => ({ error: 'gateway', status: 504, modelAttributable: true }))).toBe(false);
        expect(await attempt(async () => ({ error: 'not found', status: 404 }))).toBe(false);
        expect(await attempt(async () => ({ error: 'unavailable', status: 503 }))).toBe(true);
      });
    }
  );

  it.each(ADAPTER_ROUTES)('holds the %s route for a 404 about the model', async (provider, model, name, extra) => {
    await withTempDir(async (directory) => {
      const adapter = async () => ({ error: 'model not found', status: 404, modelAttributable: true });
      const options = { fetchImpl: mockProviders().fetchImpl, provider, [name]: adapter, ...extra };
      await expect(run(directory, options)).rejects.toThrow(/No free model completed/);
      expect(await isHeld(directory, provider, model)).toBe(true);
    });
  });

  it.each([
    [true, { errorType: 'provider_overloaded' }],
    [true, { errorType: 'provider.unavailable' }],
    [true, { errorType: 'model.overloaded' }],
    [false, { errorType: 'timeout', status: 502 }],
    [false, { errorType: 'provider.timeout', status: 503 }],
    [false, { errorType: 'provider.error' }],
  ])('reads the typed OpenCode error: held %s for %o', async (held, fields) => {
    const failed = { error: 'failed', ...fields };
    const thrown = Object.assign(new Error('failed'), fields);
    for (const runOpenCode of [async () => failed, async () => Promise.reject(thrown)]) {
      await withTempDir(async (directory) => {
        const options = { fetchImpl: mockProviders().fetchImpl, provider: 'opencode', opencodeCommand: 'fake' };
        await expect(run(directory, { ...options, runOpenCode })).rejects.toThrow(/No free model completed/);
        expect(await isHeld(directory, 'opencode', OPENCODE_ULTRA)).toBe(held);
      });
    }
  });

  it('does not hold the OpenCode route when the account quota is spent', async () => {
    await withTempDir(async (directory) => {
      const quota = { error: 'free limit', status: 429, modelAttributable: true, accountQuota: true };
      for (const runOpenCode of [async () => quota, async () => Promise.reject(Object.assign(new Error(), quota))]) {
        const options = { fetchImpl: mockProviders().fetchImpl, provider: 'opencode', opencodeCommand: 'fake' };
        await expect(run(directory, { ...options, runOpenCode })).rejects.toThrow(/No free model completed/);
        expect(await isHeld(directory, 'opencode', OPENCODE_ULTRA)).toBe(false);
      }
    });
  });

  it.each(ADAPTER_ROUTES)(
    'holds the %s route when its adapter throws an outage',
    async (provider, model, name, extra) => {
      await withTempDir(async (directory) => {
        const adapter = async () => Promise.reject(Object.assign(new Error('unavailable'), { status: 503 }));
        const options = { fetchImpl: mockProviders().fetchImpl, provider, [name]: adapter, ...extra };
        await expect(run(directory, options)).rejects.toThrow(/No free model completed/);
        expect(await isHeld(directory, provider, model)).toBe(true);
      });
    }
  );
});
