import { describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync, symlinkSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  catalogCandidates,
  completeWithFreeModel as completeWithFreeModelImplementation,
  CONTROL_PLANE_TIMEOUT_MS,
  discoverGroqKeyFiles,
  filterOpenCodePath,
  isContentPolicyError,
  loadCatalogs,
  main,
  MAX_CATALOG_RESPONSE_BYTES,
  MAX_COMPLETION_RESPONSE_BYTES,
  normalizeGroqKeys,
  orderFreeModelRoutes,
  readBoundedPrompt,
  resolveOpenCodeCommand,
  runOpenCodeCompletion,
  zeroPriced,
} from '../free-model-pool.mjs';
import { COMPLETION_TIMEOUT_MS } from '../lib/free-model-kilo.mjs';
import { SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS } from '../lib/free-model-policy.mjs';
import { readQuarantineState } from '../lib/free-model-quarantine.mjs';

vi.setConfig({ testTimeout: 30_000 });

const completeWithFreeModel = async (prompt, options = {}) => {
  const temporaryDirectory = options.quarantineFile ? null : await mkdtemp(join(tmpdir(), 'free-model-pool-test-'));
  const quarantineFile = options.quarantineFile ?? join(temporaryDirectory, 'quarantine.json');
  try {
    return await completeWithFreeModelImplementation(prompt, {
      kiloCommand: '',
      openRouterKey: '',
      readWindowsUserOpenRouterKey: () => '',
      groqApiKey: '',
      groqApiKeys: [],
      groqFreePlan: false,
      opencodeCommand: '',
      quarantineFile,
      poolStateFile: options.poolStateFile ?? `${quarantineFile}.pool-state.json`,
      ...options,
      initializeLegacyQuarantine: false,
    });
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
};

async function writeFakeOpenCode(directory, source, name = 'fake-opencode') {
  const commandPath = join(directory, name);
  if (process.platform === 'win32') {
    const scriptPath = `${commandPath}.cjs`;
    const shimPath = `${commandPath}.cmd`;
    await writeFile(scriptPath, `${source}\n`, 'utf8');
    await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return shimPath;
  }
  await writeFile(commandPath, `#!/usr/bin/env node\n${source}\n`, { encoding: 'utf8', mode: 0o700 });
  return commandPath;
}

describe('OpenCode terminal signal cleanup', () => {
  it.skipIf(process.platform === 'win32').each([
    ['SIGINT', false],
    ['SIGTERM', false],
    ['SIGHUP', false],
    ['SIGINT', true],
  ])(
    'drains concurrent detached children on %s with existing once listener %s',
    async (signal, existingOnce) => {
      const moduleUrl = pathToFileURL(resolve('scripts/free-model-pool.mjs')).href;
      const source = `
        import { spawn } from 'node:child_process';
        import { runOpenCodeCompletion } from ${JSON.stringify(moduleUrl)};
        ${existingOnce ? "process.once('SIGINT', () => process.send({ handled: true }));" : ''}
        const spawnImpl = (_command, _args, options) => {
          const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
          child.once('spawn', () => process.send({ pid: child.pid }));
          return child;
        };
        await Promise.all([1, 2].map(() => runOpenCodeCompletion({
          command: process.execPath, model: 'beam-free', prompt: 'test', timeoutMs: 30000, spawnImpl,
        }))).catch(() => {});
      `;
      const parent = spawn(process.execPath, ['--input-type=module', '-e', source], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      const pids = [];
      let handled = 0;
      let stderr = '';
      parent.stderr.on('data', (chunk) => (stderr += chunk));
      const exited = new Promise((resolveExit) =>
        parent.once('exit', (code, exitSignal) => resolveExit({ code, exitSignal }))
      );
      let timer;
      try {
        await Promise.race([
          new Promise((resolveReady) => {
            parent.on('message', ({ pid, handled: wasHandled }) => {
              if (wasHandled) handled++;
              if (pid) pids.push(pid);
              if (pids.length === 2) resolveReady();
            });
          }),
          exited.then((result) => {
            throw new Error(`OpenCode test parent exited early: ${JSON.stringify(result)} ${stderr}`);
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('OpenCode test parent did not become ready')), 10000);
          }),
        ]);
        clearTimeout(timer);
        parent.kill(signal);
        const result = await Promise.race([
          exited,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('OpenCode test parent did not exit')), 10000);
          }),
        ]);
        clearTimeout(timer);
        expect(result).toEqual(existingOnce ? { code: 0, exitSignal: null } : { code: null, exitSignal: signal });
        expect(handled).toBe(existingOnce ? 1 : 0);
        for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
        pids.length = 0;
      } finally {
        clearTimeout(timer);
        if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
        for (const pid of pids) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            // The owned process group has already exited.
          }
        }
      }
    },
    20000
  );

  it('fails closed when Windows tree termination succeeds but output pipes never close', async () => {
    const child = new EventEmitter();
    child.pid = 12345678;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = vi.fn();
    const terminateWindowsProcessTreeImpl = vi.fn(async () => {});
    await expect(
      runOpenCodeCompletion({
        command: process.platform === 'win32' ? process.execPath : `${process.execPath}.exe`,
        model: 'beam-free',
        prompt: 'test',
        timeoutMs: 1,
        platform: 'win32',
        spawnImpl: () => child,
        terminateWindowsProcessTreeImpl,
      })
    ).rejects.toMatchObject({ safetyStop: true, message: expect.stringContaining('did not close') });
    expect(terminateWindowsProcessTreeImpl).toHaveBeenCalledWith(child.pid);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    expect(child.unref).toHaveBeenCalledOnce();
  }, 180_000);

  it.skipIf(process.platform === 'win32')(
    'fails closed if a terminated child never closes its output pipes',
    async () => {
      const child = new EventEmitter();
      child.pid = 12345678;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.unref = vi.fn();
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
      try {
        await expect(
          runOpenCodeCompletion({
            command: process.execPath,
            model: 'beam-free',
            prompt: 'test',
            timeoutMs: 1,
            platform: 'linux',
            spawnImpl: () => child,
          })
        ).rejects.toMatchObject({ safetyStop: true, message: expect.stringContaining('did not close') });
        expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
        expect(child.unref).toHaveBeenCalledOnce();
      } finally {
        kill.mockRestore();
      }
    }
  );
});

const kiloRow = (id) => ({ id, isFree: true, pricing: { prompt: '0', completion: '0' } });
const openRouterRow = (id) => ({ id: `${id}:free`, pricing: { prompt: '0', completion: '0' } });

async function responseWithReadableBody(response) {
  if (response instanceof Response) return response;
  const payload = typeof response?.json === 'function' ? await response.json() : undefined;
  const status = response?.status ?? (response?.ok === false ? 500 : 200);
  return new Response(payload === undefined ? '' : JSON.stringify(payload), { status });
}

function readableFetch(fetchImpl) {
  return vi.fn(async (...args) => responseWithReadableBody(await fetchImpl(...args)));
}

function catalogFetch({ kilo = [], openrouter = [], opencode = [], groq = [], keyInfo, chat }) {
  return readableFetch(async (url, options = {}) => {
    let response;
    if (url.endsWith('/models') && url.includes('openrouter')) {
      response = { ok: true, json: async () => ({ data: openrouter }) };
    } else if (url.includes('opencode.ai')) {
      response = { ok: true, json: async () => ({ data: opencode }) };
    } else if (url.includes('api.groq.com') && url.endsWith('/models')) {
      response = { ok: true, json: async () => ({ data: groq }) };
    } else if (url.includes('/api/v1/key')) {
      response = keyInfo?.() ?? {
        ok: true,
        json: async () => ({ data: { free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 } } }),
      };
    } else if (url.endsWith('/models')) {
      response = { ok: true, json: async () => kilo };
    } else {
      response = await chat(url, options);
    }
    return response;
  });
}

describe('free model catalog filtering', () => {
  it('requires both input and output prices to be exactly zero', () => {
    expect(zeroPriced({ prompt: '0', completion: '0' })).toBe(true);
    expect(zeroPriced({ prompt: '0', completion: '0.000001' })).toBe(false);
    expect(zeroPriced({ prompt: '-1', completion: '-1' })).toBe(false);
  });

  it('keeps only explicit free variants from both catalogs', () => {
    const data = [
      { id: 'a:free', pricing: { prompt: '0', completion: '0' }, isFree: true },
      { id: 'b', pricing: { prompt: '0', completion: '0' }, isFree: true },
      { id: 'c:free', pricing: { prompt: '0', completion: '1' }, isFree: true },
      { id: 'paid', pricing: { prompt: '1', completion: '1' } },
    ];
    expect(catalogCandidates('openrouter', data).map((row) => row.model)).toEqual(['a:free']);
    expect(catalogCandidates('kilo', data).map((row) => row.model)).toEqual(['a:free', 'b']);
  });

  it('selects only documented OpenCode free IDs and the explicitly supported Groq model', () => {
    expect(
      catalogCandidates('opencode', [
        { id: 'beam-free', owned_by: 'opencode' },
        { id: 'beam', owned_by: 'opencode' },
        { id: 'other-free', owned_by: 'other' },
      ]).map((row) => row.model)
    ).toEqual(['beam-free']);
    expect(
      catalogCandidates('groq', [{ id: 'openai/gpt-oss-120b' }, { id: 'openai/gpt-oss-20b' }]).map((row) => row.model)
    ).toEqual(['openai/gpt-oss-120b']);
  });

  it('filters only currently quarantined source/model pairs', () => {
    const data = [
      kiloRow('keep:free'),
      kiloRow('kilo-auto/free'),
      kiloRow('google/gemma-4-31b-it:free'),
      kiloRow('recursive/flint-v1.0:free'),
    ];
    const quarantined = new Set([
      'kilo:kilo-auto/free',
      'kilo:google/gemma-4-31b-it:free',
      'kilo:recursive/flint-v1.0:free',
    ]);
    expect(catalogCandidates('kilo', data, quarantined).map((row) => row.model)).toEqual(['keep:free']);
  });

  it('allows the exact Solar Mini 4.5 free route on Kilo and provider-owned OpenCode', () => {
    const exactId = 'upstage/solar-mini-4-5-free';
    expect(catalogCandidates('kilo', [kiloRow(exactId)]).map((row) => row.model)).toEqual([exactId]);
    expect(catalogCandidates('openrouter', [{ id: exactId, pricing: { prompt: '0', completion: '0' } }])).toEqual([]);
    expect(catalogCandidates('opencode', [{ id: exactId, owned_by: 'opencode' }])).toEqual([
      { source: 'opencode', model: exactId, name: exactId, providerOwned: true },
    ]);
    expect(catalogCandidates('kilo', [kiloRow('upstage/solar-mini-4-5-free-v2:free')])).toEqual([]);
    expect(
      catalogCandidates('opencode', [
        { id: exactId, owned_by: 'other-provider' },
        { id: 'upstage/solar-mini-4-5-free-alias', owned_by: 'opencode' },
        { id: 'partner/solar-mini-extra-free', owned_by: 'opencode' },
        { id: 'vendor/renamed-free', name: 'NVIDIA Solar Mini 4.5', owned_by: 'opencode' },
      ])
    ).toEqual([]);
    expect(catalogCandidates('groq', [{ id: 'openai/gpt-oss-120b', name: 'Solar Mini compatibility alias' }])).toEqual(
      []
    );
    expect(
      orderFreeModelRoutes([
        { source: 'openrouter', model: exactId },
        { source: 'opencode', model: exactId, providerOwned: true },
        { source: 'opencode', model: 'vendor/renamed-free', name: 'Solar Mini alias' },
      ])
    ).toEqual([
      { source: 'openrouter', model: exactId },
      { source: 'opencode', model: exactId, providerOwned: true },
    ]);
  });

  it('skips catalog rows whose model IDs are not strings', () => {
    const candidates = catalogCandidates('kilo', [
      { id: 42, isFree: true, pricing: { prompt: '0', completion: '0' } },
      { id: { toString: () => 'invalid:free' }, isFree: true, pricing: { prompt: '0', completion: '0' } },
      kiloRow('valid:free'),
    ]);

    expect(candidates.map((candidate) => candidate.model)).toEqual(['valid:free']);
  });

  it('loads active quarantines and ignores expired entries during catalog selection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-quarantine-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const activeExpiry = new Date(Date.now() + 60_000).toISOString();
    const expiredTime = new Date(Date.now() - 60_000).toISOString();
    await writeFile(
      quarantineFile,
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          'kilo:blocked:free': {
            source: 'kilo',
            model: 'blocked:free',
            reason: 'rate_limit',
            quarantinedAt: new Date(Date.now() - 60_000).toISOString(),
            expiresAt: activeExpiry,
          },
          'kilo:recovered:free': {
            source: 'kilo',
            model: 'recovered:free',
            reason: 'provider_outage',
            quarantinedAt: new Date(Date.now() - 120_000).toISOString(),
            expiresAt: expiredTime,
          },
        },
      }),
      'utf8'
    );
    const fetchImpl = catalogFetch({
      kilo: [kiloRow('blocked:free'), kiloRow('recovered:free')],
      chat: vi.fn(),
    });

    try {
      const candidates = await loadCatalogs({ fetchImpl, openRouterKey: '', quarantineFile });
      expect(candidates.map((candidate) => candidate.model)).toEqual(['recovered:free']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps a model eligible on other providers when one provider/model pair is quarantined', () => {
    const solar = 'upstage/solar-mini-4-5-free';
    const quarantined = new Set([`openrouter:${solar}`]);

    expect(catalogCandidates('openrouter', [openRouterRow(solar.slice(0, -':free'.length))], quarantined)).toEqual([]);
    expect(catalogCandidates('kilo', [kiloRow(solar)], quarantined).map(({ model }) => model)).toEqual([solar]);
    expect(
      catalogCandidates('opencode', [{ id: solar, owned_by: 'opencode' }], quarantined).map(({ model }) => model)
    ).toEqual([solar]);
  });

  it('only requests catalogs from an explicitly selected provider', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-provider-filter-'));
    const fetchImpl = catalogFetch({
      kilo: [kiloRow('kilo-model:free')],
      openrouter: [openRouterRow('other/model')],
      opencode: [{ id: 'vendor/other-free', owned_by: 'opencode' }],
      groq: [{ id: 'openai/gpt-oss-120b' }],
      chat: vi.fn(),
    });

    try {
      const candidates = await loadCatalogs({
        fetchImpl,
        provider: 'kilo',
        openRouterKey: 'openrouter-key',
        groqApiKey: 'groq-key',
        includeGroq: true,
        quarantineFile: join(directory, 'quarantine.json'),
      });
      expect(candidates.map((candidate) => candidate.model)).toEqual(['kilo-model:free']);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.kilo.ai/api/gateway/models');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed before requesting catalogs when quarantine state is corrupt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-quarantine-corrupt-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const fetchImpl = vi.fn();
    await writeFile(quarantineFile, '{broken', 'utf8');

    try {
      await expect(loadCatalogs({ fetchImpl, openRouterKey: '', quarantineFile })).rejects.toThrow(/not valid JSON/);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves catalog order before global model-strength ordering', () => {
    const data = [
      kiloRow('unverified:free'),
      kiloRow('xingchen-agi/xing4.0-29b-a4b:free'),
      kiloRow('upstage/solar-mini-4-5-free'),
      kiloRow('also-unverified'),
    ];
    expect(catalogCandidates('kilo', data).map((row) => row.model)).toEqual([
      'unverified:free',
      'xingchen-agi/xing4.0-29b-a4b:free',
      'upstage/solar-mini-4-5-free',
      'also-unverified',
    ]);
    expect(orderFreeModelRoutes(catalogCandidates('kilo', data)).map((row) => row.model)).toEqual([
      'upstage/solar-mini-4-5-free',
      'xingchen-agi/xing4.0-29b-a4b:free',
      'unverified:free',
      'also-unverified',
    ]);
  });

  it('keeps OpenRouter catalog order intact before global route ranking', () => {
    const data = [
      openRouterRow('vendor/first'),
      openRouterRow('xingchen-agi/xing4.0-29b-a4b'),
      openRouterRow('google/gemma-4-31b-it'),
      openRouterRow('vendor/last'),
    ];
    expect(catalogCandidates('openrouter', data).map((row) => row.model)).toEqual([
      'vendor/first:free',
      'xingchen-agi/xing4.0-29b-a4b:free',
      'google/gemma-4-31b-it:free',
      'vendor/last:free',
    ]);
    expect(orderFreeModelRoutes(catalogCandidates('openrouter', data)).map((row) => row.model)).toEqual([
      'xingchen-agi/xing4.0-29b-a4b:free',
      'vendor/first:free',
      'google/gemma-4-31b-it:free',
      'vendor/last:free',
    ]);
  });

  it('ranks model strength before provider and keeps all exact Solar routes first', () => {
    const solar = 'upstage/solar-mini-4-5-free';
    const routes = orderFreeModelRoutes([
      { source: 'groq', model: 'openai/gpt-oss-120b' },
      { source: 'kilo', model: 'kilo-lower:free' },
      { source: 'opencode', model: 'beam-free' },
      { source: 'openrouter', model: 'vendor/first:free' },
      { source: 'kilo', model: solar },
      { source: 'openrouter', model: 'xingchen-agi/xing4.0-29b-a4b:free' },
      { source: 'opencode', model: solar, providerOwned: true },
    ]);

    expect(routes.map(({ source, model }) => `${source}:${model}`)).toEqual([
      `kilo:${solar}`,
      `opencode:${solar}`,
      'openrouter:xingchen-agi/xing4.0-29b-a4b:free',
      'kilo:kilo-lower:free',
      'openrouter:vendor/first:free',
      'opencode:beam-free',
      'groq:openai/gpt-oss-120b',
    ]);
  });

  it('interleaves providers within the same fallback strength tier', () => {
    expect(
      orderFreeModelRoutes([
        { source: 'kilo', model: 'kilo-1:free' },
        { source: 'kilo', model: 'kilo-2:free' },
        { source: 'openrouter', model: 'router-1:free' },
        { source: 'openrouter', model: 'router-2:free' },
        { source: 'opencode', model: 'code-1-free' },
      ]).map(({ source, model }) => `${source}/${model}`)
    ).toEqual([
      'kilo/kilo-1:free',
      'openrouter/router-1:free',
      'opencode/code-1-free',
      'kilo/kilo-2:free',
      'openrouter/router-2:free',
    ]);
  });

  it('blocks noncanonical Solar aliases by ID or display name while retaining the approved exact route', () => {
    const openCode = catalogCandidates('opencode', [
      {
        id: 'upstage/solar-mini-4-5-free-legacy',
        name: 'Solar Mini alias',
        owned_by: 'opencode',
      },
    ]);
    const openRouter = { source: 'openrouter', model: 'upstage/solar-mini-4-5-free' };

    expect(orderFreeModelRoutes([...openCode, openRouter])).toEqual([openRouter]);
  });

  it('accepts the exact Solar ID only from the provider-owned OpenCode catalog', () => {
    const model = 'upstage/solar-mini-4-5-free';
    const candidates = catalogCandidates('opencode', [{ id: model, owned_by: 'opencode' }]);

    expect(candidates).toEqual([{ source: 'opencode', model, name: model, providerOwned: true }]);
    expect(catalogCandidates('opencode', [{ id: model, owned_by: 'other-provider' }])).toEqual([]);
    expect(orderFreeModelRoutes(candidates)).toEqual(candidates);
  });

  it('routes provider-owned Solar through OpenCode after catalog verification', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({ opencode: [{ id: model, owned_by: 'opencode' }], chat: vi.fn() });
    const runOpenCode = vi.fn().mockResolvedValue({ model, content: 'OpenCode Solar', finishReason: 'stop' });

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        opencodeCommand: '/fake-opencode',
        runOpenCode,
      })
    ).resolves.toMatchObject({ source: 'opencode', model, content: 'OpenCode Solar' });
    expect(runOpenCode).toHaveBeenCalledWith({
      command: '/fake-opencode',
      model,
      prompt: 'prompt',
      maxTokens: 4096,
      timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
      providerOwned: true,
    });
  });

  it('exhausts OpenCode for the run after bare executable lookup returns ENOENT', async () => {
    const fetchImpl = catalogFetch({
      opencode: [
        { id: 'beam-free', owned_by: 'opencode' },
        { id: 'deepseek-v4.1-flash-free', owned_by: 'opencode' },
      ],
    });
    const missingExecutable = Object.assign(new Error('OpenCode CLI was not found'), { code: 'ENOENT' });
    const runOpenCode = vi.fn().mockRejectedValue(missingExecutable);

    await expect(
      completeWithFreeModel('prompt', { fetchImpl, opencodeCommand: 'opencode', runOpenCode })
    ).rejects.toThrow(/No free model completed/);
    expect(runOpenCode).toHaveBeenCalledTimes(1);
  });

  it('honors an explicit Solar token budget above the default', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({ kilo: [kiloRow(model)] });
    const runKilo = vi.fn().mockResolvedValue({ model, content: 'Kilo Solar', finishReason: 'stop' });

    await expect(
      completeWithFreeModel('prompt', { fetchImpl, kiloCommand: '/fake-kilo', maxTokens: 8192, runKilo })
    ).resolves.toMatchObject({ source: 'kilo', model, content: 'Kilo Solar' });
    expect(runKilo).toHaveBeenCalledWith({
      command: '/fake-kilo',
      source: 'kilo',
      model,
      prompt: 'prompt',
      maxTokens: 8192,
      timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
    });
  });

  it('pins a request to the exact free provider and model without fallback', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({
      kilo: [kiloRow(model), kiloRow('other-model:free')],
      openrouter: [openRouterRow(model.slice(0, -':free'.length))],
      opencode: [{ id: model, owned_by: 'opencode' }],
      chat: vi.fn(),
    });
    const runKilo = vi.fn().mockResolvedValue({
      model,
      content: 'Pinned Kilo Solar',
      finishReason: 'stop',
      usage: { cost: 0 },
    });

    const result = await completeWithFreeModel('prompt', {
      fetchImpl,
      provider: 'kilo',
      model,
      openRouterKey: 'openrouter-key',
      kiloCommand: '/fake-kilo',
      runKilo,
      opencodeCommand: '/fake-opencode',
      maxTokens: 8192,
    });

    expect(result).toMatchObject({ source: 'kilo', model, content: 'Pinned Kilo Solar' });
    expect(result.usage).toEqual({ cost: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.kilo.ai/api/gateway/models');
    expect(runKilo).toHaveBeenCalledTimes(1);
    expect(runKilo).toHaveBeenCalledWith({
      command: '/fake-kilo',
      source: 'kilo',
      model,
      prompt: 'prompt',
      maxTokens: 8192,
      timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
    });
  });

  it('does not infer when a pinned provider/model pair is absent from its live catalog', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({ kilo: [kiloRow('other-model:free')] });
    const runKilo = vi.fn();

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        provider: 'kilo',
        model,
        kiloCommand: '/fake-kilo',
        runKilo,
      })
    ).rejects.toThrow('No verified free model route matches kilo/' + model);
    expect(runKilo).not.toHaveBeenCalled();
  });

  it('retries truncated Kilo Solar once with a larger response-length budget', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({ kilo: [kiloRow(model)] });
    const runKilo = vi
      .fn()
      .mockResolvedValueOnce({ model, content: 'partial', finishReason: 'length' })
      .mockResolvedValueOnce({ model, content: 'complete', finishReason: 'stop' });

    await expect(
      completeWithFreeModel('prompt', { fetchImpl, kiloCommand: '/fake-kilo', runKilo })
    ).resolves.toMatchObject({ source: 'kilo', model, content: 'complete' });
    expect(runKilo.mock.calls.map(([options]) => options?.maxTokens)).toEqual([4096, 6144]);
  });

  it('retries truncated OpenCode Solar once with a larger response-length budget', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({ opencode: [{ id: model, owned_by: 'opencode' }] });
    const runOpenCode = vi
      .fn()
      .mockResolvedValueOnce({ model, content: 'partial', finishReason: 'length' })
      .mockResolvedValueOnce({ model, content: 'complete', finishReason: 'stop' });

    await expect(
      completeWithFreeModel('prompt', { fetchImpl, opencodeCommand: '/fake-opencode', runOpenCode })
    ).resolves.toMatchObject({ source: 'opencode', model, content: 'complete' });
    expect(runOpenCode.mock.calls.map(([options]) => options?.maxTokens)).toEqual([4096, 6144]);
  });

  it('blocks noncanonical Solar variants before any inference request', async () => {
    const model = 'upstage/solar-mini-4-5-free-v2:free';
    const chat = vi.fn();
    const runKilo = vi.fn();
    const runOpenCode = vi.fn();
    const fetchImpl = catalogFetch({
      kilo: [kiloRow(model)],
      openrouter: [openRouterRow(model.slice(0, -':free'.length))],
      opencode: [{ id: 'vendor/solar-mini-alias-free', owned_by: 'opencode' }],
      groq: [{ id: 'openai/gpt-oss-120b', name: 'Solar Mini compatibility alias' }],
      chat,
    });

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'openrouter-test',
        groqApiKey: 'groq-test',
        groqFreePlan: true,
        kiloCommand: '/fake-kilo',
        runKilo,
        opencodeCommand: '/fake-opencode',
        runOpenCode,
      })
    ).rejects.toThrow(/No free model completed/);
    expect(runKilo).not.toHaveBeenCalled();
    expect(runOpenCode).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps Kilo candidates available when the optional OpenRouter catalog is down', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-catalog-fallback-'));
    const quarantineFile = join(directory, 'quarantine.json');

    try {
      await writeFile(quarantineFile, JSON.stringify({ schemaVersion: 1, entries: {} }), 'utf8');
      const fetchImpl = readableFetch((url) =>
        url.includes('openrouter')
          ? Promise.resolve({ ok: false, status: 401 })
          : Promise.resolve({ ok: true, json: async () => [kiloRow('xingchen-agi/xing4.0-29b-a4b:free')] })
      );
      const errors = [];
      const candidates = await loadCatalogs({
        fetchImpl,
        openRouterKey: 'test',
        quarantineFile,
        onCatalogError: (source) => errors.push(source),
      });
      expect(candidates.map((row) => row.model)).toEqual(['xingchen-agi/xing4.0-29b-a4b:free']);
      expect(errors).toEqual(['openrouter']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses an oversized catalog body', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-catalog-oversized-'));
    const quarantineFile = join(directory, 'quarantine.json');

    try {
      await writeFile(quarantineFile, JSON.stringify({ schemaVersion: 1, entries: {} }), 'utf8');
      const fetchImpl = readableFetch(() => new Response(Buffer.alloc(MAX_CATALOG_RESPONSE_BYTES + 1)));
      const errors = [];
      const candidates = await loadCatalogs({
        fetchImpl,
        openRouterKey: '',
        quarantineFile,
        onCatalogError: (_source, error) => errors.push(error.message),
      });

      expect(candidates).toEqual([]);
      expect(errors).toHaveLength(2);
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`${MAX_CATALOG_RESPONSE_BYTES}-byte limit`),
          expect.stringContaining('opencode catalog exceeds'),
        ])
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('free model rotation', () => {
  it('falls through to OpenCode using its tool-disabled completion adapter', async () => {
    const chat = vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });
    const fetchImpl = catalogFetch({
      kilo: [kiloRow('kilo:free')],
      opencode: [{ id: 'beam-free', owned_by: 'opencode' }],
      chat,
    });
    const runOpenCode = vi.fn().mockResolvedValue({ content: 'OpenCode result', finishReason: 'stop' });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      opencodeCommand: '/opt/opencode',
      runOpenCode,
    });

    expect(result).toMatchObject({ source: 'opencode', model: 'beam-free', content: 'OpenCode result' });
    expect(runOpenCode).toHaveBeenCalledWith({
      command: '/opt/opencode',
      model: 'beam-free',
      prompt: 'safe prompt',
      maxTokens: 1200,
      timeoutMs: COMPLETION_TIMEOUT_MS,
    });
  });

  it('routes to Groq only with an explicit free-plan opt-in', async () => {
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'openai/gpt-oss-120b',
        choices: [{ message: { content: 'Groq result' }, finish_reason: 'stop' }],
      }),
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKey: 'groq-test',
      groqFreePlan: true,
      opencodeCommand: '',
    });

    expect(result).toMatchObject({ source: 'groq', model: 'openai/gpt-oss-120b', content: 'Groq result' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0][0]).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(chat.mock.calls[0][1].headers.Authorization).toBe('Bearer groq-test');
    expect(JSON.parse(chat.mock.calls[0][1].body)).toMatchObject({ reasoning_effort: 'low', max_tokens: 1200 });
  });

  it('tries every Solar provider route before weaker fallback routes', async () => {
    const attempts = [];
    const solar = 'upstage/solar-mini-4-5-free';
    const chat = vi.fn(async (url, options) => {
      const model = JSON.parse(options.body).model;
      attempts.push(`openrouter/${model}`);
      return { ok: false, status: 404, json: async () => ({ error: { message: 'model unavailable' } }) };
    });
    const fetchImpl = catalogFetch({
      kilo: [kiloRow(solar), kiloRow('kilo:1'), kiloRow('kilo:2'), kiloRow('kilo:3'), kiloRow('kilo:4')],
      openrouter: [...['o1', 'o2', 'o3', 'o4'].map(openRouterRow)],
      opencode: [
        { id: solar, owned_by: 'opencode' },
        { id: 'beam-free', owned_by: 'opencode' },
      ],
      chat,
    });
    const runKilo = vi.fn(async ({ model }) => {
      attempts.push(`kilo/${model}`);
      return { error: 'model unavailable' };
    });
    const runOpenCode = vi.fn(async ({ model }) => {
      attempts.push(`opencode/${model}`);
      if (model !== 'beam-free') return { error: 'model unavailable' };
      return { content: 'OpenCode result', finishReason: 'stop', model };
    });

    const result = await completeWithFreeModel('prompt', {
      fetchImpl,
      openRouterKey: 'rk',
      kiloCommand: '/fake-kilo',
      runKilo,
      opencodeCommand: '/fake-opencode',
      runOpenCode,
    });

    expect(result).toMatchObject({ source: 'opencode', model: 'beam-free', content: 'OpenCode result' });
    expect(attempts.slice(0, 3)).toEqual([`kilo/${solar}`, `opencode/${solar}`, 'kilo/kilo:1']);
    expect(attempts.slice(-1)).toEqual(['opencode/beam-free']);
    expect(runKilo).toHaveBeenCalledTimes(2);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(result.requestCounts).toMatchObject({ kilo: 2, openrouter: 1, opencode: 2 });
  });

  it('caps completion attempts at three per provider while rotating fallback models', async () => {
    const attempts = [];
    const solar = 'upstage/solar-mini-4-5-free';
    const chat = vi.fn(async (_url, options) => {
      const model = JSON.parse(options.body).model;
      attempts.push(`openrouter/${model}`);
      return { ok: false, status: 404, json: async () => ({ error: { message: 'model unavailable' } }) };
    });
    const fetchImpl = catalogFetch({
      kilo: [kiloRow(solar), ...['kilo:1', 'kilo:2', 'kilo:3', 'kilo:4'].map(kiloRow)],
      openrouter: [...['o1', 'o2', 'o3', 'o4'].map(openRouterRow)],
      chat,
    });
    const runKilo = vi.fn(async ({ model }) => {
      attempts.push(`kilo/${model}`);
      return { error: 'model unavailable' };
    });

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'rk',
        kiloCommand: '/fake-kilo',
        runKilo,
        opencodeCommand: '',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(attempts).toEqual([
      `kilo/${solar}`,
      'kilo/kilo:1',
      'openrouter/o1:free',
      'kilo/kilo:2',
      'openrouter/o2:free',
      'openrouter/o3:free',
    ]);
    expect(runKilo).toHaveBeenCalledTimes(3);
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it('rotates to the next Groq key on HTTP 429 from the first key', async () => {
    const chat = vi.fn(async (url, options) => {
      const auth = options.headers.Authorization;
      if (auth === 'Bearer groq-key1') return { ok: false, status: 429, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { content: 'Groq result from key2' }, finish_reason: 'stop' }],
        }),
      };
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKeys: ['groq-key1', 'groq-key2'],
      groqFreePlan: true,
      opencodeCommand: '',
    });
    expect(result).toMatchObject({
      source: 'groq',
      model: 'openai/gpt-oss-120b',
      content: 'Groq result from key2',
      groqKeysAvailable: 1,
    });
    const auths = chat.mock.calls.map((call) => call[1].headers.Authorization);
    expect(auths).toEqual(['Bearer groq-key1', 'Bearer groq-key2']);
    expect(auths).not.toContain('Bearer groq-key1' + ' ' + 'groq-key1');
  });

  it('rotates to the next Groq key on HTTP 401 from an invalid first key', async () => {
    const chat = vi.fn(async (url, options) => {
      const auth = options.headers.Authorization;
      if (auth === 'Bearer invalid-key') return { ok: false, status: 401, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { content: 'Groq result from valid key' }, finish_reason: 'stop' }],
        }),
      };
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKeys: ['invalid-key', 'valid-key'],
      groqFreePlan: true,
      opencodeCommand: '',
    });
    expect(result).toMatchObject({
      source: 'groq',
      model: 'openai/gpt-oss-120b',
      content: 'Groq result from valid key',
    });
    const auths = chat.mock.calls.map((call) => call[1].headers.Authorization);
    expect(auths).toEqual(['Bearer invalid-key', 'Bearer valid-key']);
  });

  it('does not retry a Groq key that returned 401 within the same run', async () => {
    const chat = vi.fn(async (url, options) => {
      const auth = options.headers.Authorization;
      if (auth === 'Bearer dead-key') return { ok: false, status: 401, json: async () => ({}) };
      return { ok: false, status: 429, json: async () => ({}) };
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    await expect(
      completeWithFreeModel('safe prompt', {
        fetchImpl,
        openRouterKey: '',
        groqApiKeys: ['dead-key', 'other-key'],
        groqFreePlan: true,
        opencodeCommand: '',
      })
    ).rejects.toThrow(/No free model completed/);
    const auths = chat.mock.calls.map((call) => call[1].headers.Authorization);
    expect(auths).toEqual(['Bearer dead-key', 'Bearer other-key']);
  });

  it('rotates to the next Groq key on HTTP 402', async () => {
    const chat = vi.fn(async (url, options) => {
      if (options.headers.Authorization === 'Bearer groq-key1')
        return { ok: false, status: 402, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { content: 'success' }, finish_reason: 'stop' }],
        }),
      };
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKeys: ['groq-key1', 'groq-key2'],
      groqFreePlan: true,
      opencodeCommand: '',
    });
    expect(result).toMatchObject({ source: 'groq', content: 'success' });
  });

  it('skips multiple invalid Groq keys and uses a valid one further down the list', async () => {
    const chat = vi.fn(async (url, options) => {
      const auth = options.headers.Authorization;
      if (auth === 'Bearer bad1' || auth === 'Bearer bad2') return { ok: false, status: 401, json: async () => ({}) };
      if (auth === 'Bearer bad3') return { ok: false, status: 429, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
        }),
      };
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKeys: ['bad1', 'bad2', 'bad3', 'good-key'],
      groqFreePlan: true,
      opencodeCommand: '',
    });
    expect(result).toMatchObject({ source: 'groq', content: 'recovered' });
    const auths = chat.mock.calls.map((call) => call[1].headers.Authorization);
    expect(auths).toEqual(['Bearer bad1', 'Bearer bad2', 'Bearer bad3', 'Bearer good-key']);
  });

  it('marks the Groq source exhausted when all keys return per-key failures', async () => {
    const chat = vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: '',
        groqApiKeys: ['k1', 'k2', 'k3'],
        groqFreePlan: true,
        opencodeCommand: '',
      })
    ).rejects.toThrow(/No free model completed/);
    const auths = chat.mock.calls.map((call) => call[1].headers.Authorization);
    expect(auths).toEqual(['Bearer k1', 'Bearer k2', 'Bearer k3']);
    expect(auths).toHaveLength(3);
  });

  it('reports groqKeysAvailable as remaining non-exhausted keys after rotation', async () => {
    const chat = vi.fn(async (url, options) => {
      const auth = options.headers.Authorization;
      if (auth === 'Bearer bad-key1') return { ok: false, status: 401, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { content: 'success' }, finish_reason: 'stop' }],
        }),
      };
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKeys: ['bad-key1', 'good-key', 'good-key2'],
      groqFreePlan: true,
      opencodeCommand: '',
    });
    expect(result.groqKeysAvailable).toBe(2);
  });

  it('uses the first Groq key for catalog loading and rotates on failures', async () => {
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'openai/gpt-oss-120b',
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      }),
    });
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: '',
      groqApiKeys: ['k1', 'k2'],
      groqFreePlan: true,
      opencodeCommand: '',
    });
    const groqUrl = 'https://api.groq.com/openai/v1/models';
    const catalogCalls = fetchImpl.mock.calls.filter((call) => call[0] === groqUrl);
    expect(catalogCalls[0][1].headers.Authorization).toBe('Bearer k1');
    const chatAuths = chat.mock.calls.map((call) => call[1].headers.Authorization);
    expect(chatAuths).toEqual(['Bearer k1']);
  });

  it('loads Groq key files from a directory in sorted order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'groq-keys-test-'));
    try {
      await writeFile(join(dir, 'api_key'), 'key-z', { mode: 0o600 });
      await writeFile(join(dir, 'api_key_account3'), 'key-3', { mode: 0o600 });
      await writeFile(join(dir, 'api_key_account2'), 'key-2', { mode: 0o600 });
      await writeFile(join(dir, 'not_a_key.txt'), 'ignore-me', { mode: 0o600 });
      await writeFile(join(dir, 'api_key_account5'), 'key-5', { mode: 0o600 });
      const { discoverGroqKeyFiles } = await import('../free-model-pool.mjs');
      const files = await discoverGroqKeyFiles(dir);
      expect(files.length).toBe(4);
      expect(files.map((file) => basename(file))).toEqual([
        'api_key',
        'api_key_account2',
        'api_key_account3',
        'api_key_account5',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('normalizes empty or missing Groq keys to an empty array', () => {
    expect(normalizeGroqKeys(undefined, [])).toEqual([]);
    expect(normalizeGroqKeys(null, undefined)).toEqual([]);
    expect(normalizeGroqKeys('', [null, '', undefined, 'real-key'])).toEqual(['real-key']);
  });

  it('does not query or route to Groq without the free-plan opt-in', async () => {
    const chat = vi.fn().mockRejectedValue(new Error('unexpected inference request'));
    const fetchImpl = catalogFetch({ groq: [{ id: 'openai/gpt-oss-120b' }], chat });
    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: '',
        groqApiKey: 'groq-test',
        groqFreePlan: false,
        opencodeCommand: '',
      })
    ).rejects.toThrow(/No free model completed/);
    expect(fetchImpl).not.toHaveBeenCalledWith('https://api.groq.com/openai/v1/models', expect.anything());
    expect(chat).not.toHaveBeenCalled();
  });

  it('runs OpenCode with every tool denied and accepts clean-exit V2 text without a final event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const policies = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).policies;
for (const action of ['tool.use', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use', 'integration.connect']) {
  if (!policies.some((policy) => policy.action === action && policy.resource === '*' && policy.effect === 'deny')) {
    process.exit(9);
  }
}
for (const action of ['provider.use', 'integration.use']) {
  if (!policies.some((policy) => policy.action === action && policy.resource === '*' && policy.effect === 'deny')) {
    process.exit(12);
  }
  const finalDecision = policies
    .filter((policy) => policy.action === action && ['*', 'opencode'].includes(policy.resource))
    .pop();
  if (finalDecision?.resource !== 'opencode' || finalDecision.effect !== 'allow') {
    process.exit(13);
  }
}
if (process.env.OPENCODE_PURE !== '1' || process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== '1') process.exit(10);
if (!fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8').includes('private prompt')) process.exit(8);
const isolatedHome = fs.realpathSync(process.env.HOME);
if (isolatedHome !== fs.realpathSync(process.cwd())) process.exit(7);
for (const [key, suffix] of [['XDG_CONFIG_HOME', 'xdg-config'], ['XDG_DATA_HOME', 'xdg-data'], ['XDG_CACHE_HOME', 'xdg-cache']]) {
  if (path.basename(process.env[key]) !== suffix || fs.realpathSync(path.dirname(process.env[key])) !== isolatedHome) process.exit(11);
}
if (process.env.USERPROFILE && fs.realpathSync(process.env.USERPROFILE) !== isolatedHome) process.exit(5);
if (process.env.APPDATA && process.env.APPDATA !== path.join(process.env.HOME, 'AppData', 'Roaming')) process.exit(4);
if (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA !== path.join(process.env.HOME, 'AppData', 'Local')) process.exit(3);
if (
  process.env.OPENROUTER_API_KEY ||
  process.env.ANTHROPIC_API_KEY ||
  process.env.OPENCODE_API_KEY ||
  process.env.OPENCODE_CONFIG_DIR ||
  process.env.UNRELATED_SECRET
) process.exit(6);
console.log(JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }));
console.log(JSON.stringify({ type: 'text', part: { text: 'complete answer' } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({
          command,
          model: 'beam-free',
          prompt: 'private prompt',
          maxTokens: 64,
          environment: {
            PATH: process.env.PATH,
            HOME: '/fixture/home',
            USERPROFILE: '/fixture/profile',
            XDG_CONFIG_HOME: '/fixture/opencode-config',
            XDG_DATA_HOME: '/fixture/opencode-data',
            XDG_CACHE_HOME: '/fixture/opencode-cache',
            APPDATA: '/fixture/roaming',
            LOCALAPPDATA: '/fixture/local-app-data',
            OPENROUTER_API_KEY: 'do-not-forward-openrouter',
            ANTHROPIC_API_KEY: 'do-not-forward-anthropic',
            OPENCODE_API_KEY: 'do-not-forward-opencode',
            OPENCODE_CONFIG_DIR: '/fixture/custom-config',
            UNRELATED_SECRET: 'do-not-forward',
          },
        })
      ).resolves.toMatchObject({ content: 'complete answer', finishReason: 'stop', model: 'beam-free', usage: null });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not resolve OpenCode from repository-local PATH entries or aliases', async () => {
    const projectContainer = await mkdtemp(join(tmpdir(), 'free-model-project-'));
    const projectRoot = join(projectContainer, 'workspace', 'package', 'repo');
    const projectBin = join(projectRoot, '.opencode-path-shadow');
    const enclosingNpmBin = resolve(projectRoot, '..', 'node_modules', '.bin');
    const workspaceNpmBin = resolve(projectRoot, '..', '..', '..', 'node_modules', '.bin');
    let trustedBin;
    try {
      await Promise.all([
        mkdir(projectBin, { recursive: true }),
        mkdir(enclosingNpmBin, { recursive: true }),
        mkdir(workspaceNpmBin, { recursive: true }),
      ]);
      trustedBin = await mkdtemp(join(tmpdir(), 'free-model-opencode-trusted-'));
      const aliasBin = join(trustedBin, 'aliases');
      await mkdir(aliasBin);
      const commandName = basename(projectBin).replaceAll('.', '');
      const projectCommand = await writeFakeOpenCode(
        projectBin,
        "console.log(JSON.stringify({ type: 'text', part: { text: 'project shadow' } }));",
        commandName
      );
      const trustedCommand = await writeFakeOpenCode(
        trustedBin,
        "console.log(JSON.stringify({ type: 'text', part: { text: 'trusted command' } }));",
        commandName
      );
      if (process.platform !== 'win32') {
        symlinkSync(projectCommand, join(aliasBin, basename(projectCommand)));
      }
      const suppliedPath = [
        projectBin,
        relative(process.cwd(), projectBin),
        enclosingNpmBin,
        relative(process.cwd(), workspaceNpmBin),
        aliasBin,
        trustedBin,
        process.env.PATH ?? '',
      ].join(delimiter);
      const filteredPath = filterOpenCodePath(suppliedPath, {
        cwd: process.cwd(),
        projectRoot,
        platform: process.platform,
      });
      const filteredEntries = filteredPath.split(delimiter);
      expect(filteredEntries).not.toContain(realpathSync.native(projectBin));
      expect(filteredEntries).not.toContain(enclosingNpmBin);
      expect(filteredEntries).not.toContain(workspaceNpmBin);
      const resolvedCommand = resolveOpenCodeCommand(commandName, {
        environment: { PATH: suppliedPath },
        cwd: process.cwd(),
        projectRoot,
        platform: process.platform,
      });
      expect(resolvedCommand).toBe(realpathSync.native(trustedCommand));
      await expect(
        runOpenCodeCompletion({
          command: commandName,
          model: 'beam-free',
          prompt: 'prompt',
          maxTokens: 64,
          environment: {
            PATH: [join(process.cwd(), '.opencode-path-shadow-unwritable'), trustedBin, process.env.PATH ?? ''].join(
              delimiter
            ),
          },
        })
      ).resolves.toMatchObject({ content: 'trusted command', finishReason: 'stop', model: 'beam-free' });
    } finally {
      await rm(projectContainer, { recursive: true, force: true });
      if (trustedBin) await rm(trustedBin, { recursive: true, force: true });
    }
  });

  it('excludes caller project bins when the runner is invoked from another project', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'free-model-opencode-distinct-projects-'));
    const runnerRoot = join(parent, 'runner');
    const callerRoot = join(parent, 'caller');
    const callerBin = join(callerRoot, 'node_modules', '.bin');
    const trustedBin = join(parent, 'trusted');
    let cwdSpy;
    try {
      await mkdir(runnerRoot, { recursive: true });
      await mkdir(callerBin, { recursive: true });
      await mkdir(trustedBin, { recursive: true });
      await writeFakeOpenCode(
        callerBin,
        "console.log(JSON.stringify({ type: 'text', part: { text: 'caller project shadow' } }));",
        'opencode'
      );
      const trustedCommand = await writeFakeOpenCode(
        trustedBin,
        "console.log(JSON.stringify({ type: 'text', part: { text: 'trusted command' } }));",
        'opencode'
      );
      const suppliedPath = [callerBin, trustedBin, process.env.PATH ?? ''].filter(Boolean).join(delimiter);
      const expectedPath = realpathSync.native(trustedBin);
      const environment = {
        PATH: suppliedPath,
        ComSpec: process.env.ComSpec,
        SystemRoot: process.env.SystemRoot,
      };

      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(callerRoot);

      const filteredPath = filterOpenCodePath(suppliedPath, { cwd: callerRoot, projectRoot: runnerRoot });
      expect(filteredPath.split(delimiter)).toContain(expectedPath);
      expect(filteredPath.split(delimiter)).not.toContain(realpathSync.native(callerBin));
      expect(
        resolveOpenCodeCommand('opencode', {
          environment,
          cwd: callerRoot,
          projectRoot: runnerRoot,
          platform: process.platform,
        })
      ).toBe(realpathSync.native(trustedCommand));
      await expect(
        runOpenCodeCompletion({
          command: 'opencode',
          model: 'beam-free',
          prompt: 'prompt',
          maxTokens: 64,
          environment,
        })
      ).resolves.toMatchObject({ content: 'trusted command', finishReason: 'stop', model: 'beam-free' });
    } finally {
      cwdSpy?.mockRestore();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('excludes caller ancestor bins when the caller root is a symlink', async (context) => {
    const parent = await mkdtemp(join(tmpdir(), 'free-model-opencode-symlinked-caller-root-'));
    const callerParent = join(parent, 'caller-parent');
    const callerRoot = join(callerParent, 'project');
    const callerRootAlias = join(parent, 'caller-link');
    const callerBin = join(callerParent, 'node_modules', '.bin');
    const packageBin = join(parent, 'outside-package');
    const aliasBin = join(parent, 'aliases');
    const runnerRoot = join(parent, 'runner');
    try {
      await Promise.all(
        [callerRoot, callerBin, packageBin, aliasBin, runnerRoot].map((directory) =>
          mkdir(directory, { recursive: true })
        )
      );
      const packageCommand = await writeFakeOpenCode(
        packageBin,
        "console.log('ancestor package command');",
        'opencode'
      );
      const callerCommand = join(callerBin, basename(packageCommand));
      try {
        symlinkSync(packageCommand, callerCommand);
        symlinkSync(callerRoot, callerRootAlias, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkSync(callerCommand, join(aliasBin, basename(callerCommand)));
      } catch (error) {
        if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
          context.skip('File symlinks are unavailable in this Windows environment');
        }
        throw error;
      }
      const environment = { PATH: aliasBin };

      expect(
        resolveOpenCodeCommand('opencode', {
          environment,
          cwd: callerRootAlias,
          projectRoot: runnerRoot,
          platform: process.platform,
        })
      ).toBeNull();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('rejects hard-link aliases to runner and caller project executables', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'free-model-opencode-hard-link-aliases-'));
    const runnerBin = join(parent, 'runner', 'node_modules', '.bin');
    const callerBin = join(parent, 'caller', 'node_modules', '.bin');
    const runnerScripts = join(parent, 'runner', 'scripts');
    const callerScripts = join(parent, 'caller', 'scripts');
    const runnerAliasBin = join(parent, 'aliases', 'runner');
    const callerAliasBin = join(parent, 'aliases', 'caller');
    const runnerScriptAliasBin = join(parent, 'aliases', 'runner-scripts');
    const callerScriptAliasBin = join(parent, 'aliases', 'caller-scripts');
    const trustedBin = join(parent, 'trusted');
    try {
      await Promise.all(
        [
          runnerBin,
          callerBin,
          runnerScripts,
          callerScripts,
          runnerAliasBin,
          callerAliasBin,
          runnerScriptAliasBin,
          callerScriptAliasBin,
          trustedBin,
        ].map((directory) => mkdir(directory, { recursive: true }))
      );
      const runnerCommand = await writeFakeOpenCode(runnerBin, "console.log('runner project command');", 'opencode');
      const callerCommand = await writeFakeOpenCode(callerBin, "console.log('caller project command');", 'opencode');
      const runnerScriptCommand = await writeFakeOpenCode(
        runnerScripts,
        "console.log('runner scripts command');",
        'opencode'
      );
      const callerScriptCommand = await writeFakeOpenCode(
        callerScripts,
        "console.log('caller scripts command');",
        'opencode'
      );
      const trustedCommand = await writeFakeOpenCode(trustedBin, "console.log('trusted command');", 'opencode');
      await link(runnerCommand, join(runnerAliasBin, basename(runnerCommand)));
      await link(callerCommand, join(callerAliasBin, basename(callerCommand)));
      await link(runnerScriptCommand, join(runnerScriptAliasBin, basename(runnerScriptCommand)));
      await link(callerScriptCommand, join(callerScriptAliasBin, basename(callerScriptCommand)));
      const suppliedPath = [
        runnerAliasBin,
        callerAliasBin,
        runnerScriptAliasBin,
        callerScriptAliasBin,
        trustedBin,
      ].join(delimiter);
      const environment = { PATH: suppliedPath, ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot };

      expect(
        resolveOpenCodeCommand('opencode', {
          environment,
          cwd: join(parent, 'caller'),
          projectRoot: join(parent, 'runner'),
          platform: process.platform,
        })
      ).toBe(realpathSync.native(trustedCommand));
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('filters npm ancestor bins with Windows path semantics', () => {
    const projectRoot = 'C:\\Users\\dev\\repo\\worktree';
    const filtered = filterOpenCodePath(
      [
        `${projectRoot}\\node_modules\\.bin`,
        'node_modules\\.bin',
        'C:\\Users\\dev\\repo\\node_modules\\.bin',
        'C:\\Users\\dev\\node_modules\\.bin',
        'C:\\node_modules\\.bin',
      ].join(';'),
      { cwd: projectRoot, projectRoot, platform: 'win32' }
    );

    expect(filtered).toBe('');
  });

  it.skipIf(process.platform === 'win32')('drops canonical PATH aliases containing the PATH delimiter', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'free-model-opencode-path-delimiter-'));
    const target = join(parent, `trusted${delimiter}split`);
    const alias = join(parent, 'trusted-alias');
    const missingAlias = join(parent, 'missing-alias');
    try {
      await mkdir(target);
      symlinkSync(target, alias);
      symlinkSync(join(parent, 'not-created'), missingAlias);

      const filteredPath = filterOpenCodePath([alias, missingAlias].join(delimiter), { cwd: process.cwd() });
      expect(filteredPath).toBe('');
      expect(
        resolveOpenCodeCommand('opencode', {
          environment: { PATH: filteredPath },
          cwd: process.cwd(),
          platform: process.platform,
        })
      ).toBeNull();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('fails closed when an npm ancestor bin cannot be inspected', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'free-model-opencode-uninspectable-bin-'));
    const projectRoot = join(parent, 'repo', 'worktree');
    const ancestorBin = join(parent, 'repo', 'node_modules', '.bin');
    const trustedBin = join(parent, 'trusted');
    try {
      await mkdir(projectRoot, { recursive: true });
      await mkdir(dirname(ancestorBin), { recursive: true });
      await mkdir(trustedBin);
      symlinkSync(ancestorBin, ancestorBin, 'dir');
      await writeFakeOpenCode(trustedBin, "console.log('must not run');", 'uninspectable-opencode');

      expect(filterOpenCodePath(trustedBin, { cwd: projectRoot, projectRoot, platform: process.platform })).toBe('');
      expect(
        resolveOpenCodeCommand('uninspectable-opencode', {
          environment: { PATH: trustedBin },
          cwd: projectRoot,
          projectRoot,
          platform: process.platform,
        })
      ).toBeNull();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('rejects PATH aliases that resolve into an npm ancestor bin', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'free-model-opencode-ancestor-bin-'));
    const projectRoot = join(parent, 'repo', 'worktree');
    const nodeModules = join(parent, 'repo', 'node_modules');
    const ancestorBin = join(nodeModules, '.bin');
    const actualBin = join(parent, 'npm-bin-target');
    const packageBin = join(nodeModules, 'ancestor-package', 'bin');
    const aliasDirectory = join(parent, 'trusted');
    const aliasBinDirectory = join(parent, 'trusted-bin-alias');
    const directAliasDirectory = join(parent, 'trusted-direct-alias');
    try {
      await mkdir(projectRoot, { recursive: true });
      await mkdir(nodeModules, { recursive: true });
      await mkdir(actualBin);
      await mkdir(packageBin, { recursive: true });
      await mkdir(aliasDirectory);
      await mkdir(directAliasDirectory);
      const target = await writeFakeOpenCode(packageBin, "console.log('should not run');", 'ancestor-opencode');
      const npmEntry = join(actualBin, basename(target));
      symlinkSync(target, npmEntry);
      symlinkSync(actualBin, ancestorBin, 'dir');
      symlinkSync(ancestorBin, aliasBinDirectory, 'dir');
      symlinkSync(join(ancestorBin, basename(target)), join(aliasDirectory, basename(target)));
      symlinkSync(target, join(directAliasDirectory, basename(target)));

      expect(filterOpenCodePath(aliasBinDirectory, { cwd: projectRoot, projectRoot, platform: process.platform })).toBe(
        ''
      );

      expect(
        resolveOpenCodeCommand('ancestor-opencode', {
          environment: { PATH: aliasDirectory },
          cwd: projectRoot,
          projectRoot,
          platform: process.platform,
        })
      ).toBeNull();
      expect(
        filterOpenCodePath(directAliasDirectory, { cwd: projectRoot, projectRoot, platform: process.platform })
      ).toBe(realpathSync.native(directAliasDirectory));
      expect(
        resolveOpenCodeCommand('ancestor-opencode', {
          environment: { PATH: directAliasDirectory },
          cwd: projectRoot,
          projectRoot,
          platform: process.platform,
        })
      ).toBeNull();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'resolves Windows PATH and PATHEXT case-insensitively in caller order',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-windows-env-'));
      try {
        const command = await writeFakeOpenCode(
          directory,
          "console.log(JSON.stringify({ type: 'text', part: { text: 'windows path and pathext' } }));",
          'case-insensitive-opencode'
        );
        await writeFile(`${command.slice(0, -4)}.exe`, 'intentionally invalid executable');
        const callerPath = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
        const environment = {
          Path: [directory, callerPath].filter(Boolean).join(';'),
          PATHEXT: '.CMD;.EXE',
          ComSpec: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'COMSPEC')?.[1],
          SystemRoot: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1],
        };

        expect(
          resolveOpenCodeCommand(basename(command, '.cmd'), {
            environment,
            cwd: process.cwd(),
            projectRoot: process.cwd(),
            platform: 'win32',
          })
        ).toBe(realpathSync.native(command));

        await expect(
          runOpenCodeCompletion({
            command: basename(command, '.cmd'),
            model: 'beam-free',
            prompt: 'prompt',
            maxTokens: 64,
            environment,
          })
        ).resolves.toMatchObject({ content: 'windows path and pathext', finishReason: 'stop', model: 'beam-free' });
        await expect(
          runOpenCodeCompletion({
            command: command.slice(0, -4),
            model: 'beam-free',
            prompt: 'prompt',
            maxTokens: 64,
            environment,
          })
        ).resolves.toMatchObject({ content: 'windows path and pathext', finishReason: 'stop', model: 'beam-free' });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'rejects unsupported .js bare Windows commands while preserving explicit path overrides',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-windows-suffix-'));
      try {
        const command = await writeFakeOpenCode(
          directory,
          "console.log(JSON.stringify({ type: 'text', part: { text: 'trusted cmd' } }));",
          'suffix-policy-opencode'
        );
        const script = `${command.slice(0, -4)}.js`;
        await writeFile(script, 'inert unsupported suffix fixture');
        const environment = {
          Path: directory,
          PATHEXT: '.CMD;.EXE',
          ComSpec: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'COMSPEC')?.[1],
          SystemRoot: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1],
        };
        const options = {
          environment,
          cwd: process.cwd(),
          projectRoot: process.cwd(),
          platform: 'win32',
        };

        expect(resolveOpenCodeCommand(basename(script), options)).toBeNull();
        expect(realpathSync(resolveOpenCodeCommand(command, options))).toBe(realpathSync(command));
        expect(resolveOpenCodeCommand(script, options)).toBe(script);
        await expect(
          runOpenCodeCompletion({
            command: basename(script),
            model: 'beam-free',
            prompt: 'prompt',
            maxTokens: 64,
            environment,
          })
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'rejects a Windows PATH alias whose target changes the selected executable extension',
    async (context) => {
      const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-windows-alias-'));
      const targetDirectory = join(directory, 'target');
      const aliasDirectory = join(directory, 'alias');
      try {
        await mkdir(targetDirectory);
        await mkdir(aliasDirectory);
        const extensionlessTarget = join(targetDirectory, 'opencode-target');
        await writeFile(extensionlessTarget, 'not a supported executable');
        await writeFile(`${extensionlessTarget}.exe`, 'intentionally invalid executable');
        const alias = join(aliasDirectory, 'opencode.cmd');
        try {
          symlinkSync(extensionlessTarget, alias, 'file');
        } catch (error) {
          if (['EACCES', 'EPERM', 'ENOTSUP'].includes(error?.code)) {
            context.skip(`Windows file symlinks are unavailable: ${error.code}`);
          }
          throw error;
        }
        const environment = {
          Path: aliasDirectory,
          PATHEXT: '.CMD;.EXE',
          ComSpec: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'COMSPEC')?.[1],
          SystemRoot: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1],
        };

        expect(
          resolveOpenCodeCommand('opencode', {
            environment,
            cwd: process.cwd(),
            projectRoot: process.cwd(),
            platform: 'win32',
          })
        ).toBeNull();
        await expect(
          runOpenCodeCompletion({
            command: 'opencode',
            model: 'beam-free',
            prompt: 'prompt',
            maxTokens: 64,
            environment,
          })
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('marks an unresolved bare OpenCode executable as ENOENT', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-missing-'));
    try {
      await expect(
        runOpenCodeCompletion({
          command: 'missing-opencode-for-free-model-pool-test',
          model: 'beam-free',
          prompt: 'prompt',
          maxTokens: 64,
          environment: { PATH: directory },
        })
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('treats drive-relative OpenCode overrides as explicit paths', () => {
    expect(
      resolveOpenCodeCommand('C:opencode.cmd', {
        environment: { Path: '' },
        cwd: 'C:\\Users\\dev\\repo',
        projectRoot: 'C:\\Users\\dev\\repo',
        platform: 'win32',
      })
    ).toBe('C:\\Users\\dev\\repo\\opencode.cmd');
  });

  it('preserves an explicit OpenCode length finish reason instead of inferring a complete free response', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'text', part: { text: 'partial answer' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'length', tokens: { input: 12, output: 64 } } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 64 })
      ).resolves.toMatchObject({
        model: 'beam-free',
        content: 'partial answer',
        finishReason: 'length',
        usage: { input_tokens: 12, output_tokens: 64 },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('passes runtime paths but isolates OpenCode from unrelated credentials and config', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-env-test-'));
    const overrides = {
      HOME: '/fixture/opencode-home',
      XDG_CONFIG_HOME: '/fixture/opencode-config',
      XDG_DATA_HOME: '/fixture/opencode-data',
      OPENROUTER_API_KEY: 'must-not-reach-opencode',
      GROQ_API_KEY: 'must-not-reach-opencode',
      KILO_CONFIG_CONTENT: 'must-not-reach-opencode',
      OPENCODE_CONFIG_CONTENT: 'caller-config-must-be-replaced',
      OPENCODE_CONFIG_DIR: '/fixture/private-opencode-config',
      UNRELATED_SECRET: 'must-not-reach-opencode',
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const command = await writeFakeOpenCode(
      directory,
      `const path = require('node:path');
const isolatedHome = process.env.HOME;
const callerProfilePaths = {
  HOME: '/fixture/opencode-home',
  XDG_CONFIG_HOME: '/fixture/opencode-config',
  XDG_DATA_HOME: '/fixture/opencode-data',
};
const mismatched = Object.entries(callerProfilePaths).filter(([key, value]) => process.env[key] === value);
const isolatedProfilePaths = [
  ['XDG_CONFIG_HOME', 'xdg-config'],
  ['XDG_DATA_HOME', 'xdg-data'],
  ['XDG_CACHE_HOME', 'xdg-cache'],
].filter(([key, suffix]) => path.resolve(process.env[key]) !== path.resolve(isolatedHome, suffix));
const leaked = ['OPENROUTER_API_KEY', 'GROQ_API_KEY', 'KILO_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR', 'UNRELATED_SECRET']
  .filter((key) => process.env[key] !== undefined);
if (mismatched.length || isolatedProfilePaths.length || leaked.length) process.exit(10);
if (process.env.OPENCODE_CONFIG_CONTENT === 'caller-config-must-be-replaced') process.exit(11);
const policies = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).policies;
for (const action of ['tool.use', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use', 'integration.connect']) {
  if (!policies.some((policy) => policy.action === action && policy.resource === '*' && policy.effect === 'deny')) {
    process.exit(12);
  }
}
for (const action of ['provider.use', 'integration.use']) {
  if (!policies.some((policy) => policy.action === action && policy.resource === '*' && policy.effect === 'deny')) {
    process.exit(16);
  }
  const finalDecision = policies
    .filter((policy) => policy.action === action && ['*', 'opencode'].includes(policy.resource))
    .pop();
  if (finalDecision?.resource !== 'opencode' || finalDecision.effect !== 'allow') {
    process.exit(17);
  }
}
if (process.env.OPENCODE_DISABLE_AUTOUPDATE !== '1' || process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS !== '1') process.exit(13);
if (process.env.OPENCODE_PURE !== '1' || process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== '1') process.exit(14);
console.log(JSON.stringify({ type: 'text', part: { text: 'isolated answer' } }));`
    );

    for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'private prompt', maxTokens: 64 })
      ).resolves.toMatchObject({ content: 'isolated answer', finishReason: 'stop', model: 'beam-free' });
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('launches a bare OpenCode command from PATH on Windows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const commandPath = await writeFakeOpenCode(
      directory,
      "console.log(JSON.stringify({ type: 'text', part: { text: 'complete answer' } }));"
    );
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = `${directory}${delimiter}${previousPath ?? ''}`;
      await expect(
        runOpenCodeCompletion({
          command: basename(commandPath, '.cmd'),
          model: 'beam-free',
          prompt: 'prompt',
          maxTokens: 64,
        })
      ).resolves.toMatchObject({ content: 'complete answer', finishReason: 'stop', model: 'beam-free' });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('surfaces OpenCode provider errors and status without exposing response bodies', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.free-limit', status: 429, message: 'Free usage limit reached' } }));
process.exit(1);`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).rejects.toThrow('OpenCode exited 1: provider.free-limit (HTTP 429)');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves a later OpenCode account quota event after a model-specific error on a non-zero exit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-rate-limit', status: 429, message: 'Model rate limited' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.error', code: 'RateLimit.FreeUsageLimitError', message: 'Free usage limit reached' } }));
process.exit(1);`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).rejects.toMatchObject({
        errorType: 'provider.error',
        status: null,
        accountQuota: true,
        modelAttributable: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves later OpenCode account quota events on a clean CLI exit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-rate-limit', status: 429, message: 'Model rate limited' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.free-limit', status: 429, message: 'Free usage limit reached' } }));
console.log(JSON.stringify({ type: 'text', part: { text: 'partial answer' } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).resolves.toMatchObject({
        errorType: 'provider.free-limit',
        status: 429,
        accountQuota: true,
        modelAttributable: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps content-policy rejection fail-closed when OpenCode emits multiple errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.free-limit', status: 429, message: 'Free usage limit reached' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.error', code: 'CONTENT.FILTER', message: 'Provider rejected this request' } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).resolves.toMatchObject({
        errorType: 'provider.error',
        accountQuota: true,
        contentPolicyRejected: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not turn a model-specific 429 into account quota when content policy also rejects', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-rate-limit', status: 429, message: 'Model rate limited' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.error', code: 'content_filter', message: 'Provider rejected this request' } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).resolves.toMatchObject({
        errorType: 'provider.error',
        status: null,
        accountQuota: false,
        contentPolicyRejected: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves a later model-specific 429 and its retry metadata after a generic OpenCode error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.request-error', status: 500, message: 'Request failed' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-upstream-error', status: 500, message: 'Model upstream error' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.error', code: 'provider.model-rate-limit', status: 429, retryAfter: '2', message: 'Model rate limited' } }));
process.exit(1);`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).rejects.toMatchObject({
        errorType: 'provider.error',
        status: 429,
        retryAfter: '2',
        retryAfterMs: 2000,
        modelAttributable: true,
        accountQuota: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses the longest valid OpenCode model 429 delay across retry metadata shapes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-rate-limit', status: 429, retryAfter: '2', message: 'Model rate limited' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-rate-limit', status: 429, retryAfterMs: '3500', message: 'Model rate limited' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.model-rate-limit', status: 429, responseHeaders: { 'Retry-After': '4', 'Retry-After-Ms': '5000' }, message: 'Model rate limited' } }));
process.exit(1);`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).rejects.toMatchObject({
        errorType: 'provider.model-rate-limit',
        status: 429,
        retryAfter: '2',
        retryAfterMs: 5000,
        modelAttributable: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on an OpenCode content-filter step finish without an error event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'text', part: { text: 'partial answer' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'content-filter' } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).resolves.toMatchObject({ errorType: 'content_filter', contentPolicyRejected: true });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves a typed OpenCode quota event when another JSONL line is malformed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.free-limit', message: 'Free usage limit reached' } }));
console.log('not-json');
process.exit(1);`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).rejects.toMatchObject({ errorType: 'provider.free-limit', status: null, accountQuota: true });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'without reported cost', includeCost: false },
    { label: 'with reported non-zero cost', includeCost: true },
  ])('preserves safety metadata and stops fallback when Windows cleanup fails $label', async ({ includeCost }) => {
    let child;
    let rejectTermination;
    let resolveChildClose;
    let completionSettled = false;
    const termination = new Promise((_, reject) => {
      rejectTermination = reject;
    });
    const childClosed = new Promise((resolve) => {
      resolveChildClose = resolve;
    });
    const spawnImpl = vi.fn(() => {
      child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn(() => {
        queueMicrotask(() => child.emit('error', new Error('simulated direct child kill failure')));
        return false;
      });
      child.stdout.once('end', () => {
        child.stderr.end();
        child.emit('close', null, 'SIGTERM');
        resolveChildClose();
      });
      return child;
    });
    const terminateWindowsProcessTreeImpl = vi.fn(() => termination);
    const completion = runOpenCodeCompletion({
      command: process.platform === 'win32' ? process.execPath : `${process.execPath}.exe`,
      model: 'beam-free',
      prompt: 'prompt',
      maxTokens: 8,
      platform: 'win32',
      spawnImpl,
      terminateWindowsProcessTreeImpl,
    }).finally(() => {
      completionSettled = true;
    });

    await vi.waitFor(() => expect(child).toBeDefined());
    const output = [
      JSON.stringify({ type: 'error', error: { type: 'content_filter', message: 'Blocked by policy' } }),
      ...(includeCost ? [JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0.01 } })] : []),
      'x'.repeat(2 * 1024 * 1024),
    ].join('\n');
    child.stdout.write(Buffer.from(output));
    await vi.waitFor(() => expect(terminateWindowsProcessTreeImpl).toHaveBeenCalledOnce());
    child.stdout.end();
    await childClosed;
    expect(completionSettled).toBe(false);

    rejectTermination(new Error('simulated taskkill race'));
    const expectedFailure = {
      errorType: 'content_filter',
      contentPolicyRejected: true,
      safetyStop: true,
      ...(includeCost
        ? {
            message: 'OpenCode reported non-zero or invalid cost',
            reportedCost: true,
            processFailure: expect.stringContaining('OpenCode process termination failed: simulated taskkill race'),
          }
        : {
            message: expect.stringContaining('OpenCode process termination failed: simulated taskkill race'),
          }),
    };
    await expect(completion).rejects.toMatchObject(expectedFailure);
    expect(spawnImpl).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('fails closed on a reported OpenCode cost even when later output exceeds its cap', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0.01 } }));
process.stdout.write('x'.repeat(2 * 1024 * 1024));`
    );

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).rejects.toMatchObject({ safetyStop: true, reportedCost: true });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'reported cost',
      { type: 'step_finish', part: { reason: 'stop', cost: 0.01 } },
      { reportedCost: true, safetyStop: true },
    ],
    [
      'content-policy rejection',
      { type: 'error', error: { type: 'content_filter', message: 'Blocked by policy' } },
      { contentPolicyRejected: true, safetyStop: true },
    ],
  ])('preserves buffered OpenCode %s when Windows tree termination times out', async (_label, event, expected) => {
    let child;
    const spawnImpl = () => {
      child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
        child.stdout.emit('data', Buffer.alloc(2 * 1024 * 1024));
      });
      return child;
    };
    const terminateWindowsProcessTreeImpl = vi.fn(() => Promise.reject(new Error('taskkill failed')));

    const error = await runOpenCodeCompletion({
      command: process.platform === 'win32' ? process.execPath : `${process.execPath}.exe`,
      model: 'beam-free',
      prompt: 'prompt',
      maxTokens: 8,
      timeoutMs: 10_000,
      platform: 'win32',
      spawnImpl,
      terminateWindowsProcessTreeImpl,
    }).then(
      () => null,
      (failure) => failure
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject(expected);
    if (!expected.safetyStop) expect(error.safetyStop).toBeUndefined();
    expect(terminateWindowsProcessTreeImpl).toHaveBeenCalledWith(4242);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.each([
    ['number zero', 0, false, true],
    ['string zero', '0', false, true],
    ['boolean false', false, false, false],
    ['empty string', '', false, false],
    ['whitespace string', ' ', true, false],
    ['array', [], true, false],
  ])('accepts only exact zero OpenCode cost metadata: %s', async (_label, cost, overflow, shouldAccept) => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const overflowScript = overflow ? "\nprocess.stdout.write('x'.repeat(2 * 1024 * 1024));" : '';
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'text', part: { text: 'answer' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: ${JSON.stringify(cost)} } }));${overflowScript}`
    );

    try {
      const completion = runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 });
      if (overflow) {
        await expect(completion).rejects.toMatchObject({ safetyStop: true });
      } else if (shouldAccept) {
        await expect(completion).resolves.toMatchObject({ content: 'answer', finishReason: 'stop' });
      } else {
        await expect(completion).resolves.toMatchObject({
          error: 'OpenCode reported non-zero or invalid cost',
          safetyStop: true,
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects non-free OpenCode IDs before starting the CLI', async () => {
    await expect(
      runOpenCodeCompletion({ command: '/missing-opencode', model: 'beam', prompt: 'prompt', maxTokens: 8 })
    ).resolves.toMatchObject({ error: 'OpenCode model is not an eligible free catalog ID' });
  });

  it('blocks CLI launch for a non-catalog OpenCode ID containing shell metacharacters', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const sentinel = join(directory, 'injected');
    const command = await writeFakeOpenCode(
      directory,
      `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'launched');`
    );

    try {
      await expect(
        runOpenCodeCompletion({
          command,
          model: `beam-free&echo injected > "${sentinel}" & rem -free`,
          prompt: 'prompt',
          maxTokens: 8,
        })
      ).resolves.toMatchObject({ error: 'OpenCode model is not an eligible free catalog ID' });
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a non-eligible OpenCode model before starting the CLI', async () => {
    const model = 'upstage/solar-mini-4-5-free-v2:free';
    await expect(runOpenCodeCompletion({ command: '/missing-opencode', model, prompt: 'prompt' })).resolves.toEqual({
      error: 'Model ID is not approved by free-model policy',
    });
  });

  it('runs provider-owned Solar through the tool-free OpenCode adapter with its minimum token profile', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-solar-'));
    const model = 'upstage/solar-mini-4-5-free';
    const command = await writeFakeOpenCode(
      directory,
      `const fs = require('node:fs');
const args = process.argv.slice(2);
const valueAfter = (flag) => args[args.indexOf(flag) + 1];
if (!args.includes('--standalone') || !args.includes('run')) process.exit(4);
if (valueAfter('--model') !== 'opencode/${model}') process.exit(5);
if (valueAfter('--variant') !== 'high') process.exit(6);
if (!process.env.OPENCODE_CONFIG_CONTENT.includes('tool.use')) process.exit(7);
if (!args.at(-1).includes('about 4096 tokens or fewer')) process.exit(8);
if (!fs.readFileSync(valueAfter('--file'), 'utf8').includes('private prompt')) process.exit(9);
console.log(JSON.stringify({ type: 'text', part: { text: 'provider-owned Solar result' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0, tokens: { input: 8, output: 14 } } }));`
    );

    try {
      await expect(
        runOpenCodeCompletion({
          command,
          model,
          prompt: 'private prompt',
          maxTokens: 1200,
          providerOwned: true,
        })
      ).resolves.toMatchObject({
        model,
        content: 'provider-owned Solar result',
        finishReason: 'stop',
        usage: { cost: 0 },
      });

      const noTerminalCommand = await writeFakeOpenCode(
        directory,
        `console.log(JSON.stringify({ type: 'text', part: { text: 'clean text exit' } }));`
      );
      await expect(
        runOpenCodeCompletion({
          command: noTerminalCommand,
          model,
          prompt: 'private prompt',
          maxTokens: 1200,
          providerOwned: true,
        })
      ).resolves.toMatchObject({ model, content: 'clean text exit', finishReason: 'stop' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects invalid OpenCode timeouts before starting the CLI', async () => {
    await expect(
      runOpenCodeCompletion({ command: '/missing-opencode', model: 'beam-free', prompt: 'prompt', timeoutMs: 0 })
    ).resolves.toMatchObject({ error: 'Invalid OpenCode timeout' });
    await expect(
      runOpenCodeCompletion({
        command: '/missing-opencode',
        model: 'beam-free',
        prompt: 'prompt',
        timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS + 1,
      })
    ).resolves.toMatchObject({ error: 'Invalid OpenCode timeout' });
  });

  it('rejects invalid output-token limits before starting the OpenCode CLI', async () => {
    const model = 'upstage/solar-mini-4-5-free';
    for (const maxTokens of [null, '4096', 1.5, 65_537]) {
      await expect(
        runOpenCodeCompletion({
          command: '/missing-opencode',
          model,
          prompt: 'prompt',
          maxTokens,
          providerOwned: true,
        })
      ).resolves.toMatchObject({ error: 'Invalid token limit' });
    }
  });

  it('kills the OpenCode process tree after a timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const parentPidFile = join(directory, 'opencode.pid');
    const pidFile = join(directory, 'descendant.pid');
    const parentSentinel = join(directory, 'opencode-survived');
    const sentinel = join(directory, 'descendant-survived');
    // The timeout starts at spawn, so let both Node processes start under a busy Vitest worker.
    const timeoutMs = 5_000;
    const sentinelDelayMs = timeoutMs + 5_000;
    const descendantScript = [
      "process.on('SIGTERM', () => {});",
      `setTimeout(() => { try { require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'alive'); } finally { process.exit(0); } }, ${sentinelDelayMs});`,
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const command = await writeFakeOpenCode(
      directory,
      `const { spawn } = require('node:child_process');\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(parentPidFile)}, String(process.pid));\nconst descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantScript)}], { stdio: 'ignore' });\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));\nsetTimeout(() => { try { fs.writeFileSync(${JSON.stringify(parentSentinel)}, 'alive'); } finally { process.exit(0); } }, ${sentinelDelayMs});\nsetInterval(() => {}, 1000);\n`
    );
    let parentPid;
    let descendantPid;
    let completionSettled = false;
    let cleanupGuard;
    const completion = runOpenCodeCompletion({
      command,
      model: 'beam-free',
      prompt: 'prompt',
      maxTokens: 8,
      timeoutMs,
    }).finally(() => {
      completionSettled = true;
    });
    const completionGuard = new Promise((_, reject) => {
      // A broken tree killer must fail this test soon enough for finally to clean up its fixtures.
      cleanupGuard = setTimeout(
        () => reject(new Error('OpenCode timeout test did not close its child process')),
        timeoutMs + 15_000
      );
    });

    try {
      await expect(Promise.race([completion, completionGuard])).rejects.toThrow(
        `OpenCode timed out after ${timeoutMs}ms`
      );
      clearTimeout(cleanupGuard);
      parentPid = Number(await readFile(parentPidFile, 'utf8'));
      descendantPid = Number(await readFile(pidFile, 'utf8'));
      // Observe past the latest time the live descendant could create its sentinel.
      await new Promise((resolve) => setTimeout(resolve, sentinelDelayMs + 1_000));
      expect(existsSync(sentinel)).toBe(false);
      expect(existsSync(parentSentinel)).toBe(false);
    } finally {
      clearTimeout(cleanupGuard);
      try {
        if (!Number.isSafeInteger(parentPid) || parentPid <= 0) {
          try {
            parentPid = Number(await readFile(parentPidFile, 'utf8'));
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }
        if (!Number.isSafeInteger(descendantPid) || descendantPid <= 0) {
          try {
            descendantPid = Number(await readFile(pidFile, 'utf8'));
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }
        if (!completionSettled && Number.isSafeInteger(parentPid) && parentPid > 0) {
          if (process.platform === 'win32') {
            const result = spawnSync('taskkill.exe', ['/PID', String(parentPid), '/T', '/F'], {
              encoding: 'utf8',
              maxBuffer: 4_096,
              timeout: 5_000,
              windowsHide: true,
            });
            if (result.status !== 0) {
              try {
                process.kill(parentPid, 'SIGKILL');
              } catch (error) {
                if (error?.code !== 'ESRCH') throw error;
              }
            }
          } else {
            try {
              // The runner starts OpenCode in its own process group on POSIX.
              process.kill(-parentPid, 'SIGKILL');
            } catch (error) {
              if (error?.code !== 'ESRCH') throw error;
            }
          }
        }
      } finally {
        try {
          if (!Number.isSafeInteger(descendantPid) || descendantPid <= 0) {
            try {
              descendantPid = Number(await readFile(pidFile, 'utf8'));
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
            }
          }
          if (Number.isSafeInteger(descendantPid) && descendantPid > 0 && !existsSync(sentinel)) {
            try {
              // The fake descendant ignores SIGTERM; force it down on every assertion path.
              process.kill(descendantPid, 'SIGKILL');
            } catch (error) {
              if (error?.code !== 'ESRCH') throw error;
            }
          }
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  }, 180_000);

  it.each([
    [
      'a successful terminal event',
      `console.log(JSON.stringify({ type: 'text', part: { text: 'answer' } }));\nconsole.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0.001 } }));`,
    ],
    [
      'a clean-exit provider error event',
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.request-error' }, cost: 0.001 }));`,
    ],
    ['a tool event', `console.log(JSON.stringify({ type: 'tool_use', part: { type: 'tool' }, cost: 0.001 }));`],
    [
      'a nested provider error cost',
      `console.log(JSON.stringify({ type: 'error', error: { type: 'provider.request-error', cost: 0.001 } }));`,
    ],
  ])('rejects reported OpenCode costs before accepting or classifying %s', async (_scenario, source) => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-test-'));
    const command = await writeFakeOpenCode(directory, source);

    try {
      await expect(
        runOpenCodeCompletion({ command, model: 'beam-free', prompt: 'prompt', maxTokens: 8 })
      ).resolves.toMatchObject({ error: 'OpenCode reported non-zero or invalid cost', safetyStop: true });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('tries the highest-ranked Kilo model before falling back to weaker OpenRouter models', async () => {
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ model: 'o1:free', choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
    });
    const fetchImpl = catalogFetch({
      kilo: [kiloRow('upstage/solar-mini-4-5-free'), kiloRow('k2')],
      openrouter: [openRouterRow('o1')],
      chat,
    });
    const runKilo = vi.fn().mockResolvedValue({ error: 'provider quota', exhaustSource: true });
    const result = await completeWithFreeModel('safe prompt', {
      fetchImpl,
      openRouterKey: 'test',
      kiloCommand: '/fake-kilo',
      runKilo,
    });
    expect(result).toMatchObject({ source: 'openrouter', model: 'o1:free', content: 'done' });
    expect(runKilo).toHaveBeenCalledTimes(1);
    expect(runKilo).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'upstage/solar-mini-4-5-free',
        maxTokens: 4096,
        timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
      })
    );
    expect(result.requestCounts).toMatchObject({ kilo: 1, openrouter: 1 });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(JSON.parse(chat.mock.calls[0][1].body).model).toBe('o1:free');
  });

  it('does not quarantine Kilo for a process-tree cleanup failure without cost evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-kilo-cleanup-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const chat = vi.fn();
    const fetchImpl = catalogFetch({
      kilo: [kiloRow('upstage/solar-mini-4-5-free')],
      openrouter: [openRouterRow('o1')],
      chat,
    });
    const runKilo = vi.fn().mockResolvedValue({
      error: 'Kilo process-tree termination failed',
      exhaustSource: true,
      safetyStop: true,
    });

    try {
      await expect(
        completeWithFreeModel('prompt', {
          fetchImpl,
          openRouterKey: 'rk',
          kiloCommand: '/fake-kilo',
          runKilo,
          quarantineFile,
        })
      ).rejects.toThrow(/Kilo process-tree termination failed/);
      expect(runKilo).toHaveBeenCalledOnce();
      expect(chat).not.toHaveBeenCalled();
      expect((await readQuarantineState(quarantineFile)).entries['kilo:upstage/solar-mini-4-5-free']).toBe(undefined);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('stops with a clear error when every free source is exhausted', async () => {
    const chat = vi.fn();
    const fetchImpl = catalogFetch({ kilo: [kiloRow('k1')], chat });
    await expect(completeWithFreeModel('prompt', { fetchImpl })).rejects.toThrow(/No free model completed/);
    expect(chat).not.toHaveBeenCalled();
  });

  it('calls onAllFreeExhausted once only after every free source fails', async () => {
    const fetchImpl = catalogFetch({ kilo: [kiloRow('k1')] });
    const runKilo = vi.fn().mockResolvedValue({ error: 'free tier exhausted', exhaustSource: true });
    const onAllFreeExhausted = vi.fn();

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        kiloCommand: '/fake-kilo',
        runKilo,
        onAllFreeExhausted,
      })
    ).rejects.toThrow(/No free model completed/);

    expect(onAllFreeExhausted).toHaveBeenCalledOnce();
    expect(onAllFreeExhausted).toHaveBeenCalledWith({
      requestCounts: { kilo: 1, openrouter: 0 },
      errors: ['kilo/k1: free tier exhausted'],
    });
  });

  it('does not call onAllFreeExhausted after a free model succeeds', async () => {
    const fetchImpl = catalogFetch({ kilo: [kiloRow('k1')] });
    const runKilo = vi.fn().mockResolvedValue({ model: 'k1', content: 'done', finishReason: 'stop' });
    const onAllFreeExhausted = vi.fn();

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        kiloCommand: '/fake-kilo',
        runKilo,
        onAllFreeExhausted,
      })
    ).resolves.toMatchObject({ source: 'kilo', model: 'k1', content: 'done' });

    expect(onAllFreeExhausted).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'default options', options: {} },
    { label: 'check disabled', options: { checkOpenRouterQuota: false } },
    { label: 'probe disabled', options: { probeOpenRouterQuota: false } },
    { label: 'both disabled', options: { checkOpenRouterQuota: false, probeOpenRouterQuota: false } },
  ])('always checks OpenRouter quota before inference ($label)', async ({ options }) => {
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: 'o1:free',
        choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
      }),
    });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('o1')], chat });

    // Exercise the real environment-based credential path with no host secret or network access.
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture-key');
    try {
      const result = await completeWithFreeModel('prompt', {
        ...options,
        fetchImpl,
        openRouterKey: undefined,
        provider: 'openrouter',
        model: 'o1:free',
      });

      expect(result).toMatchObject({ source: 'openrouter', model: 'o1:free', content: 'done' });
      const requests = fetchImpl.mock.calls.filter(([url]) => !url.endsWith('/models'));
      expect(requests.map(([url]) => url)).toEqual([
        'https://openrouter.ai/api/v1/key',
        'https://openrouter.ai/api/v1/chat/completions',
      ]);
      expect(requests.map(([, request]) => request.headers.Authorization)).toEqual([
        'Bearer fixture-key',
        'Bearer fixture-key',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('exhausts a single-key provider on HTTP 401 to avoid retrying an invalid key', async () => {
    const chat = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    const fetchImpl = catalogFetch({
      openrouter: [openRouterRow('o1'), openRouterRow('o2')],
      chat,
    });
    await expect(completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'expired-key' })).rejects.toThrow(
      /No free model completed/
    );
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0][1].headers.Authorization).toBe('Bearer expired-key');
  });

  it('rechecks quota and retries the same OpenRouter route once with a changed Windows user key after HTTP 401', async () => {
    const quotaAuthorizations = [];
    const chatAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        return {
          ok: true,
          json: async () => ({
            data: {
              free_model_daily_requests: {
                used: quotaAuthorizations.length,
                limit: 100,
                remaining: 100 - quotaAuthorizations.length,
              },
            },
          }),
        };
      }
      chatAuthorizations.push(options.headers?.Authorization);
      if (chatAuthorizations.length === 1) return { ok: false, status: 401, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        }),
      };
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'rotated-key');

    const result = await completeWithFreeModel('prompt', {
      fetchImpl,
      openRouterKey: 'stale-key',
      readWindowsUserOpenRouterKey,
      provider: 'openrouter',
      model: 'o1:free',
    });

    expect(result).toMatchObject({ source: 'openrouter', model: 'o1:free', content: 'done' });
    expect(result.requestCounts).toMatchObject({ openrouter: 2 });
    expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
    expect(chatAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
  });

  it('keeps the transient retry available after a changed-key HTTP 401 retry', async () => {
    const quotaAuthorizations = [];
    const chatAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        return {
          ok: true,
          json: async () => ({
            data: {
              free_model_daily_requests: {
                used: quotaAuthorizations.length,
                limit: 100,
                remaining: 100 - quotaAuthorizations.length,
              },
            },
          }),
        };
      }
      chatAuthorizations.push(options.headers?.Authorization);
      if (chatAuthorizations.length === 1) return { ok: false, status: 401, json: async () => ({}) };
      if (chatAuthorizations.length === 2) return { ok: false, status: 500, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        }),
      };
    });

    const result = await completeWithFreeModel('prompt', {
      fetchImpl,
      openRouterKey: 'stale-key',
      readWindowsUserOpenRouterKey: vi.fn(() => 'rotated-key'),
      provider: 'openrouter',
      model: 'o1:free',
    });

    expect(result).toMatchObject({ source: 'openrouter', model: 'o1:free', content: 'done' });
    expect(result.requestCounts).toMatchObject({ openrouter: 3 });
    expect(chatAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key', 'Bearer rotated-key']);
    expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key', 'Bearer rotated-key']);
  });

  it('does not retry inference when the changed key has unknown quota after HTTP 401', async () => {
    const quotaAuthorizations = [];
    const chatAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        if (quotaAuthorizations.length === 1) {
          return new Response(
            JSON.stringify({
              data: { free_model_daily_requests: { used: 0, limit: 100, remaining: 100 } },
            }),
            { status: 200 }
          );
        }
        return new Response('', { status: 503 });
      }
      chatAuthorizations.push(options.headers?.Authorization);
      return { ok: false, status: 401, json: async () => ({}) };
    });

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'stale-key',
        readWindowsUserOpenRouterKey: vi.fn(() => 'rotated-key'),
        provider: 'openrouter',
        model: 'o1:free',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(chatAuthorizations).toEqual(['Bearer stale-key']);
    expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
  });

  it('does not retry inference and persists exhaustion when the changed key has zero quota after HTTP 401', async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), 'free-pool-zero-auth-quota-'));
    const quotaAuthorizations = [];
    const chatAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        const remaining = quotaAuthorizations.length === 1 ? 100 : 0;
        return new Response(
          JSON.stringify({
            data: { free_model_daily_requests: { used: 100 - remaining, limit: 100, remaining } },
          }),
          { status: 200 }
        );
      }
      chatAuthorizations.push(options.headers?.Authorization);
      return { ok: false, status: 401, json: async () => ({}) };
    });
    const poolStateFile = join(stateDirectory, 'pool-state.json');

    try {
      await expect(
        completeWithFreeModel('prompt', {
          fetchImpl,
          openRouterKey: 'stale-key',
          readWindowsUserOpenRouterKey: vi.fn(() => 'rotated-key'),
          provider: 'openrouter',
          model: 'o1:free',
          poolStateFile,
        })
      ).rejects.toThrow(/No free model completed/);

      expect(chatAuthorizations).toEqual(['Bearer stale-key']);
      expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
      expect(JSON.parse(await readFile(poolStateFile, 'utf8')).openRouterExhaustedUtcDate).toMatch(
        /^\d{4}-\d{2}-\d{2}$/
      );
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  it('stops when the changed key also gets HTTP 401 from the initial quota probe', async () => {
    const quotaAuthorizations = [];
    const chat = vi.fn();
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        return new Response('', { status: 401 });
      }
      return chat();
    });

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'stale-key',
        readWindowsUserOpenRouterKey: vi.fn(() => 'rotated-key'),
        provider: 'openrouter',
        model: 'o1:free',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
    expect(chat).not.toHaveBeenCalled();
  });

  it.each([
    { keyLabel: 'missing', windowsKey: '' },
    { keyLabel: 'unchanged', windowsKey: 'stale-key' },
  ])('does not retry inference when the Windows key is $keyLabel after HTTP 401', async ({ windowsKey }) => {
    const quotaAuthorizations = [];
    const chatAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        return {
          ok: true,
          json: async () => ({
            data: { free_model_daily_requests: { used: 0, limit: 100, remaining: 100 } },
          }),
        };
      }
      chatAuthorizations.push(options.headers?.Authorization);
      return { ok: false, status: 401, json: async () => ({}) };
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => windowsKey);

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'stale-key',
        readWindowsUserOpenRouterKey,
        provider: 'openrouter',
        model: 'o1:free',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(chatAuthorizations).toEqual(['Bearer stale-key']);
    expect(quotaAuthorizations).toEqual(['Bearer stale-key']);
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
  });

  it('does not infer after the initial pool quota 401 when the Windows key is unchanged', async () => {
    const quotaAuthorizations = [];
    const chat = vi.fn();
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        return { ok: false, status: 401 };
      }
      return chat();
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'stale-key');

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'stale-key',
        readWindowsUserOpenRouterKey,
        provider: 'openrouter',
        model: 'o1:free',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(quotaAuthorizations).toEqual(['Bearer stale-key']);
    expect(chat).not.toHaveBeenCalled();
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
  });

  it('does not refresh or retry OpenRouter HTTP 402', async () => {
    const chat = vi.fn().mockResolvedValue({ ok: false, status: 402, json: async () => ({}) });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('o1')], chat });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'rotated-key');

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'current-key',
        readWindowsUserOpenRouterKey,
        provider: 'openrouter',
        model: 'o1:free',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(chat).toHaveBeenCalledOnce();
    expect(readWindowsUserOpenRouterKey).not.toHaveBeenCalled();
  });

  it('does not attempt a third OpenRouter inference after the refreshed key also returns HTTP 401', async () => {
    const chatAuthorizations = [];
    const quotaAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        return {
          ok: true,
          json: async () => ({
            data: { free_model_daily_requests: { used: 0, limit: 100, remaining: 100 } },
          }),
        };
      }
      chatAuthorizations.push(options.headers?.Authorization);
      return { ok: false, status: 401, json: async () => ({}) };
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'rotated-key');

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'stale-key',
        readWindowsUserOpenRouterKey,
        provider: 'openrouter',
        model: 'o1:free',
      })
    ).rejects.toThrow(/No free model completed/);

    expect(chatAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
    expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
  });

  it('recovers a stale key rejected by the initial OpenRouter quota probe before inference', async () => {
    const quotaAuthorizations = [];
    const chatAuthorizations = [];
    const fetchImpl = readableFetch(async (url, options = {}) => {
      if (url.includes('openrouter') && url.endsWith('/models')) {
        return { ok: true, json: async () => ({ data: [openRouterRow('o1')] }) };
      }
      if (url.includes('/api/v1/key')) {
        quotaAuthorizations.push(options.headers?.Authorization);
        if (quotaAuthorizations.length === 1) return { ok: false, status: 401 };
        return {
          ok: true,
          json: async () => ({
            data: { free_model_daily_requests: { used: 0, limit: 100, remaining: 100 } },
          }),
        };
      }
      chatAuthorizations.push(options.headers?.Authorization);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        }),
      };
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'rotated-key');

    const result = await completeWithFreeModel('prompt', {
      fetchImpl,
      openRouterKey: 'stale-key',
      readWindowsUserOpenRouterKey,
      provider: 'openrouter',
      model: 'o1:free',
    });

    expect(result).toMatchObject({ source: 'openrouter', model: 'o1:free', content: 'done' });
    expect(quotaAuthorizations).toEqual(['Bearer stale-key', 'Bearer rotated-key']);
    expect(chatAuthorizations).toEqual(['Bearer rotated-key']);
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
  });

  it('automatically routes the exact Solar route through Kilo before weaker fallback routes', async () => {
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ model: 'o1:free', choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
    });
    const runKilo = vi.fn().mockResolvedValue({ error: 'provider unavailable', exhaustSource: true });
    const fetchImpl = catalogFetch({
      kilo: [kiloRow('upstage/solar-mini-4-5-free'), kiloRow('k2'), kiloRow('k3'), kiloRow('k4')],
      openrouter: [openRouterRow('o1')],
      chat,
    });
    const result = await completeWithFreeModel('prompt', {
      fetchImpl,
      openRouterKey: 'test',
      kiloCommand: '/fake-kilo',
      runKilo,
    });
    expect(result.source).toBe('openrouter');
    expect(runKilo).toHaveBeenCalledTimes(1);
    expect(runKilo.mock.calls[0][0]).toMatchObject({ model: 'upstage/solar-mini-4-5-free' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(JSON.parse(chat.mock.calls[0][1].body).model).toBe('o1:free');
  });

  it('skips exhausted OpenRouter quota for the UTC date and re-enables it after rollover without a cron', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-openrouter-quota-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const poolStateFile = join(directory, 'pool-state.json');
    const beforeRollover = Date.parse('2026-11-09T23:59:00.000Z');
    const afterRollover = Date.parse('2026-11-10T00:00:01.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(beforeRollover);
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'vendor/model:free',
        choices: [{ message: { content: 'next-day result' }, finish_reason: 'stop' }],
      }),
    });
    const keyInfo = vi
      .fn()
      .mockImplementationOnce(() => ({
        ok: true,
        json: async () => ({ data: { free_model_daily_requests: { used: 17, limit: 17, remaining: 0 } } }),
      }))
      .mockImplementationOnce(() => ({
        ok: true,
        json: async () => ({ data: { free_model_daily_requests: { used: 0, limit: 50, remaining: 50 } } }),
      }));
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('vendor/model')], keyInfo, chat });

    try {
      await expect(
        completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'rk', quarantineFile, poolStateFile })
      ).rejects.toThrow(/No free model completed/);
      await expect(
        completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'rk', quarantineFile, poolStateFile })
      ).rejects.toThrow(/No free model completed/);

      const state = JSON.parse(await readFile(poolStateFile, 'utf8'));
      expect(state.openRouterExhaustedUtcDate).toBe('2026-11-09');
      expect(keyInfo).toHaveBeenCalledTimes(1);
      expect(chat).not.toHaveBeenCalled();

      nowSpy.mockReturnValue(afterRollover);
      const nextDay = await completeWithFreeModel('prompt', {
        fetchImpl,
        openRouterKey: 'rk',
        quarantineFile,
        poolStateFile,
      });
      expect(nextDay).toMatchObject({ source: 'openrouter', model: 'vendor/model:free', content: 'next-day result' });
      expect(keyInfo).toHaveBeenCalledTimes(2);
      expect(chat).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not retry or quarantine OpenCode provider.free-limit account quota errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-opencode-limit-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const poolStateFile = join(directory, 'pool-state.json');
    const waitForRetryAfter = vi.fn().mockResolvedValue(undefined);
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'openai/gpt-oss-120b',
        choices: [{ message: { content: 'Groq fallback' }, finish_reason: 'stop' }],
      }),
    });
    const fetchImpl = catalogFetch({
      opencode: [
        { id: 'beam-free', owned_by: 'opencode' },
        { id: 'flint-free', owned_by: 'opencode' },
      ],
      groq: [{ id: 'openai/gpt-oss-120b' }],
      chat,
    });
    const runOpenCode = vi.fn().mockResolvedValue({
      error: 'OpenCode free account limit',
      errorType: 'RateLimit.FreeUsageLimitError',
      status: 429,
      retryAfterMs: 30_000,
    });

    try {
      const result = await completeWithFreeModel('prompt', {
        fetchImpl,
        opencodeCommand: '/fake-opencode',
        runOpenCode,
        waitForRetryAfter,
        groqApiKey: 'gk',
        groqFreePlan: true,
        quarantineFile,
        poolStateFile,
      });

      expect(result.source).toBe('groq');
      expect(runOpenCode).toHaveBeenCalledTimes(1);
      expect(waitForRetryAfter).not.toHaveBeenCalled();
      expect((await readQuarantineState(quarantineFile)).entries['opencode:beam-free']).toBeUndefined();
      await expect(readFile(poolStateFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('retries a non-account OpenCode 429 once after a bounded Retry-After', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-opencode-retry-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const poolStateFile = join(directory, 'pool-state.json');
    const waitForRetryAfter = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = catalogFetch({ opencode: [{ id: 'beam-free', owned_by: 'opencode' }], chat: vi.fn() });
    const runOpenCode = vi
      .fn()
      .mockResolvedValueOnce({
        error: 'model rate limited',
        errorType: 'model.rate_limit',
        status: 429,
        retryAfterMs: 5000,
        modelAttributable: true,
      })
      .mockResolvedValueOnce({ content: 'recovered', finishReason: 'stop', model: 'beam-free' });

    try {
      const result = await completeWithFreeModel('prompt', {
        fetchImpl,
        opencodeCommand: '/fake-opencode',
        runOpenCode,
        waitForRetryAfter,
        quarantineFile,
        poolStateFile,
      });

      expect(result).toMatchObject({ source: 'opencode', model: 'beam-free', content: 'recovered' });
      expect(runOpenCode).toHaveBeenCalledTimes(2);
      expect(waitForRetryAfter).toHaveBeenCalledWith(5000);
      expect(
        JSON.parse(await readFile(poolStateFile, 'utf8')).modelFailures['opencode:beam-free'].failures
      ).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on OpenCode content-policy rejection without falling back to Groq', async () => {
    const chat = vi.fn();
    const fetchImpl = catalogFetch({
      opencode: [{ id: 'beam-free', owned_by: 'opencode' }],
      groq: [{ id: 'openai/gpt-oss-120b' }],
      chat,
    });

    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        opencodeCommand: '/fake-opencode',
        runOpenCode: vi.fn().mockResolvedValue({
          error: 'blocked by provider moderation',
          errorType: 'content_policy_violation',
          contentPolicyRejected: true,
        }),
        groqApiKey: 'gk',
        groqFreePlan: true,
      })
    ).rejects.toThrow(/content policy rejected/);
    expect(chat).not.toHaveBeenCalled();
  });

  it('fails closed and quarantines OpenCode non-zero cost before Groq fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-opencode-cost-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const chat = vi.fn();
    const fetchImpl = catalogFetch({
      opencode: [{ id: 'beam-free', owned_by: 'opencode' }],
      groq: [{ id: 'openai/gpt-oss-120b' }],
      chat,
    });

    try {
      await expect(
        completeWithFreeModel('prompt', {
          fetchImpl,
          opencodeCommand: '/fake-opencode',
          runOpenCode: vi.fn().mockResolvedValue({ error: 'reported cost', safetyStop: true }),
          groqApiKey: 'gk',
          groqFreePlan: true,
          quarantineFile,
        })
      ).rejects.toThrow(/refusing further requests/);
      expect(chat).not.toHaveBeenCalled();
      expect((await readQuarantineState(quarantineFile)).entries['opencode:beam-free']).toMatchObject({
        reason: 'non_zero_cost',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('quarantines OpenCode reported cost on an abnormal process exit before Groq fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-opencode-cost-exit-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const command = await writeFakeOpenCode(
      directory,
      `console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0.01 } }));
process.stdout.write('x'.repeat(2 * 1024 * 1024));`
    );
    const chat = vi.fn();
    const fetchImpl = catalogFetch({
      opencode: [{ id: 'beam-free', owned_by: 'opencode' }],
      groq: [{ id: 'openai/gpt-oss-120b' }],
      chat,
    });

    try {
      await expect(
        completeWithFreeModel('prompt', {
          fetchImpl,
          opencodeCommand: command,
          groqApiKey: 'gk',
          groqFreePlan: true,
          quarantineFile,
        })
      ).rejects.toThrow(/refusing further requests/);
      expect(chat).not.toHaveBeenCalled();
      expect((await readQuarantineState(quarantineFile)).entries['opencode:beam-free']).toMatchObject({
        reason: 'non_zero_cost',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('ignores caller supplied paid candidates and only uses the live filtered catalog', async () => {
    const chat = vi.fn();
    const fetchImpl = catalogFetch({
      kilo: [{ id: 'paid-model', isFree: false, pricing: { prompt: '1', completion: '1' } }],
      chat,
    });
    await expect(
      completeWithFreeModel('prompt', {
        fetchImpl,
        candidates: [{ source: 'kilo', model: 'paid-model' }],
      })
    ).rejects.toThrow(/No free model completed/);
    expect(chat).not.toHaveBeenCalled();
  });

  it('rejects a response whose resolved model is absent from the verified free catalog', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'paid-model',
          choices: [{ message: { content: 'unexpected' }, finish_reason: 'stop' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'free result' }, finish_reason: 'stop' }],
        }),
      });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('k1'), openRouterRow('o1')], chat });
    const result = await completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' });
    expect(result).toMatchObject({ source: 'openrouter', model: 'o1:free', content: 'free result' });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('applies a timeout and rotates after a stalled model request', async () => {
    const chat = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('request timed out', 'TimeoutError'))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'o1:free', choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
      });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('o1'), openRouterRow('o2')], chat });
    const result = await completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' });
    expect(result.source).toBe('openrouter');
    expect(chat.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('applies model-specific inference timeouts and a short control-plane timeout', async () => {
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutDurations = [];
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((duration) => {
      timeoutDurations.push(duration);
      return originalTimeout(duration);
    });
    const model = 'upstage/solar-mini-4-5-free';
    const runKilo = vi.fn().mockResolvedValue({
      model,
      content: 'done',
      finishReason: 'stop',
      usage: { cost: 0 },
    });
    const fetchImpl = catalogFetch({ kilo: [kiloRow(model)] });

    try {
      await completeWithFreeModel('prompt', { fetchImpl, kiloCommand: '/fake-kilo', runKilo, maxTokens: 1200 });
      expect(timeoutDurations).toContain(CONTROL_PLANE_TIMEOUT_MS);
      expect(runKilo).toHaveBeenCalledWith(
        expect.objectContaining({
          model,
          maxTokens: 4096,
          timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
        })
      );
      expect(COMPLETION_TIMEOUT_MS).toBe(300_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('rotates after a successful HTTP response with a truncated completion', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'r1:free',
          choices: [{ message: { content: 'partial text' }, finish_reason: 'length' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'o1:free', choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
      });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('r1'), openRouterRow('o1')], chat });
    const result = await completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' });
    expect(result.source).toBe('openrouter');
  });

  it('rotates after a successful HTTP response with no completion text', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'r1:free', choices: [{ message: { content: null }, finish_reason: 'length' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'o1:free', choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
      });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('r1'), openRouterRow('o1')], chat });
    const result = await completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' });
    expect(result.source).toBe('openrouter');
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['numeric zero', { cost: 0 }, true],
    ['string zero', { cost: '0' }, true],
    ['empty cost text', { cost: '' }, false],
    ['null cost', { cost: null }, true],
    ['boolean cost', { cost: false }, false],
    ['malformed nested cost', { cost_details: { upstream_inference_cost: '' } }, false],
    ['additional nested provider cost', { cost_details: { providerCost: '0.02' } }, false],
  ])('accepts only valid zero usage cost: %s', async (_label, usage, shouldAccept) => {
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'k1:free',
        usage,
        choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
      }),
    });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('k1')], chat });
    const completion = completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' });
    if (shouldAccept) {
      await expect(completion).resolves.toMatchObject({ finishReason: 'stop', content: 'done' });
    } else {
      await expect(completion).rejects.toThrow(/non-zero or invalid usage cost/);
    }
  });

  it('stops before another provider can hide a reported charge on an incomplete response', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'k1:free',
          usage: { cost: '0.02' },
          choices: [{ message: { content: 'partial result' }, finish_reason: 'length' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'apparently free result' }, finish_reason: 'stop' }],
        }),
      });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('k1'), openRouterRow('o1')], chat });

    await expect(completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' })).rejects.toThrow(
      /provider reported non-zero or invalid usage cost; refusing further requests/
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('stops when an error response reports a non-zero cost', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ usage: { total_cost: 0.01 }, error: { message: 'request rejected' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'apparently free result' }, finish_reason: 'stop' }],
        }),
      });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('k1'), openRouterRow('o1')], chat });

    await expect(completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' })).rejects.toThrow(
      /provider reported non-zero or invalid usage cost; refusing further requests/
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('persists a quarantine when a provider reports a non-zero cost', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-cost-quarantine-'));
    const quarantineFile = join(directory, 'quarantine.json');
    const chat = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'k1:free',
        usage: { cost: 0.02 },
        choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
      }),
    });
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('k1')], chat });

    try {
      await expect(
        completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test', quarantineFile })
      ).rejects.toThrow(/provider reported non-zero or invalid usage cost/);
      const state = JSON.parse(await readFile(quarantineFile, 'utf8'));
      expect(state.entries['openrouter:k1:free']).toMatchObject({
        source: 'openrouter',
        model: 'k1:free',
        reason: 'non_zero_cost',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('provider content policy handling', () => {
  it.each([
    ['content-filter error code', { error: { code: 'content_filter' } }],
    [
      'OpenRouter typed content-policy error',
      { error: { code: 403, metadata: { error_type: 'content_policy_violation' } } },
    ],
    ['OpenRouter typed refusal', { error: { code: 403, metadata: { error_type: 'refusal' } } }],
    [
      'OpenRouter choice error policy metadata',
      {
        choices: [
          {
            finish_reason: 'error',
            error: { code: 403, metadata: { error_type: 'content_policy_violation' } },
          },
        ],
      },
    ],
    ['content policy message', { error: { message: 'This prompt violates our usage policy.' } }],
    [
      'OpenRouter prompt-injection guardrail',
      { error: { message: 'Request blocked: prompt injection patterns detected' } },
    ],
    ['prompt rejection message', { error: { message: 'Prompt was rejected by the model.' } }],
    ['filtered completion finish reason', { choices: [{ finish_reason: 'content_filter' }] }],
    ['filtered completion result', { choices: [{ content_filter_results: { violence: { filtered: true } } }] }],
    ['filtered prompt result', { prompt_filter_results: [{ content_filter_results: { hate: { filtered: true } } }] }],
  ])('detects an explicit content-policy signal: %s', (_label, payload) => {
    expect(isContentPolicyError(payload)).toBe(true);
  });

  it.each([
    ['organization model policy', { error: { message: 'Model not allowed by organization policy.' } }],
    [
      'moderation system unavailable',
      { error: { code: 'content_filter_error', message: 'Content filter unavailable.' } },
    ],
    ['ordinary rate limit', { error: { code: 429, message: 'Rate limited.' } }],
    ['OpenRouter provider rate limit type', { error: { metadata: { error_type: 'rate_limit_exceeded' } } }],
    [
      'OpenRouter choice rate limit type',
      { choices: [{ error: { metadata: { error_type: 'rate_limit_exceeded' } } }] },
    ],
    ['generic bad request', { error: { message: 'Bad request.' } }],
    ['empty payload', null],
  ])('does not confuse a non-rejection with a content-policy block: %s', (_label, payload) => {
    expect(isContentPolicyError(payload)).toBe(false);
  });

  it('stops provider fallback after an explicit HTTP content-policy rejection', async () => {
    const chat = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: { code: 403, message: 'Request blocked by content filter.' } }),
    });
    const fetchImpl = catalogFetch({ kilo: [kiloRow('k1')], openrouter: [openRouterRow('o1')], chat });

    await expect(completeWithFreeModel('blocked prompt', { fetchImpl, openRouterKey: 'test' })).rejects.toThrow(
      /provider content policy rejected or filtered this request/
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('stops provider fallback when a successful response has finish_reason content_filter', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'k1', choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'o1:free',
          choices: [{ message: { content: 'should not be used' }, finish_reason: 'stop' }],
        }),
      });
    const fetchImpl = catalogFetch({ kilo: [kiloRow('k1')], openrouter: [openRouterRow('o1')], chat });

    await expect(completeWithFreeModel('filtered response', { fetchImpl, openRouterKey: 'test' })).rejects.toThrow(
      /provider content policy rejected or filtered this request/
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('free model runner CLI', () => {
  it('uses a Windows user-scope key when the quota command has no process key', async () => {
    const authorizations = [];
    const stdout = { write: vi.fn() };
    const stderr = { write: vi.fn() };
    const fetchImpl = vi.fn(async (_url, options = {}) => {
      authorizations.push(options.headers?.Authorization);
      return new Response(
        JSON.stringify({ data: { free_model_daily_requests: { used: 7, limit: 100, remaining: 93 } } }),
        { status: 200 }
      );
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'windows-user-key');

    const code = await main(['--openrouter-quota'], {
      fetchImpl,
      openRouterKey: '',
      readWindowsUserOpenRouterKey,
      stdout,
      stderr,
    });

    expect(code).toBe(0);
    expect(authorizations).toEqual(['Bearer windows-user-key']);
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining('"remaining":93'));
    expect(stdout.write).not.toHaveBeenCalledWith(expect.stringContaining('windows-user-key'));
    expect(stderr.write).not.toHaveBeenCalled();
  });

  it('retries the quota command once with a changed Windows user key after HTTP 401', async () => {
    const authorizations = [];
    const stdout = { write: vi.fn() };
    const stderr = { write: vi.fn() };
    const fetchImpl = vi.fn(async (_url, options = {}) => {
      authorizations.push(options.headers?.Authorization);
      if (authorizations.length === 1) return { ok: false, status: 401 };
      return new Response(
        JSON.stringify({ data: { free_model_daily_requests: { used: 3, limit: 100, remaining: 97 } } }),
        { status: 200 }
      );
    });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'rotated-user-key');

    const code = await main(['--openrouter-quota'], {
      fetchImpl,
      openRouterKey: 'stale-process-key',
      readWindowsUserOpenRouterKey,
      stdout,
      stderr,
    });

    expect(code).toBe(0);
    expect(authorizations).toEqual(['Bearer stale-process-key', 'Bearer rotated-user-key']);
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining('"remaining":97'));
    expect(stdout.write).not.toHaveBeenCalledWith(expect.stringContaining('rotated-user-key'));
    expect(stderr.write).not.toHaveBeenCalled();
  });

  it('does not retry a quota HTTP 401 when the Windows user key is unchanged', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'current-key');
    const stderr = { write: vi.fn() };

    const code = await main(['--openrouter-quota'], {
      fetchImpl,
      openRouterKey: 'current-key',
      readWindowsUserOpenRouterKey,
      stderr,
    });

    expect(code).toBe(2);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(readWindowsUserOpenRouterKey).toHaveBeenCalledOnce();
    expect(stderr.write).toHaveBeenCalledWith(expect.stringContaining('HTTP 401'));
  });

  it('does not read a Windows user key or retry a quota HTTP 402', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 402 });
    const readWindowsUserOpenRouterKey = vi.fn(() => 'rotated-key');
    const stderr = { write: vi.fn() };

    const code = await main(['--openrouter-quota'], {
      fetchImpl,
      openRouterKey: 'current-key',
      readWindowsUserOpenRouterKey,
      stderr,
    });

    expect(code).toBe(2);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(readWindowsUserOpenRouterKey).not.toHaveBeenCalled();
  });

  it('prints help without making network requests', async () => {
    const fetchImpl = vi.fn();
    const stdout = { write: vi.fn() };

    const code = await main(['--help'], { fetchImpl, stdout });

    expect(code).toBe(0);
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining('Usage: node scripts/free-model-pool.mjs'));
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining('--help prints this usage'));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('writes a bounded completion for a catalog-verified free model when usage is omitted', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-'));
    const promptPath = join(directory, 'prompt.txt');
    const outputPath = join(directory, 'result.txt');
    const stdout = { write: vi.fn() };
    const stderr = { write: vi.fn() };
    const fetchImpl = catalogFetch({
      openrouter: [openRouterRow('vendor/model')],
      chat: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          model: 'vendor/model:free',
          choices: [{ message: { content: 'concise result' }, finish_reason: 'stop' }],
        }),
      }),
    });
    try {
      await writeFile(promptPath, 'summarize briefly', 'utf8');
      const code = await main(['--prompt-file', promptPath, '--output-file', outputPath], {
        fetchImpl,
        openRouterKey: 'test-key',
        quarantineFile: join(directory, 'quarantine.json'),
        poolStateFile: join(directory, 'pool-state.json'),
        initializeLegacyQuarantine: false,
        stdout,
        stderr,
      });
      expect(code).toBe(0);
      expect(await readFile(outputPath, 'utf8')).toBe(
        '[openrouter/vendor/model:free]\nFinish reason: stop\nUsage: null\n' +
          'Requests attempted (this run): {"kilo":0,"openrouter":1}\n\nconcise result\n'
      );
      expect(stdout.write).not.toHaveBeenCalled();
      expect(stderr.write).toHaveBeenCalledWith(expect.stringContaining('Result written to'));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('passes an exact Kilo Solar route and 8K budget from the CLI', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-pinned-route-'));
    const promptPath = join(directory, 'prompt.txt');
    const stdout = { write: vi.fn() };
    const stderr = { write: vi.fn() };
    const model = 'upstage/solar-mini-4-5-free';
    const fetchImpl = catalogFetch({
      kilo: [kiloRow(model), kiloRow('other-model:free')],
      openrouter: [openRouterRow(model.slice(0, -':free'.length))],
      chat: vi.fn(),
    });
    const runKilo = vi.fn().mockResolvedValue({
      model,
      content: 'Pinned Kilo Solar',
      finishReason: 'stop',
      usage: { cost: 0 },
    });

    try {
      await writeFile(promptPath, 'review the bounded audit facts', 'utf8');
      const code = await main(
        ['--prompt-file', promptPath, '--provider', 'kilo', '--model', model, '--max-tokens', '8192'],
        {
          fetchImpl,
          openRouterKey: 'openrouter-key',
          kiloCommand: '/fake-kilo',
          runKilo,
          opencodeCommand: '/fake-opencode',
          quarantineFile: join(directory, 'quarantine.json'),
          poolStateFile: join(directory, 'pool-state.json'),
          initializeLegacyQuarantine: false,
          stdout,
          stderr,
        }
      );

      expect(code).toBe(0);
      expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining('[kilo/' + model + ']'));
      expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining('\"cost\":0'));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(runKilo).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'kilo',
          model,
          maxTokens: 8192,
          timeoutMs: SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS,
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects missing option values before reading files or making requests', async () => {
    const fetchImpl = vi.fn();
    const stderr = { write: vi.fn() };
    const code = await main(['--prompt-file', 'prompt.txt', '--output-file'], {
      fetchImpl,
      openRouterKey: '',
      stderr,
    });
    expect(code).toBe(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects unsupported options before making requests', async () => {
    const fetchImpl = vi.fn();
    const stderr = { write: vi.fn() };
    const code = await main(['--unsupported-option', '--list'], { fetchImpl, stderr });
    expect(code).toBe(2);
    expect(stderr.write).toHaveBeenCalledWith(expect.stringContaining('Unknown option: --unsupported-option'));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the free-model CLI entry point when invoked directly', () => {
    const script = resolve('scripts/free-model-pool.mjs');
    const result = spawnSync(process.execPath, [script, '--unsupported-option'], {
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Unknown option: --unsupported-option');
  });

  it('rejects prompts above the bounded character budget before catalog requests', async () => {
    const fetchImpl = vi.fn();
    await expect(completeWithFreeModel('x'.repeat(120_001), { fetchImpl })).rejects.toThrow(/120000 characters/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an oversized completion body', async () => {
    const chat = vi.fn().mockResolvedValue(new Response(Buffer.alloc(MAX_COMPLETION_RESPONSE_BYTES + 1)));
    const fetchImpl = catalogFetch({ openrouter: [openRouterRow('k1')], chat });

    await expect(completeWithFreeModel('prompt', { fetchImpl, openRouterKey: 'test' })).rejects.toThrow(
      `Model response exceeds the ${MAX_COMPLETION_RESPONSE_BYTES}-byte limit`
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('rejects an oversized or invalid UTF-8 prompt file before catalog requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'free-model-pool-'));
    const promptPath = join(directory, 'prompt.txt');
    const fetchImpl = vi.fn();
    const stderr = { write: vi.fn() };
    try {
      await writeFile(promptPath, Buffer.alloc(480 * 1024 + 1, 0x61));
      const code = await main(['--prompt-file', promptPath], { fetchImpl, openRouterKey: '', stderr });
      expect(code).toBe(2);
      expect(stderr.write).toHaveBeenCalledWith(expect.stringContaining('at most 491520 bytes'));
      expect(fetchImpl).not.toHaveBeenCalled();

      await writeFile(promptPath, Buffer.from([0xc3, 0x28]));
      await expect(readBoundedPrompt(promptPath)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
