/**
 * PEWORK-1025: the SYNTHETIC model-set family every consent test uses. Payloads are seeded pseudo-random bytes; the
 * host is under the reserved `.test` TLD; the license block is a fixture that satisfies the vault's `admission()` as
 * it stands (it is not a real license). Sets are `status: 'test-fixture'` and only validate as downloadable with
 * `TEST_OPTIONS`.
 */
import { sha256, toHex } from '../../../util/sha256.ts';
import { validateModelSet, type ValidateOptions } from '../validate.ts';
import type { AssetRole, ModelSet } from '../types.ts';

export const FIXTURE_HOST = 'models.example.test';
export const TEST_OPTIONS: ValidateOptions = Object.freeze({ allowedHosts: [FIXTURE_HOST], allowTestFixtures: true });

export const FIXTURE_LICENSE = Object.freeze({
  spdx: 'LicenseRef-test-fixture',
  commercialUse: 'yes',
  weightsOrigin: 'https://models.example.test/origin',
  trainingData: 'documented',
  reviewedOn: '2026-12-17',
});

export const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const makePayload = (bytes: number, seed: number): Uint8Array => {
  const random = mulberry32(seed);
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) out[i] = Math.floor(random() * 256);
  return out;
};

export type FixtureAssetSpec = Readonly<{
  id: string;
  bytes: number;
  role?: AssetRole;
  seed?: number;
  /** Declare the size as unknown (the payload is still served). */
  unknownSize?: boolean;
  unknownDigest?: boolean;
  fetchable?: boolean;
  host?: string;
}>;

export type Fixture = Readonly<{
  raw: Record<string, unknown>;
  set: ModelSet;
  payloads: ReadonlyMap<string, Uint8Array>;
  /** Payload by URL, for the fake network. */
  byUrl: ReadonlyMap<string, Uint8Array>;
}>;

export const fixtureUrl = (setVersion: string, id: string, host = FIXTURE_HOST): string =>
  `https://${host}/synthetic/${setVersion}/${id}.bin`;

export function rawFixture(
  specs: readonly FixtureAssetSpec[],
  options: Readonly<{ version?: string; family?: string; status?: string }> = {}
): { raw: Record<string, unknown>; payloads: Map<string, Uint8Array>; byUrl: Map<string, Uint8Array> } {
  const version = options.version ?? 'v1';
  const payloads = new Map<string, Uint8Array>();
  const byUrl = new Map<string, Uint8Array>();
  const assets = specs.map((spec, i) => {
    const data = makePayload(spec.bytes, spec.seed ?? 1000 + i * 7919 + spec.bytes);
    payloads.set(spec.id, data);
    const url = fixtureUrl(version, spec.id, spec.host);
    byUrl.set(url, data);
    return {
      id: spec.id,
      role: spec.role ?? (i === 0 ? 'weights' : 'runtime'),
      file: `${spec.id}.bin`,
      version,
      url,
      fetchable: spec.fetchable ?? true,
      bytes: spec.unknownSize ? null : spec.bytes,
      sha256: spec.unknownDigest ? null : toHex(sha256(data)),
      license: { ...FIXTURE_LICENSE },
    };
  });
  return {
    raw: {
      schema: 1,
      family: options.family ?? 'synthetic',
      version,
      status: options.status ?? 'test-fixture',
      displayName: 'Synthetic Test Model',
      purpose: 'Finds nothing; a synthetic file for tests.',
      provider: 'Test Provider',
      backend: 'wasm-cpu',
      assets,
    },
    payloads,
    byUrl,
  };
}

export function fixture(
  specs: readonly FixtureAssetSpec[],
  options: Readonly<{ version?: string; family?: string; status?: string; validate?: ValidateOptions }> = {}
): Fixture {
  const { raw, payloads, byUrl } = rawFixture(specs, options);
  const result = validateModelSet(raw, options.validate ?? TEST_OPTIONS);
  if (!result.ok) throw new Error(`fixture refused: ${JSON.stringify(result.refusals)}`);
  return { raw, set: result.set, payloads, byUrl };
}
