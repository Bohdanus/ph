/**
 * The production `reviewChunk`: one fresh, tool-free call through the existing free model pool, using the batch runner's
 * own job runner (`runJob`), process spawner and output classifier from scripts/free-review-batch.mjs, so the cost guard,
 * allowlist, timeout, kill and output-size rules there are reused, not copied.
 *
 * Each call gets a private state directory (`buildJobEnv`), exactly as the batch runner does, so concurrent slots never
 * collide on the pool's quarantine lock. The price of that isolation is that a provider's 429 is not shared between slots
 * through the pool: the controller's circuit breaker is what stops the other slots.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  runJob,
  sha256,
  spawnPoolProcess,
  splitCompletion,
} from '../free-review-batch.mjs';

export const HEADER_ROUTE = /^\[([^\]\n]+)\]/;

export function createPoolReviewer({
  dir,
  provider = DEFAULT_PROVIDER,
  model = DEFAULT_MODEL,
  maxTokens = DEFAULT_MAX_TOKENS,
  baseEnv = process.env,
  spawnJob = spawnPoolProcess,
  run = runJob,
}) {
  return async function reviewChunk({ packet, gen, chunkIndex, prompt }) {
    if (!/^[0-9a-f]{64}$/.test(String(packet.id))) throw new Error('packet id must be a sha256: it names a directory');
    const name = `${packet.id.slice(0, 12)}.g${gen}.c${chunkIndex}`;
    const folder = join(dir, 'packets', packet.id);
    const stateDir = join(folder, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const promptFile = join(folder, `${name}.prompt.txt`);
    writeFileSync(promptFile, prompt, { mode: 0o600 });
    const result = await run(
      { name, promptFile, promptSha256: sha256(prompt) },
      {
        options: { provider, model, maxTokens, retries: 0, responseFormat: 'text' },
        stateDir,
        baseEnv,
        spawnJob,
      }
    );
    const stdout = result.output.stdout ?? '';
    writeFileSync(join(folder, `${name}.out`), stdout, { mode: 0o600 });
    if (!result.verdict.ok) {
      return {
        ok: false,
        reason: result.verdict.reason,
        detail: `${result.verdict.detail ?? ''} ${String(result.output.stderr ?? '').slice(0, 200)}`.trim(),
      };
    }
    const { header, body } = splitCompletion(stdout);
    return {
      ok: true,
      text: body,
      route: header ? (HEADER_ROUTE.exec(header)?.[1] ?? null) : null,
      durationMs: result.durationMs,
    };
  };
}
