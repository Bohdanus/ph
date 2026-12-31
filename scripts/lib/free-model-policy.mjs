export const SOLAR_MINI_4_5_MODEL = 'upstage/solar-mini-4-5-free';
export const XINGCHEN_XING4_FREE_MODEL = 'xingchen-agi/xing4.0-29b-a4b:free';

export const DEFAULT_FREE_COMPLETION_MAX_TOKENS = 1200;
export const MAX_FREE_COMPLETION_MAX_TOKENS = 65536;
export const SOLAR_MINI_4_5_MIN_COMPLETION_MAX_TOKENS = 4096;
export const DEFAULT_FREE_COMPLETION_TIMEOUT_MS = 300_000;
export const SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_FREE_COMPLETION_TIMEOUT_MS = SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS;
export const NEMOTRON_ULTRA_COMPLETION_TIMEOUT_MS = 15 * 60 * 1000;

const MODEL_STRENGTH_PRIORITY = new Map([
  [SOLAR_MINI_4_5_MODEL, 0],
  [XINGCHEN_XING4_FREE_MODEL, 1],
]);

// Nemotron is NOT disabled: it is the strongest free model when it is up, but it is often overloaded. It is tried
// first and, when a route is out (see isRouteOutage), quarantined for NEMOTRON_COOLDOWN_HOURS.
const DISABLED_MODEL_PATTERN = /solar[\s-]*mini/i;
const NEMOTRON_ULTRA_PATTERN = /nemotron-3-ultra/i;
export const NEMOTRON_COOLDOWN_HOURS = 3;

// Limits by exact `source/model` route. Add a route only after primary provider documentation or installed model
// metadata confirms both values; any other route gets no reasoning parameter and no raised output budget.
// Verified 2026-12-31: OpenRouter's model endpoints API reports max_completion_tokens 65536 and lists `reasoning`,
// and its models API lists `high` among the supported efforts.
const VERIFIED_NEMOTRON_ULTRA_ROUTES = new Map([
  ['openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', { maxTokens: 65536, reasoningEffort: 'high' }],
]);

export function isNemotronModel(modelId) {
  return typeof modelId === 'string' && /nemotron/i.test(modelId);
}

export function isDisabledFreeModel(modelId, modelName = '') {
  const isDisabled = [modelId, modelName].some(
    (value) => typeof value === 'string' && DISABLED_MODEL_PATTERN.test(value)
  );
  if (!isDisabled) return false;

  return modelId !== SOLAR_MINI_4_5_MODEL;
}

export function modelStrengthRank(modelId) {
  if (typeof modelId === 'string' && NEMOTRON_ULTRA_PATTERN.test(modelId)) return -1;
  return MODEL_STRENGTH_PRIORITY.get(modelId) ?? MODEL_STRENGTH_PRIORITY.size;
}

export function freeModelProfile(modelId, requestedMaxTokens, source) {
  if (typeof modelId === 'string' && NEMOTRON_ULTRA_PATTERN.test(modelId)) {
    const verified = VERIFIED_NEMOTRON_ULTRA_ROUTES.get(`${source}/${modelId}`);
    return {
      // A verified route always gets its whole budget: a low request would be spent on reasoning.
      maxTokens: verified?.maxTokens ?? requestedMaxTokens ?? DEFAULT_FREE_COMPLETION_MAX_TOKENS,
      timeoutMs: NEMOTRON_ULTRA_COMPLETION_TIMEOUT_MS,
      reasoningEffort: verified?.reasoningEffort ?? null,
    };
  }
  const isSolarMini = modelId === SOLAR_MINI_4_5_MODEL;
  const defaultMaxTokens = isSolarMini ? SOLAR_MINI_4_5_MIN_COMPLETION_MAX_TOKENS : DEFAULT_FREE_COMPLETION_MAX_TOKENS;
  const maxTokens = requestedMaxTokens ?? defaultMaxTokens;
  return {
    maxTokens: isSolarMini ? Math.max(maxTokens, SOLAR_MINI_4_5_MIN_COMPLETION_MAX_TOKENS) : maxTokens,
    timeoutMs: isSolarMini ? SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS : DEFAULT_FREE_COMPLETION_TIMEOUT_MS,
    reasoningEffort: isSolarMini ? 'high' : null,
  };
}
