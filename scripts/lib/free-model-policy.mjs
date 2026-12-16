export const SOLAR_MINI_4_5_MODEL = 'upstage/solar-mini-4-5-free';
export const XINGCHEN_XING4_FREE_MODEL = 'xingchen-agi/xing4.0-29b-a4b:free';

export const DEFAULT_FREE_COMPLETION_MAX_TOKENS = 1200;
export const MAX_FREE_COMPLETION_MAX_TOKENS = 65536;
export const SOLAR_MINI_4_5_MIN_COMPLETION_MAX_TOKENS = 4096;
export const DEFAULT_FREE_COMPLETION_TIMEOUT_MS = 300_000;
export const SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_FREE_COMPLETION_TIMEOUT_MS = SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS;

const MODEL_STRENGTH_PRIORITY = new Map([
  [SOLAR_MINI_4_5_MODEL, 0],
  [XINGCHEN_XING4_FREE_MODEL, 1],
]);

const DISABLED_MODEL_PATTERN = /nemotron|solar[\s-]*mini/i;

export function isDisabledFreeModel(modelId, modelName = '') {
  const isDisabled = [modelId, modelName].some(
    (value) => typeof value === 'string' && DISABLED_MODEL_PATTERN.test(value)
  );
  if (!isDisabled) return false;

  return modelId !== SOLAR_MINI_4_5_MODEL;
}

export function modelStrengthRank(modelId) {
  return MODEL_STRENGTH_PRIORITY.get(modelId) ?? MODEL_STRENGTH_PRIORITY.size;
}

export function freeModelProfile(modelId, requestedMaxTokens) {
  const isSolarMini = modelId === SOLAR_MINI_4_5_MODEL;
  const defaultMaxTokens = isSolarMini ? SOLAR_MINI_4_5_MIN_COMPLETION_MAX_TOKENS : DEFAULT_FREE_COMPLETION_MAX_TOKENS;
  const maxTokens = requestedMaxTokens ?? defaultMaxTokens;
  return {
    maxTokens: isSolarMini ? Math.max(maxTokens, SOLAR_MINI_4_5_MIN_COMPLETION_MAX_TOKENS) : maxTokens,
    timeoutMs: isSolarMini ? SOLAR_MINI_4_5_COMPLETION_TIMEOUT_MS : DEFAULT_FREE_COMPLETION_TIMEOUT_MS,
    reasoningEffort: isSolarMini ? 'high' : null,
  };
}
